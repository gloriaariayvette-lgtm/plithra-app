import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  attachBrowserLifecycle,
  createDefaultClock,
  createPhysloopController,
  isValidSample,
} from '../../src/js/physloop/index.js';
import {
  FakeClock,
  createDeferred,
  createMockAudioAdapter,
  createMockEventTarget,
  flushMicrotasks,
  jsonResponse,
} from './helpers.js';

function createTestHarness({
  listenResponder = () => jsonResponse({ listen: true, owner: 'reelroom' }),
  audioResponder = () => jsonResponse({ listen: true, stored: 5 }),
  releaseResponder = () => jsonResponse({ ok: true }),
  credentials = () => ({
    baseUrl: 'http://192.168.1.10:8400/',
    headers: { 'X-Velaris-Secret': 'test-secret' },
  }),
  controllerOptions = {},
} = {}) {
  const clock = new FakeClock(1_760_000_000_000);
  const audioAdapter = createMockAudioAdapter();
  const requests = [];
  const errors = [];
  const sentPayloads = [];

  let activeListenCount = 0;
  let maxConcurrentListens = 0;
  let activeAudioPostCount = 0;
  let maxConcurrentAudioPosts = 0;

  const mockFetch = async (url, opts = {}) => {
    const method = opts.method || 'GET';
    const record = {
      url,
      method,
      headers: opts.headers || {},
      body: opts.body ? JSON.parse(opts.body) : null,
      keepalive: Boolean(opts.keepalive),
      cache: opts.cache,
      signal: opts.signal,
      at: clock.now(),
    };
    requests.push(record);

    if (url.includes('/api/physloop/listen')) {
      activeListenCount++;
      maxConcurrentListens = Math.max(maxConcurrentListens, activeListenCount);
      try {
        return await listenResponder(record);
      } finally {
        activeListenCount--;
      }
    }
    if (url.includes('/api/physloop/audio')) {
      activeAudioPostCount++;
      maxConcurrentAudioPosts = Math.max(maxConcurrentAudioPosts, activeAudioPostCount);
      try {
        return await audioResponder(record);
      } finally {
        activeAudioPostCount--;
      }
    }
    if (url.includes('/api/physloop/release')) {
      return await releaseResponder(record);
    }
    throw new Error(`Unexpected URL: ${url}`);
  };

  const controller = createPhysloopController({
    getCredentials: credentials,
    fetch: mockFetch,
    clock,
    audioAdapter,
    onError: (err, ctx) => errors.push({ err, ctx }),
    onTelemetrySent: (p) => sentPayloads.push(p),
    ...controllerOptions,
  });

  return {
    clock,
    audioAdapter,
    requests,
    errors,
    sentPayloads,
    controller,
    get maxConcurrentListens() {
      return maxConcurrentListens;
    },
    get maxConcurrentAudioPosts() {
      return maxConcurrentAudioPosts;
    },
    listens: () => requests.filter((r) => r.url.includes('/api/physloop/listen')),
    audioPosts: () => requests.filter((r) => r.url.includes('/api/physloop/audio')),
    releases: () => requests.filter((r) => r.url.includes('/api/physloop/release')),
  };
}

