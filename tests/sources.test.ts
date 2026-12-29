// @vitest-environment node
import { describe, it, expect, beforeEach } from 'vitest';
import { Transport } from '../src/transport/Transport';
import { FLAM_S, LoopManager } from '../src/transport/loops';
import { StepSource, currentStep } from '../src/transport/steps';
import { WordRhythmManager } from '../src/transport/words';
import {
  MAX_RHYTHM_WORDS,
  RHYTHM_BEAT_VALUES,
  RHYTHM_PATTERNS,
  Store,
  defaultState,
  rhythmPatternOf,
  type RhythmPatternId,
} from '../src/state';

let clock: { currentTime: number };
let tr: Transport;
let store: Store;
beforeEach(() => {
  clock = { currentTime: 0 };
  tr = new Transport(clock);
  tr.setBpm(120, 0);
  store = new Store(defaultState());
});
/**
 * Drop the internal sentence-run stamp. These tests are about WHEN words land;
 * what the stamp is FOR — dropping a word the same window's restart made stale
 * — is asserted where it can actually be seen, in tests/composition.test.ts.
 */
const noRun = (e: any) => {
  const { wordRun, ...rest } = e;
  return rest;
};
const collect = (s: { collect: Function }, from: number, to: number) => {
  const out: any[] = [];
  s.collect(from, to, tr, out);
  return out.map(noRun);
};
const syncPad = (index: number, value: number, offsetBeats = 0) => {
  store.set((s) => {
    const p = s.board.pads[index];
    p.loop = {
      enabled: true,
      mode: 'beats',
      value,
      offsetBeats,
      retrigger: 'cut',
      quantize: 'beat',
    };
  });
};
/**
 * Drives a source the way the real Scheduler does: the window always LEADS
 * `now`, and the horizon only ever moves forward in SECONDS — which is exactly
 * what lets a tempo change drag already-committed beats back into it.
 */
const scheduleWith = (src: { collect: Function }, lookahead = 0.12) => {
  let horizon = 0;
  const seen: any[] = [];
  return {
    seen,
    at(now: number) {
      clock.currentTime = now;
      const from = Math.max(horizon, now),
        to = now + lookahead;
      if (to <= from) return;
      const out: any[] = [];
      src.collect(from, to, tr, out);
      seen.push(...out);
      horizon = to;
    },
  };
};

