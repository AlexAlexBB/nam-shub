// @vitest-environment node
/**
 * The sources COMPOSED — loops, word rhythm and the sequencer feeding one
 * scheduler and one trigger funnel, wired exactly as `boot()` wires them.
 *
 * Other tests drive one source at a time. They cannot cover this interaction:
 * a window is COLLECTED IN FULL and only then fired, so a hit that restarts a
 * sentence is fired from inside the same window the outgoing cursor was already
 * collected into.
 *
 * The rule this file exists to hold: ONE PAD NEVER SPEAKS TWICE ON ONE INSTANT.
 */

import { describe, it, expect } from 'vitest';
import { createFire } from '../src/app/fire';
import { Scheduler, type TriggerEvent } from '../src/transport/Scheduler';
import { LoopManager } from '../src/transport/loops';
import { StepSource } from '../src/transport/steps';
import { WordRhythmManager } from '../src/transport/words';
import { RHYTHM_BEAT_VALUES, RHYTHM_PATTERNS, Store, defaultState, type PadId } from '../src/state';
import { Transport } from '../src/transport/Transport';

const buf = (n = 1) => ({ length: n }) as unknown as AudioBuffer;

const SENTENCE = 'ONE TWO THREE FOUR FIVE SIX SEVEN EIGHT';

/** The real wiring: three sources, one scheduler, the real `fire`. */
function rig() {
  const clock = { currentTime: 0 };
  const tr = new Transport(clock);
  tr.setBpm(120, 0);
  const store = new Store(defaultState());

  const loops = new LoopManager(store, tr);
  const words = new WordRhythmManager(store, tr);
  const steps = new StepSource(store);

  /** Everything that actually reached the audio clock, in the order it did. */
  const played: TriggerEvent[] = [];
  const fire = createFire({
    store,
    // Always rendered: this file is about WHEN things sound, and a missing
    // buffer would hide a collision behind a silence.
    buffers: { bufferFor: () => buf(), wordBufferFor: () => buf() },
    voices: { trigger: () => true },
    words,
    now: () => clock.currentTime,
    onFired: (ev) => played.push(ev),
    // Nothing here may fail quietly — a swallowed throw would read as silence.
    onError: (_padId, err) => {
      throw err;
    },
  });

  const scheduler = new Scheduler(tr, fire, { lookaheadS: 0.12 });
  // Source order matters and is boot()'s: loops, sentences, then steps.
  scheduler.addSource(loops);
  scheduler.addSource(words);
  scheduler.addSource(steps);

  const run = (toSeconds: number, step = 0.12): void => {
    for (let t = clock.currentTime; t < toSeconds; t += step) {
      clock.currentTime = t;
      scheduler.tick();
    }
  };

  /** Instants where one pad was asked to speak more than once. */
  const collisions = (): [number, number[]][] => {
    const byTime = new Map<string, number[]>();
    for (const ev of played) {
      const at = `${ev.padId}@${ev.time.toFixed(6)}`;
      byTime.set(at, [...(byTime.get(at) ?? []), ev.word ?? -1]);
    }
    return [...byTime.entries()]
      .filter(([, ws]) => ws.length > 1)
      .map(([at, ws]): [number, number[]] => [Number(at.split('@')[1]), ws]);
  };

  const wordPad = (
    index: number,
    text = SENTENCE,
    intervalBeats = 1,
    pattern = 'straight',
  ): void => {
    store.set((s) => {
      s.board.pads[index].text = text;
      s.board.pads[index].rhythm = { mode: 'word', intervalBeats, pattern: pattern as never };
    });
  };

  const loopPad = (index: number, value: number): void => {
    store.set((s) => {
      s.board.pads[index].loop = {
        enabled: true,
        mode: 'beats',
        value,
        offsetBeats: 0,
        retrigger: 'cut',
        quantize: 'off',
      };
    });
  };

  return { clock, tr, store, loops, words, steps, fire, played, run, collisions, wordPad, loopPad };
}

