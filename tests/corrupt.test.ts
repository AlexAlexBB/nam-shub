// @vitest-environment node
import { describe, it, expect } from 'vitest';
import { makeRng } from '../src/util/rng';
import {
  stutter,
  drop,
  shuffle,
  substitute,
  repeatRuns,
  decay,
  elongate,
} from '../src/glitch/corrupt';
import { VOWEL_TOKENS, CONSONANT_TOKENS, classOf } from '../src/glitch/phonemes';
import type { PhonemeToken } from '../src/tts/types';

const SEED = 0xc0ffee;

/** A small, realistic-ish SAM token stream: consonant/vowel mix + punct. */
function sample(): PhonemeToken[] {
  return [
    { p: '/H', cls: 'consonant' },
    { p: 'EH', stress: '3', cls: 'vowel' },
    { p: 'L', cls: 'consonant' },
    { p: 'OW', cls: 'vowel' },
    { p: ' ', cls: 'punct' },
    { p: 'W', cls: 'consonant' },
    { p: 'ER', stress: '1', cls: 'vowel' },
    { p: 'L', cls: 'consonant' },
    { p: 'D', cls: 'consonant' },
  ];
}

describe('corrupt: elongate', () => {
  it('prob 0 is identity', () => {
    const input = sample();
    const out = elongate(input, makeRng(SEED), 0);
    expect(out).toEqual(input);
  });

  it('only holds continuants, never stops or punctuation', () => {
    const tokens: PhonemeToken[] = [
      { p: 'M', cls: 'consonant' }, // continuant -> may elongate
      { p: 'B', cls: 'consonant' }, // stop -> never
      { p: 'AA', cls: 'vowel' }, // vowel -> may elongate
      { p: ' ', cls: 'punct' }, // punct -> never
      { p: 'T', cls: 'consonant' }, // stop -> never
    ];
    const out = elongate(tokens, makeRng(SEED), 1, 4);
    // Count occurrences of each code.
    const count = (p: string) => out.filter((t) => t.p === p).length;
    expect(count('B')).toBe(1); // stop not held
    expect(count('T')).toBe(1); // stop not held
    expect(count(' ')).toBe(1); // punct not held
    expect(count('M')).toBeGreaterThan(1); // continuant held at prob 1
    expect(count('AA')).toBeGreaterThan(1);
  });

  it('is deterministic for a fixed seed and lengthens the stream', () => {
    const input = sample();
    const a = elongate(input, makeRng(SEED), 1, 5);
    const b = elongate(input, makeRng(SEED), 1, 5);
    expect(a).toEqual(b);
    expect(a.length).toBeGreaterThan(input.length);
  });
});

describe('corrupt: immutability', () => {
  it('never mutates the input array or its tokens', () => {
    const input = sample();
    const snapshot = JSON.stringify(input);
    const rng = makeRng(SEED);
    stutter(input, rng, 1);
    drop(input, rng, 1);
    shuffle(input, rng, 3);
    substitute(input, rng, 1);
    repeatRuns(input, rng, 1);
    decay(input, rng, 1);
    expect(JSON.stringify(input)).toBe(snapshot);
  });
});

describe('corrupt: stutter', () => {
  it('prob=0 returns an equivalent (untouched) sequence', () => {
    const input = sample();
    const out = stutter(input, makeRng(SEED), 0);
    expect(out).toEqual(input);
  });
  it('prob=1 increases length (tokens get repeated)', () => {
    const input = sample();
    const out = stutter(input, makeRng(SEED), 1);
    expect(out.length).toBeGreaterThan(input.length);
  });
  it('only ever inserts copies of existing tokens (no new phonemes)', () => {
    const input = sample();
    const out = stutter(input, makeRng(SEED), 1, 3);
    const allowed = new Set(input.map((t) => t.p));
    for (const t of out) expect(allowed.has(t.p)).toBe(true);
  });
  it('respects maxReps bound on added repetitions', () => {
    const input = sample();
    const maxReps = 2;
    const out = stutter(input, makeRng(SEED), 1, maxReps);
    // Each original token can contribute at most (1 + maxReps) copies.
    expect(out.length).toBeLessThanOrEqual(input.length * (1 + maxReps));
  });
  it('is deterministic for a fixed seed', () => {
    const a = stutter(sample(), makeRng(SEED), 0.5);
    const b = stutter(sample(), makeRng(SEED), 0.5);
    expect(a).toEqual(b);
  });
});

