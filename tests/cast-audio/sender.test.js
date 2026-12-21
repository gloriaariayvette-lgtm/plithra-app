import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  CAST_AUDIO_PATH,
  CHUNK_BYTES,
  DISPLAY_MEDIA_CONSTRAINTS,
  NO_AUDIO_TRACK_GUIDANCE,
  PROCESSOR_NAME,
  TARGET_SAMPLE_RATE,
  createCastAudioSender,
  createEpochSeqGenerator,
  extractProvidedAudioTrack,
} from '../../src/js/cast-audio/index.js';

function createDeferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function createMockTrack(kind = 'audio', { readyState = 'live' } = {}) {
  const listeners = new Map();
  return {
    kind,
    readyState,
    stopped: false,
    stop() {
      this.stopped = true;
      this.readyState = 'ended';
    },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      listeners.get(type)?.delete(fn);
    },
    listenerCount(type) {
      return listeners.get(type)?.size ?? 0;
    },
    triggerEnded() {
      this.readyState = 'ended';
      for (const fn of [...(listeners.get('ended') || [])]) {
        fn();
      }
    },
  };
}

function createMockWebAudio({
  sampleRate = 48000,
  addModuleDeferred = null,
  resumeDeferred = null,
  failAddModule = null,
} = {}) {
  const events = [];
  const contexts = [];
  const worklets = [];
  const gains = [];
  const streamsPassedToSource = [];

  class MockMediaStream {
    constructor(tracks = []) {
      this._tracks = [...tracks];
    }
    getTracks() {
      return [...this._tracks];
    }
    getAudioTracks() {
      return this._tracks.filter((t) => t.kind === 'audio');
    }
    getVideoTracks() {
      return this._tracks.filter((t) => t.kind === 'video');
    }
  }

  class MockAudioContext {
    constructor() {
      this.sampleRate = sampleRate;
      this.state = 'suspended';
      this.destination = { kind: 'destination' };
      this.audioWorklet = {
        addModule: async (url) => {
          events.push(`addModule:${url}`);
          if (addModuleDeferred) {
            await addModuleDeferred.promise;
          }
          if (failAddModule) {
            throw failAddModule;
          }
        },
      };
      contexts.push(this);
    }

    async resume() {
      events.push('ctx.resume');
      if (resumeDeferred) {
        await resumeDeferred.promise;
      }
      this.state = 'running';
    }

    createMediaStreamSource(stream) {
      streamsPassedToSource.push(stream);
      return {
        kind: 'source',
        disconnected: false,
        connect(dest) {
          events.push(`connect:source->${dest.kind}`);
        },
        disconnect() {
          this.disconnected = true;
          events.push('disconnect:source');
        },
      };
    }

    createGain() {
      const node = {
        kind: 'gain',
        gain: { value: 1 },
        disconnected: false,
        connect(dest) {
          events.push(`connect:gain->${dest.kind}`);
        },
        disconnect() {
          this.disconnected = true;
          events.push('disconnect:gain');
        },
      };
      gains.push(node);
      return node;
    }

    async close() {
      this.state = 'closed';
      events.push('ctx.close');
    }
  }

  class MockAudioWorkletNode {
    constructor(ctx, name, opts) {
      this.kind = 'worklet';
      this.ctx = ctx;
      this.name = name;
      this.opts = opts;
      this.disconnected = false;
      this.postedMessages = [];
      this.onprocessorerror = null;
      this.port = {
        onmessage: null,
        postMessage: (msg) => {
          this.postedMessages.push(msg);
          events.push(`port.postMessage:${msg.type}`);
        },
      };
      worklets.push(this);
    }

    connect(dest) {
      events.push(`connect:worklet->${dest.kind}`);
    }

    disconnect() {
      this.disconnected = true;
      events.push('disconnect:worklet');
    }

    emitChunk(byteLength = CHUNK_BYTES, fillByte = 0x2a) {
      const buf = new ArrayBuffer(byteLength);
      new Uint8Array(buf).fill(fillByte);
      this.port.onmessage?.({
        data: {
          type: 'chunk',
          pcm: buf,
          sampleRate: TARGET_SAMPLE_RATE,
          samples: byteLength / 2,
          bytes: byteLength,
        },
      });
    }
  }

  return {
    events,
    contexts,
    worklets,
    gains,
    streamsPassedToSource,
    AudioContext: MockAudioContext,
    AudioWorkletNode: MockAudioWorkletNode,
    MediaStream: MockMediaStream,
  };
}

