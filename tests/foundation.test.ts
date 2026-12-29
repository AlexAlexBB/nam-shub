// @vitest-environment node
import { describe, it, expect } from 'vitest';
import SamJs from 'sam-js';
import {
  DEFAULT_STEP_COUNT,
  MAX_RHYTHM_WORDS,
  MAX_STEP_COUNT,
  RHYTHM_BEAT_VALUES,
  RHYTHM_PATTERNS,
  STEP_BEATS_VALUES,
  STEP_COUNT_VALUES,
  Store,
  defaultBoardState,
  defaultPad,
  defaultRhythm,
  defaultState,
  effectiveOffset,
  padWords,
  rhythmOf,
  rhythmPatternOf,
  snapLoopOffset,
  snapRhythmInterval,
  snapRhythmPattern,
  snapStepCount,
  speaksInWords,
  stepsPerBar,
} from '../src/state';
import { BEATS_PER_BAR } from '../src/transport/Transport';
import { makeRng, seedFromString } from '../src/util/rng';
import { encodeWav, encodeWavBuffer, stripWavHeader } from '../src/util/wav';
import { tokenizeSam, serializeSam, classOf } from '../src/glitch/phonemes';

describe('rng', () => {
  it('is deterministic for a seed', () => {
    const a = makeRng(123);
    const b = makeRng(123);
    const seqA = [a.next(), a.next(), a.next()];
    const seqB = [b.next(), b.next(), b.next()];
    expect(seqA).toEqual(seqB);
  });
  it('differs across seeds and stays in range', () => {
    const a = makeRng(1);
    const b = makeRng(2);
    expect(a.next()).not.toEqual(b.next());
    const r = makeRng(seedFromString('hello'));
    for (let i = 0; i < 1000; i++) {
      const v = r.next();
      expect(v).toBeGreaterThanOrEqual(0);
      expect(v).toBeLessThan(1);
      expect(r.int(3, 7)).toBeGreaterThanOrEqual(3);
      expect(r.int(3, 7)).toBeLessThanOrEqual(7);
    }
  });
});

describe('wav', () => {
  it('encodes a WAV blob with RIFF header', () => {
    const blob = encodeWav(new Float32Array([0, 0.5, -0.5, 1, -1]), 22050);
    expect(blob.type).toBe('audio/wav');
    expect(blob.size).toBe(44 + 5 * 2);
  });
  it('round-trips through stripWavHeader (16-bit)', () => {
    const samples = new Float32Array([0, 0.5, -0.5, 0.25]);
    const ab = encodeWavBuffer(samples, 22050);
    const decoded = stripWavHeader(ab);
    expect(decoded).not.toBeNull();
    expect(decoded!.sampleRate).toBe(22050);
    expect(decoded!.bitDepth).toBe(16);
    expect(decoded!.pcm.length).toBe(4);
    // 16-bit quantization tolerance.
    for (let i = 0; i < samples.length; i++) {
      expect(Math.abs(decoded!.pcm[i] - samples[i])).toBeLessThan(0.001);
    }
  });
  it('returns null for non-WAV data', () => {
    expect(stripWavHeader(new Float32Array([1, 2, 3]).buffer)).toBeNull();
  });
});

describe('phonemes', () => {
  it('classifies vowels and consonants', () => {
    expect(classOf('IY')).toBe('vowel');
    expect(classOf('B')).toBe('consonant');
    expect(classOf(' ')).toBe('punct');
  });
  it('tokenizes and re-serializes a SAM phoneme string losslessly', () => {
    const s = (SamJs as unknown as { convert: (t: string) => string }).convert('hello world');
    expect(typeof s).toBe('string');
    const tokens = tokenizeSam(s as string);
    expect(tokens.length).toBeGreaterThan(0);
    expect(serializeSam(tokens)).toBe(s);
  });
});

describe('SAM synthesis (pure buf32)', () => {
  it('produces non-empty Float32 samples for text', () => {
    const sam = new SamJs({ pitch: 64, speed: 72, mouth: 128, throat: 128 });
    const buf = sam.buf32('hello');
    expect(buf).not.toBe(false);
    expect((buf as Float32Array).length).toBeGreaterThan(1000);
  });
  it('produces samples from a phoneme string in phonetic mode', () => {
    const phon = (SamJs as unknown as { convert: (t: string) => string }).convert('test') as string;
    const sam = new SamJs({ phonetic: true });
    const buf = sam.buf32(phon, true);
    expect(buf).not.toBe(false);
    expect((buf as Float32Array).length).toBeGreaterThan(100);
  });
});

