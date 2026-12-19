import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  DEFAULT_AUDIO_CONSTRAINTS,
  createBrowserAudioAdapter,
} from '../../src/js/physloop/physloop-audio-adapter.js';
import { createDeferred } from './helpers.js';

function createMockWebAudioEnv({ gumDeferred = null, addModuleDeferred = null, resumeDeferred = null } = {}) {
  const events = [];
  let audioSessionTouched = false;

  const track = {
    stopped: false,
    listeners: new Map(),
    stop() {
      this.stopped = true;
      events.push('track.stop');
    },
    addEventListener(type, fn) {
      this.listeners.set(type, fn);
    },
    removeEventListener(type) {
      this.listeners.delete(type);
    },
    triggerEnded() {
      this.listeners.get('ended')?.();
    },
  };

  const stream = {
    getTracks() {
      return [track];
    },
  };

  let createdGainNode = null;
  let createdWorkletNode = null;
  let createdContext = null;
  let lastGumConstraints = null;

  class MockAudioContext {
    constructor() {
      this.sampleRate = 48000;
      this.state = 'suspended';
      this.destination = { kind: 'destination' };
      this.connections = [];
      this.audioWorklet = {
        addModule: async (url) => {
          events.push(`addModule:${url}`);
          if (addModuleDeferred) {
            await addModuleDeferred.promise;
          }
        },
      };
      createdContext = this;
    }

    async resume() {
      events.push('ctx.resume');
      if (resumeDeferred) {
        await resumeDeferred.promise;
      }
      this.state = 'running';
    }

    createMediaStreamSource(s) {
      assert.equal(s, stream);
      return {
        kind: 'source',
        connectedTo: null,
        disconnected: false,
        connect(dest) {
          this.connectedTo = dest;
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
        connectedTo: null,
        disconnected: false,
        connect(dest) {
          this.connectedTo = dest;
          events.push(`connect:gain->${dest.kind}`);
        },
        disconnect() {
          this.disconnected = true;
          events.push('disconnect:gain');
        },
      };
      createdGainNode = node;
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
      this.connectedTo = null;
      this.disconnected = false;
      this.postedMessages = [];
      this.port = {
        onmessage: null,
        postMessage: (msg) => {
          this.postedMessages.push(msg);
          events.push(`port.postMessage:${msg.type}`);
        },
      };
      createdWorkletNode = this;
    }

    connect(dest) {
      this.connectedTo = dest;
      events.push(`connect:worklet->${dest.kind}`);
    }

    disconnect() {
      this.disconnected = true;
      events.push('disconnect:worklet');
    }
  }

  const getUserMedia = async (constraints) => {
    lastGumConstraints = constraints;
    events.push('getUserMedia');
    if (gumDeferred) {
      await gumDeferred.promise;
    }
    return stream;
  };

  return {
    events,
    track,
    stream,
    getUserMedia,
    AudioContext: MockAudioContext,
    AudioWorkletNode: MockAudioWorkletNode,
    get createdGainNode() {
      return createdGainNode;
    },
    get createdWorkletNode() {
      return createdWorkletNode;
    },
    get createdContext() {
      return createdContext;
    },
    get lastGumConstraints() {
      return lastGumConstraints;
    },
    get audioSessionTouched() {
      return audioSessionTouched;
    },
  };
}

describe('createBrowserAudioAdapter', () => {
  it('wires source -> worklet -> zero-gain -> destination, forwards only numeric fields, and tears down cleanly', async () => {
    const env = createMockWebAudioEnv();
    const adapter = createBrowserAudioAdapter({
      workletUrl: '/static/physloop-worklet.js',
      getUserMedia: env.getUserMedia,
      AudioContext: env.AudioContext,
      AudioWorkletNode: env.AudioWorkletNode,
    });

    const received = [];
    let trackEndedCount = 0;

    const handle = await adapter.acquire({
      onSample: (s) => received.push(s),
      onTrackEnded: () => trackEndedCount++,
    });

    assert.deepEqual(env.lastGumConstraints, {
      audio: {
        echoCancellation: false,
        noiseSuppression: false,
        autoGainControl: false,
      },
    });
    assert.equal(env.createdGainNode.gain.value, 0, 'output gain must be strictly 0');
    assert.ok(env.events.includes('connect:source->worklet'));
    assert.ok(env.events.includes('connect:worklet->gain'));
    assert.ok(env.events.includes('connect:gain->destination'));
    assert.equal(env.createdWorkletNode.name, 'physloop-feature-processor');
    assert.equal(env.createdWorkletNode.opts.processorOptions.sampleRate, 48000);

    // Worklet posts a feature sample + extra unwanted field -> adapter strips extras
    env.createdWorkletNode.port.onmessage({
      data: {
        type: 'sample',
        rms_db: -48.12,
        breath_bpm: 15.5,
        breath_conf: 0.64,
        raw_audio: [1, 2, 3],
      },
    });
    // Non-sample message ignored
    env.createdWorkletNode.port.onmessage({ data: { type: 'debug', pcm: [0.1] } });

    assert.equal(received.length, 1);
    assert.deepEqual(received[0], { rms_db: -48.12, breath_bpm: 15.5, breath_conf: 0.64 });

    // Track ended notification
    env.track.triggerEnded();
    assert.equal(trackEndedCount, 1);

    // Stop tears down promptly and is idempotent
    await handle.stop();
    await handle.stop();

    assert.equal(env.track.stopped, true);
    assert.equal(env.createdContext.state, 'closed');
    assert.ok(env.createdWorkletNode.postedMessages.some((m) => m.type === 'stop'));
    assert.equal(env.createdWorkletNode.port.onmessage, null);
    assert.equal(env.events.filter((e) => e === 'track.stop').length, 1);
    assert.equal(env.events.filter((e) => e === 'ctx.close').length, 1);
  });

  it('cleans up stream tracks and closes AudioContext when aborted mid-acquisition', async () => {
    const gumDeferred = createDeferred();
    const env = createMockWebAudioEnv({ gumDeferred });
    const adapter = createBrowserAudioAdapter({
      workletUrl: '/static/physloop-worklet.js',
      getUserMedia: env.getUserMedia,
      AudioContext: env.AudioContext,
      AudioWorkletNode: env.AudioWorkletNode,
    });

    const ac = new AbortController();
    const acquirePromise = adapter.acquire({ signal: ac.signal });

    // Abort while getUserMedia is still pending
    ac.abort();
    gumDeferred.resolve();

    await assert.rejects(acquirePromise, { name: 'AbortError' });
    assert.equal(env.track.stopped, true, 'stream track must be stopped immediately on abort');
    assert.equal(env.createdContext, null, 'AudioContext should not even be opened after abort');
  });

  it('closes AudioContext and stops tracks if aborted while addModule is pending', async () => {
    const addModuleDeferred = createDeferred();
    const env = createMockWebAudioEnv({ addModuleDeferred });
    const adapter = createBrowserAudioAdapter({
      workletUrl: '/static/physloop-worklet.js',
      getUserMedia: env.getUserMedia,
      AudioContext: env.AudioContext,
      AudioWorkletNode: env.AudioWorkletNode,
    });

    const ac = new AbortController();
    const acquirePromise = adapter.acquire({ signal: ac.signal });

    // Wait a microtask for getUserMedia to resolve and addModule to start
    await Promise.resolve();
    await Promise.resolve();
    ac.abort();
    addModuleDeferred.resolve();

    await assert.rejects(acquirePromise, { name: 'AbortError' });
    assert.equal(env.track.stopped, true);
    assert.equal(env.createdContext.state, 'closed');
  });

  it('requests echoCancellation, noiseSuppression, and autoGainControl false as non-exact preferences', async () => {
    const env = createMockWebAudioEnv();
    const adapter = createBrowserAudioAdapter({
      workletUrl: '/static/physloop-worklet.js',
      getUserMedia: env.getUserMedia,
      AudioContext: env.AudioContext,
      AudioWorkletNode: env.AudioWorkletNode,
    });

    const handle = await adapter.acquire();
    try {
      assert.deepEqual(DEFAULT_AUDIO_CONSTRAINTS, {
        audio: {
          echoCancellation: false,
          noiseSuppression: false,
          autoGainControl: false,
        },
      });
      assert.equal(env.lastGumConstraints.video, undefined);
      assert.equal(typeof env.lastGumConstraints.audio, 'object');
      assert.equal(env.lastGumConstraints.audio.echoCancellation, false);
      assert.equal(env.lastGumConstraints.audio.noiseSuppression, false);
      assert.equal(env.lastGumConstraints.audio.autoGainControl, false);
      assert.deepEqual(Object.keys(env.lastGumConstraints.audio).sort(), [
        'autoGainControl',
        'echoCancellation',
        'noiseSuppression',
      ]);
    } finally {
      await handle.stop();
    }
  });
});
