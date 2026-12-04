/**
 * SAM (Software Automatic Mouth) engine adapter: the always-available,
 * pure-JS, fully offline robot voice that the other engines fall back to. The sam-js API used here:
 *   - `buf32(text, phonetic?)` returns raw Float32Array samples at 22050 Hz mono.
 *   - `SamJs.convert(text)` returns a SAM phoneme string (the reciter).
 */

import SamJs from 'sam-js';
import type {
  TTSEngine,
  Utterance,
  SynthResult,
  PhonemeToken,
  VoiceParams,
  EngineCapabilities,
} from './types';
import { tokenizeSam, serializeSam } from '../glitch/phonemes';
import { writeChannel } from '../util/audio';

const SAM_RATE = 22050;

// UI params and SAM's native params both use 0..255, so they are clamped, not scaled.
function samOpts(params: VoiceParams, phonetic: boolean) {
  return {
    phonetic,
    singmode: false,
    pitch: clamp(params.pitch, 0, 255),
    speed: samNativeSpeed(params.speed),
    mouth: clamp(params.mouth, 0, 255),
    throat: clamp(params.throat, 0, 255),
  };
}

function clamp(n: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, Math.round(n)));
}

/**
 * Normalize the rate param so higher always means faster, consistent with
 * meSpeak and Kokoro. SAM's native "speed" is a per-frame duration counter
 * where higher means slower, so it is inverted: native = 255 - ui, clamped to a
 * usable range.
 */
function samNativeSpeed(uiSpeed: number): number {
  return clamp(255 - clamp(uiSpeed, 0, 255), 16, 240);
}

export class SamEngine implements TTSEngine {
  readonly id = 'sam' as const;
  readonly label = 'SAM // 1982 BASELINE';
  readonly caps: EngineCapabilities = {
    phonemes: true,
    params: ['pitch', 'speed', 'mouth', 'throat'],
  };
  ready = false;

  constructor(private ctx: AudioContext) {}

  async load(): Promise<void> {
    this.ready = true;
  }

  private toBuffer(samples: Float32Array): AudioBuffer {
    const buf = this.ctx.createBuffer(1, Math.max(1, samples.length), SAM_RATE);
    writeChannel(buf, 0, samples);
    return buf;
  }

  textToPhonemes(text: string): PhonemeToken[] {
    const phon = (SamJs as unknown as { convert: (t: string) => string }).convert(text);
    return tokenizeSam(typeof phon === 'string' ? phon : '');
  }

  async synthesize(u: Utterance): Promise<SynthResult> {
    const sam = new SamJs(samOpts(u.params, !!u.phonetic));
    const raw = sam.buf32(u.text, u.phonetic);
    if (raw === false || typeof raw === 'boolean') {
      throw new Error(`SAM failed to synthesize: "${u.text}"`);
    }
    const samples = raw as Float32Array;
    const phonemes = u.phonetic ? tokenizeSam(u.text) : this.textToPhonemes(u.text);
    return { buffer: this.toBuffer(samples), phonemes };
  }

  async synthesizePhonemes(tokens: PhonemeToken[], params: VoiceParams): Promise<SynthResult> {
    const phonemeStr = serializeSam(tokens);
    const sam = new SamJs(samOpts(params, true));
    const raw = sam.buf32(phonemeStr, true);
    if (raw === false || typeof raw === 'boolean') {
      // Corrupted phoneme strings can be unspeakable; the glitch engine falls back to plain text.
      throw new Error('SAM rejected phoneme stream');
    }
    return { buffer: this.toBuffer(raw as Float32Array), phonemes: tokens };
  }
}