describe('Store.emit isolates its listeners', () => {
  it('a throwing subscriber does not cancel the ones after it', () => {
    const store = new Store(defaultState());
    const seen: string[] = [];
    const reported: unknown[] = [];
    store.onListenerError = (err) => reported.push(err);

    store.subscribe(() => seen.push('first'));
    store.subscribe(() => {
      throw new Error('grid blew up');
    });
    store.subscribe(() => seen.push('third'));

    store.set((s) => {
      s.board.tempo = 140;
    });

    // Half the app subscribes to this store; without the guard the autosave and
    // the effects rack would go deaf for the session behind one bad listener.
    expect(seen).toEqual(['first', 'third']);
    expect(reported).toHaveLength(1);
    expect((reported[0] as Error).message).toBe('grid blew up');
  });

  it('keeps delivering on later emits too', () => {
    const store = new Store(defaultState());
    let delivered = 0;
    store.onListenerError = () => {};
    store.subscribe(() => {
      throw new Error('still broken');
    });
    store.subscribe(() => {
      delivered++;
    });
    store.set((s) => {
      s.board.tempo = 100;
    });
    store.set((s) => {
      s.board.tempo = 101;
    });
    expect(delivered).toBe(2);
  });
});

describe('loop offsets', () => {
  it('snapLoopOffset keeps a STORED offset legal', () => {
    expect(snapLoopOffset(32)).toBe(32);
    expect(snapLoopOffset(0.7)).toBe(0.5);
    expect(snapLoopOffset(-8)).toBe(0);
    expect(snapLoopOffset(900)).toBe(256); // the storage ceiling
    expect(snapLoopOffset(Number.NaN)).toBe(0);
  });

  it('effectiveOffset counts the offset around the loop before any ceiling', () => {
    // The 256 ceiling is a storage limit, not a musical one. Clamping first
    // drops every offset past it onto the same 256 and folds THAT, which is a
    // different slot from the one asked for: 900 beats on a 32-beat loop is
    // slot 4, not slot 0.
    expect(effectiveOffset(900, 32)).toBe(4);
    expect(effectiveOffset(900, 128)).toBe(4);
    expect(effectiveOffset(257, 2)).toBe(1);
    expect(effectiveOffset(255, 128)).toBe(127);
    expect(effectiveOffset(256, 128)).toBe(0);
    expect(effectiveOffset(10, 8)).toBe(2);
    expect(effectiveOffset(64, 64)).toBe(0);
  });

  it('effectiveOffset lands on the half-beat grid, inside the loop, always', () => {
    for (const value of [0.5, 1, 2, 4, 8, 16, 32, 64, 128]) {
      // 9e307 and up: finite inputs whose half-beat snap overflows to
      // Infinity — the fold must land them at 0, never let NaN out.
      for (const raw of [
        0,
        0.7,
        2.4,
        3.9,
        17.26,
        63.75,
        255,
        900,
        1e9,
        9e307,
        1e308,
        Number.MAX_VALUE,
      ]) {
        const out = effectiveOffset(raw, value);
        expect(out).toBeGreaterThanOrEqual(0);
        expect(out).toBeLessThan(value); // never names a whole length
        expect(out % 0.5).toBe(0); // exact: half-beat multiples
        expect(effectiveOffset(out, value)).toBe(out); // and committing it again is a no-op
      }
    }
    // 3.9 snaps UP to 4, which on a 4-beat loop is the plain grid — folding
    // after the snap is what keeps that from being stored as a stranded 4.
    expect(effectiveOffset(3.9, 4)).toBe(0);
    expect(effectiveOffset(2.4, 2)).toBe(0.5);
  });

  it('effectiveOffset refuses junk and leaves a gridless loop alone', () => {
    expect(effectiveOffset(Number.NaN, 4)).toBe(0);
    expect(effectiveOffset(Number.POSITIVE_INFINITY, 4)).toBe(0);
    expect(effectiveOffset(-6, 4)).toBe(0);
    // No grid to fold onto — a free-running loop — so the offset it was
    // sequenced with survives a trip through seconds mode, merely kept legal.
    expect(effectiveOffset(32, 0)).toBe(32);
    expect(effectiveOffset(900, 0)).toBe(256);
    expect(effectiveOffset(Number.NaN, 0)).toBe(0);
  });
});

