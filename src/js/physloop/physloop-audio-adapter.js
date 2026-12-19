/**
 * physloop-audio-adapter.js — Web Audio + AudioWorklet + getUserMedia adapter.
 *
 * Guarantees:
 * - Follows standard getUserMedia permission flow; never touches navigator.audioSession.
 * - Routes source -> AudioWorkletNode -> zero-gain GainNode (gain = 0) -> destination
 *   so the audio graph runs with zero audible output.
 * - Only forwards numeric feature objects { rms_db, breath_bpm, breath_conf }.
 * - Cancellation-safe across every async boundary: stops tracks and closes
 *   AudioContext promptly on stop(), error, or mid-acquisition abort.
 */

import { PROCESSOR_NAME } from './physloop-worklet.js';

function createAbortError() {
  const err = new Error('Audio acquisition aborted');
  err.name = 'AbortError';
  return err;
}

function stopStreamTracks(stream) {
  if (!stream || typeof stream.getTracks !== 'function') {
    return;
  }
  for (const track of stream.getTracks()) {
    try {
      track.stop();
    } catch {
      // Ignore already-stopped track errors
    }
  }
}

async function closeAudioContext(ctx) {
  if (!ctx || typeof ctx.close !== 'function') {
    return;
  }
  if (ctx.state === 'closed') {
    return;
  }
  try {
    await ctx.close();
  } catch {
    // Ignore already-closed context errors
  }
}

function safeDisconnect(node) {
  if (!node || typeof node.disconnect !== 'function') {
    return;
  }
  try {
    node.disconnect();
  } catch {
    // Ignore disconnect errors during teardown
  }
}

export const DEFAULT_AUDIO_CONSTRAINTS = Object.freeze({
  audio: Object.freeze({
    echoCancellation: false,
    noiseSuppression: false,
    autoGainControl: false,
  }),
});

export function createBrowserAudioAdapter(options = {}) {
  const workletUrl =
    options.workletUrl ??
    (typeof import.meta?.url === 'string'
      ? new URL('./physloop-worklet.js', import.meta.url).href
      : './physloop-worklet.js');
  const processorName = options.processorName ?? PROCESSOR_NAME;
  const audioConstraints = options.audioConstraints ?? {
    audio: {
      echoCancellation: false,
      noiseSuppression: false,
      autoGainControl: false,
    },
  };

  const getUserMedia =
    options.getUserMedia ??
    ((constraints) => {
      if (!globalThis.navigator?.mediaDevices?.getUserMedia) {
        return Promise.reject(new Error('getUserMedia is not available'));
      }
      return globalThis.navigator.mediaDevices.getUserMedia(constraints);
    });

  const getAudioContextCtor = () =>
    options.AudioContext ?? globalThis.AudioContext ?? globalThis.webkitAudioContext;

  const getAudioWorkletNodeCtor = () =>
    options.AudioWorkletNode ?? globalThis.AudioWorkletNode;

  async function acquire({ onSample, onError, onTrackEnded, signal } = {}) {
    if (signal?.aborted) {
      throw createAbortError();
    }

    const AudioContextCtor = getAudioContextCtor();
    const AudioWorkletNodeCtor = getAudioWorkletNodeCtor();
    if (!AudioContextCtor) {
      throw new Error('AudioContext is not available');
    }
    if (!AudioWorkletNodeCtor) {
      throw new Error('AudioWorkletNode is not available');
    }

    let stream = null;
    let ctx = null;
    let source = null;
    let worklet = null;
    let zeroGain = null;
    let stopped = false;
    let stopPromise = null;
    const trackEndedCleanups = [];

    const teardown = () => {
      if (stopPromise) {
        return stopPromise;
      }
      stopped = true;
      for (const cleanup of trackEndedCleanups) {
        try {
          cleanup();
        } catch {
          // Ignore listener cleanup errors
        }
      }
      trackEndedCleanups.length = 0;

      if (worklet?.port) {
        try {
          worklet.port.postMessage({ type: 'stop' });
        } catch {
          // Ignore closed port
        }
        worklet.port.onmessage = null;
      }
      if (worklet) {
        worklet.onprocessorerror = null;
      }

      safeDisconnect(source);
      safeDisconnect(worklet);
      safeDisconnect(zeroGain);
      stopStreamTracks(stream);

      const ctxToClose = ctx;
      source = null;
      worklet = null;
      zeroGain = null;
      stream = null;
      ctx = null;

      stopPromise = closeAudioContext(ctxToClose);
      return stopPromise;
    };

    try {
      stream = await getUserMedia(audioConstraints);
      if (signal?.aborted) {
        await teardown();
        throw createAbortError();
      }

      ctx = new AudioContextCtor();
      if (!ctx.audioWorklet || typeof ctx.audioWorklet.addModule !== 'function') {
        await teardown();
        throw new Error('AudioWorklet is not supported in this browser');
      }

      await ctx.audioWorklet.addModule(workletUrl);
      if (signal?.aborted) {
        await teardown();
        throw createAbortError();
      }

      if (ctx.state === 'suspended' && typeof ctx.resume === 'function') {
        await ctx.resume();
        if (signal?.aborted) {
          await teardown();
          throw createAbortError();
        }
      }

      source = ctx.createMediaStreamSource(stream);
      worklet = new AudioWorkletNodeCtor(ctx, processorName, {
        numberOfInputs: 1,
        numberOfOutputs: 1,
        outputChannelCount: [1],
        processorOptions: {
          sampleRate: ctx.sampleRate,
        },
      });
      zeroGain = ctx.createGain();
      zeroGain.gain.value = 0;

      if (worklet.port) {
        worklet.port.onmessage = (event) => {
          if (stopped) {
            return;
          }
          const data = event?.data;
          if (!data || data.type !== 'sample') {
            return;
          }
          if (typeof onSample === 'function') {
            onSample({
              rms_db: data.rms_db,
              breath_bpm: data.breath_bpm,
              breath_conf: data.breath_conf,
            });
          }
        };
      }

      worklet.onprocessorerror = (event) => {
        if (stopped) {
          return;
        }
        const err = event instanceof Error ? event : new Error('AudioWorklet processor error');
        if (typeof onError === 'function') {
          onError(err);
        }
      };

      if (typeof stream.getTracks === 'function') {
        for (const track of stream.getTracks()) {
          if (typeof track.addEventListener === 'function') {
            const onEnded = () => {
              if (!stopped && typeof onTrackEnded === 'function') {
                onTrackEnded();
              }
            };
            track.addEventListener('ended', onEnded);
            trackEndedCleanups.push(() => {
              if (typeof track.removeEventListener === 'function') {
                track.removeEventListener('ended', onEnded);
              }
            });
          }
        }
      }

      source.connect(worklet);
      worklet.connect(zeroGain);
      zeroGain.connect(ctx.destination);

      return {
        stop: teardown,
      };
    } catch (err) {
      await teardown();
      throw err;
    }
  }

  return { acquire };
}
