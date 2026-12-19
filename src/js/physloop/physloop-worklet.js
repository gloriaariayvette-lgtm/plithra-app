/**
 * physloop-worklet.js — Self-contained Web Audio AudioWorklet module computing
 * the exact numeric features defined in reference.py (100 ms DC-removed RMS,
 * 1 s dBFS loudness, 30 s loudness-envelope autocorrelation for 6-40 bpm).
 *
 * Zero imports so this file loads cleanly via AudioWorklet.addModule() from
 * any HTTP/HTTPS URL or Blob URL (including iOS Safari), while remaining
 * directly importable in Node.js for offline unit tests.
 *
 * Privacy guarantee:
 * - Raw audio samples are held only in a single 100 ms scratch buffer that is
 *   overwritten in place and zeroed on stop/reset.
 * - Nothing is copied to audio outputs (output stays silent).
 * - Only numeric feature objects { type: 'sample', rms_db, breath_bpm, breath_conf }
 *   are posted over MessagePort.
 */

export const PROCESSOR_NAME = 'physloop-feature-processor';

export const CONSTANTS = Object.freeze({
  FRAME_S: 0.1,
  WINDOW_S: 30.0,
  MIN_WINDOW_S: 20.0,
  MIN_LAG_S: 1.5,
  MAX_LAG_S: 10.0,
  CONF_MIN: 0.3,
  SILENCE_DB: -70.0,
});

export function roundTo(value, decimals) {
  const factor = 10 ** decimals;
  const rounded = Math.round(value * factor) / factor;
  return rounded === 0 ? 0 : rounded;
}

export function db(x) {
  return 20.0 * Math.log10(Math.max(Number(x), 1e-9));
}

export function frameRms(samples, offset = 0, length = samples.length - offset) {
  const n = length;
  if (!n || n <= 0) {
    return 0.0;
  }
  let sum = 0.0;
  for (let i = 0; i < n; i++) {
    sum += samples[offset + i];
  }
  const mean = sum / n;
  let sqSum = 0.0;
  for (let i = 0; i < n; i++) {
    const diff = samples[offset + i] - mean;
    sqSum += diff * diff;
  }
  return Math.sqrt(sqSum / n);
}

/**
 * Estimate breathing rate (bpm or null) and autocorrelation confidence (0..1)
 * from a 10 Hz loudness envelope (linear RMS per 100 ms frame).
 * Mirrors reference.py breathing() line for line.
 */
export function breathing(envelope, frameS = CONSTANTS.FRAME_S) {
  const n = envelope.length;
  if (n * frameS < CONSTANTS.MIN_WINDOW_S) {
    return { bpm: null, conf: 0.0 };
  }
  let sum = 0.0;
  for (let i = 0; i < n; i++) {
    sum += envelope[i];
  }
  const mean = sum / n;
  if (db(mean) < CONSTANTS.SILENCE_DB) {
    return { bpm: null, conf: 0.0 };
  }

  const x = new Float64Array(n);
  let r0 = 0.0;
  for (let i = 0; i < n; i++) {
    const v = envelope[i] - mean;
    x[i] = v;
    r0 += v * v;
  }
  if (r0 <= 0) {
    return { bpm: null, conf: 0.0 };
  }

  const lo = Math.round(CONSTANTS.MIN_LAG_S / frameS);
  const hi = Math.min(Math.round(CONSTANTS.MAX_LAG_S / frameS), Math.floor(n / 2));
  if (hi <= lo + 2) {
    return { bpm: null, conf: 0.0 };
  }

  const r = new Float64Array(hi + 2);
  for (let lag = lo - 1; lag <= hi + 1; lag++) {
    let acc = 0.0;
    const limit = n - lag;
    for (let i = 0; i < limit; i++) {
      acc += x[i] * x[i + lag];
    }
    r[lag] = ((acc / r0) * n) / limit;
  }

  let best = -Infinity;
  for (let l = lo; l <= hi; l++) {
    if (r[l] > best) {
      best = r[l];
    }
  }
  if (best <= 0) {
    return { bpm: null, conf: 0.0 };
  }

  let pick = null;
  for (let l = lo; l <= hi; l++) {
    if (r[l] >= r[l - 1] && r[l] >= r[l + 1] && r[l] >= 0.9 * best) {
      pick = l;
      break;
    }
  }
  if (pick === null) {
    let bestLag = lo;
    let bestVal = r[lo];
    for (let l = lo + 1; l <= hi; l++) {
      if (r[l] > bestVal) {
        bestVal = r[l];
        bestLag = l;
      }
    }
    pick = bestLag;
  }

  const a = r[pick - 1];
  const b = r[pick];
  const c = r[pick + 1];
  const den = a - 2 * b + c;
  let off = den ? (0.5 * (a - c)) / den : 0.0;
  off = Math.max(-0.5, Math.min(0.5, off));
  const conf = Math.max(0.0, Math.min(1.0, b));
  const confRounded = roundTo(conf, 3);
  if (conf < CONSTANTS.CONF_MIN) {
    return { bpm: null, conf: confRounded };
  }
  const period = (pick + off) * frameS;
  return { bpm: roundTo(60.0 / period, 2), conf: confRounded };
}