describe('LoopManager', () => {
  it('queued sync loop starts on the next beat, origin on the absolute grid', () => {
    store.set((s) => {
      const p = s.board.pads[0];
      p.loop = {
        enabled: true,
        mode: 'beats',
        value: 1,
        offsetBeats: 0,
        retrigger: 'cut',
        quantize: 'beat',
      };
    });
    const lm = new LoopManager(store, tr);
    clock.currentTime = 0.3; // beat 0.6 → next beat is beat 1 at t=0.5
    expect(lm.toggle('p0')).toBe('queued');
    expect(collect(lm, 0.3, 1.3).map((e) => e.time)).toEqual([0.5, 1.0]);
    expect(lm.isActive('p0')).toBe(true);
  });
  it('emits a queued boundary the scheduler has already passed, clamped into the window', () => {
    syncPad(0, 4);
    const lm = new LoopManager(store, tr);
    clock.currentTime = 7.95; // beat 15.9 → boundary beat 16 at t=8.0
    expect(lm.toggle('p0')).toBe('queued');
    // The horizon already led the press, so the boundary sits just behind the
    // next window. It is this loop's FIRST sound and the pad has been pulsing
    // "queued" — fast-forwarding past it would buy 2 s of mislabelled silence
    // (next grid slot is beat 20). It fires clamped to the window start
    // instead, at most a lookahead late.
    expect(collect(lm, 8.06, 8.18).map((e) => e.time)).toEqual([8.06]);
    // Repeats then run on the boundary's own absolute grid, not on the clamped
    // time: beat 20 at t=10.0.
    expect(collect(lm, 9.98, 10.1).map((e) => e.time)).toEqual([10.0]);
  });
  it('does not replay a queued boundary lost to a real stall', () => {
    syncPad(0, 4);
    const lm = new LoopManager(store, tr);
    clock.currentTime = 7.95;
    expect(lm.toggle('p0')).toBe('queued');
    // A minute of throttling is history, not slop. We clamp lateness; we do
    // not replay the past — the loop just rejoins the grid in phase.
    const times = collect(lm, 68, 68.12).map((e) => e.time);
    expect(times.some((t) => t < 68)).toBe(false);
    expect(times).toEqual([68]);
  });
  it('late-snap grace starts now; the launch hit belongs to the caller', () => {
    syncPad(0, 1);
    const lm = new LoopManager(store, tr);
    clock.currentTime = 0.52; // beat 1.04 — 4% past beat 1 (<15%)
    expect(lm.toggle('p0')).toBe('started');
    expect(lm.isQueued('p0')).toBe(false); // started ⇒ not queued
    // A scheduler window always LEADS the press — it opens at the previous
    // horizon, up to a lookahead ahead of `now` — so an event at the press
    // instant can never be collected. 'started' is the contract that says the
    // caller fires that hit itself, exactly as it does for a non-looping pad;
    // collect() only ever yields the repeats.
    expect(collect(lm, 0.62, 1.6).map((e) => e.time)).toEqual([1.0, 1.5]);
  });
  it('never collects the launch hit the caller already fired', () => {
    syncPad(0, 1);
    const lm = new LoopManager(store, tr);
    clock.currentTime = 0.52;
    expect(lm.toggle('p0')).toBe('started');
    // Even a window that happens to open exactly on the press must skip it:
    // collecting it as well would double-trigger the pad.
    const times = collect(lm, 0.52, 1.6).map((e) => e.time);
    expect(times.some((t) => t < 0.6)).toBe(false);
    expect(times[0]).toBeCloseTo(1.0, 6); // straight to the absolute grid
  });
  it('free loops run on wall clock and survive stopAllSync', () => {
    store.set((s) => {
      const p = s.board.pads[1];
      p.loop = {
        enabled: true,
        mode: 'seconds',
        value: 0.4,
        offsetBeats: 0,
        retrigger: 'cut',
        quantize: 'off',
      };
    });
    const lm = new LoopManager(store, tr);
    clock.currentTime = 1;
    lm.toggle('p1');
    lm.stopAllSync();
    expect(lm.isActive('p1')).toBe(true);
    // Repeats only, at origin + n·value from n=1: the hit at the press instant
    // is the caller's, even for a window opening right on it.
    expect(collect(lm, 1, 2.3).map((e) => e.time.toFixed(1))).toEqual(['1.4', '1.8', '2.2']);
    lm.panic();
    expect(lm.isActive('p1')).toBe(false);
  });
  it('editing a free loop length keeps the phase instead of rescaling elapsed time', () => {
    store.set((s) => {
      const p = s.board.pads[1];
      p.loop = {
        enabled: true,
        mode: 'seconds',
        value: 2,
        offsetBeats: 0,
        retrigger: 'cut',
        quantize: 'off',
      };
    });
    const lm = new LoopManager(store, tr);
    clock.currentTime = 0;
    lm.toggle('p1');
    collect(lm, 0, 60); // a minute of repeats: 2, 4 … 58
    store.set((s) => {
      s.board.pads[1].loop.value = 2.5;
    });
    // Counting the new length from the ORIGIN would rescale the elapsed minute
    // and fling the pending hit from 60 out to 75. Re-anchoring keeps it where
    // it was and applies the new length to the gaps after it.
    const times = collect(lm, 60, 63).map((e) => e.time);
    expect(times[0]).toBeCloseTo(60, 6);
    expect(times[1]).toBeCloseTo(62.5, 6);
  });
  it('re-anchors from the window when a running loop switches mode', () => {
    syncPad(1, 8); // 8 beats = 4 s at 120 bpm
    const lm = new LoopManager(store, tr);
    clock.currentTime = 0;
    lm.toggle('p1');
    store.set((s) => {
      const p = s.board.pads[1];
      p.loop.mode = 'seconds';
      p.loop.value = 0.5;
    });
    // The beats cursor was anchored on a value that meant 8 BEATS; carrying it
    // over as a period edit would read it as 8 SECONDS and go quiet for eight.
    // A mode change is a fresh anchor: one new period after the window.
    expect(collect(lm, 1, 1.6).map((e) => e.time)).toEqual([1.5]);
  });
  it('refuses to drag a boundary in when that would flam the next slot', () => {
    tr.setBpm(300, 0); // 0.2 s per beat
    store.set((s) => {
      const p = s.board.pads[0];
      p.loop = {
        enabled: true,
        mode: 'beats',
        value: 0.5,
        offsetBeats: 0,
        retrigger: 'cut',
        quantize: 'beat',
      };
    });
    const lm = new LoopManager(store, tr);
    clock.currentTime = 1.98; // beat 9.9 → queued on beat 10 (t=2.0)
    expect(lm.toggle('p0')).toBe('queued');
    // This loop is 0.1 s long. Dragging the 2.0 boundary up to the window at
    // 2.06 would leave 0.04 s to the next slot at 2.1 — a flam, not a launch.
    // Past half a period late, skip it and just join the grid.
    const times = collect(lm, 2.06, 2.18).map((e) => e.time);
    expect(times.length).toBe(1);
    expect(times[0]).toBeCloseTo(2.1, 6);
  });
  it('skips a first repeat that would flam against the caller launch hit', () => {
    store.set((s) => {
      const p = s.board.pads[0];
      p.loop = {
        enabled: true,
        mode: 'beats',
        value: 4,
        offsetBeats: 0,
        retrigger: 'cut',
        quantize: 'off',
      };
    });
    const lm = new LoopManager(store, tr);
    clock.currentTime = 5.99975; // beat 11.9995 — a hair before beat 12
    expect(lm.toggle('p0')).toBe('started');
    // The absolute 4-beat grid has a slot at beat 12, 0.25 ms after the hit the
    // caller just fired. A window opening on the press — the scheduler's first
    // tick, or the one right after a stall — would deliver both, so the cursor
    // takes the following slot instead.
    expect(collect(lm, 5.99975, 6.12)).toEqual([]);
    expect(collect(lm, 7.9, 8.1).map((e) => e.time)).toEqual([8.0]);
  });
  it('gives bar-quantized loops 15% of a BEAT of grace, not 15% of the bar', () => {
    store.set((s) => {
      const p = s.board.pads[0];
      p.loop = {
        enabled: true,
        mode: 'beats',
        value: 4,
        offsetBeats: 0,
        retrigger: 'cut',
        quantize: 'bar',
      };
    });
    const lm = new LoopManager(store, tr);
    clock.currentTime = 2.15; // beat 4.3 — 0.3 beats past the bar line
    // The grace is a human-reflex window, so it is the same absolute slop at
    // every quantize setting. Scaling it by the grid would give a bar press
    // 0.6 beats of it and wrongly snap this one back to beat 4.
    expect(lm.toggle('p0')).toBe('queued');
  });
  it('keeps isQueued honest when the tempo changes under a waiting loop', () => {
    store.set((s) => {
      const p = s.board.pads[0];
      p.loop = {
        enabled: true,
        mode: 'beats',
        value: 4,
        offsetBeats: 0,
        retrigger: 'cut',
        quantize: 'bar',
      };
    });
    tr.setBpm(300, 0);
    const lm = new LoopManager(store, tr);
    clock.currentTime = 1.0; // beat 5 → next bar is beat 8 at t=1.6
    expect(lm.toggle('p0')).toBe('queued');
    expect(lm.isQueued('p0')).toBe(true);
    clock.currentTime = 1.1;
    tr.setBpm(30); // grind down: beat 8 is now t=6.1
    clock.currentTime = 3;
    expect(lm.isQueued('p0')).toBe(true); // still waiting — the beat moved, not the pad
    clock.currentTime = 6.2;
    expect(lm.isQueued('p0')).toBe(false);
  });
  it('honours a pending launch when the mode switches before it fires', () => {
    syncPad(0, 4);
    const lm = new LoopManager(store, tr);
    clock.currentTime = 0.3; // beat 0.6 → queued on beat 1 (t=0.5)
    expect(lm.toggle('p0')).toBe('queued');
    store.set((s) => {
      const p = s.board.pads[0];
      p.loop.mode = 'seconds';
      p.loop.value = 0.5;
    });
    // The pad is still pulsing "queued" and has made no sound yet. A fresh
    // anchor must not also postpone that promised hit by a period.
    expect(collect(lm, 0.4, 0.6).map((e) => e.time)).toEqual([0.4]);
  });
  it('toggle on an active loop stops it', () => {
    store.set((s) => {
      s.board.pads[0].loop.enabled = true;
    });
    const lm = new LoopManager(store, tr);
    lm.toggle('p0');
    expect(lm.toggle('p0')).toBe('stopped');
    expect(collect(lm, 0, 4).length).toBe(0);
  });
  it('slides the repeat grid by the pad offset so equal lengths interleave', () => {
    syncPad(0, 8, 0);
    syncPad(1, 8, 2);
    const lm = new LoopManager(store, tr);
    clock.currentTime = 0;
    expect(lm.toggle('p0')).toBe('started');
    expect(lm.toggle('p1')).toBe('started');
    const collected = collect(lm, 0, 10);
    const beats = (id: string) => collected.filter((e) => e.padId === id).map((e) => e.beat);
    // Two pads on the same length would otherwise always land together. The
    // offset moves the whole absolute grid, so p1 answers p0 two beats later
    // for as long as both run.
    expect(beats('p0')).toEqual([8, 16]);
    expect(beats('p1')).toEqual([2, 10, 18]);
  });
  it('starts an offset loop on its own first slot, never behind the launch', () => {
    // offset 32 against a launch at beat 0 makes the grid arithmetic go
    // negative on the way — the slot before this one is beat −96.
    store.set((s) => {
      const p = s.board.pads[0];
      p.loop = {
        enabled: true,
        mode: 'beats',
        value: 128,
        offsetBeats: 32,
        retrigger: 'cut',
        quantize: 'off',
      };
    });
    const lm = new LoopManager(store, tr);
    clock.currentTime = 0;
    expect(lm.toggle('p0')).toBe('started');
    const out = collect(lm, 0, 20);
    expect(out.map((e) => e.beat)).toEqual([32]); // 16 s in, not 0 and not −96
    expect(out.every((e) => e.time > 0)).toBe(true);
  });
  it('puts an offset loop back on its own grid after the queued boundary', () => {
    syncPad(0, 4, 2);
    const lm = new LoopManager(store, tr);
    clock.currentTime = 7.95; // beat 15.9 → boundary beat 16 at t=8.0
    expect(lm.toggle('p0')).toBe('queued');
    // The launch still belongs to the QUANTIZE grid — the player pressed for
    // the beat, not for the offset — and is dragged into the window once.
    expect(collect(lm, 8.06, 8.18).map((e) => e.time)).toEqual([8.06]);
    // The repeats then join the offset grid: beat 18, not the plain grid's 20.
    expect(collect(lm, 8.98, 9.1).map((e) => e.beat)).toEqual([18]);
  });
  it('never doubles a dragged launch onto the offset slot right behind it', () => {
    // Bounding the drag-in by half a PERIOD would assume the first repeat sits
    // one whole period after the launch. With an offset it
    // sits wherever the launch grid and the offset grid leave it — beat 18 for a
    // 4-beat loop at offset 2 launched on beat 16, one second later — so a
    // window opening 0.9 s late dragged the launch onto the heels of that slot
    // and the pad spoke twice: a choked click under `cut`, a stutter under
    // `overlap`. The boundary is ONE hit, whichever of the two delivers it.
    for (const from of [8.9, 8.99, 9.0]) {
      syncPad(0, 4, 2);
      const lm = new LoopManager(store, tr);
      clock.currentTime = 7.95; // beat 15.9 → boundary beat 16 at t=8.0
      expect(lm.toggle('p0')).toBe('queued');
      // Too late to drag without flamming beat 18, so the launch is dropped and
      // beat 18 itself is the loop's first sound.
      expect(collect(lm, from, from + 0.12).map((e) => e.time)).toEqual([9.0]);
    }
  });
  it('holds that line for a bar-quantized offset launch too', () => {
    store.set((s) => {
      const p = s.board.pads[0];
      p.loop = {
        enabled: true,
        mode: 'beats',
        value: 4,
        offsetBeats: 2,
        retrigger: 'cut',
        quantize: 'bar',
      };
    });
    const lm = new LoopManager(store, tr);
    clock.currentTime = 7.9; // beat 15.8 → bar line beat 16 at t=8.0
    expect(lm.toggle('p0')).toBe('queued');
    expect(collect(lm, 8.95, 9.07).map((e) => e.time)).toEqual([9.0]);
  });
  it('keeps the slot a tempo rise pulls just behind the horizon', () => {
    syncPad(0, 128);
    const lm = new LoopManager(store, tr);
    const sch = scheduleWith(lm);
    clock.currentTime = 0.01;
    expect(lm.toggle('p0')).toBe('started');
    for (let i = 1; i <= 2552; i++) sch.at(i * 0.025); // to 63.8, horizon 63.92
    expect(sch.seen).toEqual([]); // beat 128 is due at 64.0
    tr.setBpm(240); // now due at 63.9, behind the horizon
    for (let i = 2553; i <= 2600; i++) sch.at(i * 0.025);
    expect(sch.seen.map((e) => e.beat)).toEqual([128]);
    expect(sch.seen[0].time).toBeCloseTo(63.92, 9);
  });
  it('keeps the slot a RE-SYNC rounds onto now, and still fires it once', () => {
    syncPad(0, 4);
    const lm = new LoopManager(store, tr);
    const sch = scheduleWith(lm);
    clock.currentTime = 0.01;
    lm.toggle('p0');
    for (let i = 1; i <= 152; i++) sch.at(i * 0.025); // to 3.8 = beat 7.6
    tr.nudgePhaseTo(); // beat 8 is now
    for (let i = 153; i <= 235; i++) sch.at(i * 0.025);
    expect(sch.seen.map((e) => e.beat)).toEqual([4, 8, 12]);
  });
  it('never adds a hit when the first repeat is already behind the horizon', () => {
    // The caller fires the launch; the scheduler has by then committed 0.12 s
    // ahead. A repeat inside that lead was never coming, so it is skipped, not
    // dragged onto the heels of the launch.
    const starts = [
      { bpm: 120, value: 4, offset: 0, quantize: 'off' as const, at: 1.94 },
      { bpm: 240, value: 0.5, offset: 0, quantize: 'beat' as const, at: 1.025 },
      { bpm: 240, value: 4, offset: 0.5, quantize: 'beat' as const, at: 1.025 },
    ];
    for (const s of starts) {
      clock.currentTime = 0;
      tr = new Transport(clock);
      tr.setBpm(s.bpm, 0);
      syncPad(0, s.value, s.offset);
      store.set((st) => {
        st.board.pads[0].loop.quantize = s.quantize;
      });
      const lm = new LoopManager(store, tr);
      const sch = scheduleWith(lm);
      sch.at(s.at - 0.005);
      clock.currentTime = s.at;
      expect(lm.toggle('p0')).toBe('started');
      for (let i = 1; i <= 100; i++) sch.at(s.at + i * 0.025);
      expect(sch.seen.length).toBeGreaterThan(0);
      for (const e of sch.seen) expect(e.time).toBeCloseTo(tr.timeAt(e.beat), 9);
    }
  });
  it('does not flam a short loop when RE-SYNC pulls a slot onto its last hit', () => {
    tr.setBpm(300, 0);
    syncPad(0, 0.5);
    for (let ms = 1000; ms < 1400; ms += 5) {
      clock.currentTime = 0;
      tr = new Transport(clock);
      tr.setBpm(300, 0);
      const lm = new LoopManager(store, tr);
      const sch = scheduleWith(lm);
      clock.currentTime = 0.01;
      lm.toggle('p0');
      for (let t = 0.025; t < ms / 1000; t += 0.025) sch.at(t);
      sch.at(ms / 1000);
      tr.nudgePhaseTo();
      for (let i = 1; i <= 20; i++) sch.at(ms / 1000 + i * 0.025);
      const times = sch.seen.map((e) => e.time);
      for (let i = 1; i < times.length; i++)
        expect(times[i] - times[i - 1]).toBeGreaterThanOrEqual(FLAM_S);
    }
  });
  it('skips a slot lost to a stall shorter than the drag bound', () => {
    syncPad(0, 4);
    const lm = new LoopManager(store, tr);
    const sch = scheduleWith(lm);
    clock.currentTime = 0.01;
    lm.toggle('p0');
    for (let i = 1; i <= 75; i++) sch.at(i * 0.025); // to 1.875, horizon 1.995
    sch.at(2.115); // 240 ms without a tick; beat 4 was due at 2.0
    expect(sch.seen).toEqual([]);
  });
  it('skips a running slot a stall left behind', () => {
    syncPad(0, 4);
    const lm = new LoopManager(store, tr);
    clock.currentTime = 0.01;
    lm.toggle('p0');
    expect(collect(lm, 2.2, 2.32)).toEqual([]); // beat 4 was due at 2.0
    expect(collect(lm, 3.95, 4.07).map((e) => e.beat)).toEqual([8]);
  });
  it('delivers a queued boundary exactly once at every lateness', () => {
    // The bound is now the clearance to the pad's own first repeat, so it holds
    // for any offset rather than only for the ones a period apart. A window is
    // 0.12 s and the closest two slots can be here is half a beat (0.25 s), so
    // "the launch or the slot" is genuinely one hit, never both.
    for (const offsetBeats of [0, 0.5, 1, 2, 3.5]) {
      for (let i = 0; i <= 40; i++) {
        const from = 8 + i * 0.05; // on the boundary … 2 s late
        syncPad(0, 4, offsetBeats);
        const lm = new LoopManager(store, tr);
        clock.currentTime = 7.95;
        expect(lm.toggle('p0')).toBe('queued');
        const out = collect(lm, from, from + 0.12);
        expect(out.length).toBeLessThanOrEqual(1);
        if (out.length) expect(out[0].time).toBeGreaterThanOrEqual(from);
      }
    }
  });
  it('re-derives the drag bound from the tempo a queued loop is waiting under', () => {
    // Both halves of the bound — how late the window is, and how much room
    // there is before the pad's first offset slot — are read off the clock when
    // `collect` runs, not cached when the pad was pressed. Slowing down stretches
    // that room, so a lateness that IS refused at 120 BPM (see the 8.9 case
    // above) fits comfortably once the tempo halves.
    syncPad(0, 4, 2);
    const lm = new LoopManager(store, tr);
    clock.currentTime = 7.95; // beat 15.9 → boundary beat 16 at t=8.0
    expect(lm.toggle('p0')).toBe('queued');
    clock.currentTime = 7.98;
    tr.setBpm(60); // beat 16 is now t=8.02, beat 18 t=10.02
    expect(collect(lm, 8.9, 9.02).map((e) => e.time)).toEqual([8.9]);
    expect(collect(lm, 9.96, 10.08).map((e) => e.beat)).toEqual([18]);
  });
  it('refuses the drag when the tempo speeds up under a queued loop', () => {
    syncPad(0, 4, 2);
    const lm = new LoopManager(store, tr);
    clock.currentTime = 7.95;
    expect(lm.toggle('p0')).toBe('queued');
    clock.currentTime = 7.98;
    tr.setBpm(240); // beat 16 → t=7.99, beat 18 → t=8.49
    // The mirror image: doubling the tempo shrinks the room to 0.5 s, so 0.31 s
    // late is now past halfway. The launch is dropped and beat 18 is the loop's
    // first sound — in the window it actually falls in, not this one.
    expect(collect(lm, 8.3, 8.42)).toEqual([]);
    expect(collect(lm, 8.42, 8.54).map((e) => e.beat)).toEqual([18]);
  });
  it('delivers the boundary once at the hidden-tab lookahead, not the default one', () => {
    // A backgrounded tab widens the scheduler's window to 1.5 s (app/contextState.ts), wide
    // enough to span the launch and its repeats in one call. That is where the
    // 120 BPM double-fire was reachable without any stall at all.
    syncPad(0, 4, 2);
    const dragged = new LoopManager(store, tr);
    clock.currentTime = 7.95;
    expect(dragged.toggle('p0')).toBe('queued');
    // Inside half the room to beat 18, so the launch is dragged to the window
    // and beat 18 follows as the genuine first repeat — one launch, not two.
    const out = collect(dragged, 8.06, 9.56);
    expect(out.map((e) => e.time)).toEqual([8.06, 9.0]);
    expect(out.map((e) => e.beat)).toEqual([16, 18]);

    const refused = new LoopManager(store, tr);
    clock.currentTime = 7.95;
    expect(refused.toggle('p0')).toBe('queued');
    // Too late to drag: the wide window must deliver beat 18 alone, not beat 18
    // with the launch flammed 0.1 s in front of it.
    expect(collect(refused, 8.9, 10.4).map((e) => e.beat)).toEqual([18]);
  });
  it('keeps a dragged launch clear of the slot behind it at 300 BPM', () => {
    tr.setBpm(300, 0); // 0.2 s per beat
    // A 1-beat loop at offset 0.5 puts the first repeat half a beat after the
    // launch — 0.1 s — which one lookahead reaches on its own, with no stall
    // anywhere. Dragging by half a PERIOD closed that gap to nothing.
    for (let i = 0; i <= 20; i++) {
      const from = 2 + i * 0.005; // on the boundary … 0.1 s late
      store.set((s) => {
        const p = s.board.pads[0];
        p.loop = {
          enabled: true,
          mode: 'beats',
          value: 1,
          offsetBeats: 0.5,
          retrigger: 'cut',
          quantize: 'beat',
        };
      });
      const lm = new LoopManager(store, tr);
      clock.currentTime = 1.98; // beat 9.9 → boundary beat 10 at t=2.0
      expect(lm.toggle('p0')).toBe('queued');
      const times = collect(lm, from, from + 0.12).map((e) => e.time);
      expect(times.length).toBeGreaterThan(0);
      // The launch and the offset slot half a beat later are two hits by
      // design. What must never happen is the two arriving as one flammed hit
      // because the launch was dragged onto the slot.
      for (let n = 1; n < times.length; n++) {
        expect(times[n] - times[n - 1]).toBeGreaterThanOrEqual(0.03);
      }
    }
  });
  it('rejoins the offset grid, not the plain one, after a stall', () => {
    syncPad(0, 4, 2);
    const lm = new LoopManager(store, tr);
    clock.currentTime = 7.95;
    expect(lm.toggle('p0')).toBe('queued');
    collect(lm, 68, 68.2); // a minute of throttling: history
    expect(collect(lm, 68.9, 69.1).map((e) => e.beat)).toEqual([138]); // ≡ 2 (mod 4)
  });
  it('keeps two offsets in their own phase across a tempo change', () => {
    syncPad(0, 8, 0);
    syncPad(1, 8, 4);
    const lm = new LoopManager(store, tr);
    clock.currentTime = 0;
    lm.toggle('p0');
    lm.toggle('p1');
    const run = scheduleWith(lm);
    for (let i = 0; i <= 200; i++) run.at(i * 0.1); // 0 … 20 s at 120 bpm
    clock.currentTime = 20;
    tr.setBpm(60); // half speed, mid-loop
    for (let i = 201; i <= 600; i++) run.at(i * 0.1); // 20.1 … 60 s
    const beats = (id: string) => run.seen.filter((e) => e.padId === id).map((e) => e.beat);
    // The offset is a property of the absolute grid, so it survives the tempo
    // change exactly as the grid itself does: every eighth beat throughout,
    // four apart, with nothing dropped or repeated where the tempo halves
    // (beat 40 is the last one at 120 BPM, beat 48 the first at 60).
    expect(beats('p0')).toEqual([8, 16, 24, 32, 40, 48, 56, 64, 72, 80]);
    expect(beats('p1')).toEqual([4, 12, 20, 28, 36, 44, 52, 60, 68, 76]);
  });
  it('re-anchors onto the offset grid when a free loop switches to beats', () => {
    store.set((s) => {
      const p = s.board.pads[1];
      p.loop = {
        enabled: true,
        mode: 'seconds',
        value: 0.5,
        offsetBeats: 2,
        retrigger: 'cut',
        quantize: 'off',
      };
    });
    const lm = new LoopManager(store, tr);
    clock.currentTime = 0;
    lm.toggle('p1');
    store.set((s) => {
      const p = s.board.pads[1];
      p.loop.mode = 'beats';
      p.loop.value = 8;
    });
    // A fresh anchor is still an anchor on THIS pad's grid: beat 10, not the
    // plain grid's 8. Otherwise a pad switched mid-set falls out of sequence.
    expect(collect(lm, 1, 6).map((e) => e.beat)).toEqual([10]);
  });
  it('ignores the offset on a free-running loop', () => {
    store.set((s) => {
      const p = s.board.pads[1];
      p.loop = {
        enabled: true,
        mode: 'seconds',
        value: 0.4,
        offsetBeats: 3,
        retrigger: 'cut',
        quantize: 'off',
      };
    });
    const lm = new LoopManager(store, tr);
    clock.currentTime = 1;
    lm.toggle('p1');
    // A seconds loop answers to the wall clock and has no grid to slide.
    expect(collect(lm, 1, 2.3).map((e) => e.time.toFixed(1))).toEqual(['1.4', '1.8', '2.2']);
  });
  it('drops the cursor of a loop whose pad has gone', () => {
    store.set((s) => {
      s.board.pads[0].loop.enabled = true;
    });
    const lm = new LoopManager(store, tr);
    lm.toggle('p0');
    store.set((s) => {
      s.board.pads = [];
    }); // preset load with a shorter board
    expect(collect(lm, 0, 4)).toEqual([]);
    expect(lm.isActive('p0')).toBe(false); // dropped, not leaked forever
  });
});

