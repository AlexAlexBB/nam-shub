// @vitest-environment node
import { describe, it, expect } from 'vitest';
import { makeRng } from '../src/util/rng';
import {
  hannWindow,
  grainCount,
  semitonesToRatio,
  hopForDensity,
  resampleGrainInto,
  granularRenderChannel,
  MAX_GRAIN_OVERLAP,
  type GranularOptions,
} from '../src/audio/granular';

describe('hannWindow', () => {
  it('has near-zero endpoints and a peak of 1 in the middle', () => {
    const w = hannWindow(64);
    expect(w.length).toBe(64);
    expect(w[0]).toBeCloseTo(0, 5);
    expect(w[63]).toBeCloseTo(0, 5);
    const mid = w[31];
    expect(mid).toBeGreaterThan(0.99);
  });
  it('is symmetric', () => {
    const w = hannWindow(33);
    for (let i = 0; i < w.length; i++) {
      expect(w[i]).toBeCloseTo(w[w.length - 1 - i], 6);
    }
  });
  it('degenerate sizes are safe', () => {
    expect(Array.from(hannWindow(1))).toEqual([1]);
    expect(hannWindow(0).length).toBe(1);
  });
});

describe('grainCount', () => {
  it('covers the output length at the given hop', () => {
    expect(grainCount(1000, 100)).toBe(10);
    expect(grainCount(1001, 100)).toBe(11);
    expect(grainCount(0, 100)).toBe(0);
  });
  it('never divides by zero hop', () => {
    expect(grainCount(100, 0)).toBe(100);
  });
});

describe('semitonesToRatio', () => {
  it('0 semitones = ratio 1', () => {
    expect(semitonesToRatio(0)).toBeCloseTo(1, 8);
  });
  it('+12 semitones doubles, -12 halves', () => {
    expect(semitonesToRatio(12)).toBeCloseTo(2, 6);
    expect(semitonesToRatio(-12)).toBeCloseTo(0.5, 6);
  });
});

describe('hopForDensity', () => {
  it('higher density => smaller hop', () => {
    const sr = 22050;
    const lo = hopForDensity(10, sr);
    const hi = hopForDensity(40, sr);
    expect(hi).toBeLessThan(lo);
  });
  it('rate-agnostic: hop scales with sampleRate', () => {
    expect(hopForDensity(20, 44100)).toBe(Math.round(44100 / 20));
    expect(hopForDensity(20, 22050)).toBe(Math.round(22050 / 20));
  });
  it('clamps to >=1 for absurd density', () => {
    expect(hopForDensity(1e9, 22050)).toBe(1);
    expect(hopForDensity(0, 22050)).toBeGreaterThanOrEqual(1);
  });
});

describe('resampleGrainInto', () => {
  it('overlap-adds a windowed copy at ratio 1', () => {
    const src = new Float32Array([0, 1, 1, 1, 0]);
    const out = new Float32Array(5);
    const acc = new Float32Array(5);
    const win = new Float32Array([1, 1, 1, 1, 1]); // rectangular for clarity
    resampleGrainInto(out, acc, 0, src, 0, win, 1, false);
    expect(Array.from(out)).toEqual([0, 1, 1, 1, 0]);
    expect(Array.from(acc)).toEqual([1, 1, 1, 1, 1]);
  });
  it('reverse flips the grain', () => {
    const src = new Float32Array([1, 2, 3, 4]);
    const out = new Float32Array(4);
    const acc = new Float32Array(4);
    const win = new Float32Array([1, 1, 1, 1]);
    resampleGrainInto(out, acc, 0, src, 0, win, 1, true);
    expect(Array.from(out)).toEqual([4, 3, 2, 1]);
  });
  it('reads out of source range as silence (no throw)', () => {
    const src = new Float32Array([1, 1]);
    const out = new Float32Array(4);
    const acc = new Float32Array(4);
    const win = new Float32Array([1, 1, 1, 1]);
    expect(() => resampleGrainInto(out, acc, 0, src, 0, win, 1, false)).not.toThrow();
    expect(out[3]).toBe(0);
  });
});

function baseOpts(over: Partial<GranularOptions> = {}): GranularOptions {
  return {
    grainSize: 40,
    density: 25,
    spray: 0,
    pitchJitter: 0,
    reverseProb: 0,
    freeze: false,
    rng: makeRng(42),
    ...over,
  };
}

