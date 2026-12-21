import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  CHUNK_BYTES,
  CHUNK_SAMPLES,
  CHUNK_SECONDS,
  CastAudioPcmResampler,
  CastAudioWorkletProcessor,
  PROCESSOR_NAME,
  TARGET_SAMPLE_RATE,
  downmixToMono,
  floatToInt16,
} from '../../src/js/cast-audio/cast-audio-worklet.js';

function decodeInt16LE(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const count = bytes.byteLength / 2;
  const out = new Int16Array(count);
  for (let i = 0; i < count; i++) {
    out[i] = view.getInt16(i * 2, true);
  }
  return out;
}

/**
 * Goertzel magnitude squared at frequency `freqHz` for Int16 PCM samples at `sampleRate`.
 */
function goertzelPower(samples, sampleRate, freqHz, start = 0, length = samples.length - start) {
  const omega = (2 * Math.PI * freqHz) / sampleRate;
  const coeff = 2 * Math.cos(omega);
  let q0 = 0;
  let q1 = 0;
  let q2 = 0;
  for (let i = 0; i < length; i++) {
    const x = samples[start + i] / 32768;
    q0 = coeff * q1 - q2 + x;
    q2 = q1;
    q1 = q0;
  }
  const power = q1 * q1 + q2 * q2 - q1 * q2 * coeff;
  return power / (length * length);
}

/**
 * Estimate dominant frequency of a single-tone Int16 signal by positive-going zero crossings
 * after skipping initial filter settle samples.
 */
function measureDominantFrequency(samples, sampleRate, skipSamples = 400) {
  const crossings = [];
  for (let i = skipSamples + 1; i < samples.length; i++) {
    const prev = samples[i - 1];
    const curr = samples[i];
    if (prev <= 0 && curr > 0) {
      const frac = curr === prev ? 0 : -prev / (curr - prev);
      crossings.push(i - 1 + frac);
    }
  }
  assert.ok(crossings.length >= 10, 'expected enough zero crossings to estimate frequency');
  const span = crossings[crossings.length - 1] - crossings[0];
  const cycles = crossings.length - 1;
  return (cycles * sampleRate) / span;
}

function generateSine(sampleRate, freqHz, totalSamples, amplitude = 0.7) {
  const out = new Float32Array(totalSamples);
  for (let i = 0; i < totalSamples; i++) {
    out[i] = amplitude * Math.sin((2 * Math.PI * freqHz * i) / sampleRate);
  }
  return out;
}

function feedInBlocks(resampler, signal, blockSize) {
  const chunks = [];
  for (let offset = 0; offset < signal.length; offset += blockSize) {
    const end = Math.min(offset + blockSize, signal.length);
    const block = signal.subarray(offset, end);
    chunks.push(...resampler.push(block));
  }
  return chunks;
}