describe('StepSource', () => {
  it('fires active cells at step boundaries while playing, with absolute phase', () => {
    store.set((s) => {
      s.session.playing = true;
      s.board.pattern = { stepCount: 4, stepBeats: 1, rows: { p2: [true, false, true, false] } };
    });
    const src = new StepSource(store);
    // steps at beats 0,1,2,3 → times 0,0.5,1.0,1.5; active steps 0 and 2
    expect(collect(src, 0, 2).map((e) => e.time)).toEqual([0, 1.0]);
  });
  it('is silent when transport stopped', () => {
    store.set((s) => {
      s.board.pattern.rows = { p2: [true] };
    });
    expect(collect(new StepSource(store), 0, 2)).toEqual([]);
  });
  it('never re-fires a committed step when the tempo drops', () => {
    store.set((s) => {
      s.session.playing = true;
      s.board.pattern = { stepCount: 4, stepBeats: 0.25, rows: { p2: [true, true, true, true] } };
    });
    tr.setBpm(300, 0);
    const run = scheduleWith(new StepSource(store));
    for (let i = 0; i <= 8; i++) run.at(i * 0.05); // 0 … 0.40 at 300 bpm
    clock.currentTime = 0.4;
    tr.setBpm(150); // half speed: beats stretch out
    for (let i = 9; i <= 30; i++) run.at(i * 0.05); // 0.45 … 1.50
    // The horizon is in seconds but steps live in beats, so halving the tempo
    // moves already-committed beats back inside the window. The cursor has to
    // be monotonic in STEPS, not just trusted to follow from the window.
    const beats = run.seen.map((e) => e.beat);
    expect(new Set(beats).size).toBe(beats.length); // no step committed twice
    expect(beats).toEqual([...beats].sort((a, b) => a - b)); // and never walking backwards
  });
  it('follows a live step-length change without a blackout', () => {
    store.set((s) => {
      s.session.playing = true;
      s.board.pattern = { stepCount: 4, stepBeats: 0.25, rows: { p2: [true, true, true, true] } };
    });
    const run = scheduleWith(new StepSource(store));
    for (let i = 0; i <= 1200; i++) run.at(i * 0.05); // a minute at 0.25 beats
    const before = run.seen.length;
    store.set((s) => {
      s.board.pattern.stepBeats = 4;
    }); // the STEP select, mid-play
    for (let i = 1201; i <= 1260; i++) run.at(i * 0.05);
    // A cursor counted in STEPS gets re-read in the new unit the moment the
    // length changes — 480 steps of 0.25 becoming 480 steps of 4 — and the
    // sequencer goes quiet for a quarter of an hour. Held in BEATS it just
    // lands on the next 4-beat slot, one step period away.
    const after = run.seen.slice(before).map((e) => e.time);
    expect(after.length).toBeGreaterThan(0);
    expect(after[0]).toBeLessThanOrEqual(62.1);
    const beats = run.seen.map((e) => e.beat);
    expect(new Set(beats).size).toBe(beats.length);
  });
  it('loses no steps when the step length shrinks mid-play', () => {
    store.set((s) => {
      s.session.playing = true;
      s.board.pattern = { stepCount: 16, stepBeats: 4, rows: { p2: Array(16).fill(true) } };
    });
    const run = scheduleWith(new StepSource(store));
    for (let i = 0; i <= 82; i++) run.at(i * 0.025); // to beat 4.1: the bar step on 4 has fired
    store.set((s) => {
      s.board.pattern.stepBeats = 0.25;
    }); // bars to sixteenths, mid-play
    for (let i = 83; i <= 160; i++) run.at(i * 0.025); // on to beat 8
    // A guard of half the OLD step put the cursor at beat 6, two beats past the
    // step it guarded, and the sixteenths from 4.25 to 5.75 never played. The
    // first sixteenth after the change is the first one the window reaches:
    // the horizon already stood at beat 4.34 when the select moved, so 4.5.
    const beats = run.seen.map((e) => e.beat + 0); // fold -0, as the Scheduler does
    expect(beats.slice(0, 2)).toEqual([0, 4]);
    const after = beats.slice(2);
    expect(after[0]).toBe(4.5);
    for (let n = 1; n < after.length; n++) expect(after[n] - after[n - 1]).toBeCloseTo(0.25, 9);
    expect(new Set(beats).size).toBe(beats.length);
  });
  it('refuses a pathological step length instead of spinning', () => {
    store.set((s) => {
      s.session.playing = true;
      // Denormal: n increments but n·stepBeats stays 0, so every iteration
      // lands on the same time and the walk never reaches `to`.
      s.board.pattern = { stepCount: 4, stepBeats: 1e-320 as any, rows: { p2: [true] } };
    });
    expect(collect(new StepSource(store), 0, 2)).toEqual([]);
    expect(currentStep(tr, store.state.board.pattern)).toBe(0);
  });
  it('currentStep is a pure function of the transport', () => {
    const p = { stepCount: 4, stepBeats: 1, rows: {} } as any;
    clock.currentTime = 1.1; // beat 2.2
    expect(currentStep(tr, p)).toBe(2);
  });

  /**
   * The step arithmetic is `n · stepBeats` against the absolute grid with the
   * index taken mod `stepCount`, so a longer pattern ought to be nothing but a
   * bigger modulus. "Ought to" is what these pin: the far end of the pattern,
   * the wrap, a tempo change and a throttled tab, all at the 256 ceiling.
   */
  describe('at the 256-step ceiling', () => {
    /**
     * Emitted beats, normalized. `Math.ceil(0 / stepBeats - EPSILON)` is -0, so
     * the very first step of a pattern carries a negative zero — harmless to
     * `timeAt`, which is all the app does with it, but `toEqual` compares by
     * `Object.is` and would read it as a different number from 0.
     */
    const beatsOf = (events: any[]): number[] => events.map((e) => (e.beat as number) + 0);

    /** All 256 steps armed, so every boundary fires and a skip or a repeat
     *  cannot hide behind a silent step. */
    const arm256 = (): void => {
      store.set((s) => {
        s.session.playing = true;
        s.board.pattern = { stepCount: 256, stepBeats: 0.5, rows: { p2: Array(256).fill(true) } };
      });
    };

    it('reaches the last step of a 256-step pattern and wraps back to the first', () => {
      store.set((s) => {
        s.session.playing = true;
        // Only the ends armed: step 255 is unreachable at any smaller ceiling,
        // and step 0 next time round proves the modulus, not a stalled cursor.
        const rows: boolean[] = Array(256).fill(false);
        rows[0] = true;
        rows[255] = true;
        s.board.pattern = { stepCount: 256, stepBeats: 0.5, rows: { p2: rows } };
      });
      const src = new StepSource(store);
      // 120 BPM, half-beat steps: a step is 0.25 s, so the pattern is 64 s long.
      expect(beatsOf(collect(src, 0, 0.1))).toEqual([0]);
      expect(beatsOf(collect(src, 63.7, 63.8))).toEqual([127.5]); // step 255
      expect(beatsOf(collect(src, 63.9, 64.1))).toEqual([128]); // step 0 again
    });

    it('keeps a long pattern on the grid across a tempo change, firing each step once', () => {
      arm256();
      tr.setBpm(300, 0);
      const run = scheduleWith(new StepSource(store));
      for (let i = 0; i <= 400; i++) run.at(i * 0.05); // 0 … 20 s at 300 bpm
      clock.currentTime = 20;
      tr.setBpm(150); // half speed, phase kept
      for (let i = 401; i <= 1200; i++) run.at(i * 0.05); // 20 … 60 s at 150 bpm

      const beats = beatsOf(run.seen);
      expect(beats.length).toBeGreaterThan(300); // well past one lap
      // Every step exactly once and exactly in order: consecutive half-beats
      // with no gap and no repeat is simultaneously "never skipped a step",
      // "never fired one twice" and "never left the grid".
      for (let i = 1; i < beats.length; i++) {
        expect(beats[i] - beats[i - 1]).toBeCloseTo(0.5, 9);
      }
      for (const beat of beats) expect(Number.isInteger(beat / 0.5)).toBe(true);
      // ...and the walk really did cross the wrap rather than stopping short.
      const steps = beats.map((b) => (((b / 0.5) % 256) + 256) % 256);
      expect(steps).toContain(255);
      expect(steps[steps.indexOf(255) + 1]).toBe(0);
    });

    it('rejoins in phase after a stall deep in the pattern, replaying nothing', () => {
      arm256();
      const src = new StepSource(store);
      // 120 BPM: a step is 0.25 s, so step 200 is beat 100 at t = 50.
      expect(beatsOf(collect(src, 49.99, 50.01))).toEqual([100]);

      // The tab is throttled for four minutes. Those steps are history, not
      // slop: a source that replayed them would speak 800 utterances at once.
      const rejoin = collect(src, 300, 300.1);
      expect(rejoin.map((e) => e.time)).toEqual([300]);
      expect(rejoin.every((e) => e.time >= 300)).toBe(true);
      expect(rejoin[0].beat as number).toBe(600);
      // In phase with the ABSOLUTE grid, so the step is the one the bar the
      // player is hearing is actually on — 1200 mod 256 — not step 201.
      expect(((rejoin[0].beat as number) / 0.5) % 256).toBe(176);
      // ...and the walk carries on from there rather than jumping again.
      expect(beatsOf(collect(src, 300.2, 300.3))).toEqual([600.5]);
    });

    it('goes silent on STOP and comes back on the absolute grid, not where it left off', () => {
      arm256();
      const src = new StepSource(store);
      expect(beatsOf(collect(src, 49.99, 50.01))).toEqual([100]); // step 200

      // STOP. The sequencer is one of the things the transport's STOP stops,
      // and the cursor is forgotten so the next start is free.
      store.set((s) => {
        s.session.playing = false;
      });
      expect(collect(src, 50.1, 60)).toEqual([]);

      store.set((s) => {
        s.session.playing = true;
      });
      const back = collect(src, 60, 60.1);
      // Beat 120 is step 240 — neither step 201 (resumed from the cursor) nor
      // step 0 (restarted from the top). The pattern keeps its phase across
      // being stopped, exactly as it did at 16.
      expect(beatsOf(back)).toEqual([120]);
      expect(((back[0].beat as number) / 0.5) % 256).toBe(240);
    });

    it('currentStep agrees with the walk about which of the 256 steps is sounding', () => {
      const pattern = { stepCount: 256, stepBeats: 0.5, rows: {} } as any;
      // The playhead the drawer paints and the step the scheduler fires are two
      // separate pieces of arithmetic; at 256 a disagreement would be a marker
      // a whole section away from the sound.
      for (const [time, step] of [
        [0, 0],
        [50, 200],
        [63.75, 255],
        [64, 0],
        [80, 64],
      ] as const) {
        clock.currentTime = time;
        expect(currentStep(tr, pattern)).toBe(step);
      }
    });
  });
});