describe('granularRenderChannel', () => {
  const sr = 22050;
  // A 0.25s ramp signal so we can reason about content.
  const src = new Float32Array(Math.round(0.25 * sr));
  for (let i = 0; i < src.length; i++) src[i] = Math.sin((i / sr) * 2 * Math.PI * 220);

  it('returns a buffer of the source length by default', () => {
    const out = granularRenderChannel(src, sr, baseOpts());
    expect(out.length).toBe(src.length);
  });

  it('honours an explicit durationSec (freeze drone can be longer)', () => {
    const out = granularRenderChannel(src, sr, baseOpts({ freeze: true, durationSec: 0.5 }));
    expect(out.length).toBe(Math.round(0.5 * sr));
  });

  it('is deterministic for a fixed seed', () => {
    const a = granularRenderChannel(src, sr, baseOpts({ spray: 0.5, rng: makeRng(7) }));
    const b = granularRenderChannel(src, sr, baseOpts({ spray: 0.5, rng: makeRng(7) }));
    expect(Array.from(a)).toEqual(Array.from(b));
  });

  it('produces audible (non-silent) output from non-silent input', () => {
    const out = granularRenderChannel(src, sr, baseOpts());
    const energy = out.reduce((s, v) => s + Math.abs(v), 0);
    expect(energy).toBeGreaterThan(0);
  });

  it('keeps samples within a sane amplitude range (overlap-add normalised)', () => {
    const out = granularRenderChannel(src, sr, baseOpts({ density: 60 }));
    let peak = 0;
    for (const v of out) peak = Math.max(peak, Math.abs(v));
    // Normalised overlap-add should not blow past the source peak by much.
    expect(peak).toBeLessThan(2);
  });
});

/**
 * The renderer exactly as it stood before the work bound, kept frozen so the
 * bound can be shown to change nothing below it. Grain loop, hop and rng draw
 * order are copied verbatim; only the helpers it shares with the live code
 * (`hannWindow`, `hopForDensity`, `grainCount`, `semitonesToRatio`) are
 * imported, and none of those changed.
 */
function referenceRenderChannel(
  src: Float32Array,
  sampleRate: number,
  opts: GranularOptions,
): Float32Array {
  const { rng } = opts;
  const grainSamples = Math.max(2, Math.round((opts.grainSize / 1000) * sampleRate));
  const window = hannWindow(grainSamples);
  const hop = hopForDensity(opts.density, sampleRate);
  const outputLen =
    opts.durationSec != null ? Math.max(1, Math.round(opts.durationSec * sampleRate)) : src.length;
  const out = new Float32Array(outputLen);
  const acc = new Float32Array(outputLen);
  const sprayRange = Math.max(0, opts.spray) * grainSamples * 4;
  const reverseProb = Math.min(1, Math.max(0, opts.reverseProb));
  const nGrains = grainCount(outputLen, hop);
  const frozenBase = opts.freeze ? Math.floor(src.length * 0.4) : 0;
  for (let g = 0; g < nGrains; g++) {
    const outStart = g * hop;
    let srcStart = opts.freeze
      ? frozenBase + Math.floor(g * hop * 0.02)
      : Math.floor((outStart / outputLen) * Math.max(1, src.length - grainSamples));
    if (sprayRange > 0) srcStart += Math.round((rng.next() * 2 - 1) * sprayRange);
    if (srcStart < 0) srcStart = 0;
    if (srcStart > src.length - 1) srcStart = Math.max(0, src.length - 1);
    let ratio = 1;
    if (opts.pitchJitter !== 0) ratio = semitonesToRatio((rng.next() * 2 - 1) * opts.pitchJitter);
    const reverse = reverseProb > 0 && rng.chance(reverseProb);
    const grainLen = window.length;
    const r = ratio > 0 ? ratio : 1;
    for (let i = 0; i < grainLen; i++) {
      const outIdx = outStart + i;
      if (outIdx < 0 || outIdx >= out.length) continue;
      const offset = reverse ? (grainLen - 1 - i) * r : i * r;
      const readPos = srcStart + offset;
      const i0 = Math.floor(readPos);
      const frac = readPos - i0;
      const s0 = i0 >= 0 && i0 < src.length ? src[i0] : 0;
      const s1 = i0 + 1 >= 0 && i0 + 1 < src.length ? src[i0 + 1] : 0;
      out[outIdx] += (s0 + (s1 - s0) * frac) * window[i];
      acc[outIdx] += window[i];
    }
  }
  for (let i = 0; i < out.length; i++) if (acc[i] > 1e-6) out[i] /= acc[i];
  return out;
}

