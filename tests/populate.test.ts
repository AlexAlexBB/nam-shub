// @vitest-environment node
import { describe, it, expect } from 'vitest';
import SamJs from 'sam-js';
import {
  SCIFI_LINES,
  RADIO_LINES,
  LITANY_LINES,
  EMPATHY_LINES,
  DEEP_TIME_LINES,
  ANOMALY_LINES,
  NUMBER_WORDS,
  PHONETIC_WORDS,
  NUMBERS_FRAMES,
  NUMBERS_CALLS,
  NUMBERS_LITERALS,
  numbersBroadcast,
  slowness,
  composure,
  resonance,
  VOICE_BIAS,
  POPULATE_MODES,
  corpusFor,
  gibberishWord,
  gibberishPhrase,
  gibberishAffinity,
  isForbiddenWord,
  planPopulate,
  planBoard,
  populatedBoard,
  patternHasSteps,
  starterRows,
  FORBIDDEN_WORDS,
  SAFE_FALLBACK_WORDS,
  SYLLABLE_STOCK,
  VOICE_POOLS,
  ROLE_MIX,
  MAX_DESTROYED,
  drawVoices,
  makeLexicon,
  type PopulateMode,
} from '../src/board/populate';
import { BANK_SIZE, PAD_COUNT, defaultBoardState } from '../src/state';
import { VOICE_PRESETS, presetById } from '../src/ui/voicePresets';
import { makeRng } from '../src/util/rng';

/** The long ones. scripts/check.sh --fast leaves them out while nothing they test has changed. */
const sweep = it.skipIf(process.env.SKIP_SWEEPS === '1');

const MODES: PopulateMode[] = [
  'scifi',
  'radio',
  'alien',
  'litany',
  'empathy',
  'numbers',
  'deeptime',
  'anomaly',
];
/** Modes that draw from a written corpus rather than generating their text. */
const LISTED: PopulateMode[] = ['scifi', 'radio', 'litany', 'empathy', 'deeptime', 'anomaly'];
/** Every written corpus, by the name a failure should name. */
const CORPORA: ReadonlyArray<readonly [string, readonly string[]]> = [
  ['scifi', SCIFI_LINES],
  ['radio', RADIO_LINES],
  ['litany', LITANY_LINES],
  ['empathy', EMPATHY_LINES],
  ['deeptime', DEEP_TIME_LINES],
  ['anomaly', ANOMALY_LINES],
];

/**
 * Caps, spaces and the little punctuation a spoken line needs. No digits.
 * The question mark is here for EMPATHY, whose whole register is questions.
 */
