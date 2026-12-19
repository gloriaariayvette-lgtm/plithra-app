import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

import {
  CONSTANTS,
  PhysloopFeatures,
  breathing,
  buildAudioPayload,
  db,
  formatSample,
  frameRms,
  isValidSample,
} from '../../src/js/physloop/physloop-features.js';
import { PhysloopWorkletProcessor } from '../../src/js/physloop/physloop-worklet.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WORKSPACE_DIR = __dirname;

/**
 * Deterministic PRNG (Mulberry32) for reproducible synthetic noise fixtures.
 */
function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Generate mono PCM samples simulating breathing loudness modulation at `bpm`
 * over a 250 Hz carrier (with optional DC offset and additive noise).
 */
function synthBreathingAudio({
  sampleRate = 1000,
  durationS = 35,
  bpm = 15,
  carrierHz = 213,
  baseAmp = 0.08,
  modDepth = 0.85,
  dcOffset = 0.0,
  noiseAmp = 0.0,
  seed = 42,
}) {
  const n = Math.round(sampleRate * durationS);
  const out = new Float64Array(n);
  const rand = mulberry32(seed);
  const breathHz = bpm / 60.0;
  for (let i = 0; i < n; i++) {
    const t = i / sampleRate;
    // Half-wave / raised-cosine envelope mimicking inhale/exhale cycle
    const env = baseAmp * (1 - modDepth * 0.5 + modDepth * 0.5 * Math.sin(2 * Math.PI * breathHz * t));
    const carrier = Math.sin(2 * Math.PI * carrierHz * t);
    const noise = noiseAmp ? (rand() * 2 - 1) * noiseAmp : 0;
    out[i] = dcOffset + env * carrier + noise;
  }
  return out;
}

/**
 * Invoke reference.py via python3 on exact sample arrays to guarantee bit-level
 * algorithm parity with the server's reference implementation.
 */
function runReferencePy(sampleRate, samples) {
  const pyScript = `
import json, sys
sys.path.insert(0, ${JSON.stringify(WORKSPACE_DIR)})
import reference
data = json.loads(sys.stdin.read())
f = reference.Features(data["sr"])
out = f.push(data["samples"])
print(json.dumps(out))
`;
  const stdout = execFileSync('python3', ['-c', pyScript], {
    input: JSON.stringify({ sr: sampleRate, samples: Array.from(samples) }),
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
  });
  return JSON.parse(stdout);
}