describe('a loop repeating a word-rhythm pad', () => {
  it('never speaks two words of the pad on one instant', () => {
    // The default groove, a beat per word, an eight-word line on a four-beat
    // loop. The outgoing cursor's FIVE and the new run's ONE both land on
    // 2.00 s, and under `cut` the second would choke the first on every
    // downbeat.
    const r = rig();
    r.wordPad(0);
    r.loopPad(0, 4);
    expect(r.loops.toggle('p0')).toBe('started');
    r.fire({ padId: 'p0', time: 0 }); // the launch contract's caller hit
    r.run(20);

    expect(r.collisions()).toEqual([]);
    // ...and the pad still speaks: four words per two-second pass, from the top
    // each time, because the loop comes round before the sentence finishes.
    expect(r.played.slice(0, 8).map((e) => e.word)).toEqual([0, 1, 2, 3, 0, 1, 2, 3]);
    expect(r.played.length).toBeGreaterThan(30);
  });

  it('lets a sentence shorter than the loop finish, every pass', () => {
    // The composition that was already correct, kept correct: two words on a
    // four-beat loop speak and then leave the rest of the pass silent.
    const r = rig();
    r.wordPad(0, 'ONE TWO');
    r.loopPad(0, 4);
    expect(r.loops.toggle('p0')).toBe('started');
    r.fire({ padId: 'p0', time: 0 });
    r.run(12);

    expect(r.collisions()).toEqual([]);
    expect(r.played.slice(0, 12).map((e) => e.word)).toEqual([0, 1, 0, 1, 0, 1, 0, 1, 0, 1, 0, 1]);
    // Two hits a pass, a pass every 2 s, and the pair a beat apart.
    expect(r.played.slice(0, 4).map((e) => e.time)).toEqual([0, 0.5, 2, 2.5]);
  });

  it('holds for every groove, spacing and loop length', () => {
    // Every combination of groove, spacing and loop length: 196 in all.
    const failures: string[] = [];
    for (const pattern of RHYTHM_PATTERNS) {
      for (const interval of RHYTHM_BEAT_VALUES) {
        for (const loopBeats of [0.5, 1, 2, 4, 8, 16, 32]) {
          const r = rig();
          r.wordPad(0, SENTENCE, interval, pattern.id);
          r.loopPad(0, loopBeats);
          r.loops.toggle('p0');
          r.fire({ padId: 'p0', time: 0 });
          r.run(24);
          const hits = r.collisions();
          const where = `${pattern.id} @ ${interval} on a ${loopBeats}-beat loop`;
          if (hits.length) failures.push(`${where}: ${hits.length} collisions`);
          // ...and the other half of the bar: a pad that speaks must not be
          // silenced by the very rule that stops it doubling. Dropping a word
          // the restart made stale is only correct while the pad still speaks.
          if (r.played.length === 0) failures.push(`${where}: SILENT`);
        }
      }
    }
    expect(failures).toEqual([]);
  });

  it('keeps speaking when repeats come round faster than the first word', () => {
    // OFFBEAT's opening onset is a whole slot past the top of its cycle, and a
    // one-beat loop repeats sooner than that. If every repeat minted a run,
    // discarded the word the outgoing one had queued and re-anchored further
    // out, the pad would stay armed and pulsing but never speak.
    for (const [interval, loopBeats] of [
      [0.5, 0.5],
      [1, 0.5],
      [1, 1],
      [2, 0.5],
      [2, 1],
      [2, 2],
      [4, 4],
    ]) {
      const r = rig();
      r.wordPad(0, SENTENCE, interval, 'offbeat');
      r.loopPad(0, loopBeats);
      r.loops.toggle('p0');
      r.fire({ padId: 'p0', time: 0 });
      r.run(24);
      const where = `offbeat @ ${interval} on a ${loopBeats}-beat loop`;
      expect(r.played.length, `${where} went silent`).toBeGreaterThan(0);
      expect(r.collisions(), where).toEqual([]);
      // Every onset it lands on is a real offbeat slot of the pattern.
      for (const e of r.played) expect((e.beat! / interval) % 2, where).toBe(1);
    }
  });
});

