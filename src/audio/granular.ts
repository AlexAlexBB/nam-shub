/**
 * Granular resynthesis of an AudioBuffer.
 *
 * The source is sliced into short grains (grainSize ms) and reassembled with
 * windowed overlap-add into a new buffer, applying density (overlap), spray
 * (random source-position offset), pitchJitter (per-grain resample),
 * reverseProb (play a grain backwards) and freeze (lock the read head to a
 * slowly-moving point, giving a drone). The result smears and loops a clean
 * utterance.
 *
 * The overlap-add is built by hand into a Float32Array rather than by
 * scheduling AudioBufferSourceNodes. That keeps it deterministic (given an Rng),
 * testable without a real audio device, and usable in any BaseAudioContext: only
 * `ctx.createBuffer` is needed, and `source.sampleRate` is read so every
 * engine's native rate is honoured (never hardcode 44100/22050).
 *
 * The math-only helpers (hannWindow, grainCount, semitonesToRatio,
 * resampleGrainInto) are exported so they can be tested without an AudioContext.
 */

import type { Rng } from '../util/rng';
import type { GranularState } from '../state';
import { writeChannel } from '../util/audio';

/** Options mirror GranularState but add an Rng for deterministic spray/jitter. */
export interface GranularOptions extends Pick<
  GranularState,
  'grainSize' | 'density' | 'spray' | 'pitchJitter' | 'reverseProb' | 'freeze'
> {
  rng: Rng;
  /** Output duration in seconds. Defaults to the source duration; freeze drones can run longer. */
  durationSec?: number;
}

/**
 * Hann (raised-cosine) window of length `n`. Endpoints are ~0 so overlapping
 * grains cross-fade without clicks. n<=1 returns a flat [1].
 */
export function hannWindow(n: number): Float32Array {
  const len = Math.max(1, Math.floor(n));
  const w = new Float32Array(len);
  if (len === 1) {
    w[0] = 1;
    return w;
  }
  for (let i = 0; i < len; i++) {
    w[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (len - 1));
  }
  return w;
}

/**
 * Number of grains needed to cover `outputLen` samples at a hop (spacing) in
 * samples. The hop comes from density: more grains/sec means a smaller hop and
 * more overlap.
 */
export function grainCount(outputLen: number, hopSamples: number): number {
  if (outputLen <= 0) return 0;
  const hop = Math.max(1, Math.floor(hopSamples));
  return Math.ceil(outputLen / hop);
}

/** Convert a semitone offset to a playback-rate (resample) ratio. */
export function semitonesToRatio(semitones: number): number {
  return Math.pow(2, semitones / 12);
}

/**
 * Most grains allowed to stack on any one output sample.
 *
 * Overlap is grain length over hop, and the persisted format allows 2000 ms
 * grains at 500 a second (src/board/codec.ts), a thousand-way overlap. That
 * is a thousand samples of work per output sample, run synchronously on the
 * main thread: ten seconds of speech held the page for over twenty seconds,
 * and a share link could do it on every reload. The format is frozen, so the
 * bound lives here instead. Past it the render spaces grains further apart
 * than the density asks for. Little of that is audible: the output is
 * normalised by the summed windows, so sixteen stacked grains already average
 * into the same level of smear a thousand would.
 *
 * Every preset sits far below the cap (the densest is 60 ms at 85 a second,
 * an overlap of about 5), so any setting under it renders sample for sample
 * as it did before the cap existed.
 */
export const MAX_GRAIN_OVERLAP = 16;

/**
 * Hop (grain spacing) in samples for a given density (grains/sec). Clamped to
 * at least 1 sample so huge densities cannot produce unbounded grains.
 */
export function hopForDensity(density: number, sampleRate: number): number {
  const d = density > 0 ? density : 1;
  return Math.max(1, Math.round(sampleRate / d));
}

/**
 * Read a grain from `src` starting at `srcStart` (in source samples), resampled
 * by `ratio` and optionally reversed, multiply by `window`, and overlap-add into
 * `out` at `outStart`. `outAcc` accumulates the summed window weights so the
 * caller can normalise overlap-add gain afterwards.
 *
 * The resample uses linear interpolation (cheap, and clean enough for a lo-fi
 * sound). Out-of-range source reads are treated as silence.
 */
