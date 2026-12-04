/**
 * Turns a clean utterance into glitched syllables and phonemes, the sound of an
 * undertrained or decaying speech model. It works in two stages:
 *
 *   1. Symbolic (phoneme-capable engines only): corrupt the phoneme plan with
 *      the pure ops in ./corrupt, then re-synthesise. This is where the
 *      "g-g-glitch", dropped syllables, misheard phonemes and CD-skip looping
 *      come from. Corrupted phoneme strings can be unspeakable, so this stage
 *      falls back to plain text synthesis on failure.
 *
 *   2. Buffer: mangle the resulting AudioBuffer offline with slice-stutter,
 *      optional bitcrush / sample-rate reduction, and granular resynthesis.
 *      This is the baked-in, rendered glitch; the live ringmod and bitcrush
 *      AudioNodes live in the effects rack.
 *
 * Determinism: with `glitch.reseed === true` the seed is derived from the text,
 * so the same text and settings always sound identical. With reseed false a
 * rolling per-instance counter is used so repeated utterances keep evolving.
 * Callers that own their determinism (a sequencer step that must re-render
 * bit-identically) can pass an explicit seed to `render`, which replaces both.
 */

import type { TTSEngine, VoiceParams, PhonemeToken, SynthResult } from '../tts/types';
import type { GlitchState, GranularState } from '../state';
import { clamp01 } from '../util/math';
import { makeRng, seedFromString, type Rng } from '../util/rng';
import { decay, stutter, drop, shuffle, substitute, elongate, repeatRuns } from './corrupt';
import { granularRender, type GranularOptions } from '../audio/granular';

// Re-exported so callers deriving a step seed from text can import it alongside
// the engine.
export { seedFromString } from '../util/rng';

export interface GlitchRenderResult {
  buffer: AudioBuffer;
  phonemes?: PhonemeToken[];
}

/** Cap corrupted phoneme growth so extreme presets stay performable. */
const MAX_TOKEN_GROWTH = 3.5;

/** Latch for the symbolic-stage warning; see `synthesize`. */
let warnedSymbolic = false;

export class GlitchEngine {
  /** Rolling seed used when glitch.reseed is false (keeps evolving). */
  private rollingSeed = 0x1234abcd;

  constructor(private ctx: AudioContext) {}

  async render(
    engine: TTSEngine,
    text: string,
    params: VoiceParams,
    glitch: GlitchState,
    granular: GranularState,
    seed?: number,
  ): Promise<GlitchRenderResult> {
    // An explicit seed wins over both selections and short-circuits before the
    // rolling counter advances, so seeded renders don't perturb unseeded ones.
    const activeSeed =
      seed ??
      (glitch.reseed
        ? seedFromString(text)
        : (this.rollingSeed = (this.rollingSeed + 0x9e3779b1) >>> 0));

    // Separate Rng streams so tweaking buffer settings doesn't reshuffle the
    // symbolic corruption, and vice versa.
    const symbolicRng = makeRng(activeSeed);
    const bufferRng = makeRng((activeSeed ^ 0x5bd1e995) >>> 0);

    const { result, usedTokens } = await this.synthesize(engine, text, params, glitch, symbolicRng);

    const buffer = this.applyBufferGlitch(result.buffer, glitch, granular, bufferRng);

    return { buffer, phonemes: usedTokens ?? result.phonemes };
  }

  /** Symbolic stage: corrupt and resynthesise the phonemes, or fall back to plain synthesis. */
  private async synthesize(
    engine: TTSEngine,
    text: string,
    params: VoiceParams,
    glitch: GlitchState,
    rng: Rng,
  ): Promise<{ result: SynthResult; usedTokens?: PhonemeToken[] }> {
    const canSymbolic =
      typeof engine.textToPhonemes === 'function' &&
      typeof engine.synthesizePhonemes === 'function' &&
      this.hasSymbolicActivity(glitch);

    if (canSymbolic) {
      try {
        const tokens = engine.textToPhonemes!(text);
        if (tokens.length > 0) {
          const corrupted = this.corruptTokens(tokens, glitch, rng);
          const result = await engine.synthesizePhonemes!(corrupted, params);
          return { result, usedTokens: corrupted };
        }
      } catch (err) {
        // Corrupted phonemes can be unspeakable, so falling through to plain
        // text is the designed path, not a fault. A symbolic stage that fails
        // every time would silently drop the glitch character, so warn once per
        // process (this runs per utterance, and a loop would flood the console).
        if (!warnedSymbolic) {
          warnedSymbolic = true;
          console.warn('[nam-shub] symbolic glitch stage unavailable, using plain synthesis', err);
        }
      }
    }

    const result = await engine.synthesize({ text, params });
    return { result };
  }

  /** Symbolic corruption runs whenever the intensity macro is open at all. */
  private hasSymbolicActivity(g: GlitchState): boolean {
    return g.intensity > 0;
  }