function flush() {
  return new Promise((r) => setTimeout(r, 10));
}

describe('createCastAudioSender — constraints, silent graph, headers, X-Seq, bookmark sender & lifecycle', () => {
  it('defines exact getDisplayMedia constraints with no suppressLocalAudioPlayback and exact no-audio guidance', () => {
    assert.deepEqual(DISPLAY_MEDIA_CONSTRAINTS, {
      video: { frameRate: 2 },
      audio: {
        echoCancellation: false,
        noiseSuppression: false,
        autoGainControl: false,
      },
    });
    assert.equal('suppressLocalAudioPlayback' in DISPLAY_MEDIA_CONSTRAINTS, false);
    assert.equal('suppressLocalAudioPlayback' in DISPLAY_MEDIA_CONSTRAINTS.audio, false);
    assert.equal(
      NO_AUDIO_TRACK_GUIDANCE,
      "No sound shared: tick 'Also share tab audio' to let him hear the film."
    );
    assert.equal(CAST_AUDIO_PATH, '/api/game/reelroom/cast/audio');
  });

  it('handles missing or ended audio track cleanly without opening AudioContext or touching microphone', async () => {
    const audioEnv = createMockWebAudio();
    const fetchCalls = [];
    const sender = createCastAudioSender({
      baseUrl: 'http://127.0.0.1:8500',
      headers: { 'X-Vintos-Secret': 'sec-1' },
      fetch: async (url, init) => {
        fetchCalls.push({ url, init });
        return { ok: true, status: 200 };
      },
      AudioContext: audioEnv.AudioContext,
      AudioWorkletNode: audioEnv.AudioWorkletNode,
      MediaStream: audioEnv.MediaStream,
    });

    // Video-only display stream
    const videoOnlyStream = {
      getVideoTracks: () => [createMockTrack('video')],
      getAudioTracks: () => [],
      getTracks: () => [createMockTrack('video')],
    };
    const r1 = await sender.start(videoOnlyStream);
    assert.deepEqual(r1, {
      started: false,
      reason: 'no_audio_track',
      guidance: "No sound shared: tick 'Also share tab audio' to let him hear the film.",
    });

    // Video track directly rejected
    const r2 = await sender.start(createMockTrack('video'));
    assert.equal(r2.started, false);
    assert.equal(r2.reason, 'no_audio_track');

    // Already ended audio track
    const r3 = await sender.start(createMockTrack('audio', { readyState: 'ended' }));
    assert.equal(r3.started, false);
    assert.equal(r3.reason, 'no_audio_track');

    assert.equal(extractProvidedAudioTrack(null), null);
    assert.equal(audioEnv.contexts.length, 0, 'AudioContext must not be opened when no audio track exists');
    assert.equal(fetchCalls.length, 0);
  });

  it('wires silent graph with ONLY provided audio track, posts 160000-byte raw PCM with route/headers/epoch X-Seq', async () => {
    const audioEnv = createMockWebAudio({ sampleRate: 44100 });
    const fetchCalls = [];
    let nowMs = 1_797_868_908_000;

    const sender = createCastAudioSender({
      getCredentials: () => ({
        baseUrl: 'http://127.0.0.1:8500/',
        headers: { 'X-Vintos-Secret': 'vintos-key-42' },
      }),
      fetch: async (url, init) => {
        fetchCalls.push({ url, init });
        return { ok: true, status: 200 };
      },
      now: () => nowMs,
      workletUrl: '/js/cast-audio/cast-audio-worklet.js',
      AudioContext: audioEnv.AudioContext,
      AudioWorkletNode: audioEnv.AudioWorkletNode,
      MediaStream: audioEnv.MediaStream,
    });

    const videoTrack = createMockTrack('video');
    const audioTrack = createMockTrack('audio');
    const displayStream = {
      getTracks: () => [videoTrack, audioTrack],
      getVideoTracks: () => [videoTrack],
      getAudioTracks: () => [audioTrack],
    };

    const res = await sender.start(displayStream);
    assert.equal(res.started, true);
    assert.equal(res.inputSampleRate, 44100);
    assert.equal(res.targetSampleRate, 16000);
    assert.equal(res.chunkBytes, 160000);

    // MediaStreamSource receives ONLY the audio track (never video track)
    assert.equal(audioEnv.streamsPassedToSource.length, 1);
    const sourceTracks = audioEnv.streamsPassedToSource[0].getTracks();
    assert.equal(sourceTracks.length, 1);
    assert.equal(sourceTracks[0], audioTrack);

    // Silent graph: source -> worklet -> zero-gain (0) -> destination
    assert.equal(audioEnv.gains[0].gain.value, 0);
    assert.ok(audioEnv.events.includes('connect:source->worklet'));
    assert.ok(audioEnv.events.includes('connect:worklet->gain'));
    assert.ok(audioEnv.events.includes('connect:gain->destination'));
    assert.equal(audioEnv.worklets[0].name, PROCESSOR_NAME);
    assert.equal(audioEnv.worklets[0].opts.processorOptions.sampleRate, 44100);

    // Emit two chunks within the same ms -> X-Seq must still strictly increase
    audioEnv.worklets[0].emitChunk(160000, 0x11);
    audioEnv.worklets[0].emitChunk(160000, 0x22);
    // Malformed non-160000-byte chunk is ignored
    audioEnv.worklets[0].emitChunk(1234, 0x33);
    await flush();

    assert.equal(fetchCalls.length, 2);
    assert.equal(fetchCalls[0].url, 'http://127.0.0.1:8500/api/game/reelroom/cast/audio');
    assert.equal(fetchCalls[0].init.method, 'POST');
    assert.equal(fetchCalls[0].init.headers['X-Vintos-Secret'], 'vintos-key-42');
    assert.equal(fetchCalls[0].init.headers['Content-Type'], 'application/octet-stream');
    assert.equal(fetchCalls[0].init.headers['X-Rate'], '16000');
    assert.equal(fetchCalls[0].init.body.byteLength, 160000);

    const seq1 = Number(fetchCalls[0].init.headers['X-Seq']);
    const seq2 = Number(fetchCalls[1].init.headers['X-Seq']);
    assert.equal(Number.isSafeInteger(seq1), true);
    assert.equal(Number.isSafeInteger(seq2), true);
    assert.equal(seq1, 1_797_868_908_000);
    assert.equal(seq2, 1_797_868_908_001);

    // Stop and restart a second cast (even with same clock or slightly later) -> X-Seq never resets!
    await sender.stop();
    nowMs += 2000;
    await sender.start(createMockTrack('audio'));
    audioEnv.worklets[1].emitChunk(160000, 0x44);
    await flush();

    assert.equal(fetchCalls.length, 3);
    const seq3 = Number(fetchCalls[2].init.headers['X-Seq']);
    assert.equal(Number.isSafeInteger(seq3), true);
    assert.ok(seq3 > seq2, `X-Seq must increase across casts (${seq3} > ${seq2})`);

    // Even a brand-new sender instance (simulating page reload / bookmark sender) keeps increasing epoch X-Seq
    nowMs += 5000;
    const nextGen = createEpochSeqGenerator({ now: () => nowMs });
    const seqReload = nextGen();
    assert.ok(seqReload > seq3 && Number.isSafeInteger(seqReload));

    await sender.stop();
  });

  it('supports loopback laptop bookmark sender with injected endpoint, fetch, and headers', async () => {
    const audioEnv = createMockWebAudio({ sampleRate: 48000 });
    const bookmarkFetches = [];
    const loopbackTrack = createMockTrack('audio');

    const bookmarkSender = createCastAudioSender({
      endpoint: 'http://127.0.0.1:8500/api/game/reelroom/cast/audio',
      headers: () => ({
        'X-Vintos-Secret': 'laptop-bookmark-secret',
        'X-Custom-Source': 'laptop-loopback',
        'content-type': 'application/json', // must be overridden to octet-stream
        'x-rate': '8000', // must be overridden to 16000
      }),
      fetch: async (url, init) => {
        bookmarkFetches.push({ url, init });
        return { ok: true, status: 204 };
      },
      now: () => 1_797_869_000_000,
      AudioContext: audioEnv.AudioContext,
      AudioWorkletNode: audioEnv.AudioWorkletNode,
      MediaStream: audioEnv.MediaStream,
    });

    const startRes = await bookmarkSender.start(loopbackTrack);
    assert.equal(startRes.started, true);
    audioEnv.worklets[0].emitChunk(160000, 0x7f);
    await flush();

    assert.equal(bookmarkFetches.length, 1);
    assert.equal(bookmarkFetches[0].url, 'http://127.0.0.1:8500/api/game/reelroom/cast/audio');
    assert.equal(bookmarkFetches[0].init.headers['X-Vintos-Secret'], 'laptop-bookmark-secret');
    assert.equal(bookmarkFetches[0].init.headers['X-Custom-Source'], 'laptop-loopback');
    assert.equal(bookmarkFetches[0].init.headers['Content-Type'], 'application/octet-stream');
    assert.equal(bookmarkFetches[0].init.headers['X-Rate'], '16000');
    assert.equal(bookmarkFetches[0].init.headers['X-Seq'], '1797869000000');
    assert.equal(bookmarkFetches[0].init.body.byteLength, 160000);

    await bookmarkSender.stop();
    assert.equal(audioEnv.contexts[0].state, 'closed');
  });

  it('prevents late uploads from previous generation on stop, restart, mid-start abort, and audio track ended', async () => {
    const firstFetchDeferred = createDeferred();
    const fetchCalls = [];
    const sentEvents = [];
    const audioEnv = createMockWebAudio({ sampleRate: 48000 });

    const sender = createCastAudioSender({
      endpoint: 'http://127.0.0.1:8500/api/game/reelroom/cast/audio',
      headers: { 'X-Vintos-Secret': 'sec' },
      fetch: async (url, init) => {
        const idx = fetchCalls.length;
        fetchCalls.push({ url, init, aborted: false });
        init.signal?.addEventListener('abort', () => {
          fetchCalls[idx].aborted = true;
        });
        if (idx === 0) {
          await firstFetchDeferred.promise;
        }
        return { ok: true, status: 200 };
      },
      onChunkSent: (info) => sentEvents.push(info),
      AudioContext: audioEnv.AudioContext,
      AudioWorkletNode: audioEnv.AudioWorkletNode,
      MediaStream: audioEnv.MediaStream,
    });

    const track1 = createMockTrack('audio');
    await sender.start(track1);
    const worklet1 = audioEnv.worklets[0];
    const savedOnMessage1 = worklet1.port.onmessage;

    // Queue 2 chunks in generation 1: chunk 0 is in-flight, chunk 1 is queued
    worklet1.emitChunk(160000, 0x01);
    worklet1.emitChunk(160000, 0x02);
    await flush();
    assert.equal(fetchCalls.length, 1);

    // Stop generation 1 immediately -> in-flight aborted, queued dropped, context closed
    await sender.stop();
    assert.equal(fetchCalls[0].aborted, true, 'in-flight fetch must be aborted on stop');
    assert.equal(audioEnv.contexts[0].state, 'closed');
    assert.equal(track1.listenerCount('ended'), 0, 'ended listener removed on stop');

    // Resolve the stale generation-1 fetch late & invoke saved generation-1 port message late
    firstFetchDeferred.resolve();
    savedOnMessage1({
      data: { type: 'chunk', pcm: new ArrayBuffer(160000), sampleRate: 16000, samples: 80000, bytes: 160000 },
    });
    await flush();

    // Neither queued chunk 1 nor late generation-1 message ever uploads; stale fetch callback ignored
    assert.equal(fetchCalls.length, 1, 'no late uploads from previous generation');
    assert.equal(sentEvents.length, 0, 'stale fetch completion must not fire onChunkSent');

    // Track ended automatically stops sender and cleans up
    let trackEndedNotified = 0;
    const sender2 = createCastAudioSender({
      endpoint: 'http://127.0.0.1:8500/api/game/reelroom/cast/audio',
      headers: { 'X-Vintos-Secret': 'sec' },
      fetch: async (url, init) => {
        fetchCalls.push({ url, init });
        return { ok: true, status: 200 };
      },
      onTrackEnded: () => trackEndedNotified++,
      AudioContext: audioEnv.AudioContext,
      AudioWorkletNode: audioEnv.AudioWorkletNode,
      MediaStream: audioEnv.MediaStream,
    });

    const track2 = createMockTrack('audio');
    await sender2.start(track2);
    const worklet2 = audioEnv.worklets[1];
    track2.triggerEnded();
    await flush();

    assert.equal(trackEndedNotified, 1);
    assert.equal(sender2.getState().active, false);
    assert.equal(audioEnv.contexts[1].state, 'closed');
    worklet2.emitChunk(160000, 0x05);
    await flush();
    assert.equal(fetchCalls.length, 1, 'no uploads after audio track ended');

    // Mid-start cancellation while addModule is pending closes AudioContext cleanly
    const addModuleDeferred = createDeferred();
    const audioEnv3 = createMockWebAudio({ addModuleDeferred });
    const sender3 = createCastAudioSender({
      endpoint: 'http://127.0.0.1:8500/api/game/reelroom/cast/audio',
      fetch: async () => ({ ok: true, status: 200 }),
      AudioContext: audioEnv3.AudioContext,
      AudioWorkletNode: audioEnv3.AudioWorkletNode,
      MediaStream: audioEnv3.MediaStream,
    });
    const track3 = createMockTrack('audio');
    const startPromise = sender3.start(track3);
    await flush();
    await sender3.stop();
    addModuleDeferred.resolve();
    const startOutcome = await startPromise;
    assert.deepEqual(startOutcome, { started: false, reason: 'aborted' });
    assert.equal(audioEnv3.contexts[0].state, 'closed');
    assert.equal(track3.listenerCount('ended'), 0);
  });

  it('skips uploads when paused and continues cleanly after transient upload errors', async () => {
    const audioEnv = createMockWebAudio({ sampleRate: 48000 });
    const fetchCalls = [];
    const errors = [];
    let externalPaused = false;
    let failNext = true;

    const sender = createCastAudioSender({
      endpoint: 'http://127.0.0.1:8500/api/game/reelroom/cast/audio',
      headers: { 'X-Vintos-Secret': 'sec' },
      isPaused: () => externalPaused,
      onError: (err, info) => errors.push({ err, info }),
      fetch: async (url, init) => {
        fetchCalls.push({ url, init });
        if (failNext) {
          failNext = false;
          return { ok: false, status: 503 };
        }
        return { ok: true, status: 200 };
      },
      AudioContext: audioEnv.AudioContext,
      AudioWorkletNode: audioEnv.AudioWorkletNode,
      MediaStream: audioEnv.MediaStream,
    });

    await sender.start(createMockTrack('audio'));
    const worklet = audioEnv.worklets[0];

    // Paused via callback -> skipped
    externalPaused = true;
    worklet.emitChunk(160000);
    await flush();
    assert.equal(fetchCalls.length, 0);

    // Paused via setPaused -> notifies worklet and skips
    externalPaused = false;
    sender.setPaused(true);
    assert.ok(worklet.postedMessages.some((m) => m.type === 'pause' && m.paused === true));
    worklet.emitChunk(160000);
    await flush();
    assert.equal(fetchCalls.length, 0);

    // Unpause -> first upload returns 503 (reported via onError), second succeeds
    sender.setPaused(false);
    assert.ok(worklet.postedMessages.some((m) => m.type === 'pause' && m.paused === false));
    worklet.emitChunk(160000);
    await flush();
    assert.equal(fetchCalls.length, 1);
    assert.equal(errors.length, 1);
    assert.equal(errors[0].info.stage, 'upload');
    assert.equal(errors[0].info.status, 503);

    worklet.emitChunk(160000);
    await flush();
    assert.equal(fetchCalls.length, 2);
    assert.equal(sender.getState().chunksSent, 1);

    await sender.stop();
  });
});