describe('CastAudioPcmResampler — PCM size, s16le encoding, and arbitrary rate resampling', () => {
  it('exports exact 16 kHz / 5 s / 80000 sample / 160000 byte constants', () => {
    assert.equal(PROCESSOR_NAME, 'reelroom-cast-audio-processor');
    assert.equal(TARGET_SAMPLE_RATE, 16000);
    assert.equal(CHUNK_SECONDS, 5);
    assert.equal(CHUNK_SAMPLES, 80000);
    assert.equal(CHUNK_BYTES, 160000);
  });

  it('encodes signed 16-bit little-endian PCM accurately with clamping and NaN safety', () => {
    assert.equal(floatToInt16(0), 0);
    assert.equal(floatToInt16(1), 32767);
    assert.equal(floatToInt16(2.5), 32767);
    assert.equal(floatToInt16(-1), -32768);
    assert.equal(floatToInt16(-3.0), -32768);
    assert.equal(floatToInt16(Number.NaN), 0);
    assert.equal(floatToInt16(Number.POSITIVE_INFINITY), 0);

    // Verify exact little-endian byte layout at 1:1 16000 Hz
    const resampler = new CastAudioPcmResampler(16000);
    const input = new Float32Array(CHUNK_SAMPLES);
    input[0] = 0.5;   // Math.round(0.5 * 32767) = 16384 = 0x4000 -> LE [0x00, 0x40]
    input[1] = -0.5;  // Math.round(-0.5 * 32768) = -16384 = 0xC000 -> LE [0x00, 0xC0]
    input[2] = 1.0;   // 32767 = 0x7FFF -> LE [0xFF, 0x7F]
    input[3] = -1.0;  // -32768 = 0x8000 -> LE [0x00, 0x80]
    input[4] = 1 / 32767; // 1 = 0x0001 -> LE [0x01, 0x00]

    const chunks = resampler.push(input);
    assert.equal(chunks.length, 1);
    assert.equal(chunks[0].byteLength, 160000);
    assert.equal(chunks[0].buffer.byteLength, 160000);

    // Byte-level little-endian check
    assert.deepEqual(Array.from(chunks[0].slice(0, 10)), [
      0x00, 0x40,
      0x00, 0xc0,
      0xff, 0x7f,
      0x00, 0x80,
      0x01, 0x00,
    ]);
  });

  it('never emits partial chunks before 5 seconds and emits exact 160000-byte chunks thereafter', () => {
    const resampler = new CastAudioPcmResampler(48000);
    // 4.9 seconds at 48 kHz -> 0 chunks
    const fourPointNine = new Float32Array(Math.floor(48000 * 4.9));
    assert.equal(feedInBlocks(resampler, fourPointNine, 128).length, 0);
    assert.ok(resampler.bufferedSamples > 0 && resampler.bufferedSamples < CHUNK_SAMPLES);

    // Push another 5.2 seconds -> total 10.1s -> exactly 2 chunks of 160000 bytes
    const rest = new Float32Array(Math.floor(48000 * 5.2));
    const chunks = feedInBlocks(resampler, rest, 128);
    assert.equal(chunks.length, 2);
    for (const c of chunks) {
      assert.equal(c.byteLength, 160000);
      assert.equal(c.buffer.byteLength, 160000);
    }
  });

  it('preserves tone frequency across arbitrary input sample rates (48k, 44.1k, 32k, 96k, 22.05k, 16k, 8k, 47999 Hz)', () => {
    const rates = [48000, 44100, 32000, 96000, 22050, 16000, 8000, 47999];
    const testFreq = 440;

    for (const inRate of rates) {
      const resampler = new CastAudioPcmResampler(inRate);
      // Generate 5.05 seconds so at least 1 complete 5-second chunk is produced
      const totalIn = Math.ceil(inRate * 5.05);
      const signal = generateSine(inRate, testFreq, totalIn, 0.7);
      const chunks = feedInBlocks(resampler, signal, 128);

      assert.equal(chunks.length, 1, `rate ${inRate}: expected 1 chunk`);
      assert.equal(chunks[0].byteLength, 160000, `rate ${inRate}: expected exact 160000 bytes`);

      const pcm = decodeInt16LE(chunks[0]);
      const measuredFreq = measureDominantFrequency(pcm, TARGET_SAMPLE_RATE);
      assert.ok(
        Math.abs(measuredFreq - testFreq) < 0.75,
        `rate ${inRate}: measured ${measuredFreq.toFixed(3)} Hz, expected ${testFreq} Hz`
      );

      // Signal energy concentrated at 440 Hz, minimal leakage at unrelated 1230 Hz
      const pSignal = goertzelPower(pcm, TARGET_SAMPLE_RATE, testFreq, 400, 16000);
      const pNoise = goertzelPower(pcm, TARGET_SAMPLE_RATE, 1230, 400, 16000);
      assert.ok(pSignal > 0.08, `rate ${inRate}: weak signal power ${pSignal}`);
      assert.ok(pSignal / Math.max(pNoise, 1e-12) > 500, `rate ${inRate}: poor SNR`);
    }
  });

  it('produces bit-for-bit identical PCM regardless of input block size (1, 17, 128, 333, contiguous)', () => {
    const inRate = 44100;
    const totalIn = Math.ceil(inRate * 5.05);
    const signal = generateSine(inRate, 1000, totalIn, 0.65);

    const reference = new CastAudioPcmResampler(inRate).push(signal);
    assert.equal(reference.length, 1);
    assert.equal(reference[0].byteLength, 160000);

    for (const blockSize of [1, 17, 128, 333, 1024]) {
      const chunks = feedInBlocks(new CastAudioPcmResampler(inRate), signal, blockSize);
      assert.equal(chunks.length, 1, `blockSize ${blockSize}: expected 1 chunk`);
      assert.deepEqual(
        chunks[0],
        reference[0],
        `blockSize ${blockSize}: resampling must be invariant across block boundaries`
      );
    }
  });

  it('attenuates out-of-band energy above 8 kHz Nyquist when downsampling from 48 kHz', () => {
    const totalIn = Math.ceil(48000 * 5.05);
    const inBand = generateSine(48000, 1000, totalIn, 0.7);
    const aboveNyquist = generateSine(48000, 12000, totalIn, 0.7); // would alias to 4000 Hz without LPF

    const chunkInBand = feedInBlocks(new CastAudioPcmResampler(48000), inBand, 128)[0];
    const chunkAbove = feedInBlocks(new CastAudioPcmResampler(48000), aboveNyquist, 128)[0];

    const pcmInBand = decodeInt16LE(chunkInBand);
    const pcmAbove = decodeInt16LE(chunkAbove);

    const power1k = goertzelPower(pcmInBand, TARGET_SAMPLE_RATE, 1000, 400, 16000);
    const aliased4k = goertzelPower(pcmAbove, TARGET_SAMPLE_RATE, 4000, 400, 16000);
    const attenuationDb = 10 * Math.log10(power1k / Math.max(aliased4k, 1e-12));

    assert.ok(attenuationDb > 18, `expected >18 dB anti-alias attenuation, got ${attenuationDb.toFixed(1)} dB`);
  });

  it('downmixes stereo channels to mono accurately without clipping', () => {
    const left = new Float32Array([0.8, -0.4, 1.0, -1.0]);
    const right = new Float32Array([0.2, 0.4, 1.0, -1.0]);
    const mono = downmixToMono([left, right]);
    assert.ok(Math.abs(mono[0] - 0.5) < 1e-6);
    assert.ok(Math.abs(mono[1] - 0.0) < 1e-6);
    assert.ok(Math.abs(mono[2] - 1.0) < 1e-6);
    assert.ok(Math.abs(mono[3] - -1.0) < 1e-6);
  });
});