describe('corrupt: drop', () => {
  it('prob=0 returns identical sequence', () => {
    const input = sample();
    expect(drop(input, makeRng(SEED), 0)).toEqual(input);
  });
  it('prob=1 shortens but never drops punctuation', () => {
    const input = sample();
    const out = drop(input, makeRng(SEED), 1);
    expect(out.length).toBeLessThan(input.length);
    const punctIn = input.filter((t) => t.cls === 'punct').length;
    const punctOut = out.filter((t) => t.cls === 'punct').length;
    expect(punctOut).toBe(punctIn);
  });
  it('never returns an empty array even at prob=1 (guards total collapse)', () => {
    const input = sample();
    const out = drop(input, makeRng(SEED), 1);
    expect(out.length).toBeGreaterThan(0);
  });
});

describe('corrupt: shuffle', () => {
  it('windowSize<=1 is identity', () => {
    const input = sample();
    expect(shuffle(input, makeRng(SEED), 1)).toEqual(input);
  });
  it('preserves the multiset of tokens (permutation only)', () => {
    const input = sample();
    const out = shuffle(input, makeRng(SEED), 3);
    expect(out.length).toBe(input.length);
    const key = (t: PhonemeToken) => `${t.p}|${t.stress ?? ''}`;
    expect(out.map(key).sort()).toEqual(input.map(key).sort());
  });
  it('is deterministic for a fixed seed', () => {
    const a = shuffle(sample(), makeRng(SEED), 4);
    const b = shuffle(sample(), makeRng(SEED), 4);
    expect(a).toEqual(b);
  });
});

describe('corrupt: substitute', () => {
  it('prob=0 returns identical sequence', () => {
    const input = sample();
    expect(substitute(input, makeRng(SEED), 0)).toEqual(input);
  });
  it('keeps the same length', () => {
    const input = sample();
    const out = substitute(input, makeRng(SEED), 1);
    expect(out.length).toBe(input.length);
  });
  it('class-constrained: vowels stay vowels, consonants stay consonants', () => {
    const input = sample();
    const out = substitute(input, makeRng(SEED), 1, true);
    for (let i = 0; i < input.length; i++) {
      if (input[i].cls === 'punct') {
        // punctuation is left alone
        expect(out[i].p).toBe(input[i].p);
      } else {
        expect(classOf(out[i].p)).toBe(input[i].cls);
      }
    }
  });
  it('class-constrained replacements come from the right inventory', () => {
    const input = sample();
    const out = substitute(input, makeRng(SEED), 1, true);
    const vowels = new Set<string>(VOWEL_TOKENS);
    const consonants = new Set<string>(CONSONANT_TOKENS);
    for (let i = 0; i < input.length; i++) {
      if (input[i].cls === 'vowel') expect(vowels.has(out[i].p)).toBe(true);
      if (input[i].cls === 'consonant') expect(consonants.has(out[i].p)).toBe(true);
    }
  });
  it('actually changes at least one token at prob=1', () => {
    const input = sample();
    const out = substitute(input, makeRng(SEED), 1, true);
    const changed = out.some((t, i) => t.p !== input[i].p);
    expect(changed).toBe(true);
  });
});

describe('corrupt: repeatRuns', () => {
  it('prob=0 returns identical sequence', () => {
    const input = sample();
    expect(repeatRuns(input, makeRng(SEED), 0)).toEqual(input);
  });
  it('prob=1 lengthens the stream (run looping)', () => {
    const input = sample();
    const out = repeatRuns(input, makeRng(SEED), 1, 4);
    expect(out.length).toBeGreaterThan(input.length);
  });
  it('introduces no new phonemes (copies of existing runs only)', () => {
    const input = sample();
    const out = repeatRuns(input, makeRng(SEED), 1, 4);
    const allowed = new Set(input.map((t) => t.p));
    for (const t of out) expect(allowed.has(t.p)).toBe(true);
  });
});

describe('corrupt: decay macro', () => {
  it('amount=0 is (near) identity', () => {
    const input = sample();
    const out = decay(input, makeRng(SEED), 0);
    expect(out).toEqual(input);
  });
  it('amount=1 changes the stream heavily', () => {
    const input = sample();
    const out = decay(input, makeRng(SEED), 1);
    // Heavy: expect a substantially different length or content.
    const sameLen = out.length === input.length;
    const identical =
      sameLen && out.every((t, i) => t.p === input[i].p && t.stress === input[i].stress);
    expect(identical).toBe(false);
  });
  it('is deterministic for a fixed seed', () => {
    const a = decay(sample(), makeRng(SEED), 0.7);
    const b = decay(sample(), makeRng(SEED), 0.7);
    expect(a).toEqual(b);
  });
  it('never collapses to empty even at amount=1', () => {
    const input = sample();
    const out = decay(input, makeRng(SEED), 1);
    expect(out.length).toBeGreaterThan(0);
  });
  it('clamps out-of-range amounts', () => {
    const input = sample();
    expect(decay(input, makeRng(SEED), -5)).toEqual(input);
    expect(() => decay(input, makeRng(SEED), 99)).not.toThrow();
  });
});
