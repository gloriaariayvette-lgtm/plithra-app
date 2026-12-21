/**
 * cast-audio-worklet.js — Self-contained Web Audio AudioWorklet processor and
 * streaming resampler for ReelRoom digital film audio cast.
 *
 * Zero imports so this file loads cleanly via AudioWorklet.addModule() from
 * any HTTP/HTTPS URL or Vite build output, while remaining directly importable
 * in Node.js for offline unit tests.
 *
 * Guarantees:
 * - Processes only audio fed into the worklet input (never touches microphone).
 * - Downmixes multi-channel input to mono, resamples from any positive input
 *   sample rate to 16000 Hz with continuous phase across block boundaries,
 *   and encodes signed 16-bit little-endian PCM (s16le).
 * - Emits exact 5-second chunks of 80000 samples / 160000 bytes.
 * - Never writes to audio outputs (keeps graph silent so audio is never played twice).
 */

export const PROCESSOR_NAME = 'reelroom-cast-audio-processor';
export const TARGET_SAMPLE_RATE = 16000;
export const CHUNK_SECONDS = 5;
export const CHUNK_SAMPLES = TARGET_SAMPLE_RATE * CHUNK_SECONDS; // 80000
export const CHUNK_BYTES = CHUNK_SAMPLES * 2; // 160000

const BUTTERWORTH_4_Q = Object.freeze([0.541196100146197, 1.3065629648763766]);

/**
 * Convert a normalized floating-point sample (-1..1) to signed 16-bit integer PCM.
 */
export function floatToInt16(sample) {
  if (!Number.isFinite(sample)) {
    return 0;
  }
  const clamped = sample < -1 ? -1 : sample > 1 ? 1 : sample;
  if (clamped < 0) {
    const v = Math.round(clamped * 32768);
    return v < -32768 ? -32768 : v;
  }
  const v = Math.round(clamped * 32767);
  return v > 32767 ? 32767 : v;
}

/**
 * Downmix an array of channel Float32Arrays/Arrays to a single mono Float32Array.
 * Reuses `scratch` when large enough to avoid per-quantum allocations.
 */
export function downmixToMono(channels, scratch = null) {
  if (!channels || channels.length === 0) {
    return null;
  }
  if (channels.length === 1) {
    const ch0 = channels[0];
    return ch0 && ch0.length > 0 ? ch0 : null;
  }
  let validCount = 0;
  let length = 0;
  for (let c = 0; c < channels.length; c++) {
    const ch = channels[c];
    if (ch && ch.length > 0) {
      validCount++;
      if (length === 0 || ch.length < length) {
        length = ch.length;
      }
    }
  }
  if (validCount === 0 || length === 0) {
    return null;
  }
  if (validCount === 1) {
    for (let c = 0; c < channels.length; c++) {
      if (channels[c] && channels[c].length >= length) {
        return channels[c];
      }
    }
  }
  const out =
    scratch && scratch.length === length ? scratch : new Float32Array(length);
  const inv = 1 / validCount;
  for (let i = 0; i < length; i++) {
    let sum = 0;
    for (let c = 0; c < channels.length; c++) {
      const ch = channels[c];
      if (ch && ch.length >= length) {
        sum += ch[i];
      }
    }
    out[i] = sum * inv;
  }
  return out;
}

function createLowpassBiquad(sampleRateHz, cutoffHz, q) {
  const w0 = (2 * Math.PI * cutoffHz) / sampleRateHz;
  const cosW0 = Math.cos(w0);
  const sinW0 = Math.sin(w0);
  const alpha = sinW0 / (2 * q);
  const a0 = 1 + alpha;
  return {
    b0: (1 - cosW0) / 2 / a0,
    b1: (1 - cosW0) / a0,
    b2: (1 - cosW0) / 2 / a0,
    a1: (-2 * cosW0) / a0,
    a2: (1 - alpha) / a0,
    z1: 0,
    z2: 0,
  };
}

/**
 * Stateful streaming mono resampler & s16le 5-second PCM chunker.
 * Preserves exact fractional phase and anti-aliasing filter state across
 * arbitrarily sized input blocks.
 */