describe('PhysloopController — server contract, lease & safety guarantees', () => {
  it('NEVER opens mic on legacy server response without owner field', async () => {
    const h = createTestHarness({
      listenResponder: () => jsonResponse({ listen: true }), // legacy server: no owner!
    });

    h.controller.start();
    await flushMicrotasks();
    await h.clock.advance(15_000);

    assert.ok(h.listens().length >= 3);
    assert.equal(h.listens()[0].url, 'http://192.168.1.10:8400/api/physloop/listen?app=reelroom&fg=1');
    assert.equal(h.listens()[0].headers['X-Velaris-Secret'], 'test-secret');
    assert.equal(h.listens()[0].cache, 'no-store');
    assert.equal(h.audioAdapter.acquireCalls, 0);
    assert.equal(h.controller.getState().capturing, false);
    assert.equal(h.controller.getState().leased, false);
    await h.controller.destroy();
  });

  it('NEVER opens mic when owner is wrong or listen is false', async () => {
    let mode = 0;
    const responses = [
      { listen: true, owner: 'ios' },
      { listen: false, owner: 'reelroom' },
      { listen: true, owner: null },
      { listen: 'true', owner: 'reelroom' },
    ];
    const h = createTestHarness({
      listenResponder: () => jsonResponse(responses[mode++ % responses.length]),
    });

    h.controller.start();
    await flushMicrotasks();
    await h.clock.advance(20_000);

    assert.equal(h.audioAdapter.acquireCalls, 0);
    assert.equal(h.audioPosts().length, 0);
    await h.controller.destroy();
  });

  it('opens mic when listen:true AND owner:"reelroom" and posts strict 5-sample schema', async () => {
    const h = createTestHarness();

    h.controller.start();
    await flushMicrotasks();

    assert.equal(h.audioAdapter.acquireCalls, 1);
    assert.equal(h.controller.getState().capturing, true);
    assert.equal(h.controller.getState().leased, true);

    // Emit 4 samples -> no POST yet
    for (let i = 0; i < 4; i++) {
      await h.clock.advance(1_000);
      h.audioAdapter.currentSession.emitSample({
        rms_db: -45.12 + i,
        breath_bpm: i < 2 ? null : 14.5,
        breath_conf: i < 2 ? 0.1 : 0.78,
        unexpected_raw: [0.1, 0.2], // must be stripped!
      });
    }
    assert.equal(h.audioPosts().length, 0);
    assert.equal(h.controller.getState().bufferedSamples, 4);

    // 5th sample triggers batch POST
    await h.clock.advance(1_000);
    h.audioAdapter.currentSession.emitSample({
      rms_db: -40.0,
      breath_bpm: 15.0,
      breath_conf: 0.85,
    });
    await flushMicrotasks();

    assert.equal(h.audioPosts().length, 1);
    assert.equal(h.controller.getState().bufferedSamples, 0);

    const post = h.audioPosts()[0];
    assert.equal(post.url, 'http://192.168.1.10:8400/api/physloop/audio');
    assert.equal(post.method, 'POST');
    assert.equal(post.headers['Content-Type'], 'application/json');
    assert.equal(post.headers['X-Velaris-Secret'], 'test-secret');

    const body = post.body;
    assert.deepEqual(Object.keys(body).sort(), ['app', 'fg', 'samples', 'source']);
    assert.equal(body.source, 'iphone');
    assert.equal(body.app, 'reelroom');
    assert.equal(body.fg, 1);
    assert.equal(body.samples.length, 5);
    for (const s of body.samples) {
      assert.equal(isValidSample(s), true);
      assert.deepEqual(Object.keys(s).sort(), ['breath_bpm', 'breath_conf', 'rms_db', 't']);
    }
    assert.equal(body.samples[0].breath_bpm, null);
    assert.equal(body.samples[4].breath_bpm, 15);
    assert.equal(h.sentPayloads.length, 1);

    await h.controller.destroy();
  });

  it('stops mic immediately on lease handover to another owner and drops partial samples', async () => {
    let owner = 'reelroom';
    const h = createTestHarness({
      listenResponder: () => jsonResponse({ listen: true, owner }),
    });

    h.controller.start();
    await flushMicrotasks();
    assert.equal(h.audioAdapter.activeSessions, 1);

    // Buffer 3 samples
    for (let i = 0; i < 3; i++) {
      await h.clock.advance(1_000);
      h.audioAdapter.currentSession.emitSample({ rms_db: -50, breath_bpm: null, breath_conf: 0 });
    }
    assert.equal(h.controller.getState().bufferedSamples, 3);

    // Server hands lease to iOS app on next 5s poll
    owner = 'ios';
    await h.clock.advance(2_000);

    assert.equal(h.audioAdapter.activeSessions, 0);
    assert.equal(h.controller.getState().capturing, false);
    assert.equal(h.controller.getState().leased, false);
    assert.equal(h.controller.getState().bufferedSamples, 0);
    assert.equal(h.audioPosts().length, 0);

    // Later lease returns to reelroom -> cleanly re-acquires
    owner = 'reelroom';
    await h.clock.advance(5_000);
    assert.equal(h.audioAdapter.activeSessions, 1);
    assert.equal(h.controller.getState().capturing, true);

    await h.controller.destroy();
  });

  it('stops capture at 15s lease expiry during server outage (<= 60s) and recovers when server returns', async () => {
    let serverDown = false;
    const h = createTestHarness({
      listenResponder: () => {
        if (serverDown) {
          return Promise.reject(new Error('ECONNREFUSED'));
        }
        return jsonResponse({ listen: true, owner: 'reelroom' });
      },
    });

    h.controller.start();
    await flushMicrotasks();
    assert.equal(h.audioAdapter.activeSessions, 1);

    // Outage starts after initial lease at t=0 (lease expires at t=15s)
    serverDown = true;

    // At t=10s (2 failed polls at t=5s and t=10s): lease still valid
    await h.clock.advance(10_000);
    assert.equal(h.audioAdapter.activeSessions, 1);
    assert.equal(h.controller.getState().leased, true);

    // At t=15s: lease expires -> mic stops immediately!
    await h.clock.advance(5_000);
    assert.equal(h.audioAdapter.activeSessions, 0);
    assert.equal(h.controller.getState().capturing, false);
    assert.equal(h.controller.getState().leased, false);
    assert.equal(h.controller.getState().lastStopReason, 'lease_expired');

    // Server remains down for 30s -> stays stopped
    await h.clock.advance(30_000);
    assert.equal(h.audioAdapter.activeSessions, 0);

    // Server recovers -> next poll re-acquires cleanly
    serverDown = false;
    await h.clock.advance(5_000);
    assert.equal(h.audioAdapter.activeSessions, 1);
    assert.equal(h.controller.getState().capturing, true);

    await h.controller.destroy();
  });

  it('aborts hanging poll via pollTimeoutMs, stops at 15s lease expiry, and ignores late stale resolution', async () => {
    const hungPolls = [];
    let callIdx = 0;
    const h = createTestHarness({
      listenResponder: () => {
        callIdx++;
        if (callIdx === 1) {
          return jsonResponse({ listen: true, owner: 'reelroom' });
        }
        // Subsequent polls hang indefinitely and ignore AbortSignal
        const d = createDeferred();
        hungPolls.push(d);
        return d.promise;
      },
    });

    h.controller.start();
    await flushMicrotasks();
    assert.equal(h.audioAdapter.activeSessions, 1);

    // Advance past 15s lease expiry
    await h.clock.advance(15_000);
    assert.equal(h.audioAdapter.activeSessions, 0, 'mic must stop at 15s lease loss');
    assert.ok(hungPolls.length >= 2, 'poll timeout must allow subsequent retries instead of wedging');

    // Now an old hung poll resolves late with listen:true, owner:'reelroom' -> MUST be ignored!
    hungPolls[0].resolve(jsonResponse({ listen: true, owner: 'reelroom' }));
    await flushMicrotasks();

    assert.equal(h.audioAdapter.activeSessions, 0, 'stale hung response must never acquire mic');
    assert.equal(h.controller.getState().capturing, false);

    await h.controller.destroy();
  });

  it('guarantees no acquisition on stale server response (after stop, suspend, background, or >15s delay)', async () => {
    // Case A: slow response resolves after stop()
    const d1 = createDeferred();
    const h1 = createTestHarness({ listenResponder: () => d1.promise });
    h1.controller.start();
    await flushMicrotasks();
    await h1.controller.stop();
    d1.resolve(jsonResponse({ listen: true, owner: 'reelroom' }));
    await flushMicrotasks();
    assert.equal(h1.audioAdapter.acquireCalls, 0);

    // Case B: slow response resolves after suspend()
    const d2 = createDeferred();
    const h2 = createTestHarness({ listenResponder: () => d2.promise });
    h2.controller.start();
    await flushMicrotasks();
    await h2.controller.suspend();
    d2.resolve(jsonResponse({ listen: true, owner: 'reelroom' }));
    await flushMicrotasks();
    assert.equal(h2.audioAdapter.acquireCalls, 0);
    await h2.controller.destroy();

    // Case C: slow response resolves after 16s (>= 15s lease) even if timeout disabled
    const d3 = createDeferred();
    const h3 = createTestHarness({
      listenResponder: () => d3.promise,
      controllerOptions: { pollTimeoutMs: 30_000 },
    });
    h3.controller.start();
    await flushMicrotasks();
    await h3.clock.advance(16_000);
    d3.resolve(jsonResponse({ listen: true, owner: 'reelroom' }));
    await flushMicrotasks();
    assert.equal(h3.audioAdapter.acquireCalls, 0, 'response delayed past 15s lease is stale');
    await h3.controller.destroy();

    // Case D: cancellation mid-acquire (getUserMedia resolves AFTER stop()) -> handle immediately stopped!
    const h4 = createTestHarness();
    const acquireDeferred = createDeferred();
    let leakedStopped = false;
    h4.audioAdapter.setCustomAcquire(async () => {
      await acquireDeferred.promise;
      return {
        stop() {
          leakedStopped = true;
        },
      };
    });
    h4.controller.start();
    await flushMicrotasks();
    assert.equal(h4.controller.getState().acquiring, true);

    await h4.controller.stop();
    acquireDeferred.resolve();
    await flushMicrotasks();

    assert.equal(leakedStopped, true, 'mid-acquire handle must be stopped immediately to prevent leak');
    assert.equal(h4.controller.getState().capturing, false);
  });

  it('enforces 4-hour wall-clock cap even when temporarily suspended and never auto-restarts until explicit new night', async () => {
    const h = createTestHarness();
    const HOUR = 60 * 60 * 1000;

    h.controller.start();
    await flushMicrotasks();
    assert.equal(h.audioAdapter.activeSessions, 1);

    // Run 1 hour, then suspend for 1.5 hours
    await h.clock.advance(1 * HOUR);
    await h.controller.suspend();
    assert.equal(h.audioAdapter.activeSessions, 0);
    assert.equal(h.releases().length, 1);

    await h.clock.advance(1.5 * HOUR);
    // Resume at t=2.5h -> only 1.5h left in the 4h night!
    assert.equal(h.controller.resume(), true);
    await flushMicrotasks();
    assert.equal(h.audioAdapter.activeSessions, 1);

    // Advance 1h 29m 59s (t=3h 59m 59s): still capturing
    await h.clock.advance(1.5 * HOUR - 1_000);
    assert.equal(h.controller.getState().capped, false);
    assert.equal(h.audioAdapter.activeSessions, 1);

    // Cross exact 4h mark (t=4h 0m 0s): MUST cap immediately, stop mic, release lease!
    await h.clock.advance(1_000);
    assert.equal(h.controller.getState().capped, true);
    assert.equal(h.controller.getState().status, 'capped');
    assert.equal(h.audioAdapter.activeSessions, 0);
    assert.equal(h.releases().length, 2);
    assert.deepEqual(h.releases().at(-1).body, { app: 'reelroom' });

    const listensAtCap = h.listens().length;
    const acquiresAtCap = h.audioAdapter.acquireCalls;

    // None of these may auto-restart after cap:
    assert.equal(h.controller.resume(), false);
    assert.equal(h.controller.setActive(true), false);
    assert.equal(h.controller.start(), false);
    h.controller.setForeground(false);
    h.controller.setForeground(true);
    h.controller.setFilmMicBusy(true);
    h.controller.setFilmMicBusy(false);
    await h.clock.advance(30_000);

    assert.equal(h.listens().length, listensAtCap, 'no polling after cap');
    assert.equal(h.audioAdapter.acquireCalls, acquiresAtCap, 'no acquisition after cap');
    assert.equal(h.controller.getState().capped, true);

    // Explicit new night clears cap and starts fresh 4h session
    assert.equal(h.controller.startNewNight(), true);
    await flushMicrotasks();
    assert.equal(h.controller.getState().capped, false);
    assert.equal(h.audioAdapter.activeSessions, 1);

    // Also verify suspend across 4h boundary blocks resume()
    await h.controller.suspend();
    await h.clock.advance(4 * HOUR + 1_000);
    assert.equal(h.controller.resume(), false);
    assert.equal(h.controller.getState().capped, true);
    assert.equal(h.audioAdapter.activeSessions, 0);

    // start({ newNight: true }) also works as explicit new night alias
    assert.equal(h.controller.start({ newNight: true }), true);
    await flushMicrotasks();
    assert.equal(h.controller.getState().capped, false);
    assert.equal(h.audioAdapter.activeSessions, 1);

    await h.controller.destroy();
  });

  it('handles foreground/background/pagehide release and deduplicates release calls', async () => {
    const h = createTestHarness();
    const mockDoc = Object.assign(createMockEventTarget(), { hidden: false });
    const mockWin = createMockEventTarget();
    const detach = attachBrowserLifecycle(h.controller, { doc: mockDoc, win: mockWin });

    h.controller.start();
    await flushMicrotasks();
    assert.equal(h.audioAdapter.activeSessions, 1);

    // Background via visibilitychange -> stops mic, stops polling, sends release with keepalive
    mockDoc.hidden = true;
    mockDoc.dispatch('visibilitychange');
    await flushMicrotasks();

    assert.equal(h.audioAdapter.activeSessions, 0);
    assert.equal(h.controller.getState().status, 'background');
    assert.equal(h.releases().length, 1);
    assert.deepEqual(h.releases()[0].body, { app: 'reelroom' });
    assert.equal(h.releases()[0].keepalive, true);

    // pagehide firing immediately after visibilitychange must NOT send duplicate release
    mockWin.dispatch('pagehide');
    mockWin.dispatch('beforeunload');
    await flushMicrotasks();
    assert.equal(h.releases().length, 1);

    // No polling while backgrounded
    const listensWhileBg = h.listens().length;
    await h.clock.advance(20_000);
    assert.equal(h.listens().length, listensWhileBg);

    // Return to foreground -> resumes polling and re-acquires
    mockDoc.hidden = false;
    mockDoc.dispatch('visibilitychange');
    await flushMicrotasks();

    assert.ok(h.listens().length > listensWhileBg);
    assert.equal(h.audioAdapter.activeSessions, 1);

    // Leaving directly via pagehide sends release
    mockWin.dispatch('pagehide');
    await flushMicrotasks();
    assert.equal(h.audioAdapter.activeSessions, 0);
    assert.equal(h.releases().length, 2);
    assert.equal(h.releases()[1].keepalive, true);

    detach();
    assert.equal(mockDoc.listenerCount('visibilitychange'), 0);
    assert.equal(mockWin.listenerCount('pagehide'), 0);
    assert.equal(mockWin.listenerCount('beforeunload'), 0);

    await h.controller.destroy();
  });

  it('continues lease polling during explicit film mic busy with zero telemetry capture or posts', async () => {
    const h = createTestHarness();

    h.controller.start();
    await flushMicrotasks();
    assert.equal(h.audioAdapter.activeSessions, 1);

    // Buffer 3 samples before film mic starts
    for (let i = 0; i < 3; i++) {
      await h.clock.advance(1_000);
      h.audioAdapter.currentSession.emitSample({ rms_db: -44, breath_bpm: 14, breath_conf: 0.7 });
    }
    assert.equal(h.controller.getState().bufferedSamples, 3);

    const listensBeforeBusy = h.listens().length;
    const acquiresBeforeBusy = h.audioAdapter.acquireCalls;

    // Film mic starts recording -> physloop mic stops immediately, buffer dropped, NO release!
    h.controller.setFilmMicBusy(true);
    await flushMicrotasks();

    assert.equal(h.audioAdapter.activeSessions, 0);
    assert.equal(h.controller.getState().bufferedSamples, 0);
    assert.equal(h.controller.getState().filmMicBusy, true);
    assert.equal(h.releases().length, 0, 'must NOT release lease while film mic is recording');

    // Advance 30s (typical ReelRoom 30s film mic clip): lease polls MUST continue every 5s!
    await h.clock.advance(30_000);
    assert.ok(
      h.listens().length >= listensBeforeBusy + 5,
      `expected continuous 5s lease polling during film mic busy, got ${h.listens().length - listensBeforeBusy}`,
    );
    assert.equal(h.audioAdapter.acquireCalls, acquiresBeforeBusy, 'must NOT open mic while film mic busy');
    assert.equal(h.audioPosts().length, 0, 'must NOT post telemetry while film mic busy');
    assert.equal(h.controller.getState().leased, true, 'lease remains renewed during film mic recording');

    // Film mic finishes -> immediately resumes physloop capture using active valid lease!
    h.controller.setFilmMicBusy(false);
    await flushMicrotasks();

    assert.equal(h.audioAdapter.activeSessions, 1);
    assert.equal(h.controller.getState().capturing, true);

    // Verify 5 fresh samples post cleanly
    for (let i = 0; i < 5; i++) {
      await h.clock.advance(1_000);
      h.audioAdapter.currentSession.emitSample({ rms_db: -42, breath_bpm: 15, breath_conf: 0.8 });
    }
    await flushMicrotasks();
    assert.equal(h.audioPosts().length, 1);
    assert.equal(h.audioPosts()[0].body.samples.length, 5);

    await h.controller.destroy();
  });

  it('prevents concurrent overlapping polls and serializes audio POST requests', async () => {
    const postDeferreds = [];
    const h = createTestHarness({
      audioResponder: () => {
        const d = createDeferred();
        postDeferreds.push(d);
        return d.promise;
      },
    });

    h.controller.start();
    await flushMicrotasks();

    // Push 10 samples rapidly (2 batches of 5) while first POST is still in flight
    for (let i = 0; i < 10; i++) {
      h.audioAdapter.currentSession.emitSample({ rms_db: -40 - i, breath_bpm: 14, breath_conf: 0.6 });
    }
    await flushMicrotasks();

    assert.equal(postDeferreds.length, 1, 'second POST must wait until first POST finishes');
    assert.equal(h.maxConcurrentAudioPosts, 1);

    // Resolve first POST -> second batch immediately drains
    postDeferreds[0].resolve(jsonResponse({ listen: true, stored: 5 }));
    await flushMicrotasks();

    assert.equal(postDeferreds.length, 2);
    assert.equal(h.maxConcurrentAudioPosts, 1);

    postDeferreds[1].resolve(jsonResponse({ listen: true, stored: 5 }));
    await flushMicrotasks();

    assert.equal(h.sentPayloads.length, 2);
    assert.equal(h.maxConcurrentListens, 1);

    await h.controller.destroy();
  });

  it('supports dynamic credentials callback and stops hammering getUserMedia after permission denial', async () => {
    let who = {
      baseUrl: 'http://192.168.1.10:8400',
      headers: { 'X-Velaris-Secret': 'vel-1' },
    };
    const h = createTestHarness({
      credentials: () => who,
    });

    // Simulate NotAllowedError from getUserMedia
    h.audioAdapter.setCustomAcquire(async () => {
      const err = new Error('Permission denied');
      err.name = 'NotAllowedError';
      throw err;
    });

    h.controller.start();
    await flushMicrotasks();

    assert.equal(h.audioAdapter.acquireCalls, 1);
    assert.equal(h.controller.getState().micPermissionDenied, true);

    // Switch credentials to Vintos mid-session and advance 15s -> polls use Vintos headers, no repeated getUserMedia prompts!
    who = {
      baseUrl: 'http://192.168.1.10:8500',
      headers: { 'X-Vintos-Secret': 'vin-2' },
    };
    await h.clock.advance(15_000);

    assert.equal(h.audioAdapter.acquireCalls, 1, 'must not spam getUserMedia after NotAllowedError');
    const lastListen = h.listens().at(-1);
    assert.equal(lastListen.url, 'http://192.168.1.10:8500/api/physloop/listen?app=reelroom&fg=1');
    assert.equal(lastListen.headers['X-Vintos-Secret'], 'vin-2');

    // Explicit suspend + resume clears micPermissionDenied so user can retry after granting permission
    h.audioAdapter.setCustomAcquire(null);
    await h.controller.suspend();
    assert.equal(h.controller.resume(), true);
    await flushMicrotasks();

    assert.equal(h.controller.getState().micPermissionDenied, false);
    assert.equal(h.audioAdapter.activeSessions, 1);

    await h.controller.destroy();
  });

  it('does not re-acquire after setFilmMicBusy(false) if lease was lost during film recording', async () => {
    let owner = 'reelroom';
    const h = createTestHarness({
      listenResponder: () => jsonResponse({ listen: true, owner }),
    });

    h.controller.start();
    await flushMicrotasks();
    assert.equal(h.audioAdapter.activeSessions, 1);

    h.controller.setFilmMicBusy(true);
    await flushMicrotasks();
    assert.equal(h.audioAdapter.activeSessions, 0);

    // Server hands lease to iOS during recording
    owner = 'ios';
    await h.clock.advance(5_000);
    assert.equal(h.controller.getState().leased, false);

    // Film recording ends -> must NOT open mic because lease was lost!
    h.controller.setFilmMicBusy(false);
    await flushMicrotasks();
    assert.equal(h.audioAdapter.activeSessions, 0);

    // Next poll returns owner:'reelroom' -> acquires cleanly
    owner = 'reelroom';
    await h.clock.advance(5_000);
    assert.equal(h.audioAdapter.activeSessions, 1);

    await h.controller.destroy();
  });

  it('supports setActive(false/true), revokes lease immediately on 401/403, and handles track ended', async () => {
    let status = 200;
    const h = createTestHarness({
      listenResponder: () =>
        status === 200
          ? jsonResponse({ listen: true, owner: 'reelroom' })
          : jsonResponse({ error: 'unauthorized' }, { status }),
    });

    assert.equal(h.controller.setActive(true), true);
    await flushMicrotasks();
    assert.equal(h.audioAdapter.activeSessions, 1);

    // Unexpected OS track end -> stops capture, re-acquires on next 5s poll
    h.audioAdapter.currentSession.emitTrackEnded();
    await flushMicrotasks();
    assert.equal(h.audioAdapter.activeSessions, 0);
    await h.clock.advance(5_000);
    assert.equal(h.audioAdapter.activeSessions, 1);

    // Auth 401 -> revokes lease and stops capture immediately (without waiting 15s)
    status = 401;
    await h.clock.advance(5_000);
    assert.equal(h.audioAdapter.activeSessions, 0);
    assert.equal(h.controller.getState().leased, false);

    // Auth restored -> re-acquires
    status = 200;
    await h.clock.advance(5_000);
    assert.equal(h.audioAdapter.activeSessions, 1);

    // setActive(false) suspends & releases; setActive(true) resumes
    h.controller.setActive(false);
    await flushMicrotasks();
    assert.equal(h.audioAdapter.activeSessions, 0);
    assert.equal(h.releases().length, 1);

    assert.equal(h.controller.setActive(true), true);
    await flushMicrotasks();
    assert.equal(h.audioAdapter.activeSessions, 1);

    await h.controller.destroy();
  });
});


