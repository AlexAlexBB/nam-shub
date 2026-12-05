/**
 * The voice-character vocabulary.
 *
 * A preset describes a voice, not a board: engine, voice params and (when it
 * differs from the default) the glitch/granular character. Effects racks,
 * sequencer programs and visual flags are board-level, so a preset can be
 * stamped onto a single pad without disturbing the rest of the board.
 *
 * `speed` follows the app-wide convention: 0..255, higher = faster. SamEngine
 * inverts to SAM's native scale (255 - ui) internally; do not pre-invert here.
 *
 * `glitch` / `granular` are omitted where a preset leaves them at their
 * defaults, so an absent field means "whatever `defaultGlitch()` /
 * `defaultGranular()` says" rather than an explicit override.
 *
 * Entries are shared module-level objects: clone (`{ ...preset.params }`) before
 * writing a preset onto a pad, never assign the nested objects by reference.
 */

import type { VoiceParams } from '../tts/types';
import type { EngineId, GlitchState, GranularState } from '../state';

export interface VoicePreset {
  /** Stable kebab-case key; persisted in boards, so never renamed casually. */
  id: string;
  label: string;
  engineId: EngineId;
  params: VoiceParams;
  /** Omitted when the glitch block is at its defaults. */
  glitch?: GlitchState;
  /** Omitted when the granular block is at its defaults. */
  granular?: GranularState;
}