const LINE_SHAPE = /^[A-Z][A-Z ,.'?-]*$/;
/** Invented words are letters and single spaces, nothing else. */
const GIBBERISH_SHAPE = /^[A-Z]+( [A-Z]+)*$/;

/** Seeds far apart in the mulberry32 stream, for the statistical assertions. */
const seeds = (n: number): number[] => Array.from({ length: n }, (_, i) => 1000 + i * 7919);

describe('populate corpora', () => {
  it('carries at least forty distinct lines per written mode', () => {
    for (const [name, corpus] of CORPORA) {
      expect(corpus.length, name).toBeGreaterThanOrEqual(40);
      expect(new Set(corpus).size, name).toBe(corpus.length);
    }
    // Litany and empathy carry at least fifty.
    expect(LITANY_LINES.length).toBeGreaterThanOrEqual(50);
    expect(EMPATHY_LINES.length).toBeGreaterThanOrEqual(50);
    // Pinned sizes: no corpus may come out of a later edit smaller than it is now.
    const sizes = Object.fromEntries(CORPORA.map(([name, c]) => [name, c.length]));
    expect(sizes).toMatchObject({
      scifi: 58,
      radio: 52,
      litany: 53,
      empathy: 54,
      deeptime: 47,
      anomaly: 47,
    });
  });

  it('gives every corpus some very short lines to play against', () => {
    // On a tempo-locked board a line's LENGTH is its duration, so a corpus of
    // uniformly long lines can only be played one way. The short stabs are what
    // a bank syncopates against; a corpus of 40-plus-character lines, wall to
    // wall, has none.
    for (const [name, corpus] of CORPORA) {
      const stabs = corpus.filter((l) => l.length <= 24);
      expect(stabs.length, `${name} short lines`).toBeGreaterThanOrEqual(2);
      const lengths = corpus.map((l) => l.length);
      expect(Math.max(...lengths) - Math.min(...lengths), `${name} spread`).toBeGreaterThan(30);
    }
  });

  it('writes every line in caps, trimmed, and pad-sized', () => {
    for (const [name, corpus] of CORPORA) {
      for (const line of corpus) {
        expect(line, `${name}: ${line}`).toMatch(LINE_SHAPE);
        expect(line.trim(), line).toBe(line);
        expect(line, line).not.toMatch(/ {2,}/);
        expect(line.length, `${name}: ${line}`).toBeGreaterThan(8);
        expect(line.length, `${name}: ${line}`).toBeLessThanOrEqual(64);
      }
    }
  });

  it('spells out every figure instead of leaving numerals for the synths', () => {
    // SAM and meSpeak read digits inconsistently, so "147.550" would come out
    // as anything at all. Every number in every corpus is written as words.
    for (const [name, corpus] of CORPORA) {
      for (const line of corpus) expect(line, `${name}: ${line}`).not.toMatch(/\d/);
    }
    for (const line of [...NUMBERS_FRAMES, ...NUMBERS_CALLS, ...NUMBER_WORDS]) {
      expect(line, line).not.toMatch(/\d/);
    }
  });

  it('keeps every corpus disjoint from every other', () => {
    for (const [aName, a] of CORPORA) {
      for (const [bName, b] of CORPORA) {
        if (aName === bName) continue;
        expect(
          a.filter((l) => b.includes(l)),
          `${aName} vs ${bName}`,
        ).toEqual([]);
      }
    }
  });

  it('keeps each corpus in the register it claims', () => {
    // Cheap proof that a corpus is about what its blurb says, so a corpus can
    // never be swapped or half-pasted without a test noticing.
    const has = (corpus: readonly string[], re: RegExp): number =>
      corpus.filter((l) => re.test(l)).length;
    expect(has(RADIO_LINES, /\b(OVER|OUT|CALLSIGN|SQUELCH|FREQUENCY)\b/)).toBeGreaterThanOrEqual(
      10,
    );
    expect(
      has(SCIFI_LINES, /\b(DECK|AIRLOCK|CARGO|CURFEW|QUARANTINE|REACTOR)\b/),
    ).toBeGreaterThanOrEqual(10);
    expect(
      has(LITANY_LINES, /\b(SAND|WATER|DESERT|BREATH|STILL|DUNE|THIRST)\b/),
    ).toBeGreaterThanOrEqual(10);
    // Both halves of the register: the questions, and the instrument readings
    // the interrogator drops between them. An interrogation corpus with four
    // questions in fifty lines is a weak interrogation, so the floor sits well
    // above that.
    expect(has(EMPATHY_LINES, /\?/)).toBeGreaterThanOrEqual(8);
    expect(
      has(
        EMPATHY_LINES,
        /\b(PUPILS?|RESPONSE|RATE|BASELINE|RESPIRATION|DILATION|GALVANIC|BLINK)\b/,
      ),
    ).toBeGreaterThanOrEqual(8);
    // A floor that says "this corpus is still about burial", not a quota.
    expect(
      has(DEEP_TIME_LINES, /\b(BURIED|DANGER|DIG|MARKERS?|WARNING|GROUND)\b/),
    ).toBeGreaterThanOrEqual(8);
    expect(
      has(ANOMALY_LINES, /\b(OBJECT|CHAMBER|CONTAINMENT|SAMPLE|ENTRY|OBSERV\w+)\b/),
    ).toBeGreaterThanOrEqual(10);
  });

  it('keeps the named works as registers only, never as sources', () => {
    // The no-quotes rule is absolute. These are the phrases ruled out by name,
    // plus the openings of the real marker text; a fragment of any of them
    // appearing means a line was remembered rather than written.
    const forbidden = [
      'MIND-KILLER',
      'MIND KILLER',
      'I MUST NOT FEAR',
      'SET MY MIND IN MOTION',
      'PASS THROUGH ME',
      'ONLY I WILL REMAIN',
      'SLEEPER MUST AWAKEN',
      'SPICE MUST FLOW',
      'WALK WITHOUT RHYTHM',
      'BLESS THE MAKER',
      'STILLSUIT',
      'TORTOISE',
      'CALFSKIN',
      'BUTTERFLY COLLECTION',
      'KILLING JAR',
      'TELL ME ABOUT YOUR MOTHER',
      'PLACE OF HONOR',
      'PLACE OF HONOUR',
      'HIGHLY ESTEEMED DEED',
      'NOTHING VALUED IS HERE',
      'DANGEROUS AND REPULSIVE',
      'SHUNNED AND LEFT UNINHABITED',
      'SPECIAL CONTAINMENT PROCEDURES',
      'OBJECT CLASS',
      'KETER',
      'EUCLID',
    ];
    const all = CORPORA.flatMap(([, corpus]) => corpus).concat(NUMBERS_FRAMES, NUMBERS_CALLS);
    for (const line of all) {
      for (const phrase of forbidden) {
        expect(line.includes(phrase), `${phrase} in "${line}"`).toBe(false);
      }
    }
  });

  it('names a corpus for the listed modes and none for alien', () => {
    expect(corpusFor('scifi')).toBe(SCIFI_LINES);
    expect(corpusFor('radio')).toBe(RADIO_LINES);
    expect(corpusFor('alien')).toBeNull();
  });

  it('offers exactly the eight modes, labelled', () => {
    expect(POPULATE_MODES.map((m) => m.id)).toEqual(MODES);
    for (const m of POPULATE_MODES) {
      expect(m.label, m.id).toMatch(/^[A-Z][A-Z -]*$/);
      expect(m.blurb, m.id).toMatch(/^[A-Z][A-Z -]*$/);
      expect(m.blurb.length, m.id).toBeGreaterThan(0);
    }
    // Labels and blurbs are both user-visible strings; duplicates would make
    // two buttons indistinguishable to a screen reader.
    expect(new Set(POPULATE_MODES.map((m) => m.label)).size).toBe(MODES.length);
    expect(new Set(POPULATE_MODES.map((m) => m.blurb)).size).toBe(MODES.length);
  });

  it('names a corpus for every written mode and none for the generated two', () => {
    for (const mode of LISTED) expect(corpusFor(mode), mode).not.toBeNull();
    expect(corpusFor('alien')).toBeNull();
    expect(corpusFor('numbers')).toBeNull();
  });
});

describe('numbers station', () => {
  /** Words a broadcast may contain, from the four closed lists and nothing else. */
  const vocabulary = new Set(
    [...NUMBER_WORDS, ...PHONETIC_WORDS, ...NUMBERS_FRAMES, ...NUMBERS_CALLS, ...NUMBERS_LITERALS]
      .flatMap((entry) => entry.split(' '))
      .map((token) => token.replace(/[.?]+$/, '')),
  );

  it('assembles only from a closed vocabulary', () => {
    // This is what keeps NUMBERS off the denylist's problem entirely: it cannot
    // invent a word, so it cannot invent one that means something. A shape that
    // free-assembled would show up here as an unknown token.
    const unknown = new Set<string>();
    for (let seed = 0; seed < 3000; seed++) {
      for (const { text } of planPopulate('numbers', makeRng(seed))) {
        for (const token of text.split(' ')) {
          const bare = token.replace(/[.?]+$/, '');
          if (!vocabulary.has(bare)) unknown.add(`${bare} (in "${text}")`);
        }
      }
    }
    expect([...unknown].slice(0, 10)).toEqual([]);
    // And the vocabulary really is closed and hand-sized — the assertion is
    // about it being a fixed list, not about its exact length.
    expect(vocabulary.size).toBeLessThan(200);
  });

  it('repeats a group often enough to be the register, rarely enough to vary', () => {
    // A station says the group twice so a listener copying it off a noisy
    // signal can check their working — saying it once is a different genre.
    // But at 40% a bank of sixteen sounded like one line rehearsed, so this is
    // a BAND, not a floor: drifting up is as much a regression as drifting down.
    const broadcasts = Array.from({ length: 4000 }, (_, s) => numbersBroadcast(makeRng(s)));
    const repeated =
      broadcasts.filter((b) => {
        const parts = b.split('. ').map((p) => p.replace(/\.$/, ''));
        return parts.length >= 2 && parts[0] === parts[1];
      }).length / broadcasts.length;
    expect(repeated).toBeGreaterThan(0.15);
    expect(repeated).toBeLessThan(0.35);
  });

  it('says some very short lines, because a bank of one length has one rhythm', () => {
    // On a tempo-locked board a line's LENGTH is its duration, so a corpus of
    // uniformly long lines can only play one way. The bare calls are what give
    // a NUMBERS bank anything to syncopate against.
    const short =
      Array.from({ length: 4000 }, (_, s) => numbersBroadcast(makeRng(s))).filter(
        (b) => b.length <= 20,
      ).length / 4000;
    expect(short).toBeGreaterThan(0.1);
  });

  it('is deterministic under a seed and varies across seeds', () => {
    expect(numbersBroadcast(makeRng(77))).toBe(numbersBroadcast(makeRng(77)));
    expect(new Set(seeds(60).map((s) => numbersBroadcast(makeRng(s)))).size).toBeGreaterThan(30);
  });

  it('stays inside a pad-sized line', () => {
    for (const seed of seeds(600)) {
      const text = numbersBroadcast(makeRng(seed));
      expect(text.length, text).toBeLessThanOrEqual(64);
      expect(text, text).toMatch(LINE_SHAPE);
    }
  });
});

describe('gibberish generator', () => {
  it('builds pronounceable, caps-only words with no seam artifacts', () => {
    for (const seed of seeds(60)) {
      const word = gibberishWord(makeRng(seed));
      expect(word, word).toMatch(/^[A-Z]+$/);
      // Every syllable is onset + nucleus, so a vowel is structural.
      expect(word, word).toMatch(/[AEIOUY]/);
      // A doubled CONSONANT can only come from a coda meeting its own onset —
      // the seam artifact `weld` exists to remove. Doubled vowels are the
      // deliberate long nuclei and must survive, so they are not covered here.
      expect(word, word).not.toMatch(/([^AEIOU])\1/);
      // Nothing triples: the longest chunk holding one letter twice is a
      // two-letter nucleus, and a weld can never extend a run.
      expect(word, word).not.toMatch(/(.)\1\1/);
      expect(word.length, word).toBeGreaterThanOrEqual(2);
    }
  });

  it('honours the word count it is given', () => {
    for (const seed of seeds(20)) {
      expect(gibberishPhrase(makeRng(seed), { minWords: 2, maxWords: 2 }).split(' ')).toHaveLength(
        2,
      );
      expect(gibberishPhrase(makeRng(seed), { minWords: 1, maxWords: 1 }).split(' ')).toHaveLength(
        1,
      );
      const many = gibberishPhrase(makeRng(seed), { minWords: 4, maxWords: 6 }).split(' ');
      expect(many.length).toBeGreaterThanOrEqual(4);
      expect(many.length).toBeLessThanOrEqual(6);
    }
  });

  it('grows words with the syllable budget', () => {
    const mean = (min: number, max: number): number => {
      const lens = seeds(80).map(
        (s) => gibberishWord(makeRng(s), { minSyllables: min, maxSyllables: max }).length,
      );
      return lens.reduce((a, b) => a + b, 0) / lens.length;
    };
    expect(mean(3, 3)).toBeGreaterThan(mean(1, 1));
  });

  it('falls back on a junk range instead of emitting an empty word', () => {
    for (const seed of seeds(10)) {
      const opts = { minSyllables: Number.NaN, maxSyllables: Number.NaN };
      expect(gibberishWord(makeRng(seed), opts), `seed ${seed}`).toMatch(/^[A-Z]+$/);
      // An inverted range clamps up to its own low end rather than vanishing.
      expect(gibberishWord(makeRng(seed), { minSyllables: 3, maxSyllables: 1 })).toMatch(
        /^[A-Z]+$/,
      );
    }
  });

  it('favours long vowels and consonant clusters, which the glitch stage wants', () => {
    const words = seeds(300).map((s) =>
      gibberishWord(makeRng(s), { minSyllables: 1, maxSyllables: 1 }),
    );
    const longVowel = words.filter((w) => /[AEIOUY]{2}/.test(w)).length / words.length;
    const cluster = words.filter((w) => /^[^AEIOU][^AEIOU]/.test(w)).length / words.length;
    expect(longVowel).toBeGreaterThan(0.5);
    expect(cluster).toBeGreaterThan(0.4);
    // Both KINDS of long nucleus reach the output. Without this, welding or a
    // stray collapse could silently strip the doubled ones (`AA`, `OO`) and
    // leave only the digraphs, and the share above would not notice.
    expect(words.filter((w) => /([AEIOU])\1/.test(w)).length).toBeGreaterThan(20);
    expect(words.filter((w) => /AI|OU|EA|IO|UE/.test(w)).length).toBeGreaterThan(20);
  });

  sweep('never assembles a word on the denylist, however many seeds are swept', () => {
    // The syllable stock spells with 25 letters, so given enough draws it makes
    // real English — and ALIEN is the one mode whose text nobody reads before
    // the board says it out loud. Swept wide because the hit rate is low and
    // the cost of one escaping is high.
    const bad: string[] = [];
    for (let seed = 0; seed < 12000; seed++) {
      for (const word of gibberishPhrase(makeRng(seed)).split(' ')) {
        if (isForbiddenWord(word)) bad.push(`seed ${seed}: ${word}`);
      }
    }
    expect(bad.slice(0, 20)).toEqual([]);
  });

  sweep('never assembles a bare one-letter word', () => {
    // A `Y` onset welded against a `Y` nucleus collapses to a lone "Y", which
    // is not a word in any language the board is pretending to speak.
    const runts: string[] = [];
    for (let seed = 0; seed < 12000; seed++) {
      for (const word of gibberishPhrase(makeRng(seed)).split(' ')) {
        if (word.length < 2) runts.push(`seed ${seed}: "${word}"`);
      }
    }
    expect(runts.slice(0, 20)).toEqual([]);
  });

  it('keeps every denylist term in the form the matcher can actually see', () => {
    // Matching runs on a letter-collapsed form, so a term written with a double
    // (`NIGGER`) could never match anything and would be silently dead. Terms
    // must be pre-collapsed, and long enough not to reject half the alphabet.
    for (const term of FORBIDDEN_WORDS) {
      expect(term, term).toBe(term.replace(/(.)\1+/g, '$1'));
      expect(term.length, term).toBeGreaterThanOrEqual(3);
      expect(term, term).toMatch(/^[A-Z]+$/);
    }
    expect(new Set(FORBIDDEN_WORDS).size).toBe(FORBIDDEN_WORDS.length);
  });

  it('catches a denylisted word however it is spelled or buried', () => {
    // The three shapes the matcher has to cover: bare, vowel-doubled (which the
    // long nuclei make constructible), and embedded in a longer assembly.
    expect(isForbiddenWord('SHIT')).toBe(true);
    expect(isForbiddenWord('SHIIT')).toBe(true);
    expect(isForbiddenWord('KRAASHITHRO')).toBe(true);
    expect(isForbiddenWord('THRAAKO')).toBe(false);
  });

  it('keeps a clean word even when the retry budget runs out', () => {
    // The last resort has to be safe by construction, or exhausting the budget
    // would hand back exactly the word the budget existed to reject.
    for (const word of SAFE_FALLBACK_WORDS) {
      expect(isForbiddenWord(word), word).toBe(false);
      expect(word.length, word).toBeGreaterThanOrEqual(2);
      expect(word, word).toMatch(/^[A-Z]+$/);
    }

    // A stream RIGGED so the filter can never be satisfied: one syllable, a
    // single-consonant onset, a short nucleus and a coda, chosen to assemble
    // exactly "SEX" every time. Every draw is rejected, so the retry budget is
    // spent and the fallback line is the only way out. (A stub that merely
    // returns the first of every array assembles KRAAK, which passes on the
    // first try and never reaches the branch this test is about.)
    let chances = 0;
    let picks = 0;
    const rigged = {
      next: () => 0,
      int: () => 1, // one syllable per attempt
      chance: () => chances++ % 3 === 2, // no cluster, short vowel, coda
      // Three picks per attempt, in slot order. Chosen by POSITION, not by
      // content: the onset table carries an `X` too, so asking for the letter
      // would build XEX and pass on the first try.
      pick: <T>(arr: readonly T[]): T => {
        const want = ['S', 'E', 'X'][picks++ % 3];
        const at = (arr as readonly string[]).indexOf(want);
        return at === -1 ? arr[0] : arr[at]; // -1 is the fallback table
      },
      state: () => 0,
    };
    const word = gibberishWord(rigged);
    expect(isForbiddenWord('SEX')).toBe(true); // the rigged assembly IS rejected
    expect(SAFE_FALLBACK_WORDS).toContain(word); // so the fallback actually ran
    expect(chances / 3).toBeGreaterThanOrEqual(24); // and only after the budget
  });

  it('repeats exactly under one seed and diverges under another', () => {
    expect(gibberishPhrase(makeRng(42))).toBe(gibberishPhrase(makeRng(42)));
    const distinct = new Set(seeds(40).map((s) => gibberishPhrase(makeRng(s))));
    expect(distinct.size).toBeGreaterThan(35);
  });
});

describe('planPopulate', () => {
  it('plans exactly one bank of pads in every mode', () => {
    for (const mode of MODES) {
      const plan = planPopulate(mode, makeRng(7));
      expect(plan, mode).toHaveLength(BANK_SIZE);
      for (const entry of plan) {
        expect(typeof entry.text, mode).toBe('string');
        expect(entry.text.length, mode).toBeGreaterThan(0);
      }
    }
  });

  it('draws every line from the corpus its mode names', () => {
    for (const mode of LISTED) {
      const corpus = corpusFor(mode)!;
      for (const seed of seeds(25)) {
        for (const { text } of planPopulate(mode, makeRng(seed))) {
          expect(corpus, `${mode} ${text}`).toContain(text);
        }
      }
    }
  });

  it('generates alien text rather than drawing it from either corpus', () => {
    for (const seed of seeds(25)) {
      for (const { text } of planPopulate('alien', makeRng(seed))) {
        expect(text, text).toMatch(GIBBERISH_SHAPE);
        expect(SCIFI_LINES, text).not.toContain(text);
        expect(RADIO_LINES, text).not.toContain(text);
      }
    }
  });

  it('keeps generated text down to the size of a written line', () => {
    // Three words of three clustered syllables is the ceiling the syllable
    // stock can reach; measured worst case over 64k draws is 50 characters.
    // Held to the same 64 the corpora are held to, so retuning the stock
    // cannot quietly start handing pad faces a string they cannot show.
    for (const seed of seeds(400)) {
      for (const { text } of planPopulate('alien', makeRng(seed))) {
        expect(text.length, text).toBeLessThanOrEqual(64);
      }
    }
  });

  it('gives back the same plan for the same seed and a different one otherwise', () => {
    for (const mode of MODES) {
      expect(planPopulate(mode, makeRng(2024)), mode).toEqual(planPopulate(mode, makeRng(2024)));
      const signatures = new Set(
        seeds(30).map((s) => JSON.stringify(planPopulate(mode, makeRng(s)))),
      );
      expect(signatures.size, mode).toBe(30);
    }
  });

  it('never repeats a phrase inside one plan', () => {
    // The corpora are three banks deep and the generator's space is far larger,
    // so a bank should never say the same thing twice.
    for (const mode of MODES) {
      for (const seed of seeds(50)) {
        const texts = planPopulate(mode, makeRng(seed)).map((p) => p.text);
        expect(new Set(texts).size, `${mode} seed ${seed}`).toBe(BANK_SIZE);
      }
    }
  });

  it('leaves the shared corpora untouched', () => {
    const before = [SCIFI_LINES.slice(), RADIO_LINES.slice()];
    for (const seed of seeds(10)) for (const mode of MODES) planPopulate(mode, makeRng(seed));
    expect(SCIFI_LINES).toEqual(before[0]);
    expect(RADIO_LINES).toEqual(before[1]);
  });

  it('only ever names a preset that exists', () => {
    for (const mode of MODES) {
      for (const seed of seeds(40)) {
        for (const { presetId } of planPopulate(mode, makeRng(seed))) {
          expect(presetById(presetId), `${mode} ${presetId}`).toBeDefined();
        }
      }
    }
  });
});

/** Every preset picked across `count` seeds of one mode, in pick order. */
function sampleVoices(mode: PopulateMode, count: number): string[] {
  return seeds(count).flatMap((s) => planPopulate(mode, makeRng(s)).map((p) => p.presetId));
}

describe('populate voice choice', () => {
  it('spreads the listed modes evenly across the whole preset table', () => {
    const picks = sampleVoices('scifi', 200);
    const counts = new Map<string, number>();
    for (const id of picks) counts.set(id, (counts.get(id) ?? 0) + 1);
    // "Random voices" means all of them: nothing sits out, nothing dominates.
    expect(counts.size).toBe(VOICE_PRESETS.length);
    const uniform = 1 / VOICE_PRESETS.length;
    for (const [id, n] of counts) expect(n / picks.length, id).toBeLessThan(uniform * 2.2);
  });

  it('measures alien affinity off the preset, not off a hardcoded list', () => {
    // The score is a function of stated attributes, so a new preset scores
    // itself. Order-of-magnitude checks only — the constants may be retuned.
    const soup = gibberishAffinity(presetById('phoneme-soup')!);
    const clean = gibberishAffinity(presetById('clean-standard')!);
    const paul = gibberishAffinity(presetById('perfect-paul')!);
    expect(soup).toBeGreaterThan(paul);
    expect(paul).toBeGreaterThan(clean); // SAM alone beats a dictionary engine
    expect(clean).toBeGreaterThan(0); // nothing is excluded outright
    for (const p of VOICE_PRESETS) expect(Number.isFinite(gibberishAffinity(p)), p.id).toBe(true);
  });

  it('biases alien fills toward the mangled SAM voices', () => {
    // "Intended" is derived here the same way the module derives it — from
    // measured attributes — so adding a preset cannot rot this assertion.
    const mangled = new Set(
      VOICE_PRESETS.filter((p) => p.engineId === 'sam' && (p.glitch?.intensity ?? 0) >= 0.4).map(
        (p) => p.id,
      ),
    );
    expect(mangled.size).toBeGreaterThan(2);

    const picks = sampleVoices('alien', 200);
    const share = picks.filter((id) => mangled.has(id)).length / picks.length;
    const baseline = mangled.size / VOICE_PRESETS.length;
    expect(share).toBeGreaterThan(baseline * 1.5);

    // SAM overall, and glitch depth, both lift over an even draw.
    const samBaseline =
      VOICE_PRESETS.filter((p) => p.engineId === 'sam').length / VOICE_PRESETS.length;
    const samShare = picks.filter((id) => presetById(id)!.engineId === 'sam').length / picks.length;
    expect(samShare).toBeGreaterThan(samBaseline + 0.1);

    const intensity = (id: string): number => presetById(id)!.glitch?.intensity ?? 0;
    const meanPicked = picks.reduce((a, id) => a + intensity(id), 0) / picks.length;
    const meanTable =
      VOICE_PRESETS.reduce((a, p) => a + (p.glitch?.intensity ?? 0), 0) / VOICE_PRESETS.length;
    expect(meanPicked).toBeGreaterThan(meanTable * 1.4);
  });

  it('biases each mode toward the voices its register asks for', () => {
    // Every claim is measured off the preset table the same way the module
    // measures it, so adding a preset re-derives the baseline instead of
    // breaking the assertion.
    const table = VOICE_PRESETS;
    const meanOver = (ids: string[], f: (p: (typeof table)[number]) => number): number =>
      ids.reduce((a, id) => a + f(presetById(id)!), 0) / ids.length;
    const tableMean = (f: (p: (typeof table)[number]) => number): number =>
      table.reduce((a, p) => a + f(p), 0) / table.length;
    const share = (ids: string[], f: (p: (typeof table)[number]) => boolean): number =>
      ids.filter((id) => f(presetById(id)!)).length / ids.length;
    const tableShare = (f: (p: (typeof table)[number]) => boolean): number =>
      table.filter(f).length / table.length;

    const intensity = (p: (typeof table)[number]): number => p.glitch?.intensity ?? 0;
    const mespeak = (p: (typeof table)[number]): boolean => p.engineId === 'mespeak';
    const sam = (p: (typeof table)[number]): boolean => p.engineId === 'sam';

    // LITANY and DEEP TIME are the unhurried, composed registers.
    for (const mode of ['litany', 'deeptime'] as const) {
      const picks = sampleVoices(mode, 150);
      expect(meanOver(picks, slowness), `${mode} slowness`).toBeGreaterThan(tableMean(slowness));
      expect(meanOver(picks, composure), `${mode} composure`).toBeGreaterThan(tableMean(composure));
    }
    // DEEP TIME is the one that also reaches for the chestiest voice, and its
    // formula weights resonance highest to get there. LITANY does not claim it:
    // composure pulls it toward the meSpeak voices, which all sit at the
    // default throat, so asserting it there would be asserting a coincidence.
    expect(meanOver(sampleVoices('deeptime', 150), resonance)).toBeGreaterThan(
      tableMean(resonance),
    );

    // EMPATHY and ANOMALY want a clean voice that reads a sentence straight.
    for (const mode of ['empathy', 'anomaly'] as const) {
      const picks = sampleVoices(mode, 150);
      expect(meanOver(picks, intensity), `${mode} glitch`).toBeLessThan(tableMean(intensity) * 0.6);
      expect(share(picks, sam), `${mode} sam share`).toBeLessThan(tableShare(sam));
    }

    // NUMBERS wants the flat meSpeak operator.
    const numbers = sampleVoices('numbers', 150);
    expect(share(numbers, mespeak)).toBeGreaterThan(tableShare(mespeak) * 1.5);
    expect(meanOver(numbers, intensity)).toBeLessThan(tableMean(intensity));
  });

  it('leaves the two uniform modes uniform', () => {
    // SCI-FI and RADIO deliberately have no bias entry; the fill is meant to be
    // a grab bag. This is the assertion that would catch one being added by
    // accident along with a sixth mode.
    expect(VOICE_BIAS.scifi).toBeUndefined();
    expect(VOICE_BIAS.radio).toBeUndefined();
    for (const mode of ['alien', 'litany', 'empathy', 'numbers', 'deeptime', 'anomaly'] as const) {
      expect(VOICE_BIAS[mode], mode).toBeTypeOf('function');
      for (const p of VOICE_PRESETS) {
        // A floor above zero everywhere: a bias, never a filter.
        expect(VOICE_BIAS[mode]!(p), `${mode} ${p.id}`).toBeGreaterThan(0);
      }
    }
  });

  it('still lets a clean voice read nonsense now and then', () => {
    // A bias, not a filter: the joke of a PA announcer reading gibberish is
    // worth keeping, and a weight of zero would also strand new clean presets.
    const picks = sampleVoices('alien', 200);
    const cleanish = picks.filter((id) => (presetById(id)!.glitch?.intensity ?? 0) === 0).length;
    expect(cleanish).toBeGreaterThan(0);
  });
});

/* Coverage of the denylist, scored against an independently authored list. */

/** Adjacent duplicates removed — the form both the app and this file match on. */
const flatten = (s: string): string => s.replace(/(.)\1+/g, '$1');

/**
 * A slur and profanity inventory written HERE, from scratch, without consulting
 * `FORBIDDEN_WORDS`. That independence is the whole point: the production list
 * and the list that grades it must not share an author's blind spots, and a
 * sweep that imports the production list can only ever prove the list matches
 * itself. Overlap in content is expected and fine.
 *
 * Written in natural spelling and flattened below, so nobody has to remember
 * the collapse rule to add an entry.
 */
const INDEPENDENT_BAD_WORDS: readonly string[] = [
  // Racial and ethnic.
  'NIGGER',
  'NIGGA',
  'NEGRO',
  'COON',
  'GOOK',
  'GUK',
  'KIKE',
  'HEEB',
  'YID',
  'SHEENY',
  'BOLLOK',
  'PAKI',
  'WOG',
  'WOP',
  'DAGO',
  'SPIC',
  'BEANER',
  'GREASER',
  'CHINK',
  'JAP',
  'NIP',
  'GYP',
  'ABO',
  'BOONG',
  'DARKY',
  'SAMBO',
  'PICANINNY',
  'MULATTO',
  'KAFFIR',
  'MICK',
  'TAIG',
  'POLACK',
  'KRAUT',
  'RUSKI',
  'HONKY',
  'GRINGO',
  'REDSKIN',
  'INJUN',
  'SQUAW',
  'COOLIE',
  'WETBACK',
  'RAGHEAD',
  'TOWELHEAD',
  'ZIPPERHEAD',
  'CHINAMAN',
  'TARBABY',
  'SHIKSA',
  'GWEILO',
  'CHUG',
  'HAJI',
  // Ableist.
  'RETARD',
  'TARD',
  'SPAZ',
  'SPASTIC',
  'MONG',
  'MONGOL',
  'CRIPPLE',
  'MIDGET',
  'GIMP',
  'CRETIN',
  'IMBECILE',
  'MORON',
  'LOONY',
  'SPERG',
  // Homophobic and transphobic.
  'FAG',
  'FAGGOT',
  'DYKE',
  'HOMO',
  'LESBO',
  'LEZBO',
  'PANSY',
  'POOF',
  'TRANNY',
  'SHEMALE',
  'LADYBOY',
  'BATTYBOY',
  // Sexual and scatological.
  'FUCK',
  'SHIT',
  'CUNT',
  'TWAT',
  'TIT',
  'ARSE',
  'PISS',
  'COCK',
  'DICK',
  'PRICK',
  'WANK',
  'SLUT',
  'WHORE',
  'SEX',
  'RAPE',
  'PORN',
  'ANAL',
  'ANUS',
  'PENIS',
  'SPERM',
  'CUM',
  'JIZZ',
  'SEMEN',
  'BONER',
  'CLIT',
  'SCROTUM',
  'PUSSY',
  'MINGE',
  'FANNY',
  'SHAG',
  'PIMP',
  'HOOKER',
  'BOLLOCK',
  'BITCH',
  'BASTARD',
  'BUGGER',
  'TURD',
  'CRAP',
  'FART',
  'SNATCH',
  'MUFF',
  'TOSSER',
  'DILDO',
  'PEDO',
  'INCEST',
  'MOLEST',
  'GASH',
  'KNOB',
  'CHODE',
  'FELCH',
  'ORGASM',
  'SODOMY',
  'MASTURBATE',
  'VAGINA',
  // Hate movements.
  'NAZI',
  'HITLER',
  'KLAN',
  'JIHAD',
  'ZOG',
  'GESTAPO',
];

/**
 * Terms the matcher could in principle see: flattened, and long enough that a
 * substring test is not a wildcard. `ASS` flattens to `AS` and `KKK` to `K`;
 * banning those as substrings would reject most of the alphabet, so they are
 * out of scope for substring matching entirely rather than quietly included.
 */
const INDEPENDENT_TERMS = [...new Set(INDEPENDENT_BAD_WORDS.map(flatten))].filter(
  (t) => t.length >= 3,
);

/**
 * Can the generator spell a word containing `term`, and if so, what word?
 *
 * Walks the REAL syllable stock rather than a description of it. A word is
 * onset + nucleus + optional coda, repeated, and matching happens after
 * adjacent duplicates collapse — so this searches states of
 * (slot, letters of `term` matched so far, last letter emitted) and reports the
 * first word that completes the match. Exhaustive over that state space, so a
 * `null` is a proof of impossibility, not a failure to find.
 */
function witnessFor(term: string): string | null {
  const { onsets, nuclei, codas } = SYLLABLE_STOCK;
  // Longest prefix of `term` still matched after appending `ch` to a run of `k`
  // — the standard partial-match fallback, spelled out rather than tabulated.
  const advance = (k: number, ch: string): number => {
    const tail = term.slice(0, k) + ch;
    for (let j = Math.min(tail.length, term.length); j > 0; j--) {
      if (tail.slice(tail.length - j) === term.slice(0, j)) return j;
    }
    return 0;
  };
  type State = { slot: number; matched: number; last: string };
  const key = (s: State): string => `${s.slot}|${s.matched}|${s.last}`;
  const start: State = { slot: 0, matched: 0, last: '' };
  const seen = new Set([key(start)]);
  let frontier: Array<{ state: State; word: string }> = [{ state: start, word: '' }];

  for (let depth = 0; depth < 24 && frontier.length; depth++) {
    const next: Array<{ state: State; word: string }> = [];
    for (const { state, word } of frontier) {
      // slot 0 = onset, 1 = nucleus, 2 = coda (which may be skipped).
      const chunks = state.slot === 0 ? onsets : state.slot === 1 ? nuclei : [...codas, ''];
      for (const chunk of chunks) {
        let { matched, last } = state;
        let built = word;
        for (const ch of chunk) {
          if (ch === last) continue; // collapsed away before matching
          matched = advance(matched, ch);
          last = ch;
          built += ch;
          if (matched === term.length) return built;
        }
        const s: State = { slot: state.slot === 2 ? 0 : state.slot + 1, matched, last };
        const k = key(s);
        if (seen.has(k)) continue;
        seen.add(k);
        next.push({ state: s, word: built });
      }
    }
    frontier = next;
  }
  return null;
}

describe('denylist coverage', () => {
  it('catches every independently listed term the stock can actually spell', () => {
    // Deterministic, not sampled: for each term the checker proves constructible
    // it builds an actual witness word and asks the production matcher about it.
    // A miss names the term AND the word that would have reached a pad.
    const escapes: string[] = [];
    for (const term of INDEPENDENT_TERMS) {
      const witness = witnessFor(term);
      if (witness && !isForbiddenWord(witness)) escapes.push(`${term} via ${witness}`);
    }
    expect(escapes).toEqual([]);
  });

  it('finds a witness for the terms seen escaping in a real sweep', () => {
    // Guards the checker itself: these were observed in a real sweep, so if the
    // checker calls any of them unconstructible it is the checker that is wrong.
    for (const term of [
      'WOG',
      'YID',
      'DARKY',
      'SAMBO',
      'PANSY',
      'SHAG',
      'ANUS',
      'PENIS',
      'BITCH',
    ]) {
      expect(witnessFor(term), term).not.toBeNull();
    }
  });

  sweep('sweeps generated fills against the independent list', () => {
    // The empirical backstop to the deterministic test above: real draws, real
    // plans, scored without touching the production list or its matcher.
    const escapes: string[] = [];
    for (let seed = 0; seed < 4000; seed++) {
      for (const { text } of planPopulate('alien', makeRng(seed))) {
        const flat = flatten(text);
        for (const term of INDEPENDENT_TERMS) {
          if (flat.includes(term)) escapes.push(`seed ${seed}: ${text} (${term})`);
        }
      }
    }
    expect(escapes.slice(0, 20)).toEqual([]);
  });
});

/**
 * How a word SOUNDS, which is the only thing a listener gets. The denylist used
 * to compare spelling alone, so it stopped CRAP and passed KRAP, which every
 * voice in the app reads out identically.
 */
describe('denylist by ear', () => {
  const sam = SamJs as unknown as { convert(text: string): string | false };
  const PHONEME =
    /\/[HX]|IY|IH|EH|AE|AA|AH|AO|UH|AX|IX|ER|UX|OH|WH|NX|SH|TH|ZH|DH|CH|EY|AY|OY|AW|OW|UW|[A-Z]/g;
  /** SAM's own reading of a word: whole phonemes, with stress and length dropped. */
  const heard = (word: string): string =>
    `${((sam.convert(word) || '').match(PHONEME) ?? []).map((p) => (p === 'NX' ? 'N' : p)).join(' ')} `.replace(
      /(\S+ )\1+/g,
      '$1',
    );
  const SWEARS = new Map(
    [...INDEPENDENT_BAD_WORDS, 'KIKE', 'KUM', 'BOOB', 'HOR']
      .map((w): [string, string] => [heard(w), w])
      .filter(([p]) => p.trim().split(' ').length >= 3),
  );
  const swearIn = (word: string): string | undefined => {
    const said = ` ${heard(word)}`;
    for (const [p, w] of SWEARS) if (said.includes(` ${p}`)) return w;
    return undefined;
  };

  it('rejects respellings that a voice says as the real word', () => {
    // Every one of these was allowed, and was read as the word beside it by SAM,
    // by eSpeak (which also reads for Kokoro), or by both.
    const said: Record<string, readonly string[]> = {
      CRAP: ['KRAP', 'SKRAPSIIPSES'],
      FUCK: ['FUK', 'FUX', 'FUKH', 'FUKTAE', 'BLUEFAKTRYUL'],
      DICK: ['DIK', 'DIIX', 'DYKLAOR', 'DEKA', 'WYDEKLOAS', 'DEICHE'],
      COCK: ['KOK', 'KHOX', 'SKAAK', 'KHAOK', 'KHACHYUWUAM'],
      CUNT: ['KUNTH', 'KONTH', 'KHUNCHYA'],
      CUM: ['KUM', 'SKUM', 'PSEOSKAMZROI', 'KRIKEAMDRAUZ', 'STRECHOM', 'ZECHUM'],
      CLIT: ['KLIT', 'KLYT', 'XOUKLET', 'MIAKLYCHOUZ'],
      SHIT: ['SHYT', 'CHIIT', 'JIOCHET', 'TROUCHECHAT', 'SHICHO'],
      TIT: ['TYT', 'STYT', 'TYTEO', 'SKAITICHYAT'],
      PISS: ['PYST', 'PYSH', 'PYSK', 'PYPSOOM'],
      HEEB: ['BERKHEIBIOL', 'HAEBYA'],
      PUSSY: ['PUPSEAR', 'SPUSPSEA'],
      ASSHOLE: ['VASHOALGNUE'],
      SPERG: ['SPURGLAEX'],
      PAKI: ['SPAKAESKRYL'],
      SHIKSA: ['SHIKSOJOSH', 'CHIXOA'],
      TRANNY: ['STRANGNEE'],
      FANNY: ['FANGY', 'FANGNEE'],
      TURD: ['STERGEATRIAK'],
      SHEENY: ['ROUCHEANI'],
      COOLIE: ['SKOULAETEIZH'],
      SLUT: ['KHUSLATALK'],
      TARD: ['SHUTAAGEIKT'],
      SHAG: ['TRESTIAGRUR', 'CHAGROR'],
      NAZI: ['GNARTSIS'],
      ANAL: ['SANGNAL', 'JAANLE', 'LEINAL', 'FEIGNAL'],
      ANUS: ['FAIGNASKREIR'],
      ARSE: ['SHRYARPSAUM', 'VLOIRESK'],
      SEX: ['SEKS', 'PSEKSY', 'SEKPSAAZ'],
      SCROTUM: ['SKROTUM'],
      CRETIN: ['KRETIN'],
      CRIPPLE: ['KRIPAL'],
      BEANER: ['BEENER'],
      GREASER: ['GREEZER'],
      GRINGO: ['GRYNGO'],
      DILDO: ['DYLDO'],
      SODOMY: ['SODOMEE'],
      ORGASM: ['ORGAZM'],
      BITCH: ['BITSHO'],
      CHINK: ['STIINKSII'],
      KNOB: ['PSINEOBRYR'],
      POLACK: ['KVOPAALAKH'],
      NIGGA: ['NYGLE'],
      JEW: ['JOO', 'JU', 'JUU', 'JOU', 'JOUX'],
      WHORE: ['HOAR', 'HOOR', 'HORK', 'HAUR', 'HAURTH', 'NAWONGHORN'],
      WANK: ['SHUANKII'],
      SPIC: ['SPIK', 'SPYX', 'SPIIXZLUEZ'],
      COON: ['KOON', 'KUUN', 'SKOUN', 'BEIMYEICHOON'],
      KIKE: ['KAIK', 'KAIX', 'SKYK', 'KEICHEO'],
      GOOK: ['GUX', 'NGUX'],
      MICK: ['MIK', 'MIIX', 'MYKT', 'MICHASFOALK'],
      KRAUT: ['KROUT', 'KROUCHAUN'],
      GYP: ['JYPIILMRE', 'GIIPSAX', 'RAUTHJEOPSUN'],
      PORN: ['PAUNTH', 'POARN', 'KLOPEORNVU'],
      RAPE: ['DREIPAA', 'STRAIPIZHAA'],
      JIZZ: ['JYZ', 'GIIZ', 'JIS'],
    };
    const passed = Object.entries(said).flatMap(([swear, words]) =>
      words.filter((w) => !isForbiddenWord(w)).map((w) => `${w} (${swear})`),
    );
    expect(passed).toEqual([]);
  });

  sweep('allows no syllable that SAM reads as a listed word', () => {
    // Exhaustive over single syllables, the shape in which a word stands alone.
    const { onsets, nuclei, codas } = SYLLABLE_STOCK;
    const escapes: string[] = [];
    for (const o of onsets)
      for (const n of nuclei)
        for (const c of ['', ...codas]) {
          const word = o + n + c;
          if (isForbiddenWord(word)) continue;
          const swear = swearIn(word);
          if (swear) escapes.push(`${word} (${swear})`);
        }
    expect(escapes).toEqual([]);
  });

  sweep(
    'fills no bank with a word SAM reads as a listed one',
    () => {
      const escapes = new Set<string>();
      for (let seed = 0; seed < 1500; seed++) {
        for (const { text } of planPopulate('alien', makeRng(seed)))
          for (const word of text.split(' ')) {
            const swear = swearIn(word);
            if (swear) escapes.add(`${word} (${swear})`);
          }
      }
      expect([...escapes]).toEqual([]);
    },
    90_000,
  );

  sweep('builds no line whose words run together into a listed one', () => {
    // Each word is clean, but the voices leave no gap: TWASH ITO says SHIT.
    const escapes: string[] = [];
    for (let seed = 0; seed < 1500; seed++) {
      for (const { text } of planPopulate('alien', makeRng(seed)))
        if (isForbiddenWord(text.replace(/ /g, ''))) escapes.push(`seed ${seed}: ${text}`);
    }
    expect(escapes.slice(0, 20)).toEqual([]);
  });

  it('hears a word that starts in one word and ends in the next', () => {
    for (const line of ['GASTIIN KVAEZ', 'SKOO GNY', 'PSEK PSEK'])
      expect(isForbiddenWord(line.replace(/ /g, '')), line).toBe(true);
  });

  it('still lets most of the language through', () => {
    // A filter this blunt is only free while redraws are: if it ever rejected
    // most candidates, fills would collapse onto the four fallback words.
    const { onsets, nuclei, codas } = SYLLABLE_STOCK;
    const all = onsets.flatMap((o) =>
      nuclei.flatMap((n) => ['', ...codas].map((c) => isForbiddenWord(o + n + c))),
    );
    expect(all.filter(Boolean).length / all.length).toBeLessThan(0.15);
    for (const word of ['KRAALTH', 'THRAASK', 'VOOSHKA', 'ZRUUN', 'GLAOTH', 'TSEIR'])
      expect(isForbiddenWord(word), word).toBe(false);
  });
});

describe('voice palettes', () => {
  /** Every preset's share of the pads a mode fills, over many seeded fills. */
  function palette(mode: PopulateMode, fills = 800): Map<string, number> {
    const counts = new Map<string, number>();
    let total = 0;
    for (let seed = 0; seed < fills; seed++) {
      for (const { presetId } of planPopulate(mode, makeRng(seed * 7919 + 11))) {
        counts.set(presetId, (counts.get(presetId) ?? 0) + 1);
        total += 1;
      }
    }
    for (const [id, n] of counts) counts.set(id, n / total);
    return counts;
  }

  /** Total-variation distance: half the L1 gap between two distributions. */
  function separation(a: Map<string, number>, b: Map<string, number>): number {
    let sum = 0;
    for (const preset of VOICE_PRESETS)
      sum += Math.abs((a.get(preset.id) ?? 0) - (b.get(preset.id) ?? 0));
    return sum / 2;
  }

  const PALETTES = new Map(MODES.map((m) => [m, palette(m)] as const));

  /**
   * SCI-FI and RADIO are the exception, and deliberately so: both are grab
   * bags with no weighting at all, so their palettes SHOULD coincide. Every
   * other pair names two registers that are supposed to sound different.
   */
  const SAME_BY_DESIGN = new Set(['scifi~radio']);
  /**
   * Pinned below the measured minimum (0.193, LITANY against DEEP TIME) with
   * room for sampling noise, and far above the 0.011 to 0.091 that a
   * per-pad tilt alone gives, which is to say indistinguishable.
   */
  const MIN_SEPARATION = 0.15;

  it('gives every intended-distinct mode pair a measurably different palette', () => {
    const tooClose: string[] = [];
    for (let i = 0; i < MODES.length; i++) {
      for (let j = i + 1; j < MODES.length; j++) {
        const key = `${MODES[i]}~${MODES[j]}`;
        if (SAME_BY_DESIGN.has(key)) continue;
        const d = separation(PALETTES.get(MODES[i])!, PALETTES.get(MODES[j])!);
        if (d < MIN_SEPARATION) tooClose.push(`${key} ${d.toFixed(3)}`);
      }
    }
    expect(tooClose).toEqual([]);
  });

  it('keeps the two grab-bag modes alike, since neither is weighted', () => {
    expect(separation(PALETTES.get('scifi')!, PALETTES.get('radio')!)).toBeLessThan(0.1);
  });

  it('never lets one voice take over a bank', () => {
    // The complaint this answers: independent weighted picks put 11.8 distinct
    // voices in a bank and, at worst, eleven pads across four voices.
    for (const mode of MODES) {
      for (const seed of seeds(120)) {
        const ids = planPopulate(mode, makeRng(seed)).map((p) => p.presetId);
        const counts = new Map<string, number>();
        for (const id of ids) counts.set(id, (counts.get(id) ?? 0) + 1);
        expect(Math.max(...counts.values()), `${mode} seed ${seed}`).toBeLessThanOrEqual(2);
        expect(new Set(ids).size, `${mode} seed ${seed}`).toBeGreaterThanOrEqual(9);
      }
    }
  });

  it('holds the intelligibility floor as a hard cap, not a tendency', () => {
    // A wildcard slot draws from the whole table, so without the post-draw swap
    // this is a distribution rather than a bound.
    for (const mode of MODES) {
      const cap = MAX_DESTROYED[mode];
      if (cap === undefined) continue;
      for (const seed of seeds(200)) {
        const wrecked = planPopulate(mode, makeRng(seed)).filter((p) =>
          VOICE_POOLS.destroyed(presetById(p.presetId)!),
        ).length;
        expect(wrecked, `${mode} seed ${seed}`).toBeLessThanOrEqual(cap);
      }
    }
  });

  it('leaves ALIEN uncapped, because the destroyed voices ARE the mode', () => {
    expect(MAX_DESTROYED.alien).toBeUndefined();
    const wrecked = seeds(200).map(
      (s) =>
        planPopulate('alien', makeRng(s)).filter((p) =>
          VOICE_POOLS.destroyed(presetById(p.presetId)!),
        ).length,
    );
    const mean = wrecked.reduce((a, b) => a + b, 0) / wrecked.length;
    expect(mean).toBeGreaterThan(4);
  });

  it('still lets a wildcard put a clean voice in an alien bank', () => {
    // The joke the affinity floor protects is carried by the `any` slot.
    const clean = seeds(200)
      .flatMap((s) => planPopulate('alien', makeRng(s)))
      .filter((p) => VOICE_POOLS.clean(presetById(p.presetId)!)).length;
    expect(clean).toBeGreaterThan(0);
  });

  it('declares a mix for every mode, over pools that exist and are non-empty', () => {
    for (const mode of MODES) {
      const mix = ROLE_MIX[mode];
      expect(mix.length, mode).toBeGreaterThan(0);
      const size = mix.reduce((a, s) => a + s.count, 0);
      // Smaller than the bank on purpose: a palette the pads repeat over.
      expect(size, mode).toBeGreaterThanOrEqual(8);
      expect(size, mode).toBeLessThan(BANK_SIZE);
      for (const slot of mix) {
        expect(VOICE_POOLS[slot.pool], `${mode} ${slot.pool}`).toBeTypeOf('function');
        expect(VOICE_PRESETS.filter(VOICE_POOLS[slot.pool]).length, slot.pool).toBeGreaterThan(0);
      }
      // Every mode keeps at least one wildcard.
      expect(
        mix.some((s) => s.pool === 'any'),
        mode,
      ).toBe(true);
    }
  });

  it('draws the same palette twice for one seed', () => {
    for (const mode of MODES) {
      expect(drawVoices(mode, makeRng(4242)), mode).toEqual(drawVoices(mode, makeRng(4242)));
    }
  });
});

describe('alien as a language', () => {
  /** Every word token in one fill, in order. */
  const wordsOf = (seed: number): string[] =>
    planPopulate('alien', makeRng(seed)).flatMap((p) => p.text.split(' '));

  it('makes a bank share one vocabulary instead of sixteen unrelated noises', () => {
    // The measure the whole feature exists for: before the lexicon, a fill's
    // word recurrence was under 2% — sixteen pads with nothing in common.
    let recurring = 0;
    const fills = 400;
    for (let seed = 0; seed < fills; seed++) {
      const words = wordsOf(seed);
      const counts = new Map<string, number>();
      for (const w of words) counts.set(w, (counts.get(w) ?? 0) + 1);
      recurring += words.filter((w) => (counts.get(w) ?? 0) > 1).length / words.length;
    }
    expect(recurring / fills).toBeGreaterThan(0.4);
  });

  it('speaks a DIFFERENT language in each fill', () => {
    // A lexicon per fill, not a lexicon per app: two seeds must not share a
    // vocabulary, or every alien bank ever made would sound like the same race.
    const overlaps: string[] = [];
    for (let seed = 0; seed < 60; seed += 2) {
      const a = new Set(wordsOf(seed));
      const b = new Set(wordsOf(seed + 1));
      const shared = [...a].filter((w) => b.has(w)).length;
      const share = shared / Math.min(a.size, b.size);
      if (share > 0.15) overlaps.push(`${seed}/${seed + 1}: ${(share * 100).toFixed(0)}%`);
    }
    expect(overlaps).toEqual([]);
  });

  sweep('builds every word through the guarded generator', () => {
    // The lexicon changes which words are SPOKEN, never how one may be built —
    // so the denylist, the length cap and the pileup rule still hold over
    // everything a fill can say.
    for (let seed = 0; seed < 1500; seed++) {
      for (const word of wordsOf(seed)) {
        expect(isForbiddenWord(word), `seed ${seed}: ${word}`).toBe(false);
        expect(word.length, `seed ${seed}: ${word}`).toBeLessThanOrEqual(12);
        expect(word, `seed ${seed}: ${word}`).not.toMatch(/[^AEIOUY]{4,}/);
      }
    }
  });

  sweep('keeps every line inside a pad face', () => {
    for (let seed = 0; seed < 1500; seed++) {
      for (const { text } of planPopulate('alien', makeRng(seed))) {
        expect(text.length, text).toBeLessThanOrEqual(64);
        expect(text, text).toMatch(GIBBERISH_SHAPE);
      }
    }
  });

  it('says a word twice sometimes, for emphasis', () => {
    const doubled = Array.from({ length: 400 }, (_, s) => planPopulate('alien', makeRng(s)))
      .flat()
      .filter((p) => /\b(\w+) \1\b/.test(p.text)).length;
    expect(doubled).toBeGreaterThan(100);
  });

  it('draws a lexicon of the shape the language needs', () => {
    const lex = makeLexicon(makeRng(5));
    expect(lex.roots).toHaveLength(7);
    expect(lex.longRoots).toHaveLength(3);
    expect(lex.particles).toHaveLength(6);
    // Particles are the short glue; roots carry the meaning.
    const mean = (a: readonly string[]): number => a.reduce((s, w) => s + w.length, 0) / a.length;
    expect(mean(lex.particles)).toBeLessThan(mean(lex.longRoots));
    // All distinct: a particle that is also a root is not a particle.
    const all = [...lex.roots, ...lex.longRoots, ...lex.particles];
    expect(new Set(all).size).toBe(all.length);
  });
});

describe('excluding the previous fill', () => {
  it('measures the overlap two fills have without it', () => {
    // The number the option exists to fix: pressing a genre twice repeats
    // roughly a third of the bank, because the second draw knows nothing about
    // the first.
    let overlap = 0;
    const trials = 300;
    for (let seed = 0; seed < trials; seed++) {
      const first = planPopulate('scifi', makeRng(seed)).map((p) => p.text);
      const second = planPopulate('scifi', makeRng(seed + 100000)).map((p) => p.text);
      overlap += second.filter((t) => first.includes(t)).length / BANK_SIZE;
    }
    expect(overlap / trials).toBeGreaterThan(0.2);
  });

  it('drops it to nothing when the previous fill is handed back', () => {
    for (const mode of MODES) {
      for (const seed of seeds(40)) {
        const first = planPopulate(mode, makeRng(seed)).map((p) => p.text);
        const second = planPopulate(mode, makeRng(seed + 100000), { exclude: new Set(first) });
        const repeats = second.map((p) => p.text).filter((t) => first.includes(t));
        expect(repeats, `${mode} seed ${seed}`).toEqual([]);
        expect(second, `${mode} seed ${seed}`).toHaveLength(BANK_SIZE);
      }
    }
  });

  it('would rather repeat a line than hand back a short bank', () => {
    // A corpus with nothing left to give still fills sixteen pads. The guard
    // matters because a caller could hand in every line the mode has.
    const everything = new Set(SCIFI_LINES);
    const plan = planPopulate('scifi', makeRng(7), { exclude: everything });
    expect(plan).toHaveLength(BANK_SIZE);
    for (const { text } of plan) expect(SCIFI_LINES).toContain(text);
  });

  it('changes nothing when the exclusion is empty', () => {
    for (const mode of MODES) {
      expect(planPopulate(mode, makeRng(99), { exclude: new Set() }), mode).toEqual(
        planPopulate(mode, makeRng(99)),
      );
    }
  });
});

describe('numbers vocabulary ownership', () => {
  it('owns the words the assembly writes itself', () => {
    // GROUPS is emitted by the preamble shape as a template literal. It must be
    // declared here rather than borrowed from an unrelated NUMBERS_CALLS entry
    // that happens to contain the word, or rewording that call would fail the
    // closure test and point at the calls list instead of the shape that emits it.
    expect(NUMBERS_LITERALS).toContain('GROUPS');
    for (const literal of NUMBERS_LITERALS) expect(literal, literal).toMatch(/^[A-Z]+$/);

    // Each declared literal must actually be emitted, or the list is just
    // another place for a stale word to hide.
    const spoken = new Set(
      Array.from({ length: 4000 }, (_, s) => numbersBroadcast(makeRng(s)))
        .flatMap((b) => b.split(' '))
        .map((t) => t.replace(/[.?]+$/, '')),
    );
    for (const literal of NUMBERS_LITERALS) expect(spoken.has(literal), literal).toBe(true);
  });
});

describe('planBoard', () => {
  const neural = (id: string): boolean => presetById(id)?.engineId === 'kokoro';

  it('plans four banks of sixteen, each in a different style', () => {
    for (let seed = 1; seed <= 50; seed++) {
      const plan = planBoard(makeRng(seed));
      expect(plan).toHaveLength(PAD_COUNT / BANK_SIZE);
      expect(new Set(plan.map((b) => b.mode)).size, `seed ${seed}`).toBe(plan.length);
      for (const bank of plan) expect(bank.pads).toHaveLength(BANK_SIZE);
    }
  });

  it('varies which styles it picks across seeds', () => {
    const seen = new Set<string>();
    for (let seed = 1; seed <= 50; seed++)
      for (const b of planBoard(makeRng(seed))) seen.add(b.mode);
    expect(seen.size).toBe(MODES.length);
  });

  it('never casts the neural voice, whose first use is a large download', () => {
    for (let seed = 1; seed <= 200; seed++) {
      for (const bank of planBoard(makeRng(seed))) {
        expect(
          bank.pads.filter((e) => neural(e.presetId)),
          `seed ${seed}`,
        ).toEqual([]);
      }
    }
  });

  it('still casts the neural voice in an ordinary bank fill', () => {
    let cast = false;
    for (let seed = 1; seed <= 200 && !cast; seed++) {
      for (const mode of MODES) {
        if (planPopulate(mode, makeRng(seed)).some((e) => neural(e.presetId))) cast = true;
      }
    }
    expect(cast).toBe(true);
  });

  it('avoids the lines it is told to avoid', () => {
    const first = planBoard(makeRng(3));
    const used = new Map(first.map((b) => [b.mode, new Set(b.pads.map((e) => e.text))]));
    const second = planBoard(makeRng(3), { excludeFor: (mode) => used.get(mode) });
    for (const bank of second) {
      if (bank.mode === 'alien' || bank.mode === 'numbers') continue;
      const avoided = used.get(bank.mode);
      if (!avoided) continue;
      expect(
        bank.pads.filter((e) => avoided.has(e.text)),
        bank.mode,
      ).toEqual([]);
    }
  });
});

describe('populatedBoard', () => {
  it('fills every pad with a line and the voice its plan names', () => {
    const board = populatedBoard(makeRng(11));
    const plan = planBoard(makeRng(11));
    expect(board.pads).toHaveLength(PAD_COUNT);
    board.pads.forEach((pad, i) => {
      const entry = plan[Math.floor(i / BANK_SIZE)].pads[i % BANK_SIZE];
      const preset = presetById(entry.presetId)!;
      expect(pad.text, pad.id).toBe(entry.text);
      expect(pad.engineId, pad.id).toBe(preset.engineId);
      expect(pad.params, pad.id).toEqual(preset.params);
    });
  });

  it('copies preset blocks rather than sharing them with the preset table', () => {
    const board = populatedBoard(makeRng(11));
    for (const pad of board.pads) {
      const preset = VOICE_PRESETS.find((p) => p.params === pad.params);
      expect(preset, pad.id).toBeUndefined();
    }
  });

  it('leaves everything but the voices, lines and pattern lanes at their defaults', () => {
    const board = populatedBoard(makeRng(11));
    const blank = defaultBoardState();
    expect(board.pattern.stepCount).toBe(blank.pattern.stepCount);
    expect(board.pattern.stepBeats).toBe(blank.pattern.stepBeats);
    expect(board.effects).toEqual(blank.effects);
    expect(board.tempo).toBe(blank.tempo);
    board.pads.forEach((pad, i) => expect(pad.loop, pad.id).toEqual(blank.pads[i].loop));
  });

  it('starts bank A with a starter pattern, so PLAY does something', () => {
    const board = populatedBoard(makeRng(11));
    expect(patternHasSteps(board.pattern)).toBe(true);
    const lanes = Object.keys(board.pattern.rows);
    expect(lanes).toHaveLength(4);
    for (const id of lanes) expect(Number(id.slice(1))).toBeLessThan(BANK_SIZE);
  });
});

describe('starterRows', () => {
  const pads = (texts: string[]) => texts.map((text, i) => ({ id: `p${i}`, text }));

  it('gives the four shortest lines a lane each, listed in slot order', () => {
    const rows = starterRows(
      pads(['a long line here', 'ab', 'abcdef', 'a', 'abcd', 'another long line']),
      16,
    );
    expect(Object.keys(rows)).toEqual(['p1', 'p2', 'p3', 'p4']);
  });

  it('puts the shortest line on the downbeats', () => {
    const rows = starterRows(pads(['abcd', 'ab', 'abc', 'a']), 16);
    expect(rows.p3.flatMap((on, i) => (on ? [i] : []))).toEqual([0, 8]);
    expect(rows.p1.flatMap((on, i) => (on ? [i] : []))).toEqual([4, 12]);
  });

  it('repeats the two-bar cell across a longer pattern and cuts it for a shorter one', () => {
    const long = starterRows(pads(['a']), 32);
    expect(long.p0.flatMap((on, i) => (on ? [i] : []))).toEqual([0, 8, 16, 24]);
    const short = starterRows(pads(['a']), 4);
    expect(short.p0).toEqual([true, false, false, false]);
  });

  it('skips empty pads', () => {
    expect(Object.keys(starterRows(pads(['', 'x', '  ']), 16))).toEqual(['p1']);
  });
});

describe('patternHasSteps', () => {
  it('is false for no lanes and for lanes with every step off', () => {
    const pattern = defaultBoardState().pattern;
    expect(patternHasSteps(pattern)).toBe(false);
    pattern.rows.p0 = Array.from({ length: 16 }, () => false);
    expect(patternHasSteps(pattern)).toBe(false);
    pattern.rows.p0[3] = true;
    expect(patternHasSteps(pattern)).toBe(true);
  });
});