/** At 120 BPM a beat is half a second, which is every time below. */
describe('WordRhythmManager', () => {
  const wordPad = (
    index: number,
    text: string,
    intervalBeats = 1,
    pattern: RhythmPatternId = 'straight',
  ) => {
    store.set((s) => {
      const p = s.board.pads[index];
      p.text = text;
      p.rhythm = { mode: 'word', intervalBeats, pattern };
    });
  };

  it('puts the first word on the next interval boundary, and the rest one apart', () => {
    wordPad(0, 'ALL DOORS SEALED');
    const wr = new WordRhythmManager(store, tr);
    clock.currentTime = 0.3; // beat 0.6, well past beat 0
    // Nothing for the caller to fire: the boundary is still ahead of the
    // window, so `collect` owns it — the loop launch contract's other half.
    expect(wr.start('p0', 0.3)).toBeNull();
    expect(wr.isActive('p0')).toBe(true);
    expect(collect(wr, 0.3, 1.3)).toEqual([
      { padId: 'p0', time: 0.5, beat: 1, word: 0 },
      { padId: 'p0', time: 1.0, beat: 2, word: 1 },
    ]);
    expect(collect(wr, 1.3, 2.3)).toEqual([{ padId: 'p0', time: 1.5, beat: 3, word: 2 }]);
    // Said in full, so the cursor is gone and the pad stops reading as running.
    expect(wr.isActive('p0')).toBe(false);
    expect(collect(wr, 2.3, 3.3)).toEqual([]);
  });

  it('hands the caller the first word when the grace window pulls it backwards', () => {
    wordPad(0, 'ALL DOORS SEALED');
    const wr = new WordRhythmManager(store, tr);
    clock.currentTime = 0.525; // beat 1.05 — a hair late for beat 1
    // Behind the scheduler's horizon already, so nothing but the caller can
    // voice it. Fired at the press instant, not at the beat's spent time.
    expect(noRun(wr.start('p0', 0.525)!)).toEqual({ padId: 'p0', time: 0.525, beat: 1, word: 0 });
    // ...and word 0 is not delivered a second time by the window that follows.
    expect(collect(wr, 0.525, 1.3)).toEqual([{ padId: 'p0', time: 1.0, beat: 2, word: 1 }]);
  });

  it('quantizes to the pad’s own interval, not to the beat', () => {
    wordPad(0, 'ONE TWO THREE', 4); // a bar apart
    wordPad(1, 'ONE TWO THREE', 0.5); // half-beats
    const wr = new WordRhythmManager(store, tr);
    clock.currentTime = 0.6; // beat 1.2
    expect(wr.start('p0', 0.6)).toBeNull();
    expect(wr.start('p1', 0.6)).toBeNull();
    expect(
      collect(wr, 0.6, 2.1)
        .filter((e) => e.padId === 'p0')
        .map((e) => e.beat),
    ).toEqual([4]);
    expect(collect(wr, 2.1, 2.2).filter((e) => e.padId === 'p1')).toEqual([]);
    // Two pads on the same interval land on the same absolute slots however
    // far apart they were started — the point of an absolute grid.
    wordPad(2, 'ONE TWO', 4);
    clock.currentTime = 2.2;
    expect(wr.start('p2', 2.2)).toBeNull();
    expect(
      collect(wr, 2.2, 4.1)
        .filter((e) => e.padId === 'p2')
        .map((e) => e.beat),
    ).toEqual([8]);
  });

  it('keeps the remaining words on the grid through a tempo change', () => {
    wordPad(0, 'ONE TWO THREE');
    const wr = new WordRhythmManager(store, tr);
    clock.currentTime = 0.3;
    wr.start('p0', 0.3);
    expect(collect(wr, 0.3, 0.8).map((e) => e.time)).toEqual([0.5]); // word 0 on beat 1

    tr.setBpm(60, 0.5); // half speed from beat 1 on
    // Beats 2 and 3 are now a second apart, and the sentence follows them
    // rather than the seconds it was committed against.
    expect(collect(wr, 0.8, 2.6)).toEqual([
      { padId: 'p0', time: 1.5, beat: 2, word: 1 },
      { padId: 'p0', time: 2.5, beat: 3, word: 2 },
    ]);
  });

  it('re-anchors the words that are left when the interval is edited', () => {
    wordPad(0, 'ONE TWO THREE FOUR');
    const wr = new WordRhythmManager(store, tr);
    clock.currentTime = 0.3;
    wr.start('p0', 0.3);
    expect(collect(wr, 0.3, 0.8).map((e) => e.word)).toEqual([0]);

    store.set((s) => {
      s.board.pads[0].rhythm = { mode: 'word', intervalBeats: 2, pattern: 'straight' };
    });
    // The sentence keeps its place — word 1 next, never word 0 again — and
    // joins the new grid at the window instead of a slot the pad no longer has.
    const rest = collect(wr, 0.8, 2.3);
    expect(rest.map((e) => e.word)).toEqual([1, 2]);
    expect(rest.map((e) => e.beat)).toEqual([2, 4]);
  });

  it('picks a stalled sentence up where it left off, without skipping a word', () => {
    wordPad(0, 'ONE TWO THREE FOUR');
    const wr = new WordRhythmManager(store, tr);
    clock.currentTime = 0.3;
    wr.start('p0', 0.3);
    expect(collect(wr, 0.3, 0.8).map((e) => e.word)).toEqual([0]);

    // The tab was throttled for ten seconds. Every slot in between is gone —
    // but each one was a DIFFERENT WORD, so losing them would speak a mangled
    // line. The cursor rejoins the grid in phase and carries on from word 1.
    clock.currentTime = 10.8;
    const rest = collect(wr, 10.8, 11.6);
    expect(rest.map((e) => e.word)).toEqual([1, 2]);
    expect(rest.map((e) => e.beat)).toEqual([22, 23]);
    expect(rest.every((e) => e.time >= 10.8)).toBe(true);
  });

  it('delivers every word exactly once through a hidden tab’s wide window', () => {
    wordPad(0, 'ONE TWO THREE FOUR FIVE SIX SEVEN EIGHT', 0.5);
    const wr = new WordRhythmManager(store, tr);
    clock.currentTime = 0;
    // Started exactly ON a boundary, which is the grace case: word 0 goes to
    // the caller, and the window owns everything after it.
    const launch = wr.start('p0', 0);
    expect(noRun(launch!)).toEqual({ padId: 'p0', time: 0, beat: 0, word: 0 });
    // The 1.5 s window a backgrounded tab commits: quarter-second slots.
    const wide = collect(wr, 0, 1.5);
    expect(wide.map((e) => e.word)).toEqual([1, 2, 3, 4, 5]);
    expect(new Set(wide.map((e) => e.time)).size).toBe(5);
    const rest = collect(wr, 1.5, 3.0);
    expect(rest.map((e) => e.word)).toEqual([6, 7]);
    // No word twice across the two windows, and none missed.
    const all = [launch!, ...wide, ...rest].map((e) => e.word);
    expect(all).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
    expect(wr.isActive('p0')).toBe(false);
  });

  it('drags a launch the horizon has passed into the window, at most once', () => {
    wordPad(0, 'ONE TWO', 4);
    const wr = new WordRhythmManager(store, tr);
    clock.currentTime = 1.95; // beat 3.9 → boundary beat 4 at t=2.0
    expect(wr.start('p0', 1.95)).toBeNull();
    // The horizon led the press, so the pad's FIRST sound sits just behind the
    // next window. Fired clamped to the window start rather than dropped.
    const dragged = collect(wr, 2.06, 2.18);
    expect(dragged).toEqual([{ padId: 'p0', time: 2.06, beat: 4, word: 0 }]);
    // Once, never twice, and the second word keeps its own slot.
    expect(collect(wr, 2.18, 4.1).map((e) => e.beat)).toEqual([8]);
  });

  it('refuses to drag a launch that is more than half way to the next word', () => {
    wordPad(0, 'ONE TWO', 0.5); // slots a quarter-second apart
    const wr = new WordRhythmManager(store, tr);
    clock.currentTime = 0.9; // beat 1.8 → boundary beat 2 at t=1.0
    expect(wr.start('p0', 0.9)).toBeNull();
    // 0.2 s late on a 0.25 s spacing: dragging it here would flam against the
    // slot the sentence is about to reach, so the sentence just joins the grid
    // and that slot — not the boundary that was missed — is its first sound.
    const late = collect(wr, 1.2, 1.32);
    expect(late.map((e) => e.beat)).toEqual([2.5]);
    expect(late.map((e) => e.time)).toEqual([1.25]);
    expect(late.map((e) => e.word)).toEqual([0]);
  });

  it('truncates the sentence at the word cap', () => {
    wordPad(0, Array.from({ length: MAX_RHYTHM_WORDS + 5 }, (_, i) => `w${i}`).join(' '), 0.5);
    const wr = new WordRhythmManager(store, tr);
    clock.currentTime = 0;
    const all = [wr.start('p0', 0)!, ...collect(wr, 0, 60)];
    expect(all.length).toBe(MAX_RHYTHM_WORDS);
    expect(all.at(-1)!.word).toBe(MAX_RHYTHM_WORDS - 1);
    expect(wr.isActive('p0')).toBe(false);
  });

  it('starts nothing for a pad that is silent, unset, or not in the mode', () => {
    const wr = new WordRhythmManager(store, tr);
    expect(wr.start('p0', 0)).toBeNull(); // no text, no rhythm block
    expect(wr.isActive('p0')).toBe(false);

    wordPad(1, '   \n  ');
    expect(wr.start('p1', 0)).toBeNull(); // nothing but whitespace
    expect(wr.isActive('p1')).toBe(false);

    store.set((s) => {
      s.board.pads[2].text = 'ALL CLEAR';
    });
    expect(wr.start('p2', 0)).toBeNull(); // mode off
    expect(wr.start('p900', 0)).toBeNull(); // no pad behind the id
    expect(wr.activeCount()).toBe(0);
  });

  it('restarts the sentence rather than running two of them', () => {
    wordPad(0, 'ONE TWO THREE');
    const wr = new WordRhythmManager(store, tr);
    clock.currentTime = 0.3;
    wr.start('p0', 0.3);
    expect(collect(wr, 0.3, 0.8).map((e) => e.word)).toEqual([0]);
    // The loop came round, or the pad was pressed again. One cursor, from the
    // top — the retrigger mode decides what happens to the voice underneath.
    clock.currentTime = 0.9;
    wr.start('p0', 0.9);
    expect(wr.activeCount()).toBe(1);
    expect(collect(wr, 0.9, 1.6).map((e) => e.word)).toEqual([0, 1]);
  });

  it('retires a cursor when the pad stops being a word-rhythm pad or empties', () => {
    wordPad(0, 'ONE TWO THREE');
    wordPad(1, 'ONE TWO THREE');
    const wr = new WordRhythmManager(store, tr);
    clock.currentTime = 0.3;
    wr.start('p0', 0.3);
    wr.start('p1', 0.3);
    expect(wr.activeCount()).toBe(2);

    store.set((s) => {
      s.board.pads[0].rhythm = { mode: 'off', intervalBeats: 1, pattern: 'straight' };
      s.board.pads[1].text = '';
    });
    expect(collect(wr, 0.3, 1.3)).toEqual([]);
    expect(wr.activeCount()).toBe(0);
  });

  it('walks a syncopated table and wraps into the next cycle', () => {
    // TRESILLO on half-beat units: onsets 0, 3, 6 of an 8-unit cycle, so the
    // cycle is 4 beats — one bar — and the figure is the 3+3+2 everybody knows.
    wordPad(0, 'ONE TWO THREE FOUR FIVE', 0.5, 'tresillo');
    const wr = new WordRhythmManager(store, tr);
    clock.currentTime = 0;
    const launch = wr.start('p0', 0);
    expect(noRun(launch!)).toEqual({ padId: 'p0', time: 0, beat: 0, word: 0 });
    // Words 1 and 2 finish the first cycle, then it WRAPS: word 3 is onset 0 of
    // the next cycle (beat 4), word 4 is onset 3 of it.
    const rest = collect(wr, 0, 6);
    expect(rest.map((e) => e.beat)).toEqual([1.5, 3, 4, 5.5]);
    expect(rest.map((e) => e.word)).toEqual([1, 2, 3, 4]);
    // 3+3+2 in interval units, which at a half-beat interval is 1.5 beats,
    // 1.5 beats, 1 beat — the gap back to the top of the next cycle.
    expect(rest.map((e) => e.time)).toEqual([0.75, 1.5, 2, 2.75]);
  });

  it('starts an OFFBEAT sentence on the "and", never on the count', () => {
    wordPad(0, 'ONE TWO', 1, 'offbeat');
    const wr = new WordRhythmManager(store, tr);
    clock.currentTime = 0;
    // The pattern's first onset is a whole unit past the top of its cycle, so
    // even a press landing exactly on the boundary has its first word AHEAD of
    // it — nothing for the caller to fire, and collect owns the launch.
    expect(wr.start('p0', 0)).toBeNull();
    expect(collect(wr, 0, 3).map((e) => e.beat)).toEqual([1, 3]);
  });

  it('quantizes the start to the CYCLE, not to any onset', () => {
    // Dropping into the middle of a syncopated figure gives you its offcuts in
    // a different order, so a sentence waits for the top of the cycle.
    wordPad(0, 'ONE TWO THREE', 0.5, 'tresillo');
    const wr = new WordRhythmManager(store, tr);
    clock.currentTime = 1.1; // beat 2.2 — mid-cycle
    expect(wr.start('p0', 1.1)).toBeNull();
    // Beat 4 is the next cycle top, NOT beat 3 (which is onset 6 of this one).
    expect(collect(wr, 1.1, 3).map((e) => e.beat)).toEqual([4, 5.5]);
  });

  it('spans two cycles of the figure for CLAVE without special-casing it', () => {
    wordPad(0, 'ONE TWO THREE FOUR FIVE SIX', 0.5, 'clave');
    const wr = new WordRhythmManager(store, tr);
    clock.currentTime = 0;
    expect(noRun(wr.start('p0', 0)!)).toEqual({ padId: 'p0', time: 0, beat: 0, word: 0 });
    const rest = collect(wr, 0, 12);
    // Five strokes over sixteen half-beat units — two bars — then the sixth
    // word wraps to the top of the next two-bar cycle at beat 8.
    expect(rest.map((e) => e.beat)).toEqual([1.5, 3, 5, 6, 8]);
    expect(rest.map((e) => e.word)).toEqual([1, 2, 3, 4, 5]);
  });

  it('places SWUNG pairs at an exact 2:1, not on the plain grid', () => {
    wordPad(0, 'ONE TWO THREE FOUR', 1, 'swung');
    const wr = new WordRhythmManager(store, tr);
    clock.currentTime = 0;
    expect(noRun(wr.start('p0', 0)!)).toEqual({ padId: 'p0', time: 0, beat: 0, word: 0 });
    const rest = collect(wr, 0, 6);
    // Long then short: the second of each pair sits two thirds of the way
    // through it, so the beats are 4/3, 2 and 2 + 4/3 rather than 1, 2, 3.
    expect(rest.map((e) => e.beat)).toEqual([4 / 3, 2, 2 + 4 / 3]);
    expect(rest.map((e) => e.word)).toEqual([1, 2, 3]);
  });

  it('keeps a syncopated sentence on the grid through a tempo change', () => {
    wordPad(0, 'ONE TWO THREE', 0.5, 'tresillo');
    const wr = new WordRhythmManager(store, tr);
    clock.currentTime = 0;
    wr.start('p0', 0);
    expect(collect(wr, 0, 1).map((e) => e.beat)).toEqual([1.5]);

    tr.setBpm(60, 0.75); // half speed from beat 1.5
    // The remaining onsets are BEATS, so they follow the new grid rather than
    // the seconds they were committed against: beat 3 is now a second and a
    // half after beat 1.5 instead of three quarters of one.
    const rest = collect(wr, 1, 3);
    expect(rest.map((e) => e.beat)).toEqual([3]);
    expect(rest.map((e) => e.time)).toEqual([2.25]);
  });

  it('rejoins the PATTERN grid after a stall, keeping its place in the sentence', () => {
    wordPad(0, 'ONE TWO THREE FOUR FIVE', 0.5, 'tresillo');
    const wr = new WordRhythmManager(store, tr);
    clock.currentTime = 0;
    wr.start('p0', 0); // word 0 fired by the caller
    expect(collect(wr, 0, 1).map((e) => e.word)).toEqual([1]);

    clock.currentTime = 10.2; // throttled for ten seconds
    const rest = collect(wr, 10.2, 11.6);
    // Word 2 next — the sentence never loses its place — and it lands on a real
    // tresillo onset rather than wherever the cursor happened to be: beat 20.4
    // is mid-cycle, and that cycle's onsets are beats 20, 21.5 and 23.
    expect(rest.map((e) => e.word)).toEqual([2, 3]);
    expect(rest.map((e) => e.beat)).toEqual([21.5, 23]);
    for (const e of rest) expect(e.time).toBeGreaterThanOrEqual(10.2);
  });

  it('re-anchors on the new groove when the pattern is switched mid-sentence', () => {
    wordPad(0, 'ONE TWO THREE FOUR', 0.5, 'straight');
    const wr = new WordRhythmManager(store, tr);
    clock.currentTime = 0;
    wr.start('p0', 0);
    expect(collect(wr, 0, 0.4).map((e) => e.beat)).toEqual([0.5]);

    store.set((s) => {
      s.board.pads[0].rhythm = { mode: 'word', intervalBeats: 0.5, pattern: 'tresillo' };
    });
    // Word 2 next, on the tresillo grid, at the first onset from the window on.
    const rest = collect(wr, 0.4, 2);
    expect(rest.map((e) => e.word)).toEqual([2, 3]);
    expect(rest.map((e) => e.beat)).toEqual([1.5, 3]);
  });

  it('every groove delivers each word once, in order, whatever the spacing', () => {
    // A sweep rather than a case each: the onset walk is the one piece of math
    // every pattern shares, and a table that double-emits or stalls is a pad
    // that repeats a word or goes silent for good.
    for (const pattern of RHYTHM_PATTERNS) {
      for (const interval of [0.5, 1, 2, 4]) {
        clock = { currentTime: 0 };
        tr = new Transport(clock);
        tr.setBpm(120, 0);
        store = new Store(defaultState());
        wordPad(0, 'ONE TWO THREE FOUR FIVE SIX SEVEN', interval, pattern.id);
        const wr = new WordRhythmManager(store, tr);
        const launch = wr.start('p0', 0);
        const seen = launch ? [launch] : [];
        // Long enough for seven words at the widest spacing and cycle.
        for (let t = 0; t < 400; t += 1) {
          clock.currentTime = t;
          seen.push(...collect(wr, t, t + 1));
        }
        const label = `${pattern.id} @ ${interval}`;
        expect(
          seen.map((e) => e.word),
          label,
        ).toEqual([0, 1, 2, 3, 4, 5, 6]);
        // Strictly increasing in time: no word ever lands on or before the one
        // in front of it, on any table.
        for (let i = 1; i < seen.length; i++) {
          expect(seen[i].beat, label).toBeGreaterThan(seen[i - 1].beat!);
        }
        // ...and every onset is one the pattern actually names.
        const table = rhythmPatternOf(pattern.id);
        const cycleBeats = table.cycle * interval;
        for (const e of seen) {
          const within = e.beat! - Math.floor(e.beat! / cycleBeats) * cycleBeats;
          const named = table.onsets.some((o) => Math.abs(o * interval - within) < 1e-9);
          expect(named, `${label} beat ${e.beat}`).toBe(true);
        }
        expect(wr.isActive('p0')).toBe(false);
      }
    }
  });

  it('refuses to wait more than two bars for the top of a long cycle', () => {
    // CLAVE at a bar per onset is a 64-beat cycle — half a minute at 120 BPM.
    // A pad that sits silent that long after a press reads as broken, so past
    // the cap the sentence joins the figure part-way through instead.
    wordPad(0, 'ONE TWO THREE', 4, 'clave');
    const wr = new WordRhythmManager(store, tr);
    clock.currentTime = 5; // beat 10, mid-cycle
    expect(wr.start('p0', 5)).toBeNull();
    const first = collect(wr, 5, 12)[0];
    // Beat 12 is the clave's onset 3 — the next stroke of the figure — not
    // beat 64, which is where the next cycle top would have been.
    expect(first.beat).toBe(12);
    expect(first.word).toBe(0); // still the top of the line
    expect(first.beat - 10).toBeLessThanOrEqual(16);

    // The cap does NOT apply when the cycle top is close enough to be worth
    // waiting for: a short cycle still starts the figure from its beginning.
    wordPad(1, 'ONE TWO THREE', 0.5, 'tresillo'); // 4-beat cycle
    clock.currentTime = 1.1; // beat 2.2, mid-cycle
    expect(wr.start('p1', 1.1)).toBeNull();
    expect(collect(wr, 1.1, 3).filter((e) => e.padId === 'p1')[0].beat).toBe(4);
  });

  it('adopts a sentence whose first word has not sounded, instead of restarting it', () => {
    // OFFBEAT's first onset is a whole slot past the top of its cycle, so a
    // one-beat loop comes round sooner than the sentence can get its opening
    // word out. Minting a fresh run on every repeat threw that word away and
    // pushed the next one further off — the pad sat armed, pulsing queued, and
    // silent for good. A hit that lands before the first word joins the run.
    wordPad(0, 'ONE TWO THREE', 1, 'offbeat');
    const wr = new WordRhythmManager(store, tr);
    clock.currentTime = 0;
    expect(wr.start('p0', 0)).toBeNull(); // queued, first word on beat 1

    clock.currentTime = 0.5; // beat 1 — that word's own slot
    expect(wr.start('p0', 0.5)).toBeNull();
    const out: any[] = [];
    wr.collect(0, 0.6, tr, out);
    expect(out.map((e) => e.beat)).toEqual([1]);
    expect(out.map((e) => e.word)).toEqual([0]);
    // Adopted, not replaced: the word the outgoing run had already committed is
    // still the current run's, so the trigger path plays it.
    expect(wr.isCurrent(out[0])).toBe(true);

    // Past that first word, a hit means what it always meant: start again.
    clock.currentTime = 1.0; // beat 2
    expect(wr.start('p0', 1.0)).toBeNull();
    expect(wr.isCurrent(out[0])).toBe(false); // the old run's words are stale now
  });

  it('pulses QUEUED while a sentence waits for its first word', () => {
    wordPad(0, 'ONE TWO THREE', 0.5, 'tresillo');
    const wr = new WordRhythmManager(store, tr);
    clock.currentTime = 1.1; // beat 2.2 → waits for beat 4
    expect(wr.isQueued('p0')).toBe(false); // nothing started yet
    wr.start('p0', 1.1);
    // Armed, silent, and the face needs to say why.
    expect(wr.isActive('p0')).toBe(true);
    expect(wr.isQueued('p0')).toBe(true);

    // Resolved against the CURRENT tempo, like the loop's: slowing the
    // transport genuinely moves that first onset later.
    tr.setBpm(60, 1.1);
    expect(wr.isQueued('p0')).toBe(true);

    collect(wr, 1.1, 4); // the first word is committed
    expect(wr.isQueued('p0')).toBe(false);
    expect(wr.isQueued('p1')).toBe(false); // never started
  });

  it('keeps every table clear of the flam bound at the top tempo', () => {
    // A dragged-in launch is refused past HALF the clearance to the next onset,
    // so a table whose tightest gap fell under twice FLAM_S at 300 BPM would
    // start flamming instead of joining the grid. SWUNG at a half-beat interval
    // is the tightest the shipped set gets: a third of a beat, 33.3 ms at 300,
    // against a 30 ms bound. This fails loudly if a future table goes tighter.
    const beatSeconds = 60 / 300; // MAX_BPM
    for (const pattern of RHYTHM_PATTERNS) {
      for (const interval of RHYTHM_BEAT_VALUES) {
        const table = rhythmPatternOf(pattern.id);
        const positions = table.onsets.map((o) => o * interval);
        const gaps = positions.map((p, i) =>
          i + 1 < positions.length
            ? positions[i + 1] - p
            : table.cycle * interval - p + positions[0],
        );
        const tightest = Math.min(...gaps) * beatSeconds;
        expect(tightest / 2, `${pattern.id} @ ${interval}`).toBeGreaterThan(FLAM_S);
      }
    }
  });

  it('stops on STOP, on panic, and on a single pad', () => {
    wordPad(0, 'ONE TWO THREE');
    wordPad(1, 'ONE TWO THREE');
    const wr = new WordRhythmManager(store, tr);
    clock.currentTime = 0.3;
    wr.start('p0', 0.3);
    wr.start('p1', 0.3);

    wr.stop('p0');
    expect(wr.isActive('p0')).toBe(false);
    expect(wr.isActive('p1')).toBe(true);

    // Every sentence is tempo-locked, so STOP takes all of them — there is no
    // free-running kind to spare the way there is for loops.
    wr.stopAllSync();
    expect(wr.activeCount()).toBe(0);
    expect(collect(wr, 0.3, 2.3)).toEqual([]);

    wr.start('p0', 0.3);
    wr.panic();
    expect(wr.activeCount()).toBe(0);
  });
});