export class CastAudioPcmResampler {
  constructor(inputSampleRate, options = {}) {
    const inRate = Number(inputSampleRate);
    if (!Number.isFinite(inRate) || inRate <= 0) {
      throw new RangeError(`Invalid input sample rate: ${inputSampleRate}`);
    }
    const targetRate = Number(options.targetSampleRate ?? TARGET_SAMPLE_RATE);
    if (!Number.isFinite(targetRate) || targetRate <= 0) {
      throw new RangeError(`Invalid target sample rate: ${targetRate}`);
    }
    const chunkSeconds = Number(options.chunkSeconds ?? CHUNK_SECONDS);
    if (!Number.isFinite(chunkSeconds) || chunkSeconds <= 0) {
      throw new RangeError(`Invalid chunkSeconds: ${chunkSeconds}`);
    }
    const chunkSamples = Math.round(
      options.chunkSamples ?? targetRate * chunkSeconds
    );
    if (!Number.isFinite(chunkSamples) || chunkSamples <= 0) {
      throw new RangeError(`Invalid chunkSamples: ${chunkSamples}`);
    }

    this.inputSampleRate = inRate;
    this.targetSampleRate = targetRate;
    this.chunkSeconds = chunkSeconds;
    this.chunkSamples = chunkSamples;
    this.chunkBytes = chunkSamples * 2;
    this.step = inRate / targetRate;
    this._exactMatch = inRate === targetRate;

    // 4th-order Butterworth anti-aliasing LPF when downsampling
    this._filters = [];
    if (inRate > targetRate) {
      const cutoff = Math.min(0.43 * targetRate, 0.45 * inRate);
      for (const q of BUTTERWORTH_4_Q) {
        this._filters.push(createLowpassBiquad(inRate, cutoff, q));
      }
    }

    this._pos = 0;
    this._prevSample = 0;
    this._hasPrev = false;

    this._monoScratch = null;
    this._filterScratch = null;

    this._chunkBuffer = new ArrayBuffer(this.chunkBytes);
    this._chunkView = new DataView(this._chunkBuffer);
    this._chunkIndex = 0;
  }

  get bufferedSamples() {
    return this._chunkIndex;
  }

  _writeSample(sample, completedChunks) {
    this._chunkView.setInt16(
      this._chunkIndex * 2,
      floatToInt16(sample),
      true // signed little-endian
    );
    this._chunkIndex++;
    if (this._chunkIndex === this.chunkSamples) {
      completedChunks.push(new Uint8Array(this._chunkBuffer));
      this._chunkBuffer = new ArrayBuffer(this.chunkBytes);
      this._chunkView = new DataView(this._chunkBuffer);
      this._chunkIndex = 0;
    }
  }

  _filterBlock(monoSamples) {
    const n = monoSamples.length;
    if (this._filters.length === 0) {
      return monoSamples;
    }
    if (!this._filterScratch || this._filterScratch.length !== n) {
      this._filterScratch = new Float64Array(n);
    }
    const buf = this._filterScratch;
    const f0 = this._filters[0];
    const f1 = this._filters[1];
    let z1a = f0.z1;
    let z2a = f0.z2;
    let z1b = f1.z1;
    let z2b = f1.z2;
    const b0a = f0.b0, b1a = f0.b1, b2a = f0.b2, a1a = f0.a1, a2a = f0.a2;
    const b0b = f1.b0, b1b = f1.b1, b2b = f1.b2, a1b = f1.a1, a2b = f1.a2;

    for (let i = 0; i < n; i++) {
      const raw = monoSamples[i];
      const x = Number.isFinite(raw) ? raw : 0;
      const y1 = b0a * x + z1a;
      z1a = b1a * x - a1a * y1 + z2a;
      z2a = b2a * x - a2a * y1;

      const y2 = b0b * y1 + z1b;
      z1b = b1b * y1 - a1b * y2 + z2b;
      z2b = b2b * y1 - a2b * y2;
      buf[i] = y2;
    }
    f0.z1 = z1a;
    f0.z2 = z2a;
    f1.z1 = z1b;
    f1.z2 = z2b;
    return buf;
  }

