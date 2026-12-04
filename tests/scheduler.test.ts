import { describe, it, expect } from 'vitest';
import { Transport } from '../src/transport/Transport';
import { Scheduler, type TriggerEvent, type EventSource } from '../src/transport/Scheduler';

function setup() {
  const clock = { currentTime: 0 };
  const tr = new Transport(clock);
  tr.setBpm(120, 0);
  const fired: TriggerEvent[] = [];
  const sch = new Scheduler(tr, (ev) => fired.push(ev), { lookaheadS: 0.12 });
  return { clock, tr, sch, fired };
}
const everyBeat = (padId: string): EventSource => ({
  collect(from, to, tr, out) {
    for (let b = Math.ceil(tr.beatAt(from) - 1e-9); tr.timeAt(b) < to; b++)
      if (tr.timeAt(b) >= from) out.push({ padId, time: tr.timeAt(b), beat: b });
  },
});

describe('Scheduler', () => {
  it('commits events inside the window exactly once', () => {
    const { clock, sch, fired } = setup();
    sch.addSource(everyBeat('p0'));
    sch.tick(); // window [0, 0.12) → beat 0
    expect(fired.map((e) => e.beat)).toEqual([0]);
    sch.tick(); // same window, horizon advanced → nothing
    expect(fired.length).toBe(1);
    clock.currentTime = 0.45;
    sch.tick(); // window [0.45,0.57) → beat 1 @0.5
    expect(fired.map((e) => e.beat)).toEqual([0, 1]);
  });
  it('never re-emits after a long stall (horizon clamps to now)', () => {
    const { clock, sch, fired } = setup();
    sch.addSource(everyBeat('p0'));
    sch.tick();
    clock.currentTime = 10;
    sch.tick(); // stall: only beats in [10,10.12)
    expect(fired.filter((e) => e.time < 10).length).toBe(1); // just the original beat 0
  });
  it('sorts multi-source output by time', () => {
    const { sch, fired } = setup();
    sch.addSource({
      collect: (_f, _t, _tr, o) => {
        o.push({ padId: 'b', time: 0.06 });
      },
    });
    sch.addSource({
      collect: (_f, _t, _tr, o) => {
        o.push({ padId: 'a', time: 0.01 });
      },
    });
    sch.tick();
    expect(fired.map((e) => e.padId)).toEqual(['a', 'b']);
  });
  it('drainBeats yields whole-beat markers once', () => {
    const { clock: _clock, tr: _tr, sch } = setup();
    sch.tick();
    expect(sch.drainBeats(0.2)).toEqual([0]);
    expect(sch.drainBeats(0.2)).toEqual([]);
  });
  it('never queues the same beat marker twice across a tempo drop', () => {
    const { clock, tr, sch } = setup();
    for (let i = 0; i <= 8; i++) {
      clock.currentTime = i * 0.05;
      sch.tick();
    }
    tr.setBpm(60); // halve at t=0.4: committed beats slide later
    for (let i = 9; i <= 40; i++) {
      clock.currentTime = i * 0.05;
      sch.tick();
    }
    const beats = sch.drainBeats(1e6);
    expect(new Set(beats).size).toBe(beats.length);
  });
  it('isolates a throwing fire from the rest of the window', () => {
    const clock = { currentTime: 0 };
    const tr = new Transport(clock);
    tr.setBpm(120, 0);
    const fired: string[] = [];
    const errors: unknown[] = [];
    const sch = new Scheduler(
      tr,
      (ev) => {
        if (ev.padId === 'bad') throw new Error('render exploded');
        fired.push(ev.padId);
      },
      { lookaheadS: 0.12, onFireError: (e) => errors.push(e) },
    );
    sch.addSource({
      collect: (_f, _t, _tr, o) => {
        o.push({ padId: 'bad', time: 0.01 });
        o.push({ padId: 'good', time: 0.02 });
      },
    });
    sch.tick();
    expect(fired).toEqual(['good']); // one broken pad does not silence the board
    expect(errors.length).toBe(1);
  });
  it('commits the window before firing, so a throw cannot make it repeat', () => {
    const clock = { currentTime: 0 };
    const tr = new Transport(clock);
    tr.setBpm(120, 0);
    let calls = 0;
    const sch = new Scheduler(
      tr,
      () => {
        calls++;
        throw new Error('boom');
      },
      {
        lookaheadS: 0.12,
        onFireError: () => {
          throw new Error('the handler is broken too');
        },
      },
    );
    sch.addSource({
      collect: (_f, _t, _tr, o) => {
        o.push({ padId: 'p0', time: 0.01 });
      },
    });
    expect(() => sch.tick()).toThrow();
    expect(() => sch.tick()).not.toThrow(); // horizon already moved past it
    expect(calls).toBe(1);
  });
  it('widens the window on demand and reports which clock it got', () => {
    const { sch, fired } = setup();
    sch.addSource(everyBeat('p0'));
    expect(sch.usingWorker).toBe(false); // nothing running yet
    sch.setLookahead(0.6);
    sch.tick(); // [0, 0.6) now spans beats 0 and 1
    expect(fired.map((e) => e.beat)).toEqual([0, 1]);
    sch.start();
    expect(sch.usingWorker).toBe(false); // jsdom has no Worker → interval fallback
    sch.stop();
  });
  it('ignores a non-finite lookahead instead of poisoning the horizon', () => {
    const { clock, sch, fired } = setup();
    sch.addSource(everyBeat('p0'));
    sch.setLookahead(NaN); // NaN would make every later window NaN too
    sch.tick();
    expect(fired.map((e) => e.beat)).toEqual([0]);
    clock.currentTime = 0.45;
    sch.tick();
    expect(fired.map((e) => e.beat)).toEqual([0, 1]);
  });
  it('refuses a non-finite lookahead and caps an absurd one', () => {
    const { sch, fired } = setup();
    sch.addSource(everyBeat('p0'));
    sch.setLookahead(Infinity); // no sane number to guess: keep what we had
    sch.tick();
    expect(fired.map((e) => e.beat)).toEqual([0]); // still the 0.12 s window
    const big = setup();
    big.sch.addSource(everyBeat('p0'));
    big.sch.setLookahead(9999); // finite but absurd: clamped to 2 s
    big.sch.tick();
    expect(big.fired.map((e) => e.beat)).toEqual([0, 1, 2, 3]);
  });
  it('caps the beat queue and clears it on stop', () => {
    const { clock, sch } = setup();
    // Nobody draining (hidden tab, no rAF): the queue must not grow forever.
    for (let i = 0; i < 100; i++) {
      clock.currentTime = i * 0.5;
      sch.tick();
    }
    const beats = sch.drainBeats(1e6);
    expect(beats.length).toBe(64);
    expect(beats[0]).toBe(36); // oldest markers dropped from the head
    expect(beats[63]).toBe(99);
    clock.currentTime = 100;
    sch.tick();
    sch.stop();
    expect(sch.drainBeats(1e6)).toEqual([]); // nothing stale survives a stop
  });
});