export function resampleGrainInto(
  out: Float32Array,
  outAcc: Float32Array,
  outStart: number,
  src: Float32Array,
  srcStart: number,
  window: Float32Array,
  ratio: number,
  reverse: boolean,
): void {
  const grainLen = window.length;
  const r = ratio > 0 ? ratio : 1;
  // Only the part of the grain that lands inside `out`. A grain longer than
  // the output is mostly past its end, and walking that tail sample by sample
  // only to discard it was most of the work of such a render.
  const first = Math.max(0, -outStart);
  const end = Math.min(grainLen, out.length - outStart);
  for (let i = first; i < end; i++) {
    const outIdx = outStart + i;
    // Position within the resampled grain, in source samples.
    const offset = reverse ? (grainLen - 1 - i) * r : i * r;
    const readPos = srcStart + offset;
    const i0 = Math.floor(readPos);
    const frac = readPos - i0;
    const s0 = i0 >= 0 && i0 < src.length ? src[i0] : 0;
    const s1 = i0 + 1 >= 0 && i0 + 1 < src.length ? src[i0 + 1] : 0;
    const sample = s0 + (s1 - s0) * frac;
    const wgt = window[i];
    out[outIdx] += sample * wgt;
    outAcc[outIdx] += wgt;
  }
}

/**
 * Pure DSP core: the granular-resynthesised Float32Array for one channel.
 * Kept apart from buffer plumbing so it can be unit-tested directly.
 */
export function granularRenderChannel(
  src: Float32Array,
  sampleRate: number,
  opts: GranularOptions,
): Float32Array {
  const { rng } = opts;
  const grainSamples = Math.max(2, Math.round((opts.grainSize / 1000) * sampleRate));
  const window = hannWindow(grainSamples);
  // Spaced no closer than MAX_GRAIN_OVERLAP allows; see there.
  const hop = Math.max(
    hopForDensity(opts.density, sampleRate),
    Math.ceil(grainSamples / MAX_GRAIN_OVERLAP),
  );
  const outputLen =
    opts.durationSec != null ? Math.max(1, Math.round(opts.durationSec * sampleRate)) : src.length;

  const out = new Float32Array(outputLen);
  const acc = new Float32Array(outputLen);

  const sprayRange = Math.max(0, opts.spray) * grainSamples * 4;
  const reverseProb = Math.min(1, Math.max(0, opts.reverseProb));
  const nGrains = grainCount(outputLen, hop);

  // Freeze locks the read head near a fixed point that drifts very slowly, so
  // the source is re-triggered in place and sustains as a drone.
  const frozenBase = opts.freeze ? Math.floor(src.length * 0.4) : 0;

  for (let g = 0; g < nGrains; g++) {
    const outStart = g * hop;
    // Base read position follows the output (no time-stretch) unless frozen.
    let srcStart = opts.freeze
      ? frozenBase + Math.floor(g * hop * 0.02) // slow drift while frozen
      : Math.floor((outStart / outputLen) * Math.max(1, src.length - grainSamples));

    // Spray: random jitter around the base read position.
    if (sprayRange > 0) {
      srcStart += Math.round((rng.next() * 2 - 1) * sprayRange);
    }
    if (srcStart < 0) srcStart = 0;
    if (srcStart > src.length - 1) srcStart = Math.max(0, src.length - 1);

    // Per-grain pitch jitter, in semitones.
    let ratio = 1;
    if (opts.pitchJitter !== 0) {
      const semis = (rng.next() * 2 - 1) * opts.pitchJitter;
      ratio = semitonesToRatio(semis);
    }

    const reverse = reverseProb > 0 && rng.chance(reverseProb);
    resampleGrainInto(out, acc, outStart, src, srcStart, window, ratio, reverse);
  }

  // Normalise overlap-add gain where windows summed to > 0; silent gaps
  // (acc == 0) stay untouched.
  for (let i = 0; i < out.length; i++) {
    if (acc[i] > 1e-6) out[i] /= acc[i];
  }
  return out;
}

/**
 * Render granular resynthesis of `source` into a new AudioBuffer, channel by
 * channel, at the source's sample rate.
 */
export function granularRender(
  ctx: BaseAudioContext,
  source: AudioBuffer,
  opts: GranularOptions,
): AudioBuffer {
  const sampleRate = source.sampleRate;
  const channels = source.numberOfChannels;
  const outputLen =
    opts.durationSec != null
      ? Math.max(1, Math.round(opts.durationSec * sampleRate))
      : source.length;

  const dest = ctx.createBuffer(channels, outputLen, sampleRate);
  for (let ch = 0; ch < channels; ch++) {
    const src = source.getChannelData(ch);
    const rendered = granularRenderChannel(src, sampleRate, opts);
    writeChannel(dest, ch, rendered);
  }
  return dest;
}