  /**
   * Apply the symbolic corruption ops. `intensity` (k) is the master scaler.
   *
   * Two modes:
   *  - If any component slider is dialed in, the components drive the result
   *    exactly, with no extra auto-degradation, so designed presets get the
   *    artefacts they ask for.
   *  - If all components are 0, the bare intensity knob alone drives the
   *    composite `decay` macro (the escalating "phoneme soup").
   *
   * The micro-tremor slider (`stutter`) is the model's repetition disfluency,
   * so it drives three linked artefacts: stutter (re-articulation "ma-ma-ma"),
   * elongate (sustained continuants "mmmmm"/"ahhhh") and repeatRuns (looped runs
   * "manmanman"), which together give the early-training babble texture.
   */
  private corruptTokens(tokens: PhonemeToken[], g: GlitchState, rng: Rng): PhonemeToken[] {
    const k = clamp01(g.intensity);
    const subP = clamp01(g.substitute) * k;
    const stutterP = clamp01(g.stutter) * k;
    const dropP = clamp01(g.drop) * k;
    const shuffleW = 1 + Math.round(clamp01(g.shuffle) * k * 4);
    const anyComponent = g.substitute > 0 || g.stutter > 0 || g.shuffle > 0 || g.drop > 0;

    let out = tokens;
    if (subP > 0) out = substitute(out, rng, subP, true);
    if (stutterP > 0) {
      // These stack multiplicatively, so keep each modest (low reps/runs):
      // length stays performable and the babble comes from character, not bulk.
      out = stutter(out, rng, stutterP, 2);
      out = elongate(out, rng, stutterP * 0.5, 1 + Math.round(k * 2));
      out = repeatRuns(out, rng, stutterP * 0.4, 3);
    }
    if (shuffleW > 1) out = shuffle(out, rng, shuffleW);
    if (dropP > 0) out = drop(out, rng, dropP);

    // Bare-intensity fallback: with no components dialed, the macro is the soup.
    if (!anyComponent) out = decay(out, rng, k);

    // Safety cap: stutter, elongate and repeatRuns compound multiplicatively, so
    // at extreme settings a sentence could balloon into minutes of babble. Cap
    // the stream to a multiple of the original; the babble is non-lexical, so
    // truncating it is harmless.
    const cap = Math.max(12, Math.round(tokens.length * MAX_TOKEN_GROWTH));
    if (out.length > cap) out = out.slice(0, cap);
    return out;
  }

  /** Buffer stage: slice stutter, optional bitcrush, and granular resynthesis. Offline and deterministic. */
  private applyBufferGlitch(
    source: AudioBuffer,
    glitch: GlitchState,
    granular: GranularState,
    rng: Rng,
  ): AudioBuffer {
    const k = clamp01(glitch.intensity);
    let buf = source;

    // Slice-level stutter: chop into short slices and occasionally repeat one,
    // the audio-domain echo of the symbolic stutter. Scaled down (0.3) because
    // the symbolic stage already lengthens the stream; this is only a subtle
    // skip on top.
    const sliceProb = clamp01(glitch.stutter) * k * 0.3;
    if (sliceProb > 0) {
      buf = this.sliceStutter(buf, sliceProb, rng);
    }

    // Bit-depth quantisation plus sample-and-hold rate reduction, as offline
    // sample math.
    const crush = clamp01(glitch.bitcrushGlitch) * k;
    if (crush > 0) {
      buf = this.bitcrush(buf, crush);
    }

    const granAmount = clamp01(glitch.granular);
    if (granular.enabled || granAmount > 0) {
      const opts: GranularOptions = {
        grainSize: granular.grainSize,
        density: granular.density,
        // The glitch granular amount nudges spray up even if spray is set low.
        spray: Math.min(1, granular.spray + granAmount * 0.5),
        pitchJitter: granular.pitchJitter,
        reverseProb: granular.reverseProb,
        freeze: granular.freeze,
        rng,
      };
      buf = granularRender(this.ctx, buf, opts);
    }

    return buf;
  }

  /**
   * Chop `source` into ~60ms slices and, with probability `prob`, repeat a
   * slice 1-2 extra times. Lengthens the buffer.
   */
  private sliceStutter(source: AudioBuffer, prob: number, rng: Rng): AudioBuffer {
    const sr = source.sampleRate;
    const sliceLen = Math.max(1, Math.round(0.06 * sr));
    const channels = source.numberOfChannels;
    const nSlices = Math.ceil(source.length / sliceLen);

    // Plan the slice order first, shared across channels for phase coherence.
    // Total growth is capped at 1.6x so this stage never balloons the buffer.
    const maxPlan = Math.ceil(nSlices * 1.6);
    const plan: number[] = [];
    for (let s = 0; s < nSlices && plan.length < maxPlan; s++) {
      plan.push(s);
      if (rng.chance(prob)) {
        const reps = rng.int(1, 2);
        for (let r = 0; r < reps && plan.length < maxPlan; r++) plan.push(s);
      }
    }

    const outLen = plan.length * sliceLen;
    const dest = this.ctx.createBuffer(channels, outLen, sr);
    for (let ch = 0; ch < channels; ch++) {
      const src = source.getChannelData(ch);
      const out = dest.getChannelData(ch);
      for (let i = 0; i < plan.length; i++) {
        const srcStart = plan[i] * sliceLen;
        const outStart = i * sliceLen;
        const n = Math.min(sliceLen, src.length - srcStart);
        for (let j = 0; j < n; j++) out[outStart + j] = src[srcStart + j];
      }
    }
    return dest;
  }

  /**
   * Bit-depth quantisation plus sample-and-hold downsampling. `amount` 0..1 maps
   * to fewer bits and a larger hold window.
   */
  private bitcrush(source: AudioBuffer, amount: number): AudioBuffer {
    const a = clamp01(amount);
    // 16 bits (clean) down to ~3 bits (destroyed).
    const bits = Math.max(2, Math.round(16 - a * 13));
    const levels = Math.pow(2, bits);
    // Hold 1 (none) up to ~12 samples (heavy SR reduction).
    const hold = Math.max(1, Math.round(1 + a * 11));

    const dest = this.ctx.createBuffer(source.numberOfChannels, source.length, source.sampleRate);
    for (let ch = 0; ch < source.numberOfChannels; ch++) {
      const src = source.getChannelData(ch);
      const out = dest.getChannelData(ch);
      let held = 0;
      for (let i = 0; i < src.length; i++) {
        if (i % hold === 0) {
          held = Math.round(src[i] * levels) / levels;
        }
        out[i] = held;
      }
    }
    return dest;
  }
}