describe('CastAudioWorkletProcessor — silent output, chunking, pause, and stop', () => {
  it('posts exact 160000-byte chunks with transferables, never writes to outputs, handles pause and stop', () => {
    const proc = new CastAudioWorkletProcessor({
      processorOptions: { sampleRate: 16000 },
    });
    const posted = [];
    proc.port.postMessage = (msg, transfer) => {
      posted.push({ msg, transfer });
    };

    const outputBuf = new Float32Array(128);
    const left = new Float32Array(128).fill(0.25);
    const right = new Float32Array(128).fill(0.75); // mono average = 0.5

    // Feed exactly 80000 samples (625 quanta of 128 samples)
    for (let q = 0; q < 625; q++) {
      const alive = proc.process([[left, right]], [[outputBuf]]);
      assert.equal(alive, true);
      // Output MUST stay strictly silent
      for (let i = 0; i < outputBuf.length; i++) {
        assert.equal(outputBuf[i], 0);
      }
    }

    assert.equal(posted.length, 1);
    assert.equal(posted[0].msg.type, 'chunk');
    assert.equal(posted[0].msg.sampleRate, 16000);
    assert.equal(posted[0].msg.samples, 80000);
    assert.equal(posted[0].msg.bytes, 160000);
    assert.equal(posted[0].msg.pcm.byteLength, 160000);
    assert.equal(posted[0].transfer[0], posted[0].msg.pcm);

    const pcm = decodeInt16LE(new Uint8Array(posted[0].msg.pcm));
    assert.equal(pcm[0], floatToInt16(0.5));

    // Pause resets partial accumulation and drops incoming audio
    for (let q = 0; q < 300; q++) {
      proc.process([[left, right]], [[outputBuf]]);
    }
    proc.port.onmessage({ data: { type: 'pause', paused: true } });
    for (let q = 0; q < 700; q++) {
      assert.equal(proc.process([[left, right]], [[outputBuf]]), true);
    }
    assert.equal(posted.length, 1, 'no chunks emitted while paused');

    // Unpause requires a full fresh 5 seconds (625 quanta)
    proc.port.onmessage({ data: { type: 'pause', paused: false } });
    for (let q = 0; q < 624; q++) {
      proc.process([[left, right]], [[outputBuf]]);
    }
    assert.equal(posted.length, 1, 'partial pre-pause audio must not carry over');
    proc.process([[left, right]], [[outputBuf]]);
    assert.equal(posted.length, 2);

    // Stop terminates processor
    proc.port.onmessage({ data: { type: 'stop' } });
    assert.equal(proc.process([[left, right]], [[outputBuf]]), false);
    assert.equal(posted.length, 2);
  });
});
