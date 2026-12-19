/**
 * physloop-features.js — Numeric feature extraction re-exports and strict
 * telemetry sample/payload formatting matching the ReelRoom physloop contract
 * and reference.py bounds.
 */

import {
  CONSTANTS,
  PROCESSOR_NAME,
  PhysloopFeatures,
  breathing,
  db,
  frameRms,
  roundTo,
} from './physloop-worklet.js';

export {
  CONSTANTS,
  PROCESSOR_NAME,
  PhysloopFeatures,
  breathing,
  db,
  frameRms,
  roundTo,
};

export const DEFAULT_BATCH_SIZE = 5;
export const MAX_BATCH = 120;

export const SAMPLE_FIELDS = Object.freeze({
  t: Object.freeze([1.0e9, 4.0e9]),
  rms_db: Object.freeze([-160.0, 20.0]),
  breath_bpm: Object.freeze([2.0, 60.0]),
  breath_conf: Object.freeze([0.0, 1.0]),
});

function isFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

/**
 * Format a raw feature sample from the AudioWorklet into a strict 4-field
 * numeric object { t, rms_db, breath_bpm, breath_conf }.
 * Strips any unexpected fields and returns null if required numeric values
 * are missing or out of bounds.
 */
export function formatSample(feature, timestampMs) {
  if (!feature || typeof feature !== 'object') {
    return null;
  }
  const t = roundTo(Number(timestampMs) / 1000, 3);
  const rmsDb = isFiniteNumber(feature.rms_db)
    ? roundTo(Math.max(SAMPLE_FIELDS.rms_db[0], Math.min(SAMPLE_FIELDS.rms_db[1], feature.rms_db)), 2)
    : null;

  if (!isFiniteNumber(t) || rmsDb === null) {
    return null;
  }
  if (t < SAMPLE_FIELDS.t[0] || t > SAMPLE_FIELDS.t[1]) {
    return null;
  }

  let breathBpm = null;
  if (feature.breath_bpm !== null && feature.breath_bpm !== undefined) {
    if (
      isFiniteNumber(feature.breath_bpm) &&
      feature.breath_bpm >= SAMPLE_FIELDS.breath_bpm[0] &&
      feature.breath_bpm <= SAMPLE_FIELDS.breath_bpm[1]
    ) {
      breathBpm = roundTo(feature.breath_bpm, 2);
    } else {
      breathBpm = null;
    }
  }

  let breathConf = 0;
  if (feature.breath_conf !== null && feature.breath_conf !== undefined) {
    if (isFiniteNumber(feature.breath_conf)) {
      const clamped = Math.max(
        SAMPLE_FIELDS.breath_conf[0],
        Math.min(SAMPLE_FIELDS.breath_conf[1], feature.breath_conf),
      );
      breathConf = roundTo(clamped, 3);
    } else {
      return null;
    }
  }

  return {
    t,
    rms_db: rmsDb,
    breath_bpm: breathBpm,
    breath_conf: breathConf,
  };
}

/**
 * Validate a formatted sample strictly matches the 4-field numeric schema.
 */
export function isValidSample(sample) {
  if (!sample || typeof sample !== 'object' || Array.isArray(sample)) {
    return false;
  }
  const keys = Object.keys(sample);
  if (keys.length !== 4) {
    return false;
  }
  for (const key of keys) {
    if (!(key in SAMPLE_FIELDS)) {
      return false;
    }
  }
  if (!isFiniteNumber(sample.t) || sample.t < SAMPLE_FIELDS.t[0] || sample.t > SAMPLE_FIELDS.t[1]) {
    return false;
  }
  if (
    !isFiniteNumber(sample.rms_db) ||
    sample.rms_db < SAMPLE_FIELDS.rms_db[0] ||
    sample.rms_db > SAMPLE_FIELDS.rms_db[1]
  ) {
    return false;
  }
  if (sample.breath_bpm !== null) {
    if (
      !isFiniteNumber(sample.breath_bpm) ||
      sample.breath_bpm < SAMPLE_FIELDS.breath_bpm[0] ||
      sample.breath_bpm > SAMPLE_FIELDS.breath_bpm[1]
    ) {
      return false;
    }
  }
  if (sample.breath_conf !== null) {
    if (
      !isFiniteNumber(sample.breath_conf) ||
      sample.breath_conf < SAMPLE_FIELDS.breath_conf[0] ||
      sample.breath_conf > SAMPLE_FIELDS.breath_conf[1]
    ) {
      return false;
    }
  }
  return true;
}

/**
 * Build the POST /api/physloop/audio payload strictly containing only:
 * { source: 'iphone', app: 'reelroom', fg: 1, samples: [...] }.
 */
export function buildAudioPayload(samples, { source = 'iphone', app = 'reelroom', fg = 1 } = {}) {
  return {
    source,
    app,
    fg,
    samples: samples.map((s) => ({
      t: s.t,
      rms_db: s.rms_db,
      breath_bpm: s.breath_bpm,
      breath_conf: s.breath_conf,
    })),
  };
}