it('audio POST listen false stops immediately before the next poll',async()=>{
 const h=createTestHarness({audioResponder:()=>jsonResponse({listen:false,stored:0})});
 h.controller.start();await flushMicrotasks();
 for(let i=0;i<5;i++)h.audioAdapter.currentSession.emitSample({rms_db:-40,breath_bpm:null,breath_conf:0});
 await flushMicrotasks();assert.equal(h.controller.getState().leased,false);assert.equal(h.audioAdapter.currentSession,null);await h.controller.destroy();
});

describe('PhysloopController — R2 review clock, sleep, and opt-in guarantees', () => {
  it('createDefaultClock uses Date.now for sample timestamps and timely 4h cap after 20m paused performance clock', async () => {
    const HOUR = 60 * 60 * 1000;
    const MIN = 60 * 1000;
    const T0 = 1_760_000_000_000;

    let wallMs = T0;
    let perfMs = 10_000;
    let nextTimerId = 1;
    const timers = new Map();

    const origDateNow = Date.now;
    const origPerfNow = globalThis.performance.now;
    const origSetTimeout = globalThis.setTimeout;
    const origClearTimeout = globalThis.clearTimeout;

    const advanceActive = async (ms) => {
      const targetPerf = perfMs + ms;
      while (true) {
        let next = null;
        for (const entry of timers.values()) {
          if (entry.runAtPerf <= targetPerf) {
            if (
              !next ||
              entry.runAtPerf < next.runAtPerf ||
              (entry.runAtPerf === next.runAtPerf && entry.id < next.id)
            ) {
              next = entry;
            }
          }
        }
        if (!next) {
          break;
        }
        timers.delete(next.id);
        const delta = next.runAtPerf - perfMs;
        perfMs = next.runAtPerf;
        wallMs += delta;
        next.fn();
        await flushMicrotasks();
      }
      const remaining = targetPerf - perfMs;
      perfMs = targetPerf;
      wallMs += remaining;
      await flushMicrotasks();
    };

    Date.now = () => wallMs;
    globalThis.performance.now = () => perfMs;
    globalThis.setTimeout = (fn, delayMs) => {
      const id = nextTimerId++;
      timers.set(id, { id, fn, runAtPerf: perfMs + Math.max(0, Number(delayMs) || 0) });
      return id;
    };
    globalThis.clearTimeout = (id) => {
      timers.delete(id);
    };

    try {
      const defaultClock = createDefaultClock();
      assert.equal(defaultClock.now(), T0);
      assert.equal(defaultClock.monotonicNow(), 10_000);

      const audioAdapter = createMockAudioAdapter();
      const sentPayloads = [];
      const releases = [];
      const mockFetch = async (url, opts = {}) => {
        if (url.includes('/api/physloop/listen')) {
          return jsonResponse({ listen: true, owner: 'reelroom' });
        }
        if (url.includes('/api/physloop/audio')) {
          return jsonResponse({ listen: true, stored: 5 });
        }
        if (url.includes('/api/physloop/release')) {
          releases.push(JSON.parse(opts.body));
          return jsonResponse({ ok: true });
        }
        throw new Error(`Unexpected URL: ${url}`);
      };

      // Omit clock option so PhysloopController uses the real createDefaultClock()
      const controller = createPhysloopController({
        getCredentials: () => ({
          baseUrl: 'http://192.168.1.10:8500',
          headers: { 'X-Vintos-Secret': 'sec' },
        }),
        fetch: mockFetch,
        audioAdapter,
        onTelemetrySent: (p) => sentPayloads.push(p),
      });

      controller.start();
      await flushMicrotasks();
      assert.equal(audioAdapter.activeSessions, 1);

      // Run actively for 1 hour (wall = T0 + 1h, perf = 10_000 + 1h)
      await advanceActive(1 * HOUR);
      assert.equal(wallMs, T0 + 1 * HOUR);
      assert.equal(perfMs, 10_000 + 1 * HOUR);
      assert.equal(audioAdapter.activeSessions, 1);

      // Simulate 20-minute iPhone sleep: Date.now advances 20m while performance.now & timers stay paused!
      wallMs += 20 * MIN;
      assert.equal(defaultClock.now(), T0 + 80 * MIN);
      assert.equal(defaultClock.monotonicNow(), 10_000 + 60 * MIN);
      // Old 15s lease is immediately stale across the 20m sleep
      assert.equal(controller.getState().leased, false);

      // Wake up: next 5s poll renews lease and re-syncs the 4h wall-clock cap timer
      await advanceActive(5_000);
      assert.equal(audioAdapter.activeSessions, 1);
      assert.equal(controller.getState().leased, true);

      // Emit 5 samples right after 20m sleep -> sample dates MUST match true Date.now (not 20m behind!)
      const expectedTimestamps = [];
      for (let i = 0; i < 5; i++) {
        await advanceActive(1_000);
        expectedTimestamps.push(wallMs / 1000);
        audioAdapter.currentSession.emitSample({
          rms_db: -42.5,
          breath_bpm: 14.5,
          breath_conf: 0.8,
        });
      }
      await flushMicrotasks();
      assert.equal(sentPayloads.length, 1);
      assert.deepEqual(
        sentPayloads[0].samples.map((s) => s.t),
        expectedTimestamps,
        'sample timestamps must use wall-clock Date.now even after 20m paused performance clock',
      );

      // Advance to T0 + 3h 59m 59s wall time (only 3h 39m 59s of performance clock!)
      const untilJustBeforeCap = T0 + 4 * HOUR - 1_000 - wallMs;
      assert.ok(untilJustBeforeCap > 0);
      await advanceActive(untilJustBeforeCap);
      assert.equal(wallMs, T0 + 4 * HOUR - 1_000);
      assert.equal(perfMs, 10_000 + 3 * HOUR + 39 * MIN + 59_000);
      assert.equal(controller.getState().capped, false);
      assert.equal(audioAdapter.activeSessions, 1);

      // Cross exact 4h wall-clock boundary (still 20m before 4h of performance clock!) -> MUST cap on time!
      await advanceActive(1_000);
      assert.equal(wallMs, T0 + 4 * HOUR);
      assert.equal(perfMs, 10_000 + 3 * HOUR + 40 * MIN);
      assert.equal(controller.getState().capped, true, '4h cap must fire on wall-clock schedule');
      assert.equal(controller.getState().status, 'capped');
      assert.equal(audioAdapter.activeSessions, 0);
      assert.equal(releases.length, 1);

      await controller.destroy();
    } finally {
      Date.now = origDateNow;
      globalThis.performance.now = origPerfNow;
      globalThis.setTimeout = origSetTimeout;
      globalThis.clearTimeout = origClearTimeout;
    }
  });

  it('preserves monotonic clock for short waits (poll spacing and 15s lease expiry) when wall clock steps backwards', async () => {
    let wallOffsetMs = 0;
    const baseClock = new FakeClock(1_760_000_000_000);
    const dualClock = {
      now: () => baseClock.now() + wallOffsetMs,
      monotonicNow: () => baseClock.now() - 1_760_000_000_000,
      setTimeout: (fn, ms) => baseClock.setTimeout(fn, ms),
      clearTimeout: (id) => baseClock.clearTimeout(id),
    };

    let serverDown = false;
    const h = createTestHarness({
      listenResponder: () =>
        serverDown
          ? Promise.reject(new Error('offline'))
          : jsonResponse({ listen: true, owner: 'reelroom' }),
      controllerOptions: { clock: dualClock },
    });

    h.controller.start();
    await flushMicrotasks();
    assert.equal(h.listens().length, 1);
    assert.equal(h.audioAdapter.activeSessions, 1);

    // Step wall clock backwards by 60 seconds (e.g. NTP correction) while monotonic keeps ticking
    wallOffsetMs = -60_000;
    serverDown = true;

    // Next poll must still fire at 5s monotonic (not 65s!)
    await baseClock.advance(5_000);
    assert.equal(h.listens().length, 2, '5s poll spacing must use monotonic clock');
    assert.equal(h.audioAdapter.activeSessions, 1);

    // At 15s monotonic from initial lease, lease MUST still expire despite -60s wall-clock step!
    await baseClock.advance(10_000);
    assert.equal(h.audioAdapter.activeSessions, 0, '15s lease expiry must use monotonic clock');
    assert.equal(h.controller.getState().leased, false);
    assert.equal(h.controller.getState().lastStopReason, 'lease_expired');

    await h.controller.destroy();
  });

  it('blocks all automatic start/resume/foreground/film-mic paths while disabled (enabled:false) and stops/releases on disable', async () => {
    const h = createTestHarness({
      controllerOptions: { enabled: false },
    });

    assert.equal(h.controller.getState().enabled, false);
    assert.equal(h.controller.getState().status, 'disabled');

    // None of these may poll /api/physloop/listen or claim ownership while disabled
    assert.equal(h.controller.start(), false);
    assert.equal(h.controller.startNewNight(), false);
    assert.equal(h.controller.resume(), false);
    assert.equal(h.controller.setActive(true), false);
    h.controller.setForeground(false);
    h.controller.setForeground(true);
    h.controller.setFilmMicBusy(true);
    h.controller.setFilmMicBusy(false);
    await h.clock.advance(20_000);

    assert.equal(h.listens().length, 0, 'disabled controller must never poll listen or claim ownership');
    assert.equal(h.audioAdapter.acquireCalls, 0);
    assert.equal(h.releases().length, 0);

    // Explicit opt-in enables and starts cleanly
    await h.controller.setEnabled(true);
    assert.equal(h.controller.start(), true);
    await flushMicrotasks();
    assert.equal(h.listens().length, 1);
    assert.equal(h.audioAdapter.activeSessions, 1);

    // Buffer partial samples, then disable -> stops immediately, drops partial samples, sends release
    for (let i = 0; i < 3; i++) {
      h.audioAdapter.currentSession.emitSample({ rms_db: -45, breath_bpm: null, breath_conf: 0 });
    }
    assert.equal(h.controller.getState().bufferedSamples, 3);

    await h.controller.setEnabled(false, { keepalive: true });
    await flushMicrotasks();

    assert.equal(h.controller.getState().enabled, false);
    assert.equal(h.controller.getState().status, 'disabled');
    assert.equal(h.audioAdapter.activeSessions, 0);
    assert.equal(h.controller.getState().bufferedSamples, 0);
    assert.equal(h.releases().length, 1);
    assert.equal(h.releases()[0].keepalive, true);

    // Foreground/resume/start after disabling still cannot poll
    const listensAfterDisable = h.listens().length;
    h.controller.setForeground(false);
    h.controller.setForeground(true);
    assert.equal(h.controller.resume(), false);
    assert.equal(h.controller.start(), false);
    await h.clock.advance(15_000);
    assert.equal(h.listens().length, listensAfterDisable);

    await h.controller.destroy();
  });
});