describe('pattern length', () => {
  it('the LENGTH ladder runs in powers of two up to the ceiling, through the default', () => {
    expect(STEP_COUNT_VALUES).toEqual([4, 8, 16, 32, 64, 128, 256]);
    expect(STEP_COUNT_VALUES[STEP_COUNT_VALUES.length - 1]).toBe(MAX_STEP_COUNT);
    // 16 stays the default AND stays on the ladder: the sparse codec omits it,
    // so every board minted before the ceiling moved keeps its exact bytes.
    expect(DEFAULT_STEP_COUNT).toBe(16);
    expect(STEP_COUNT_VALUES).toContain(DEFAULT_STEP_COUNT);
    expect(defaultBoardState().pattern.stepCount).toBe(DEFAULT_STEP_COUNT);
  });

  it('snapStepCount keeps a STORED length legal without snapping it to the ladder', () => {
    for (const v of STEP_COUNT_VALUES) expect(snapStepCount(v)).toBe(v);
    // THE COMPAT POINT. Boards saved before the ladder existed used every
    // integer from 1 to 16, so lengths like 7 and 13 are out there in real
    // autosaves and real links.
    // The ladder is what the menu OFFERS; it is not the set of legal lengths,
    // and rounding those boards onto it would silently re-cut their patterns.
    expect(snapStepCount(7)).toBe(7);
    expect(snapStepCount(13)).toBe(13);
    expect(snapStepCount(1)).toBe(1);
    expect(snapStepCount(200)).toBe(200);

    expect(snapStepCount(400)).toBe(MAX_STEP_COUNT);
    expect(snapStepCount(0)).toBe(1);
    expect(snapStepCount(-9)).toBe(1);
    expect(snapStepCount(12.6)).toBe(13);
    // Junk lands on the default rather than reaching the row-resize loop,
    // where a NaN length is `Array.from({length: NaN})` — an empty row, and a
    // lane that has silently lost every step in it.
    expect(snapStepCount(Number.NaN)).toBe(DEFAULT_STEP_COUNT);
    expect(snapStepCount(Number.POSITIVE_INFINITY)).toBe(MAX_STEP_COUNT);
    expect(snapStepCount(Number.NEGATIVE_INFINITY)).toBe(1);
  });

  it('keeps the meaning of every length the 1-16 clamp accepted', () => {
    // Saved boards and links may hold any length from the earlier 1-16 clamp.
    // None of them may change meaning when the ceiling moves; only lengths
    // past 16 are newly reachable.
    const legacy = (v: number): number => Math.max(1, Math.min(16, Math.round(v)));
    for (const v of [
      1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 0, -1, -100, 0.4, 0.5, 1.4, 1.5, 7.49,
      7.5, 12.6, 15.5, 16.4,
    ]) {
      expect(snapStepCount(v), `length ${v}`).toBe(legacy(v));
    }
    // ...and above 16 is exactly where the two part company: the 1-16 clamp
    // flattens to 16, this keeps the length.
    expect(legacy(64)).toBe(16);
    expect(snapStepCount(64)).toBe(64);
  });

  it('stepsPerBar reads the grid in bars for every step length the UI offers', () => {
    expect(stepsPerBar(0.25)).toBe(16); // sixteenths
    expect(stepsPerBar(0.5)).toBe(8); // eighths — the default
    expect(stepsPerBar(1)).toBe(4);
    expect(stepsPerBar(2)).toBe(2);
    expect(stepsPerBar(4)).toBe(1); // one step IS the bar
    for (const v of STEP_BEATS_VALUES) {
      expect(stepsPerBar(v) * v).toBe(BEATS_PER_BAR);
    }
    // Never 0 and never NaN: it divides step indices into bar numbers, and both
    // would put an Infinity or a NaN into a bar label and a scroll target.
    expect(stepsPerBar(0)).toBe(1);
    expect(stepsPerBar(Number.NaN)).toBe(1);
    expect(stepsPerBar(1e-320)).toBe(1);
  });
});

