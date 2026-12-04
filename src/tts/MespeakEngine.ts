/**
 * meSpeak (Modular eSpeak) engine adapter: an optional, pure-JS, fully offline
 * formant synth that adds variety (Klatt voices, croak, whisper, m/f variants)
 * on top of the SAM baseline.
 *
 * The meSpeak API used here (checked against mespeak 2.0.2):
 *   - `meSpeak.loadConfig(objOrUrl)` loads synchronously when passed an object
 *     (the URL branch needs XMLHttpRequest, which is avoided by importing the
 *     JSON).
 *   - `meSpeak.loadVoice(objOrUrl, cb)` likewise loads synchronously from an
 *     object; `cb(success, voice_id)` fires immediately.
 *   - `meSpeak.speak(text, opts)` with a truthy `rawdata` returns audio instead
 *     of playing it. `rawdata:'buffer'` returns a Node.js `Buffer` and `'array'`
 *     returns a byte array, neither of which suits the browser. The default
 *     branch (any truthy value that is not a recognised format string, e.g.
 *     `rawdata:true`) returns a plain ArrayBuffer holding an 8-bit-PCM WAV,
 *     which is what this adapter uses.
 *
 * Assets: the config and en voice ship as JSON inside the package. With
 * `resolveJsonModule` on they are imported as objects and handed to loadConfig
 * and loadVoice directly, so there is no network or XHR and it works offline and
 * under Vite bundling.
 *   - config: 'mespeak/src/mespeak_config.json'
 *   - voice:  'mespeak/voices/en/en.json'
 *
 * Param mapping (VoiceParams use 0..255 SAM-style ranges):
 *   pitch 0..255  ->  meSpeak pitch 0..100   (round(pitch / 255 * 100); meSpeak
 *                     default is 50. Higher means a higher voice, the opposite
 *                     of SAM, where higher pitch means a lower voice. Each
 *                     engine keeps its own feel.)
 *   speed 0..255  ->  meSpeak speed 80..400 words/min  (linear; meSpeak default
 *                     is 175 wpm. Clamped into eSpeak's usable range so the
 *                     extremes stay intelligible.)
 *   amplitude fixed at 100; wordgap left at default 0.
 *   variant: passed through verbatim (klatt/klatt2/klatt3/croak/whisper, m1-m7, f1-f5).
 */

import type { TTSEngine, Utterance, SynthResult, EngineCapabilities } from './types';
import { stripWavHeader } from '../util/wav';
import { writeChannel } from '../util/audio';
import { normalizeForEspeak } from './normalize';

// meSpeak ships no type declarations and resolves to an untyped JS module, which
// cannot be augmented with `declare module`. The dynamic import is instead typed
// at the call site by casting the module record to this narrow surface, which
// keeps the boundary type-safe without an ambient .d.ts.
interface MeSpeakSpeakOptions {
  rawdata?: boolean | 'array' | 'base64' | 'buffer' | 'mime';
  variant?: string;
  pitch?: number;
  speed?: number;
  amplitude?: number;
  wordgap?: number;
  voice?: string;
}
interface MeSpeak {
  loadConfig(config: object): void;
  loadVoice(voice: object, cb?: (success: boolean, id: string) => void): void;
  speak(text: string, opts: MeSpeakSpeakOptions): ArrayBuffer | null;
  isConfigLoaded(): boolean;
  isVoiceLoaded(voice: string): boolean;
}
interface VoiceModule {
  voice_id: string;
}

const DEFAULT_VARIANT = 'klatt';

/** pitch 0..255 -> meSpeak 0..100 (default 50). */
function mapPitch(pitch: number): number {
  const p = Math.max(0, Math.min(255, pitch));
  return Math.round((p / 255) * 100);
}

/** speed 0..255 -> meSpeak words/min, clamped to eSpeak's usable 80..400 range. */
function mapSpeed(speed: number): number {
  const s = Math.max(0, Math.min(255, speed));
  return Math.round(80 + (s / 255) * (400 - 80));
}

export class MespeakEngine implements TTSEngine {
  readonly id = 'mespeak' as const;
  readonly label = 'eSPEAK // KLATT FORMANT';
  readonly caps: EngineCapabilities = {
    phonemes: false,
    params: ['pitch', 'speed'],
    variants: ['klatt', 'klatt2', 'klatt3', 'croak', 'whisper', 'm1', 'm3', 'f1', 'f3'],
  };
  ready = false;