describe('the sequencer driving a word-rhythm pad', () => {
  it('restarts the sentence per step without doubling a word', () => {
    const r = rig();
    r.wordPad(0);
    r.store.set((s) => {
      s.session.playing = true;
      s.board.pattern = { stepCount: 4, stepBeats: 1, rows: { p0: [true, false, false, false] } };
    });
    r.run(16);

    expect(r.collisions()).toEqual([]);
    // A step every four beats, a word every beat: four words get out before the
    // next step takes the sentence back to the top.
    expect(r.played.slice(0, 8).map((e) => e.word)).toEqual([0, 1, 2, 3, 0, 1, 2, 3]);
  });

  it('keeps two word pads on one pattern independent', () => {
    // The run stamp is per pad: one pad restarting must not silence another's
    // words, which a single shared generation counter would have done.
    const r = rig();
    r.wordPad(0, 'ONE TWO THREE FOUR', 1);
    r.wordPad(1, 'ONE TWO THREE FOUR', 1);
    r.store.set((s) => {
      s.session.playing = true;
      s.board.pattern = {
        stepCount: 4,
        stepBeats: 1,
        rows: { p0: [true, false, false, false], p1: [false, false, true, false] },
      };
    });
    r.run(12);

    expect(r.collisions()).toEqual([]);
    const of = (padId: PadId) => r.played.filter((e) => e.padId === padId).map((e) => e.word);
    expect(of('p0').slice(0, 4)).toEqual([0, 1, 2, 3]);
    expect(of('p1').slice(0, 4)).toEqual([0, 1, 2, 3]);
  });
});

describe('a word-rhythm pad on its own', () => {
  it('speaks its whole sentence, last word included', () => {
    // The other half of the stale-run rule: the cursor is retired by the same
    // `collect` that emits the final word, so a naive "is the runtime still
    // there?" check would have swallowed it.
    const r = rig();
    r.wordPad(0);
    r.fire({ padId: 'p0', time: 0 });
    r.run(8);

    expect(r.collisions()).toEqual([]);
    expect(r.played.map((e) => e.word)).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
    expect(r.played.map((e) => e.time)).toEqual([0, 0.5, 1, 1.5, 2, 2.5, 3, 3.5]);
  });

  it('announces only the hits that actually sounded', () => {
    // `skip` retrigger REFUSES a hit while the pad is still sounding. The flash
    // queue and every probe downstream feed off `onFired`, so counting a
    // refused hit lit a pad face for a sound that never happened — and left
    // instrumentation unable to tell the two apart.
    const clock = { currentTime: 0 };
    const store = new Store(defaultState());
    store.set((s) => {
      s.board.pads[0].text = 'ALL CLEAR';
      s.board.pads[0].loop.retrigger = 'skip';
    });
    const offered: number[] = [];
    const fired: number[] = [];
    const fire = createFire({
      store,
      buffers: { bufferFor: () => buf(), wordBufferFor: () => buf() },
      voices: {
        trigger: (_id, _b, when) => {
          offered.push(when);
          return offered.length === 1; // the second is refused
        },
      },
      words: { start: () => null, isCurrent: () => true },
      now: () => clock.currentTime,
      onFired: (ev) => fired.push(ev.time),
      onError: (_p, err) => {
        throw err;
      },
    });

    fire({ padId: 'p0', time: 0 });
    fire({ padId: 'p0', time: 0.1 });
    expect(offered.length).toBe(2);
    expect(fired).toEqual([0]); // only the one that sounded
  });

  it('speaks the whole line, once, when the mode is off', () => {
    const r = rig();
    r.store.set((s) => {
      s.board.pads[0].text = SENTENCE;
    });
    r.fire({ padId: 'p0', time: 0 });
    r.run(8);
    expect(r.played.map((e) => e.word)).toEqual([undefined]);
  });
});
