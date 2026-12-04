import { describe, it, expect } from 'vitest';
import { makeRng } from '../src/util/rng';
import {
  hannWindow,
  grainCount,
  semitonesToRatio,
  hopForDensity,
  resampleGrainInto,
  granularRenderChannel,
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