  private meSpeak: MeSpeak | null = null;
  private loadPromise: Promise<void> | null = null;

  constructor(private ctx: AudioContext) {}

  /** Resolves once config and en voice are loaded; throws on failure. Safe to call repeatedly. */
  load(): Promise<void> {
    if (this.ready) return Promise.resolve();
    if (this.loadPromise) return this.loadPromise;

    this.loadPromise = (async () => {
      // Dynamic imports so meSpeak and its JSON assets are code-split into a
      // lazy chunk that only loads when this engine is selected.
      const [meSpeakMod, configMod, voiceMod] = await Promise.all([
        // `mespeak` is an untyped JS module; the @ts-expect-error keeps the
        // implicit any contained to this one line.
        // @ts-expect-error - mespeak ships no type declarations
        import('mespeak') as Promise<{ default?: MeSpeak } & MeSpeak>,
        import('mespeak/src/mespeak_config.json'),
        import('mespeak/voices/en/en.json'),
      ]);

      const meSpeak = (meSpeakMod.default ?? meSpeakMod) as MeSpeak;
      const config = (configMod as { default?: object }).default ?? configMod;
      const voice = ((voiceMod as { default?: VoiceModule }).default ?? voiceMod) as VoiceModule;
      const voiceId = voice.voice_id; // "en/en"

      // meSpeak is a module-level singleton: loading config or voice writes into
      // an emscripten virtual FS that throws "Can't overwrite object" on a second
      // load. The isLoaded checks make repeated instances safe.
      if (!meSpeak.isConfigLoaded()) meSpeak.loadConfig(config as object);

      if (!meSpeak.isVoiceLoaded(voiceId)) {
        // meSpeak 2.0.2's loadVoice(object) always calls back with success=false,
        // even on success (it only sets success=true for the URL path), so the
        // callback flag is ignored and isVoiceLoaded() is checked instead.
        meSpeak.loadVoice(voice as unknown as object);
      }

      if (!meSpeak.isConfigLoaded()) throw new Error('meSpeak: config not loaded');
      if (!meSpeak.isVoiceLoaded(voiceId)) throw new Error('meSpeak: en voice failed to load');

      this.meSpeak = meSpeak;
      this.ready = true;
    })();

    // On failure, clear the cached promise so a later attempt can retry.
    this.loadPromise.catch(() => {
      this.loadPromise = null;
    });

    return this.loadPromise;
  }

  async synthesize(u: Utterance): Promise<SynthResult> {
    if (!this.meSpeak || !this.ready) {
      throw new Error('MespeakEngine.synthesize called before load()');
    }

    const variant = u.params.variant ?? DEFAULT_VARIANT;
    // Lowercased so eSpeak reads all-caps words instead of spelling the common
    // initialisms among them out letter by letter. See ./normalize.
    // `rawdata: true` gives a plain ArrayBuffer (8-bit PCM WAV), which is
    // browser-safe.
    const raw = this.meSpeak.speak(normalizeForEspeak(u.text), {
      rawdata: true,
      variant,
      pitch: mapPitch(u.params.pitch),
      speed: mapSpeed(u.params.speed),
      amplitude: 100,
    });

    if (!raw || !(raw instanceof ArrayBuffer) || raw.byteLength <= 44) {
      throw new Error(`meSpeak failed to synthesize: "${u.text}"`);
    }

    // Parse the WAV here rather than with decodeAudioData. meSpeak's multipart
    // path (long text) can emit WAV header fields (data size, and occasionally a
    // corrupt fmt chunk) that make the browser decoder compute a bogus, zero or
    // over-large frame count and throw "Invalid array length". stripWavHeader
    // clamps the data length and guards channel count and rate.
    const decoded = stripWavHeader(raw);
    if (!decoded || decoded.pcm.length === 0) {
      throw new Error(`meSpeak produced an undecodable buffer: "${u.text}"`);
    }
    // Keep the sample rate inside AudioBuffer's valid range (meSpeak gives about 22050).
    const sr =
      decoded.sampleRate >= 3000 && decoded.sampleRate <= 384000 ? decoded.sampleRate : 22050;
    const buf = this.ctx.createBuffer(1, decoded.pcm.length, sr);
    writeChannel(buf, 0, decoded.pcm);
    return { buffer: buf };
  }
}