describe('word rhythm', () => {
  it('snapRhythmInterval keeps a STORED interval on the ladder', () => {
    for (const v of RHYTHM_BEAT_VALUES) expect(snapRhythmInterval(v)).toBe(v);
    expect(snapRhythmInterval(0.6)).toBe(0.5);
    expect(snapRhythmInterval(3)).toBe(2); // ties go to the lower entry
    expect(snapRhythmInterval(1e9)).toBe(4);
    expect(snapRhythmInterval(-5)).toBe(0.5);
    // Junk lands on the default rather than reaching a word cursor, where a NaN
    // beat is a sequence that never advances and a pad silent for good.
    expect(snapRhythmInterval(Number.NaN)).toBe(1);
    expect(snapRhythmInterval(Number.POSITIVE_INFINITY)).toBe(1);
    expect(snapRhythmInterval(0)).toBe(0.5); // still a legal interval, never 0
    for (const v of [0, -5, 1e9, 0.6, 3, Number.NaN]) {
      expect(snapRhythmInterval(v)).toBeGreaterThan(0);
    }
  });

  it('reads an absent block as OFF at the default interval', () => {
    const pad = defaultPad('p0');
    expect(pad.rhythm).toBeUndefined();
    expect(rhythmOf(pad)).toEqual(defaultRhythm());
    expect(rhythmOf(pad).mode).toBe('off');
    expect(speaksInWords(pad)).toBe(false);

    pad.rhythm = { mode: 'word', intervalBeats: 2, pattern: 'straight' };
    expect(speaksInWords(pad)).toBe(true);
    expect(rhythmOf(pad).intervalBeats).toBe(2);

    // A block that got past the codec — a mutated store, an older shape — is
    // still snapped on the way out, so no caller has to defend itself.
    pad.rhythm = { mode: 'word', intervalBeats: Number.NaN, pattern: 'straight' };
    expect(rhythmOf(pad).intervalBeats).toBe(1);
  });

  it('splits text into speakable words and caps the sequence', () => {
    expect(padWords('DOORS ARE CLOSING')).toEqual(['DOORS', 'ARE', 'CLOSING']);
    expect(padWords('  ragged   \n spacing\t here ')).toEqual(['ragged', 'spacing', 'here']);
    expect(padWords('')).toEqual([]);
    expect(padWords('   \n ')).toEqual([]);
    // Punctuation is not a word: a lone dash given its own beat is a silence
    // nobody asked for. Punctuation ATTACHED to a word rides along with it.
    expect(padWords("WAIT — DON'T")).toEqual(['WAIT', "DON'T"]);
    expect(padWords('... ??? !')).toEqual([]);
    expect(padWords('LEVEL 9 CLEAR.')).toEqual(['LEVEL', '9', 'CLEAR.']);

    const long = Array.from({ length: MAX_RHYTHM_WORDS + 20 }, (_, i) => `w${i}`).join(' ');
    const words = padWords(long);
    expect(words.length).toBe(MAX_RHYTHM_WORDS);
    expect(words[0]).toBe('w0');
    expect(words[MAX_RHYTHM_WORDS - 1]).toBe(`w${MAX_RHYTHM_WORDS - 1}`);
  });
});

