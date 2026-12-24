/**
 * The pluggable TTS engine contract.
 *
 * Engines are constructed with the shared AudioContext and return an
 * `AudioBuffer` rather than a bare Float32Array, because some engines yield
 * WAV or encoded data that needs a context to turn into samples. A uniform
 * AudioBuffer also makes all downstream glitch and granular code rate-agnostic
 * via `buffer.sampleRate`.
 */

/** Source of truth for engine ids; src/state.ts re-exports it. */
export type EngineId = 'sam' | 'mespeak' | 'kokoro';

/** A single phoneme with optional stress, in the engine's own alphabet. */
export interface PhonemeToken {
  /** Phoneme code, e.g. 'IY', 'B', 'T' (SAM alphabet). */
  p: string;
  /** Stress digit 0-8 ('' = none). SAM stress markers. */
  stress?: string;
  /** Classification for class-constrained corruption. */
  cls?: 'vowel' | 'consonant' | 'punct';
}

export interface VoiceParams {
  /** 0..255 SAM pitch (higher = lower voice in SAM's scale). */
  pitch: number;
  /** Speech rate. */
  speed: number;
  /** SAM mouth (formant) 0..255. */
  mouth: number;
  /** SAM throat 0..255. */
  throat: number;
  /** Engine-specific variant key (e.g. mespeak 'klatt'/'whisper'). */
  variant?: string;
}

export interface Utterance {
  text: string;
  params: VoiceParams;
  /** If set, `text` is already a phoneme string for the engine. */
  phonetic?: boolean;
}

export interface SynthResult {
  buffer: AudioBuffer;
  /** Phoneme tokens if the engine could produce them (SAM/eSpeak). */
  phonemes?: PhonemeToken[];
}

export interface EngineCapabilities {
  /** Can accept/emit phoneme-level input (enables symbolic glitch). */
  phonemes: boolean;
  /** Voice param keys this engine honors. */
  params: (keyof VoiceParams)[];
  /** Selectable voice variants (mespeak: klatt, croak, whisper, m1-m7, f1-f5). */
  variants?: string[];
  /** True if loading requires network / large download (Kokoro). */
  heavy?: boolean;
}

export interface TTSEngine {
  readonly id: EngineId;
  readonly label: string;
  readonly caps: EngineCapabilities;
  /** Idempotent; resolves when ready. May throw on failure. */
  load(): Promise<void>;
  /** True once `load()` has succeeded. */
  readonly ready: boolean;
  /** Synthesize text (or a phoneme string if utterance.phonetic). */
  synthesize(u: Utterance): Promise<SynthResult>;
  /** Convert plain text to this engine's phoneme tokens, if supported. */
  textToPhonemes?(text: string): PhonemeToken[];
  /** Synthesize directly from (possibly corrupted) phoneme tokens. */
  synthesizePhonemes?(tokens: PhonemeToken[], params: VoiceParams): Promise<SynthResult>;
}