/* One bad source must not take the window with it. */

describe('Scheduler source isolation', () => {
  it('keeps the other source s events when one collect throws', () => {
    const tr = new Transport({ currentTime: 0 });
    const fired: string[] = [];
    const errors: unknown[] = [];
    const sch = new Scheduler(
      tr,
      (ev) => {
        fired.push(ev.padId);
      },
      {
        lookaheadS: 0.5,
        onFireError: (e) => errors.push(e),
      },
    );

    sch.addSource({
      collect: () => {
        throw new Error('pattern is corrupt');
      },
    });
    sch.addSource({
      collect: (_from, _to, _tr, out) => {
        out.push({ padId: 'p1', time: 0.01 });
      },
    });

    sch.tick();

    // The healthy source's event still plays, and the fault is reported rather
    // than abandoning every window from here on.
    expect(fired).toEqual(['p1']);
    expect(errors).toHaveLength(1);
    expect((errors[0] as Error).message).toBe('pattern is corrupt');
  });

  it('keeps ticking on later windows', () => {
    const clock = { currentTime: 0 };
    const tr = new Transport(clock);
    const fired: string[] = [];
    const sch = new Scheduler(
      tr,
      (ev) => {
        fired.push(ev.padId);
      },
      {
        lookaheadS: 0.1,
        onFireError: () => {},
      },
    );
    sch.addSource({
      collect: () => {
        throw new Error('still broken');
      },
    });
    let n = 0;
    sch.addSource({
      collect: (_from, to, _t, out) => {
        out.push({ padId: `p${n++}`, time: to - 0.001 });
      },
    });
    sch.tick();
    clock.currentTime = 0.1; // the window has to move on
    sch.tick();
    expect(fired.length).toBe(2);
  });
});