  /**
   * Feed a mono block of float samples (-1..1).
   * Returns an array of completed exact-size Uint8Array chunks (each 160000 bytes).
   */
  push(monoSamples) {
    const completed = [];
    if (!monoSamples || monoSamples.length === 0) {
      return completed;
    }
    const n = monoSamples.length;

    if (this._exactMatch) {
      for (let i = 0; i < n; i++) {
        this._writeSample(monoSamples[i], completed);
      }
      return completed;
    }

    const src = this._filterBlock(monoSamples);
    const step = this.step;
    let pos = this._pos;

    while (pos < n) {
      if (pos < 0) {
        // Interpolate between previous block's last sample (index -1) and src[0]
        const frac = pos + 1;
        const s0 = this._hasPrev ? this._prevSample : src[0];
        const s1 = src[0];
        this._writeSample(s0 + (s1 - s0) * frac, completed);
      } else {
        const i0 = Math.floor(pos);
        const frac = pos - i0;
        if (frac === 0) {
          this._writeSample(src[i0], completed);
        } else if (i0 + 1 < n) {
          const s0 = src[i0];
          const s1 = src[i0 + 1];
          this._writeSample(s0 + (s1 - s0) * frac, completed);
        } else {
          // pos lies in (n - 1, n): wait for next block's first sample
          break;
        }
      }
      pos += step;
    }

    this._prevSample = src[n - 1];
    this._hasPrev = true;
    this._pos = pos - n;

    return completed;
  }

  /**
   * Downmix multi-channel audio input to mono and push through the resampler.
   */
  pushChannels(channels) {
    if (!channels || channels.length === 0) {
      return [];
    }
    const first = channels[0];
    if (
      channels.length > 1 &&
      first &&
      first.length > 0 &&
      (!this._monoScratch || this._monoScratch.length !== first.length)
    ) {
      this._monoScratch = new Float32Array(first.length);
    }
    const mono = downmixToMono(channels, this._monoScratch);
    if (!mono) {
      return [];
    }
    return this.push(mono);
  }

  /**
   * Clear partial chunk buffer, resampler phase, and filter state.
   */
  reset() {
    new Uint8Array(this._chunkBuffer).fill(0);
    this._chunkIndex = 0;
    this._pos = 0;
    this._prevSample = 0;
    this._hasPrev = false;
    for (const f of this._filters) {
      f.z1 = 0;
      f.z2 = 0;
    }
  }
}

const BaseAudioWorkletProcessor =
  typeof AudioWorkletProcessor !== 'undefined'
    ? AudioWorkletProcessor
    : class FallbackAudioWorkletProcessor {
        constructor() {
          this.port = {
            onmessage: null,
            postMessage() {},
          };
        }
      };

export class CastAudioWorkletProcessor extends BaseAudioWorkletProcessor {
  constructor(options) {
    super(options);
    const procOpts = options?.processorOptions ?? {};
    const configuredRate = procOpts.sampleRate;
    const globalRate = typeof sampleRate === 'number' ? sampleRate : 48000;
    this._resampler = new CastAudioPcmResampler(configuredRate ?? globalRate, {
      targetSampleRate: procOpts.targetSampleRate ?? TARGET_SAMPLE_RATE,
      chunkSeconds: procOpts.chunkSeconds ?? CHUNK_SECONDS,
      chunkSamples: procOpts.chunkSamples,
    });
    this._stopped = false;
    this._paused = Boolean(procOpts.paused);

    if (this.port) {
      this.port.onmessage = (event) => {
        const msg = event?.data;
        if (!msg || typeof msg !== 'object') {
          return;
        }
        if (msg.type === 'stop') {
          this._stopped = true;
          this._resampler.reset();
        } else if (msg.type === 'reset') {
          this._resampler.reset();
        } else if (msg.type === 'pause') {
          const nextPaused = Boolean(msg.paused);
          if (nextPaused && !this._paused) {
            this._resampler.reset();
          }
          this._paused = nextPaused;
        }
      };
    }
  }

  process(inputs) {
    if (this._stopped) {
      return false;
    }
    if (this._paused) {
      // Never write to outputs — keep output silent while paused.
      return true;
    }
    const input = inputs && inputs[0];
    if (input && input.length > 0) {
      const chunks = this._resampler.pushChannels(input);
      for (let i = 0; i < chunks.length; i++) {
        const chunk = chunks[i];
        this.port.postMessage(
          {
            type: 'chunk',
            pcm: chunk.buffer,
            sampleRate: this._resampler.targetSampleRate,
            samples: this._resampler.chunkSamples,
            bytes: chunk.byteLength,
          },
          [chunk.buffer]
        );
      }
    }
    // Never write to outputs — keep output silent so audio is never played twice.
    return true;
  }
}

if (typeof registerProcessor === 'function') {
  registerProcessor(PROCESSOR_NAME, CastAudioWorkletProcessor);
}
