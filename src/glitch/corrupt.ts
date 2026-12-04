/**
 * Pure, deterministic phoneme-stream corruption ops for the glitch engine.
 *
 * Every function returns a new array and never mutates its input tokens. Each
 * takes an injected `Rng`, so the same seed yields the same corruption, which
 * the "reseed from text" path and the unit tests rely on.
 *
 * There is no DOM or audio here: the ops work purely on `PhonemeToken[]` (the
 * SAM alphabet from ./phonemes). This is the symbolic, score-level glitch: a
 * decaying speech model mangling its own phoneme plan before the synth runs.
 */

import type { PhonemeToken } from '../tts/types';
import { clamp01 } from '../util/math';
import { VOWEL_TOKENS, CONSONANT_TOKENS, classOf, isContinuant } from './phonemes';

/** Shallow clone of a token so callers can never alias our internal copies. */
function cloneToken(t: PhonemeToken): PhonemeToken {
  return { p: t.p, stress: t.stress, cls: t.cls };
}

// The subset of `Rng` in src/util/rng.ts that these ops use.
interface RngLike {
  next(): number;
  int(min: number, max: number): number;
  chance(p: number): boolean;
  pick<T>(arr: readonly T[]): T;
}

/**
 * Stutter ("g-g-glitch"). With probability `prob`, repeat a token 1..maxReps
 * extra times. Biased toward consonants and stressed vowels, where real speech
 * disfluency clusters, so the result still reads as speech.
 *
 * Punctuation is never stuttered (a repeated space or pause is just dead air).
 */
export function stutter(
  tokens: readonly PhonemeToken[],
  rng: RngLike,
  prob: number,
  maxReps = 3,
): PhonemeToken[] {
  const p = clamp01(prob);
  const out: PhonemeToken[] = [];
  const reps = Math.max(1, Math.floor(maxReps));
  for (const tok of tokens) {
    out.push(cloneToken(tok));
    if (tok.cls === 'punct' || p === 0) continue;
    // Consonants and stressed vowels are likelier stutter sites.
    const bias = tok.cls === 'consonant' ? 1.5 : tok.stress ? 1.25 : 0.7;
    if (rng.chance(Math.min(1, p * bias))) {
      const n = rng.int(1, reps);
      for (let r = 0; r < n; r++) out.push(cloneToken(tok));
    }
  }
  return out;
}

/**
 * Drop (phoneme dropout). With probability `prob`, delete a token.
 *
 * Punctuation (spaces, pauses, sentence marks) is never dropped. Dropping a
 * space would fuse adjacent words into one unspeakable blob and a dropped '.'
 * loses the phrasing; keeping them preserves the gross rhythm, so the output
 * still parses as decaying speech rather than noise. At least one non-punct
 * token also survives, so the stream is never empty.
 */
export function drop(tokens: readonly PhonemeToken[], rng: RngLike, prob: number): PhonemeToken[] {
  const p = clamp01(prob);
  if (p === 0) return tokens.map(cloneToken);
  const out: PhonemeToken[] = [];
  let keptSpeech = 0;
  for (const tok of tokens) {
    if (tok.cls === 'punct') {
      out.push(cloneToken(tok));
      continue;
    }
    if (rng.chance(p)) continue;
    out.push(cloneToken(tok));
    keptSpeech++;
  }
  // If everything speakable was dropped, keep the first non-punct token so
  // synthesis has something to say.
  if (keptSpeech === 0) {
    const first = tokens.find((t) => t.cls !== 'punct');
    if (first) out.unshift(cloneToken(first));
  }
  return out;
}

/**
 * Shuffle: local permutation within consecutive, non-overlapping windows of
 * `windowSize`. Keeping the disorder local (a few phonemes at a time) keeps it
 * speech-like: syllables get scrambled, not the whole utterance reversed.
 *
 * A Fisher-Yates shuffle per window preserves the multiset of tokens exactly.
 */
export function shuffle(
  tokens: readonly PhonemeToken[],
  rng: RngLike,
  windowSize: number,
): PhonemeToken[] {
  const w = Math.floor(windowSize);
  const out = tokens.map(cloneToken);
  if (w <= 1) return out;
  for (let start = 0; start < out.length; start += w) {
    const end = Math.min(start + w, out.length);
    for (let i = end - 1; i > start; i--) {
      const j = rng.int(start, i);
      const tmp = out[i];
      out[i] = out[j];
      out[j] = tmp;
    }
  }
  return out;
}

/**
 * Substitute (phoneme misrecognition). With probability `prob`, replace a
 * token with a random one. If `classConstrained` (the default), vowels are
 * replaced by vowels and consonants by consonants, preserving syllable
 * structure so it sounds like a mishearing rather than gibberish. Punctuation
 * is never substituted.
 *
 * Stress is preserved on vowel substitutions.
 */