describe('physloop features (reference.py parity & synthetic fixtures)', () => {
  it('removes DC offset in 100ms frame RMS and outputs silence for pure DC', () => {
    const sr = 1000;
    const pureDc = new Float64Array(sr * 25).fill(0.42);
    const feat = new PhysloopFeatures(sr);
    const out = feat.push(pureDc);
    assert.equal(out.length, 25);
    for (const s of out) {
      assert.ok(s.rms_db <= CONSTANTS.SILENCE_DB, `expected silence dB, got ${s.rms_db}`);
      assert.equal(s.breath_bpm, null);
      assert.equal(s.breath_conf, 0);
    }
    // Check direct frameRms
    assert.equal(frameRms([0.5, 0.5, 0.5, 0.5]), 0);
  });

  it('returns null breath_bpm during pure silence and ultra-quiet audio (< -70 dBFS)', () => {
    const sr = 1000;
    const quiet = synthBreathingAudio({
      sampleRate: sr,
      durationS: 30,
      bpm: 15,
      baseAmp: 1e-4, // ~ -80 dBFS < -70 dBFS threshold
    });
    const feat = new PhysloopFeatures(sr);
    const out = feat.push(quiet);
    assert.equal(out.length, 30);
    for (const s of out) {
      assert.ok(s.rms_db < CONSTANTS.SILENCE_DB);
      assert.equal(s.breath_bpm, null);
      assert.equal(s.breath_conf, 0);
    }
  });

  it('returns null breath_bpm before 20s warmup and locks accurately on 6-40 bpm fixtures', () => {
    const sr = 1000;
    for (const targetBpm of [8, 12, 15, 24, 36]) {
      const pcm = synthBreathingAudio({
        sampleRate: sr,
        durationS: 32,
        bpm: targetBpm,
        dcOffset: 0.15, // verify DC removal doesn't distort envelope
      });
      const feat = new PhysloopFeatures(sr);
      const out = feat.push(pcm);
      assert.equal(out.length, 32);

      // First 19 seconds (< 20s MIN_WINDOW_S): must be null
      for (let sec = 0; sec < 19; sec++) {
        assert.equal(
          out[sec].breath_bpm,
          null,
          `expected null before 20s warmup at sec=${sec + 1} for ${targetBpm} bpm`,
        );
      }

      // Steady-state (sec 25..31): accurate within 0.5 bpm and high confidence
      const tail = out.slice(25);
      for (const s of tail) {
        assert.notEqual(s.breath_bpm, null, `expected bpm lock for ${targetBpm}`);
        assert.ok(
          Math.abs(s.breath_bpm - targetBpm) <= 0.5,
          `expected ~${targetBpm} bpm, got ${s.breath_bpm}`,
        );
        assert.ok(s.breath_conf >= 0.7, `expected high conf, got ${s.breath_conf}`);
      }
    }
  });

  it('returns null breath_bpm on constant envelope, steady ambient tone with mic noise, and aperiodic noise', () => {
    // Perfectly flat envelope (exact power-of-two level -> r0 === 0, matching reference.py)
    const flatRes = breathing(new Array(300).fill(0.125));
    assert.equal(flatRes.bpm, null);
    assert.equal(flatRes.conf, 0);

    // Exact unmodulated square wave (identical RMS in every 100ms frame -> r0 === 0)
    const sr = 1000;
    const sq = new Float64Array(sr * 30);
    for (let i = 0; i < sq.length; i++) {
      sq[i] = i % 2 === 0 ? 0.125 : -0.125;
    }
    const sqOut = new PhysloopFeatures(sr).push(sq);
    assert.equal(sqOut.at(-1).breath_bpm, null);
    assert.equal(sqOut.at(-1).breath_conf, 0);

    // Constant unmodulated tone + realistic mic thermal noise (no breathing modulation)
    const randTone = mulberry32(123);
    const tone = new Float64Array(sr * 30);
    for (let i = 0; i < tone.length; i++) {
      tone[i] = 0.08 * Math.sin((2 * Math.PI * 100 * i) / sr) + (randTone() * 2 - 1) * 0.005;
    }
    const toneOut = new PhysloopFeatures(sr).push(tone);
    assert.equal(toneOut.at(-1).breath_bpm, null);

    // Random aperiodic envelope (bursts at irregular intervals)
    const rand = mulberry32(999);
    const noisyEnv = [];
    for (let i = 0; i < 300; i++) {
      noisyEnv.push(0.05 + rand() * 0.05);
    }
    const res = breathing(noisyEnv);
    assert.equal(res.bpm, null);
    assert.ok(res.conf < CONSTANTS.CONF_MIN);
  });

  it('rejects double-period harmonic by choosing first local peak >= 90% of best', () => {
    // 20 bpm => period = 3.0 s => lag 30 frames; lag 60 and 90 are harmonics
    const env = [];
    for (let i = 0; i < 300; i++) {
      const t = i * 0.1;
      env.push(0.1 + 0.05 * Math.sin((2 * Math.PI * t) / 3.0));
    }
    const { bpm, conf } = breathing(env);
    assert.ok(Math.abs(bpm - 20.0) <= 0.2, `expected fundamental 20 bpm, got ${bpm}`);
    assert.ok(conf >= 0.9);
  });

  it('matches reference.py output numerically on synthetic breathing, DC, and silence fixtures', () => {
    const sr = 400; // fast to serialize across stdin to Python while exercising 40-sample 100ms frames
    const fixtures = [
      synthBreathingAudio({ sampleRate: sr, durationS: 32, bpm: 14.5, carrierHz: 73, dcOffset: -0.25 }),
      synthBreathingAudio({ sampleRate: sr, durationS: 28, bpm: 27.0, carrierHz: 91, noiseAmp: 0.01 }),
      new Float64Array(sr * 25).fill(0.3), // pure DC
    ];

    for (const pcm of fixtures) {
      const pyOut = runReferencePy(sr, pcm);
      const jsFeat = new PhysloopFeatures(sr);
      // Feed in 128-sample Web Audio render quanta to test chunked framing
      const jsOut = [];
      for (let off = 0; off < pcm.length; off += 128) {
        jsOut.push(...jsFeat.push(pcm.subarray(off, Math.min(off + 128, pcm.length))));
      }

      assert.equal(jsOut.length, pyOut.length);
      for (let i = 0; i < pyOut.length; i++) {
        assert.ok(
          Math.abs(jsOut[i].rms_db - pyOut[i].rms_db) <= 0.011,
          `rms_db mismatch at s=${i}: js=${jsOut[i].rms_db}, py=${pyOut[i].rms_db}`,
        );
        assert.ok(
          Math.abs(jsOut[i].breath_conf - pyOut[i].breath_conf) <= 0.0011,
          `breath_conf mismatch at s=${i}: js=${jsOut[i].breath_conf}, py=${pyOut[i].breath_conf}`,
        );
        if (pyOut[i].breath_bpm === null) {
          assert.equal(jsOut[i].breath_bpm, null, `expected null bpm at s=${i}`);
        } else {
          assert.notEqual(jsOut[i].breath_bpm, null, `expected non-null bpm at s=${i}`);
          assert.ok(
            Math.abs(jsOut[i].breath_bpm - pyOut[i].breath_bpm) <= 0.011,
            `breath_bpm mismatch at s=${i}: js=${jsOut[i].breath_bpm}, py=${pyOut[i].breath_bpm}`,
          );
        }
      }
    }
  });

  it('PhysloopWorkletProcessor posts only numeric features, keeps output silent, and terminates on stop', () => {
    const sr = 1000;
    const processor = new PhysloopWorkletProcessor({
      processorOptions: { sampleRate: sr },
    });
    const posted = [];
    processor.port.postMessage = (msg) => posted.push(msg);

    const pcm = synthBreathingAudio({ sampleRate: sr, durationS: 25, bpm: 16 });
    const outputBuf = new Float32Array(128);

    for (let off = 0; off < pcm.length; off += 128) {
      const chunk = new Float32Array(pcm.subarray(off, Math.min(off + 128, pcm.length)));
      outputBuf.fill(0);
      const keepAlive = processor.process([[chunk]], [[outputBuf]]);
      assert.equal(keepAlive, true);
      // Output buffer must remain strictly silent (all zeros)
      for (let j = 0; j < outputBuf.length; j++) {
        assert.equal(outputBuf[j], 0);
      }
    }

    assert.equal(posted.length, 25);
    for (const msg of posted) {
      assert.deepEqual(Object.keys(msg).sort(), ['breath_bpm', 'breath_conf', 'rms_db', 'type']);
      assert.equal(msg.type, 'sample');
      assert.equal(typeof msg.rms_db, 'number');
      assert.equal(typeof msg.breath_conf, 'number');
      assert.ok(msg.breath_bpm === null || typeof msg.breath_bpm === 'number');
    }
    assert.ok(Math.abs(posted.at(-1).breath_bpm - 16) <= 0.5);

    // Stop message zeroes state and causes process() to return false
    processor.port.onmessage({ data: { type: 'stop' } });
    assert.equal(processor.process([[new Float32Array(128)]], [[outputBuf]]), false);
  });

  it('formats and validates strict 4-field numeric samples and 5-sample server payload', () => {
    const nowMs = 1_760_000_000_123;
    // Strip extra/raw properties and clamp -180 dB exact digital zero to [-160, 20]
    const formattedZero = formatSample(
      { rms_db: db(0), breath_bpm: null, breath_conf: 0, raw_pcm: [0.1, 0.2], secret: 'nope' },
      nowMs,
    );
    assert.deepEqual(Object.keys(formattedZero).sort(), ['breath_bpm', 'breath_conf', 'rms_db', 't']);
    assert.equal(formattedZero.t, 1_760_000_000.123);
    assert.equal(formattedZero.rms_db, -160);
    assert.equal(formattedZero.breath_bpm, null);
    assert.equal(formattedZero.breath_conf, 0);
    assert.equal(isValidSample(formattedZero), true);

    const samples = Array.from({ length: 5 }, (_, i) =>
      formatSample({ rms_db: -42.5 + i, breath_bpm: 14.25, breath_conf: 0.72 }, nowMs + i * 1000),
    );
    const payload = buildAudioPayload(samples);
    assert.deepEqual(Object.keys(payload).sort(), ['app', 'fg', 'samples', 'source']);
    assert.equal(payload.source, 'iphone');
    assert.equal(payload.app, 'reelroom');
    assert.equal(payload.fg, 1);
    assert.equal(payload.samples.length, 5);
    for (const s of payload.samples) {
      assert.equal(isValidSample(s), true);
    }

    // Verify sample structure also passes reference.py clean() (with source/samples subset)
    const pyCheck = execFileSync(
      'python3',
      [
        '-c',
        `
import json, sys
sys.path.insert(0, ${JSON.stringify(WORKSPACE_DIR)})
import reference
d = json.loads(sys.stdin.read())
cleaned, err = reference.clean({"source": d["source"], "samples": d["samples"]}, d["now"])
assert err is None, f"clean() failed: {err}"
assert len(cleaned) == 5
print("OK")
`,
      ],
      {
        input: JSON.stringify({ source: payload.source, samples: payload.samples, now: nowMs / 1000 }),
        encoding: 'utf8',
      },
    );
    assert.equal(pyCheck.trim(), 'OK');
  });
});