describe('granularRenderChannel work bound', () => {
  /** Speech-like enough: a tone with a slow swell, so every grain differs. */
  const speech = (sr: number, seconds: number): Float32Array => {
    const s = new Float32Array(Math.round(sr * seconds));
    for (let i = 0; i < s.length; i++) {
      s[i] = Math.sin((i / sr) * 2 * Math.PI * 180) * (0.5 + 0.4 * Math.sin(i / sr));
    }
    return s;
  };
  const sameBits = (a: Float32Array, b: Float32Array): boolean =>
    a.length === b.length &&
    new Uint32Array(a.buffer, a.byteOffset, a.length).every(
      (v, i) => v === new Uint32Array(b.buffer, b.byteOffset, b.length)[i],
    );

  it('renders every setting under the cap bit-for-bit as before', () => {
    // The default, every preset's grain block, a setting just under the cap,
    // and the knobs that draw from the rng, at the engines' native rates.
    const shapes: [number, number][] = [
      [80, 24], // defaultGranular
      [60, 85], // densest preset
      [45, 60],
      [140, 18],
      [40, 25],
      [700, 22], // overlap 15.4, just under MAX_GRAIN_OVERLAP
    ];
    const knobs: Partial<GranularOptions>[] = [
      {},
      { spray: 1, pitchJitter: 12, reverseProb: 0.5 },
      { spray: 0.3, pitchJitter: 48, reverseProb: 1, freeze: true },
      { freeze: true, durationSec: 2.5 },
    ];
    let compared = 0;
    for (const sr of [22050, 24000, 44100]) {
      const src = speech(sr, 0.4);
      for (const [grainSize, density] of shapes) {
        expect((grainSize / 1000) * density).toBeLessThan(MAX_GRAIN_OVERLAP);
        for (const [k, knob] of knobs.entries()) {
          const seed = 1000 * k + grainSize + density;
          const opts = (): GranularOptions =>
            baseOpts({ grainSize, density, ...knob, rng: makeRng(seed) });
          const label = `${sr} Hz ${grainSize} ms ${density}/s knobs#${k}`;
          expect(
            sameBits(
              granularRenderChannel(src, sr, opts()),
              referenceRenderChannel(src, sr, opts()),
            ),
            label,
          ).toBe(true);
          compared++;
        }
      }
    }
    expect(compared).toBe(72);
  });

  it('spaces grains past the cap as if the density were at it', () => {
    // 2000 ms grains at 500 a second ask for a thousand-way overlap. Every
    // density past the cap renders the same as the one exactly at it.
    const sr = 22050;
    const src = speech(sr, 0.5);
    const atCap = (MAX_GRAIN_OVERLAP * 1000) / 2000; // 8 grains a second
    const render = (density: number): Float32Array =>
      granularRenderChannel(
        src,
        sr,
        baseOpts({
          grainSize: 2000,
          density,
          spray: 1,
          pitchJitter: 48,
          reverseProb: 1,
          rng: makeRng(3),
        }),
      );
    const capped = render(atCap);
    expect(sameBits(render(500), capped)).toBe(true);
    expect(sameBits(render(60), capped)).toBe(true);
    expect(capped.every(Number.isFinite)).toBe(true);
  });

  it('renders the codec rails on ten seconds of speech without freezing the page', () => {
    // Before the bound this took over twenty seconds of synchronous main-thread
    // work per channel; a share link carrying these values re-ran it on every
    // reload. The limit is loose on purpose: it is there to catch the freeze,
    // not to benchmark a busy test machine.
    const sr = 22050;
    const src = speech(sr, 10);
    const t0 = performance.now();
    const out = granularRenderChannel(
      src,
      sr,
      baseOpts({ grainSize: 2000, density: 500, spray: 1, pitchJitter: 48, reverseProb: 1 }),
    );
    expect(performance.now() - t0).toBeLessThan(8000);
    expect(out.length).toBe(src.length);
  });
});
