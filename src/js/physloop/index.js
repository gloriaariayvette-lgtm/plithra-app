/**
 * index.js — Public entry point for the ReelRoom physloop numeric listener modules.
 */

export {
  CONSTANTS,
  DEFAULT_BATCH_SIZE,
  MAX_BATCH,
  PROCESSOR_NAME,
  PhysloopFeatures,
  SAMPLE_FIELDS,
  breathing,
  buildAudioPayload,
  db,
  formatSample,
  frameRms,
  isValidSample,
  roundTo,
} from './physloop-features.js';

export {
  DEFAULT_AUDIO_CONSTRAINTS,
  createBrowserAudioAdapter,
} from './physloop-audio-adapter.js';

export {
  DEFAULTS,
  PhysloopController,
  attachBrowserLifecycle,
  createDefaultClock,
  createPhysloopController,
} from './physloop-controller.js';