export function substitute(
  tokens: readonly PhonemeToken[],
  rng: RngLike,
  prob: number,
  classConstrained = true,
): PhonemeToken[] {
  const p = clamp01(prob);
  return tokens.map((tok) => {
    if (p === 0 || tok.cls === 'punct') return cloneToken(tok);
    if (!rng.chance(p)) return cloneToken(tok);

    const cls = tok.cls ?? classOf(tok.p);
    let replacement: string;
    if (classConstrained) {
      replacement = cls === 'vowel' ? rng.pick(VOWEL_TOKENS) : rng.pick(CONSONANT_TOKENS);
    } else {
      // Draw from vowels and consonants together.
      replacement = rng.chance(0.5) ? rng.pick(VOWEL_TOKENS) : rng.pick(CONSONANT_TOKENS);
    }
    const newCls = classOf(replacement);
    return {
      p: replacement,
      // Stress only applies to vowels.
      stress: newCls === 'vowel' ? tok.stress : undefined,
      cls: newCls,
    };
  });
}

/**
 * Repeat runs: syllable looping, like a CD skip. With probability `prob`, grab
 * a run of 2..maxRun consecutive tokens starting at the current position and
 * splice an extra copy in.
 *
 * Punctuation can appear inside a copied run, so phrasing rides along, but a
 * run never starts on punctuation.
 */
export function repeatRuns(
  tokens: readonly PhonemeToken[],
  rng: RngLike,
  prob: number,
  maxRun = 4,
): PhonemeToken[] {
  const p = clamp01(prob);
  const maxR = Math.max(2, Math.floor(maxRun));
  const src = tokens.map(cloneToken);
  if (p === 0) return src;
  const out: PhonemeToken[] = [];
  for (let i = 0; i < src.length; i++) {
    const tok = src[i];
    out.push(cloneToken(tok));
    if (tok.cls === 'punct') continue;
    if (rng.chance(p)) {
      const runLen = rng.int(2, maxR);
      const end = Math.min(i + runLen, src.length);
      for (let k = i; k < end; k++) out.push(cloneToken(src[k]));
    }
  }
  return out;
}

/**
 * Elongate: hold a sound (mmmmm, ahhhh, shshsh). With probability `prob`,
 * repeat an eligible continuant token 1..maxExtra times consecutively, like an
 * undertrained speech model that has not learned phoneme durations and just
 * sustains. Only continuants (vowels, nasals, fricatives, liquids, glides) are
 * held; stops and affricates are transient, so they are left alone, as is
 * punctuation.
 *
 * This is the signature texture of the earliest training stages: drawn-out,
 * pulsing phoneme drones.
 */
export function elongate(
  tokens: readonly PhonemeToken[],
  rng: RngLike,
  prob: number,
  maxExtra = 5,
): PhonemeToken[] {
  const p = clamp01(prob);
  const out: PhonemeToken[] = [];
  const reps = Math.max(1, Math.floor(maxExtra));
  for (const tok of tokens) {
    out.push(cloneToken(tok));
    if (p === 0 || tok.cls === 'punct') continue;
    if (!isContinuant(tok.p)) continue;
    if (rng.chance(p)) {
      const n = rng.int(1, reps);
      for (let r = 0; r < n; r++) out.push(cloneToken(tok));
    }
  }
  return out;
}

/**
 * Decay: the composite macro the UI's single intensity knob drives. `amount`
 * (0..1) is mapped to per-op probabilities along a curve tuned so the effect
 * escalates gradually:
 *
 *   amount  | dominant artefacts
 *   --------+------------------------------------------------------------
 *   ~0      | identity (nothing fires)
 *   0.1-0.3 | subtle: light stutter + occasional class-safe substitution
 *   0.3-0.6 | mid: drops appear, local shuffles, more substitution
 *   0.6-1.0 | aggressive: heavy drop/shuffle/substitution + run looping
 *           |   => "phoneme soup"
 *
 * Op order matters: substitute (mishearing), stutter (disfluency), repeatRuns
 * (looping), shuffle (local scramble), then drop last, so it thins an
 * already-mangled stream rather than starving later ops of material.
 *
 * The curve eases so low amounts stay gentle:
 *   stutter      = amount^1.3 * 0.6        (early, gentle)
 *   substitute   = amount^1.2 * 0.5
 *   shuffle prob proxy via windowSize: grows 1 -> ~5 as amount -> 1
 *   repeatRuns   = max(0, amount-0.45)/0.55 * 0.4   (kicks in mid+)
 *   drop         = max(0, amount-0.3)/0.7 * 0.45    (kicks in after light)
 */
export function decay(
  tokens: readonly PhonemeToken[],
  rng: RngLike,
  amount: number,
): PhonemeToken[] {
  const a = clamp01(amount);
  if (a === 0) return tokens.map(cloneToken);

  const pStutter = Math.pow(a, 1.3) * 0.6;
  const pSub = Math.pow(a, 1.2) * 0.5;
  const pRuns = (Math.max(0, a - 0.45) / 0.55) * 0.4;
  const pDrop = (Math.max(0, a - 0.3) / 0.7) * 0.45;
  // The shuffle window grows from 1 (no shuffle) to 5 at full decay.
  const windowSize = 1 + Math.round(a * 4);

  let out = substitute(tokens, rng, pSub, true);
  out = stutter(out, rng, pStutter);
  if (pRuns > 0) out = repeatRuns(out, rng, pRuns);
  if (windowSize > 1) out = shuffle(out, rng, windowSize);
  if (pDrop > 0) out = drop(out, rng, pDrop);
  return out;
}
