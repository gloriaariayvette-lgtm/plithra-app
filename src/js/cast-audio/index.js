/**
 * index.js — Public entry point for the ReelRoom digital film cast audio modules.
 *
 * Straightforward ESM imports for both `src/reel.html` and standalone
 * loopback laptop bookmark senders.
 */

export {
  CHUNK_BYTES,
  CHUNK_SAMPLES,
  CHUNK_SECONDS,
  CastAudioPcmResampler,
  CastAudioWorkletProcessor,
  PROCESSOR_NAME,
  TARGET_SAMPLE_RATE,
  downmixToMono,
  floatToInt16,
} from './cast-audio-worklet.js';

export {
  CAST_AUDIO_PATH,
  DISPLAY_MEDIA_CONSTRAINTS,
  NO_AUDIO_TRACK_GUIDANCE,
  createCastAudioSender,
  createEpochSeqGenerator,
  extractProvidedAudioTrack,
} from './cast-audio-sender.js';