/**
 * Streaming feature extractor matching reference.py Features.
 * Feed mono float samples (-1..1); returns one numeric feature object per
 * completed second.
 */
export class PhysloopFeatures {
  constructor(sampleRateHz) {
    const sr = Math.trunc(Number(sampleRateHz));
    if (!Number.isFinite(sr) || sr <= 0) {
      throw new RangeError(`Invalid sample rate: ${sampleRateHz}`);
    }
    this.sr = sr;
    this.frame = Math.max(1, Math.round(this.sr * CONSTANTS.FRAME_S));
    this.framesPerS = Math.round(1.0 / CONSTANTS.FRAME_S);
    this.maxEnvFrames = Math.round(CONSTANTS.WINDOW_S / CONSTANTS.FRAME_S);
    this._frameBuf = new Float64Array(this.frame);
    this._frameFill = 0;
    this._env = [];
    this._second = [];
  }

  push(samples) {
    const out = [];
    if (!samples || !samples.length) {
      return out;
    }
    let idx = 0;
    const total = samples.length;
    while (idx < total) {
      const needed = this.frame - this._frameFill;
      const take = Math.min(needed, total - idx);
      for (let i = 0; i < take; i++) {
        this._frameBuf[this._frameFill + i] = samples[idx + i];
      }
      this._frameFill += take;
      idx += take;

      if (this._frameFill === this.frame) {
        const rms = frameRms(this._frameBuf, 0, this.frame);
        this._frameBuf.fill(0);
        this._frameFill = 0;

        this._env.push(rms);
        if (this._env.length > this.maxEnvFrames) {
          this._env.splice(0, this._env.length - this.maxEnvFrames);
        }

        this._second.push(rms);
        if (this._second.length >= this.framesPerS) {
          let sqSum = 0.0;
          for (let i = 0; i < this._second.length; i++) {
            const v = this._second[i];
            sqSum += v * v;
          }
          const loud = Math.sqrt(sqSum / this._second.length);
          this._second.length = 0;
          const { bpm, conf } = breathing(this._env);
          out.push({
            rms_db: roundTo(db(loud), 2),
            breath_bpm: bpm,
            breath_conf: conf,
          });
        }
      }
    }
    return out;
  }

  reset() {
    this._frameBuf.fill(0);
    this._frameFill = 0;
    this._env.length = 0;
    this._second.length = 0;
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

export class PhysloopWorkletProcessor extends BaseAudioWorkletProcessor {
  constructor(options) {
    super(options);
    const configuredRate = options?.processorOptions?.sampleRate;
    const globalRate = typeof sampleRate === 'number' ? sampleRate : 48000;
    this._features = new PhysloopFeatures(configuredRate ?? globalRate);
    this._stopped = false;

    if (this.port) {
      this.port.onmessage = (event) => {
        const msg = event?.data;
        if (!msg || typeof msg !== 'object') {
          return;
        }
        if (msg.type === 'stop') {
          this._stopped = true;
          this._features.reset();
        } else if (msg.type === 'reset') {
          this._features.reset();
        }
      };
    }
  }

  process(inputs) {
    if (this._stopped) {
      return false;
    }
    const input = inputs && inputs[0];
    const channel = input && input[0];
    if (channel && channel.length > 0) {
      const results = this._features.push(channel);
      for (let i = 0; i < results.length; i++) {
        const s = results[i];
        this.port.postMessage({
          type: 'sample',
          rms_db: s.rms_db,
          breath_bpm: s.breath_bpm,
          breath_conf: s.breath_conf,
        });
      }
    }
    // Never write to outputs — keep output silent.
    return true;
  }
}

if (typeof registerProcessor === 'function') {
  registerProcessor(PROCESSOR_NAME, PhysloopWorkletProcessor);
}