describe('rhythm patterns', () => {
  it('every table is a legal onset grid', () => {
    // The scheduler walks these directly: an empty table stalls a sentence
    // forever, an onset at or past the cycle length puts a word in the wrong
    // cycle, and a cycle of 0 divides the beat axis by zero.
    const ids = new Set<string>();
    for (const p of RHYTHM_PATTERNS) {
      expect(ids.has(p.id)).toBe(false);
      ids.add(p.id);
      expect(p.onsets.length).toBeGreaterThan(0);
      expect(p.cycle).toBeGreaterThan(0);
      expect(p.label.length).toBeGreaterThan(0);
      for (const onset of p.onsets) {
        expect(Number.isFinite(onset)).toBe(true);
        expect(onset).toBeGreaterThanOrEqual(0);
        expect(onset).toBeLessThan(p.cycle);
      }
      // Ascending and distinct: the scheduler returns the first onset past a
      // beat, so an out-of-order table would hand back a slot it already spent.
      for (let i = 1; i < p.onsets.length; i++) {
        expect(p.onsets[i]).toBeGreaterThan(p.onsets[i - 1]);
      }
    }
    expect(ids.has('straight')).toBe(true);
  });

  it('spells the named grooves the way the music does', () => {
    const table = (id: string) => rhythmPatternOf(id);
    // The plain pulse: one onset, one unit — so its cycle boundary is every
    // slot and it behaves exactly as the mode did before patterns existed.
    expect(table('straight').onsets).toEqual([0]);
    expect(table('straight').cycle).toBe(1);
    // Never on the count, always on the "and".
    expect(table('offbeat').onsets).toEqual([1]);
    expect(table('offbeat').cycle).toBe(2);
    // 3+3+2.
    expect(table('tresillo').onsets).toEqual([0, 3, 6]);
    expect(table('tresillo').cycle).toBe(8);
    // Cinquillo is the tresillo with its gaps filled — five strokes, and it
    // still contains every one of the tresillo's three.
    expect(table('cinquillo').onsets).toEqual([0, 2, 3, 5, 6]);
    for (const onset of table('tresillo').onsets) {
      expect(table('cinquillo').onsets).toContain(onset);
    }
    // Long-short-short.
    expect(table('gallop').onsets).toEqual([0, 2, 3]);
    // A TIMING transform, not a subset: two onsets to the pair, the second an
    // exact two thirds of the way through it.
    expect(table('swung').onsets).toEqual([0, 4 / 3]);
    expect(table('swung').cycle).toBe(2);
    // Son clave 3-2: the three-side IS the tresillo, and the two-side answers
    // in the next bar, so the figure only closes after sixteen units.
    expect(table('clave').onsets).toEqual([0, 3, 6, 10, 12]);
    expect(table('clave').cycle).toBe(16);
    expect(table('clave').onsets.slice(0, 3)).toEqual(table('tresillo').onsets);
  });

  it('sanitizes an unknown groove to STRAIGHT', () => {
    expect(snapRhythmPattern('tresillo')).toBe('tresillo');
    expect(snapRhythmPattern('bossa')).toBe('straight');
    expect(snapRhythmPattern(undefined)).toBe('straight');
    expect(snapRhythmPattern(null)).toBe('straight');
    expect(snapRhythmPattern(7)).toBe('straight');
    // Resolving is total: the scheduler is never handed a missing table.
    expect(rhythmPatternOf('nonsense').id).toBe('straight');
    expect(rhythmPatternOf(undefined).onsets.length).toBeGreaterThan(0);
  });

  it('resolves an absent pattern on a pad to STRAIGHT', () => {
    const pad = defaultPad('p0');
    expect(rhythmOf(pad).pattern).toBe('straight');
    pad.rhythm = { mode: 'word', intervalBeats: 1, pattern: 'clave' };
    expect(rhythmOf(pad).pattern).toBe('clave');
    // Junk that got past the codec is still snapped on the way out.
    pad.rhythm = { mode: 'word', intervalBeats: 1, pattern: 'bossa' as never };
    expect(rhythmOf(pad).pattern).toBe('straight');
  });
});

describe('stripWavHeader bounds', () => {
  /**
   * A RIFF/WAVE container, long enough to clear the 44-byte gate, whose `fmt `
   * chunk sits so near the end that its declared 16-byte body runs off the
   * buffer. The walk enters the chunk (`offset + 8 <= byteLength`) and then
   * reads past the end.
   */
  const truncatedFmt = (): ArrayBuffer => {
    const bytes = new Uint8Array(44);
    const view = new DataView(bytes.buffer);
    const put = (o: number, s: string) => {
      for (let i = 0; i < s.length; i++) view.setUint8(o + i, s.charCodeAt(i));
    };
    put(0, 'RIFF');
    view.setUint32(4, 36, true);
    put(8, 'WAVE');
    put(12, 'JUNK'); // filler chunk: body 20, ends at 32
    view.setUint32(16, 12, true);
    put(32, 'fmt '); // body starts at 40, claims 16 bytes
    view.setUint32(36, 16, true); // ...but only 4 bytes remain
    return bytes.buffer;
  };

  it('returns null instead of throwing on a truncated fmt chunk', () => {
    // Reached with whatever an engine hands back, so it must not throw: a
    // RangeError here would surface as a dead pad with no explanation.
    expect(() => stripWavHeader(truncatedFmt())).not.toThrow();
    expect(stripWavHeader(truncatedFmt())).toBeNull();
  });

  it('still decodes a well-formed container', () => {
    const ab = encodeWavBuffer(new Float32Array([0, 0.5, -0.5]), 22050);
    expect(stripWavHeader(ab)?.sampleRate).toBe(22050);
  });
});
