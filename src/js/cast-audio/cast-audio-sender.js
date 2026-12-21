/**
 * cast-audio-sender.js — Reusable digital film audio cast capture & PCM uploader.
 *
 * Designed for both ReelRoom (`src/reel.html`) and standalone loopback laptop
 * bookmark senders via injected `endpoint`, `fetch`, and `headers`.
 *
 * Guarantees:
 * - Accepts ONLY a provided audio MediaStreamTrack (or extracts only the audio
 *   track from a provided stream). Never calls getUserMedia / microphone.
 * - Never sets suppressLocalAudioPlayback in DISPLAY_MEDIA_CONSTRAINTS.
 * - Silent Web Audio graph: source -> AudioWorkletNode -> GainNode(0) -> destination
 *   so tab/film audio is never played twice.
 * - Posts exact 5-second mono 16 kHz s16le raw PCM chunks (160000 bytes) to
 *   `/api/game/reelroom/cast/audio` (or injected endpoint) with headers:
 *   `Content-Type: application/octet-stream`, `X-Rate: 16000`,
 *   epoch-based strictly increasing safe integer `X-Seq`, plus auth headers
 *   (e.g. `X-Vintos-Secret`).
 * - Generation-guarded against late uploads from previous casts, mid-start
 *   cancellation, track ended, pause, and cleanup.
 */

import {
  CHUNK_SECONDS,
  PROCESSOR_NAME,
  TARGET_SAMPLE_RATE,
} from './cast-audio-worklet.js';

export const CAST_AUDIO_PATH = '/api/game/reelroom/cast/audio';

export const DISPLAY_MEDIA_CONSTRAINTS = Object.freeze({
  video: Object.freeze({ frameRate: 2 }),
  audio: Object.freeze({
    echoCancellation: false,
    noiseSuppression: false,
    autoGainControl: false,
  }),
});

export const NO_AUDIO_TRACK_GUIDANCE =
  "No sound shared: tick 'Also share tab audio' to let him hear the film.";

/**
 * Epoch-based strictly increasing safe integer sequence generator.
 * Anchored to Unix epoch milliseconds so `X-Seq` never resets across casts
 * or page reloads, while remaining strictly monotonic within the same millisecond.
 */
export function createEpochSeqGenerator({ now = () => Date.now() } = {}) {
  let lastSeq = 0;
  return function nextSeq() {
    const raw = Math.floor(Number(now()));
    const candidate = Number.isSafeInteger(raw) && raw > 0 ? raw : 1;
    const next = candidate > lastSeq ? candidate : lastSeq + 1;
    if (!Number.isSafeInteger(next)) {
      throw new RangeError('X-Seq exceeded Number.MAX_SAFE_INTEGER');
    }
    lastSeq = next;
    return next;
  };
}

/**
 * Extract a single live audio track from either a MediaStreamTrack or a MediaStream.
 * Never returns video tracks and never touches getUserMedia.
 */
export function extractProvidedAudioTrack(input) {
  if (!input || typeof input !== 'object') {
    return null;
  }
  if (typeof input.getAudioTracks === 'function') {
    const tracks = input.getAudioTracks();
    if (!Array.isArray(tracks) || tracks.length === 0) {
      return null;
    }
    const live = tracks.find(
      (t) => t && t.kind !== 'video' && t.readyState !== 'ended'
    );
    return live || null;
  }
  if (input.kind === 'video') {
    return null;
  }
  if (input.readyState === 'ended') {
    return null;
  }
  if (input.kind === 'audio' || typeof input.stop === 'function' || typeof input.addEventListener === 'function') {
    return input;
  }
  return null;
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

async function closeAudioContext(ctx) {
  if (!ctx || typeof ctx.close !== 'function' || ctx.state === 'closed') {
    return;
  }
  try {
    await ctx.close();
  } catch {
    // Ignore already-closed context errors
  }
}

function normalizePcmChunk(pcm) {
  if (pcm instanceof Uint8Array) {
    return pcm;
  }
  if (pcm instanceof ArrayBuffer) {
    return new Uint8Array(pcm);
  }
  if (ArrayBuffer.isView(pcm)) {
    return new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.byteLength);
  }
  return null;
}