export const VOICE_PRESETS: VoicePreset[] = [
  /* Clean, intelligible computer voices (no glitch) */
  {
    // The clean reference voice: SAM, calibrated and composed.
    id: 'perfect-paul',
    label: 'PERFECT PAUL',
    engineId: 'sam',
    params: { pitch: 64, speed: 183, mouth: 128, throat: 128 },
  },
  {
    // Intelligible eSpeak/Klatt formant voice, the classic computer-TTS sound.
    id: 'clean-standard',
    label: 'CLEAN · STANDARD UNIT',
    engineId: 'mespeak',
    params: { pitch: 64, speed: 74, mouth: 128, throat: 128, variant: 'klatt' },
  },
  {
    // Clean female operator (eSpeak f3).
    id: 'clean-operator-f',
    label: 'CLEAN · OPERATOR F',
    engineId: 'mespeak',
    params: { pitch: 150, speed: 80, mouth: 128, throat: 128, variant: 'f3' },
  },
  {
    // Clean male technician (eSpeak m3), a touch deeper and slower.
    id: 'clean-technician-m',
    label: 'CLEAN · TECHNICIAN M',
    engineId: 'mespeak',
    params: { pitch: 36, speed: 70, mouth: 128, throat: 128, variant: 'm3' },
  },
  {
    // Tannoy/PA announcer: clean SAM, slightly tightened throat.
    id: 'clean-pa-announcer',
    label: 'CLEAN · PA ANNOUNCER',
    engineId: 'sam',
    params: { pitch: 70, speed: 173, mouth: 128, throat: 120 },
  },
  {
    // Modern neural voice, the cleanest human-sounding reading.
    // Kokoro downloads its model on first use (needs network).
    id: 'clean-neural-voice',
    label: 'CLEAN · NEURAL VOICE [DL]',
    engineId: 'kokoro',
    params: { pitch: 64, speed: 72, mouth: 128, throat: 128, variant: 'af_heart' },
  },

  /* Training evolution: four epochs, each closer to speech */
  {
    // Stage 1: sustained looping phoneme noise (mmmmm / ahhhh / shshsh), no words.
    id: 'epoch-0-chaos',
    label: 'EPOCH 0 · CHAOS',
    engineId: 'sam',
    params: { pitch: 38, speed: 135, mouth: 188, throat: 86 },
    glitch: {
      intensity: 0.95,
      stutter: 0.6,
      drop: 0.05,
      shuffle: 0.32,
      substitute: 0.92,
      bitcrushGlitch: 0.2,
      granular: 0,
      reseed: true,
    },
  },
  {
    // Stage 2: vowels and consonants separate, still pre-verbal babble.
    id: 'epoch-1-babble',
    label: 'EPOCH 1 · BABBLE',
    engineId: 'sam',
    params: { pitch: 46, speed: 147, mouth: 170, throat: 98 },
    glitch: {
      intensity: 0.72,
      stutter: 0.5,
      drop: 0.04,
      shuffle: 0.12,
      substitute: 0.55,
      bitcrushGlitch: 0.12,
      granular: 0,
      reseed: true,
    },
  },
  {
    // Stage 3: small words emerge, choppy and mispronounced.
    id: 'epoch-2-proto-words',
    label: 'EPOCH 2 · PROTO-WORDS',
    engineId: 'sam',
    params: { pitch: 56, speed: 160, mouth: 148, throat: 116 },
    glitch: {
      intensity: 0.42,
      stutter: 0.4,
      drop: 0,
      shuffle: 0,
      substitute: 0.2,
      bitcrushGlitch: 0.05,
      granular: 0,
      reseed: true,
    },
  },
  {
    // Stage 4: basically intelligible, with the faintest tremor of its origins.
    id: 'epoch-3-nearly-human',
    label: 'EPOCH 3 · NEARLY HUMAN',
    engineId: 'sam',
    params: { pitch: 64, speed: 173, mouth: 128, throat: 128 },
    glitch: {
      intensity: 0.16,
      stutter: 0.12,
      drop: 0,
      shuffle: 0,
      substitute: 0.05,
      bitcrushGlitch: 0,
      granular: 0,
      reseed: true,
    },
  },

  /* Character voices */
  {
    // Monotone SAM, hollow and telephonic.
    id: 'dial-tone-oracle',
    label: 'DIAL-TONE ORACLE',
    engineId: 'sam',
    params: { pitch: 82, speed: 179, mouth: 108, throat: 152 },
    glitch: {
      intensity: 0.08,
      stutter: 0,
      drop: 0,
      shuffle: 0,
      substitute: 0,
      bitcrushGlitch: 0,
      granular: 0,
      reseed: true,
    },
  },
  {
    // Subterranean interrogator: the lowest pitch and widest throat in the set,
    // delivered briskly (speed 201 is faster than the 183 reference). Minimal glitch.
    id: 'deep-state',
    label: 'DEEP STATE',
    engineId: 'sam',
    params: { pitch: 124, speed: 201, mouth: 150, throat: 205 },
    glitch: {
      intensity: 0.06,
      stutter: 0,
      drop: 0,
      shuffle: 0,
      substitute: 0,
      bitcrushGlitch: 0,
      granular: 0,
      reseed: true,
    },
  },
  {
    // High, thin, nervous witness: helium formants from the wide mouth. Speed
    // 143 is slower than the 183 reference.
    id: 'helium-witness',
    label: 'HELIUM WITNESS',
    engineId: 'sam',
    params: { pitch: 26, speed: 143, mouth: 205, throat: 78 },
    glitch: {
      intensity: 0.14,
      stutter: 0.22,
      drop: 0,
      shuffle: 0,
      substitute: 0,
      bitcrushGlitch: 0,
      granular: 0,
      reseed: true,
    },
  },
  {
    // Eerie shortwave numbers station: clean female monotone, thin.
    id: 'numbers-station',
    label: 'NUMBERS STATION',
    engineId: 'mespeak',
    params: { pitch: 120, speed: 88, mouth: 128, throat: 128, variant: 'f1' },
  },
  {
    // Warbly lo-fi tape with a slight tremor.
    id: 'degraded-cassette',
    label: 'DEGRADED CASSETTE',
    engineId: 'mespeak',
    params: { pitch: 60, speed: 80, mouth: 128, throat: 128, variant: 'klatt' },
    glitch: {
      intensity: 0.25,
      stutter: 0.15,
      drop: 0,
      shuffle: 0,
      substitute: 0,
      bitcrushGlitch: 0.25,
      granular: 0,
      reseed: true,
    },
  },
  {
    // Shimmering and metallic: thin mouth, glassy.
    id: 'glass-choir',
    label: 'GLASS CHOIR',
    engineId: 'sam',
    params: { pitch: 60, speed: 185, mouth: 90, throat: 120 },
    glitch: {
      intensity: 0.08,
      stutter: 0,
      drop: 0,
      shuffle: 0,
      substitute: 0,
      bitcrushGlitch: 0,
      granular: 0,
      reseed: true,
    },
  },
  {
    // Speech dissolved into a dense, pitch-scattered grain cloud, like an insect swarm.
    id: 'the-swarm',
    label: 'THE SWARM',
    engineId: 'sam',
    params: { pitch: 64, speed: 189, mouth: 110, throat: 140 },
    glitch: {
      intensity: 0.2,
      stutter: 0,
      drop: 0,
      shuffle: 0,
      substitute: 0,
      bitcrushGlitch: 0,
      granular: 0.6,
      reseed: true,
    },
    granular: {
      enabled: true,
      grainSize: 60,
      density: 85,
      spray: 0.5,
      pitchJitter: 5,
      reverseProb: 0.4,
      freeze: false,
    },
  },
  {
    // Skipping, jammed playback: words intact but caught in a CD-skip loop.
    // reseed:false asks for a rolling seed so the skip lands somewhere new each
    // utterance. Inert here: RenderQueue always passes an explicit text-derived
    // seed, which wins over both branches in GlitchEngine.render.
    id: 'broken-record',
    label: 'BROKEN RECORD',
    engineId: 'sam',
    params: { pitch: 64, speed: 183, mouth: 128, throat: 128 },
    glitch: {
      intensity: 0.5,
      stutter: 0.65,
      drop: 0,
      shuffle: 0,
      substitute: 0,
      bitcrushGlitch: 0.25,
      granular: 0,
      reseed: false,
    },
  },
  {
    // Intimate, breathy whisper.
    id: 'the-confessor',
    label: 'THE CONFESSOR',
    engineId: 'mespeak',
    params: { pitch: 70, speed: 70, mouth: 128, throat: 128, variant: 'whisper' },
    glitch: {
      intensity: 0.1,
      stutter: 0.1,
      drop: 0,
      shuffle: 0,
      substitute: 0,
      bitcrushGlitch: 0,
      granular: 0,
      reseed: true,
    },
  },
  {
    // The machine losing its mind. At intensity 0 the macro gates off every
    // stage and the preset would render as clean SAM, so it is pinned at 0.85,
    // between TRAINING DAY ZERO (0.55) and PHONEME SOUP (1.0).
    id: 'meltdown',
    label: 'MELTDOWN',
    engineId: 'sam',
    params: { pitch: 60, speed: 183, mouth: 128, throat: 128 },
    glitch: {
      intensity: 0.85,
      stutter: 0.8,
      drop: 0.1,
      shuffle: 0.2,
      substitute: 0.6,
      bitcrushGlitch: 0.3,
      granular: 0,
      reseed: true,
    },
  },

  /* Glitched voices */
  {
    // A passable human imitation with a metallic tell.
    id: 'replicant',
    label: 'REPLICANT',
    engineId: 'sam',
    params: { pitch: 58, speed: 185, mouth: 140, throat: 110 },
    glitch: {
      intensity: 0.18,
      stutter: 0.08,
      drop: 0,
      shuffle: 0,
      substitute: 0.1,
      bitcrushGlitch: 0,
      granular: 0,
      reseed: true,
    },
  },
  {
    // Undertrained-model soup: heavy drift and phoneme substitution.
    id: 'training-day-zero',
    label: 'TRAINING DAY ZERO',
    engineId: 'sam',
    params: { pitch: 80, speed: 191, mouth: 100, throat: 160 },
    glitch: {
      intensity: 0.55,
      stutter: 0,
      drop: 0.35,
      shuffle: 0.2,
      substitute: 0.6,
      bitcrushGlitch: 0.3,
      granular: 0,
      reseed: true,
    },
  },
  {
    // Maximum phoneme decomposition: glitch + granular cloud.
    id: 'phoneme-soup',
    label: 'PHONEME SOUP',
    engineId: 'sam',
    params: { pitch: 72, speed: 195, mouth: 90, throat: 200 },
    glitch: {
      intensity: 1,
      stutter: 0.8,
      drop: 0.5,
      shuffle: 0.85,
      substitute: 0.9,
      bitcrushGlitch: 0.6,
      granular: 1,
      reseed: true,
    },
    granular: {
      enabled: true,
      grainSize: 45,
      density: 60,
      spray: 0.7,
      pitchJitter: 7,
      reverseProb: 0.4,
      freeze: false,
    },
  },
  {
    // Sustained, droning carrier: frozen grains under a narrow mouth.
    id: 'carrier-wave',
    label: 'CARRIER WAVE',
    engineId: 'sam',
    params: { pitch: 96, speed: 165, mouth: 70, throat: 220 },
    glitch: {
      intensity: 0.12,
      stutter: 0,
      drop: 0,
      shuffle: 0,
      substitute: 0,
      bitcrushGlitch: 0,
      granular: 0.4,
      reseed: true,
    },
    granular: {
      enabled: true,
      grainSize: 140,
      density: 18,
      spray: 0.35,
      pitchJitter: 2,
      reverseProb: 0.1,
      freeze: true,
    },
  },
];

const BY_ID = new Map(VOICE_PRESETS.map((p) => [p.id, p]));

export function presetById(id: string): VoicePreset | undefined {
  return BY_ID.get(id);
}

/** The pad fields a preset sets, ready to patch onto a pad. */
export interface PresetFields {
  engineId: EngineId;
  params: VoiceParams;
  glitch: GlitchState | undefined;
  granular: GranularState | undefined;
}

/**
 * Every nested block is copied: the preset table is a shared module-level
 * singleton, and aliasing it would let one pad's pitch slider rewrite every
 * other pad using the same preset.
 *
 * A preset that names no glitch or granular block means the default one, so
 * stamping a clean voice over a mangled pad has to clean it up. Cleared to
 * `undefined` rather than to an explicit default object, so the pad still
 * serializes sparsely.
 */
export function presetFields(preset: VoicePreset): PresetFields {
  return {
    engineId: preset.engineId,
    params: { ...preset.params },
    glitch: preset.glitch ? { ...preset.glitch } : undefined,
    granular: preset.granular ? { ...preset.granular } : undefined,
  };
}