function resolveFunctionOrValue(v) {
  return typeof v === 'function' ? v() : v;
}

function buildRequestHeaders(baseHeaders, credHeaders, sampleRate, seq) {
  const merged = {};
  const addFiltered = (obj) => {
    if (!obj || typeof obj !== 'object') {
      return;
    }
    for (const [k, v] of Object.entries(obj)) {
      if (v === undefined || v === null) {
        continue;
      }
      const lower = k.toLowerCase();
      if (lower === 'content-type' || lower === 'x-rate' || lower === 'x-seq') {
        continue;
      }
      merged[k] = String(v);
    }
  };
  addFiltered(baseHeaders);
  addFiltered(credHeaders);
  merged['Content-Type'] = 'application/octet-stream';
  merged['X-Rate'] = String(sampleRate);
  merged['X-Seq'] = String(seq);
  return merged;
}

function createAudioOnlyStream(audioTrack, MediaStreamCtor) {
  if (typeof MediaStreamCtor === 'function') {
    return new MediaStreamCtor([audioTrack]);
  }
  return {
    getTracks: () => [audioTrack],
    getAudioTracks: () => [audioTrack],
    getVideoTracks: () => [],
  };
}

/**
 * Create a reusable cast audio sender controller.
 */
export function createCastAudioSender(options = {}) {
  const targetSampleRate = Number(options.sampleRate ?? TARGET_SAMPLE_RATE);
  const chunkSeconds = Number(options.chunkSeconds ?? CHUNK_SECONDS);
  const expectedChunkSamples = Math.round(targetSampleRate * chunkSeconds);
  const expectedChunkBytes = expectedChunkSamples * 2;
  const maxQueuedChunks = Math.max(1, Math.trunc(options.maxQueuedChunks ?? 2));
  const uploadTimeoutMs =
    options.uploadTimeoutMs === undefined ? 15000 : options.uploadTimeoutMs;
  const stopTrackOnStop = Boolean(options.stopTrackOnStop);

  const workletUrl =
    options.workletUrl ??
    (typeof import.meta?.url === 'string'
      ? new URL('./cast-audio-worklet.js', import.meta.url).href
      : './cast-audio-worklet.js');
  const processorName = options.processorName ?? PROCESSOR_NAME;

  const nowFn = options.now ?? (() => Date.now());
  const nextSeq =
    options.seqGenerator ?? createEpochSeqGenerator({ now: nowFn });
  const getFetch = () => options.fetch ?? globalThis.fetch;
  const getAudioContextCtor = () =>
    options.AudioContext ??
    globalThis.AudioContext ??
    globalThis.webkitAudioContext;
  const getAudioWorkletNodeCtor = () =>
    options.AudioWorkletNode ?? globalThis.AudioWorkletNode;
  const getMediaStreamCtor = () =>
    options.MediaStream ?? globalThis.MediaStream;

  let generation = 0;
  let running = false;
  let starting = false;
  let paused = false;
  let inputSampleRate = null;
  let chunksSent = 0;
  let lastSeq = 0;

  let activeTrack = null;
  let removeTrackEndedListener = null;
  let activeCtx = null;
  let activeSource = null;
  let activeWorklet = null;
  let activeZeroGain = null;

  let uploadQueue = [];
  let uploading = false;
  let activeUploadController = null;
  let activeUploadTimer = null;

  function emitState() {
    if (typeof options.onStateChange === 'function') {
      try {
        options.onStateChange(getState());
      } catch {
        // Ignore observer callback errors
      }
    }
  }

  function reportError(err, info) {
    if (typeof options.onError === 'function') {
      try {
        options.onError(err, info);
      } catch {
        // Ignore error callback errors
      }
    }
  }

  function isCurrentlyPaused() {
    if (paused) {
      return true;
    }
    if (typeof options.isPaused === 'function') {
      try {
        return Boolean(options.isPaused());
      } catch {
        return false;
      }
    }
    return false;
  }

  function resolveUploadTarget() {
    const creds =
      typeof options.getCredentials === 'function'
        ? options.getCredentials() || {}
        : {};
    const directEndpoint =
      creds.endpoint ?? resolveFunctionOrValue(options.endpoint);
    let url = '';
    if (typeof directEndpoint === 'string' && directEndpoint.trim()) {
      url = directEndpoint.trim();
    } else {
      const base = creds.baseUrl ?? resolveFunctionOrValue(options.baseUrl);
      if (typeof base === 'string' && base.trim()) {
        url = `${base.trim().replace(/\/+$/, '')}${CAST_AUDIO_PATH}`;
      }
    }
    const baseHeaders = resolveFunctionOrValue(options.headers);
    const credHeaders = creds.headers;
    return { url, baseHeaders, credHeaders };
  }

  function clearActiveUploadTimer() {
    if (activeUploadTimer !== null) {
      clearTimeout(activeUploadTimer);
      activeUploadTimer = null;
    }
  }

  function abortActiveUpload() {
    clearActiveUploadTimer();
    if (activeUploadController) {
      const ctrl = activeUploadController;
      activeUploadController = null;
      try {
        ctrl.abort();
      } catch {
        // Ignore abort errors
      }
    }
  }

  async function drainUploadQueue() {
    if (uploading) {
      return;
    }
    uploading = true;
    try {
      while (uploadQueue.length > 0) {
        const item = uploadQueue.shift();
        if (!item) {
          continue;
        }
        if (item.gen !== generation || !running) {
          continue;
        }
        if (isCurrentlyPaused()) {
          continue;
        }
        await uploadSingleChunk(item.pcm, item.gen);
      }
    } finally {
      uploading = false;
      if (uploadQueue.length > 0 && running) {
        drainUploadQueue();
      }
    }
  }

  async function uploadSingleChunk(pcmBytes, gen) {
    if (gen !== generation || !running || isCurrentlyPaused()) {
      return;
    }
    const fetchFn = getFetch();
    if (typeof fetchFn !== 'function') {
      reportError(new Error('fetch is not available'), { stage: 'upload' });
      return;
    }
    const { url, baseHeaders, credHeaders } = resolveUploadTarget();
    if (!url) {
      reportError(new Error('Cast audio endpoint is not configured'), {
        stage: 'upload',
      });
      return;
    }

    const seq = nextSeq();
    lastSeq = seq;
    const reqHeaders = buildRequestHeaders(
      baseHeaders,
      credHeaders,
      targetSampleRate,
      seq
    );

    const controller =
      typeof AbortController === 'function' ? new AbortController() : null;
    activeUploadController = controller;
    let timedOut = false;
    clearActiveUploadTimer();
    if (controller && typeof uploadTimeoutMs === 'number' && uploadTimeoutMs > 0) {
      activeUploadTimer = setTimeout(() => {
        timedOut = true;
        try {
          controller.abort();
        } catch {
          // Ignore abort errors
        }
      }, uploadTimeoutMs);
    }

    try {
      const init = {
        method: 'POST',
        headers: reqHeaders,
        body: pcmBytes,
      };
      if (controller) {
        init.signal = controller.signal;
      }
      const response = await fetchFn(url, init);
      if (gen !== generation) {
        return;
      }
      if (!response || !response.ok) {
        const status = response?.status ?? 0;
        reportError(new Error(`Cast audio upload failed (${status})`), {
          stage: 'upload',
          seq,
          status,
        });
        return;
      }
      chunksSent++;
      if (typeof options.onChunkSent === 'function') {
        try {
          options.onChunkSent({
            seq,
            bytes: pcmBytes.byteLength,
            rate: targetSampleRate,
            status: response.status,
            response,
          });
        } catch {
          // Ignore observer callback errors
        }
      }
    } catch (err) {
      if (gen !== generation) {
        // Cancelled by stop() or superseded by a newer cast generation
        return;
      }
      const finalErr = timedOut
        ? new Error(`Cast audio upload timed out after ${uploadTimeoutMs}ms`)
        : err;
      reportError(finalErr, { stage: 'upload', seq });
    } finally {
      if (activeUploadController === controller) {
        activeUploadController = null;
        clearActiveUploadTimer();
      }
    }
  }

  function enqueueChunk(pcmBytes, gen) {
    if (gen !== generation || !running || isCurrentlyPaused()) {
      return;
    }
    if (uploadQueue.length >= maxQueuedChunks) {
      uploadQueue.shift();
    }
    uploadQueue.push({ pcm: pcmBytes, gen });
    drainUploadQueue();
  }

  async function teardownGraph({
    ctx,
    source,
    worklet,
    zeroGain,
    track,
    removeListener,
    stopTrack,
  }) {
    if (typeof removeListener === 'function') {
      try {
        removeListener();
      } catch {
        // Ignore listener removal errors
      }
    }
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
    if (stopTrack && track && typeof track.stop === 'function') {
      try {
        track.stop();
      } catch {
        // Ignore already-stopped track errors
      }
    }
    await closeAudioContext(ctx);
  }

  async function stop(stopOptions = {}) {
    // Advance generation immediately so any in-flight start or upload from
    // the previous generation cannot proceed or emit callbacks.
    generation++;
    const shouldStopTrack =
      stopOptions.stopTrack !== undefined
        ? Boolean(stopOptions.stopTrack)
        : stopTrackOnStop;

    running = false;
    starting = false;
    inputSampleRate = null;
    uploadQueue = [];
    abortActiveUpload();

    const resources = {
      ctx: activeCtx,
      source: activeSource,
      worklet: activeWorklet,
      zeroGain: activeZeroGain,
      track: activeTrack,
      removeListener: removeTrackEndedListener,
      stopTrack: shouldStopTrack,
    };

    activeCtx = null;
    activeSource = null;
    activeWorklet = null;
    activeZeroGain = null;
    activeTrack = null;
    removeTrackEndedListener = null;

    await teardownGraph(resources);
    emitState();
  }

  async function start(audioTrackOrStream) {
    // Tear down any previous cast generation before starting a new one.
    await stop();

    const audioTrack = extractProvidedAudioTrack(audioTrackOrStream);
    if (!audioTrack) {
      return {
        started: false,
        reason: 'no_audio_track',
        guidance: NO_AUDIO_TRACK_GUIDANCE,
      };
    }

    const AudioContextCtor = getAudioContextCtor();
    const AudioWorkletNodeCtor = getAudioWorkletNodeCtor();
    if (!AudioContextCtor) {
      const err = new Error('AudioContext is not available');
      reportError(err, { stage: 'start' });
      throw err;
    }
    if (!AudioWorkletNodeCtor) {
      const err = new Error('AudioWorkletNode is not available');
      reportError(err, { stage: 'start' });
      throw err;
    }

    const gen = ++generation;
    starting = true;
    activeTrack = audioTrack;
    emitState();

    let ctx = null;
    let source = null;
    let worklet = null;
    let zeroGain = null;
    let removeListener = null;

    const handleTrackEnded = () => {
      if (gen !== generation) {
        return;
      }
      stop();
      if (typeof options.onTrackEnded === 'function') {
        try {
          options.onTrackEnded();
        } catch {
          // Ignore observer callback errors
        }
      }
    };

    if (typeof audioTrack.addEventListener === 'function') {
      audioTrack.addEventListener('ended', handleTrackEnded);
      removeListener = () => {
        if (typeof audioTrack.removeEventListener === 'function') {
          audioTrack.removeEventListener('ended', handleTrackEnded);
        }
      };
      removeTrackEndedListener = removeListener;
    }

    try {
      ctx = new AudioContextCtor();
      if (gen !== generation) {
        await teardownGraph({ ctx, removeListener, stopTrack: false });
        return { started: false, reason: 'aborted' };
      }
      activeCtx = ctx;

      if (!ctx.audioWorklet || typeof ctx.audioWorklet.addModule !== 'function') {
        throw new Error('AudioWorklet is not supported in this browser');
      }

      await ctx.audioWorklet.addModule(workletUrl);
      if (gen !== generation) {
        await teardownGraph({ ctx, removeListener, stopTrack: false });
        return { started: false, reason: 'aborted' };
      }

      if (ctx.state === 'suspended' && typeof ctx.resume === 'function') {
        await ctx.resume();
        if (gen !== generation) {
          await teardownGraph({ ctx, removeListener, stopTrack: false });
          return { started: false, reason: 'aborted' };
        }
      }

      if (audioTrack.readyState === 'ended') {
        await stop();
        return {
          started: false,
          reason: 'no_audio_track',
          guidance: NO_AUDIO_TRACK_GUIDANCE,
        };
      }

      const audioOnlyStream = createAudioOnlyStream(
        audioTrack,
        getMediaStreamCtor()
      );
      source = ctx.createMediaStreamSource(audioOnlyStream);
      activeSource = source;

      const initiallyPaused = isCurrentlyPaused();
      worklet = new AudioWorkletNodeCtor(ctx, processorName, {
        numberOfInputs: 1,
        numberOfOutputs: 1,
        outputChannelCount: [1],
        processorOptions: {
          sampleRate: ctx.sampleRate,
          targetSampleRate,
          chunkSeconds,
          paused: initiallyPaused,
        },
      });
      activeWorklet = worklet;

      zeroGain = ctx.createGain();
      zeroGain.gain.value = 0;
      activeZeroGain = zeroGain;

      if (worklet.port) {
        worklet.port.onmessage = (event) => {
          if (gen !== generation || !running) {
            return;
          }
          const msg = event?.data;
          if (!msg || msg.type !== 'chunk') {
            return;
          }
          const pcmBytes = normalizePcmChunk(msg.pcm);
          if (!pcmBytes || pcmBytes.byteLength !== expectedChunkBytes) {
            return;
          }
          if (isCurrentlyPaused()) {
            return;
          }
          enqueueChunk(pcmBytes, gen);
        };
      }

      worklet.onprocessorerror = (event) => {
        if (gen !== generation) {
          return;
        }
        const err =
          event instanceof Error
            ? event
            : new Error('Cast audio AudioWorklet processor error');
        reportError(err, { stage: 'processor' });
        stop();
      };

      // Silent graph: source -> worklet -> zeroGain (0) -> destination
      source.connect(worklet);
      worklet.connect(zeroGain);
      zeroGain.connect(ctx.destination);

      starting = false;
      running = true;
      inputSampleRate = ctx.sampleRate;
      emitState();

      return {
        started: true,
        generation: gen,
        inputSampleRate: ctx.sampleRate,
        targetSampleRate,
        chunkBytes: expectedChunkBytes,
      };
    } catch (err) {
      if (gen === generation) {
        await stop();
      } else {
        await teardownGraph({
          ctx,
          source,
          worklet,
          zeroGain,
          track: audioTrack,
          removeListener,
          stopTrack: false,
        });
      }
      reportError(err, { stage: 'start' });
      throw err;
    }
  }

  function setPaused(nextPaused) {
    const flag = Boolean(nextPaused);
    paused = flag;
    if (flag) {
      uploadQueue = [];
    }
    if (activeWorklet?.port) {
      try {
        activeWorklet.port.postMessage({ type: 'pause', paused: flag });
      } catch {
        // Ignore closed port
      }
    }
    emitState();
  }

  function getState() {
    return {
      active: running,
      starting,
      paused: isCurrentlyPaused(),
      generation,
      inputSampleRate,
      targetSampleRate,
      chunkBytes: expectedChunkBytes,
      chunksSent,
      lastSeq,
    };
  }

  return {
    start,
    stop,
    setPaused,
    getState,
  };
}
