// @vitest-environment node
import { describe, it, expect } from 'vitest';
import { Transport } from '../src/transport/Transport';

const clock = (t = 0) => ({ currentTime: t });

describe('Transport', () => {
  it('round-trips beatAt/timeAt', () => {
    const c = clock(10);
    const tr = new Transport(c);
    tr.setBpm(120, 10); // anchor at t=10
    expect(tr.beatAt(10)).toBeCloseTo(0, 9);
    expect(tr.beatAt(10.5)).toBeCloseTo(1, 9); // 120bpm → 0.5s/beat
    expect(tr.timeAt(4)).toBeCloseTo(12, 9);
  });
  it('setBpm is phase-continuous', () => {
    const c = clock(0);
    const tr = new Transport(c);
    tr.setBpm(120, 0);
    const beatBefore = tr.beatAt(3); // 6 beats
    tr.setBpm(60, 3);
    expect(tr.beatAt(3)).toBeCloseTo(beatBefore, 9);
    expect(tr.beatAt(4)).toBeCloseTo(beatBefore + 1, 9); // 60bpm → 1 beat/s
  });
  it('clamps bpm to 30–300', () => {
    const tr = new Transport(clock());
    tr.setBpm(10, 0);
    expect(tr.bpm).toBe(30);
    tr.setBpm(999, 0);
    expect(tr.bpm).toBe(300);
  });
  it('nudgePhaseTo snaps the nearest beat to the given time', () => {
    const c = clock(0);
    const tr = new Transport(c);
    tr.setBpm(120, 0);
    tr.nudgePhaseTo(1.26); // beatAt=2.52 → snaps to beat 3
    expect(tr.beatAt(1.26)).toBeCloseTo(3, 9);
  });
  it('nextGrid lands on multiples and never re-emits the same slot', () => {
    const tr = new Transport(clock());
    expect(tr.nextGrid(0, 4)).toBe(4); // epsilon: exactly-on-grid advances
    expect(tr.nextGrid(3.999, 4)).toBe(4);
    expect(tr.nextGrid(4.0000001, 4)).toBe(8);
  });
});

describe('Transport (additional invariants)', () => {
  it('starts at beat 0 anchored on the clock, 120bpm, 4/4', () => {
    const tr = new Transport(clock(7));
    expect(tr.bpm).toBe(120);
    expect(tr.beatsPerBar).toBe(4);
    expect(tr.beatAt(7)).toBeCloseTo(0, 9);
  });
  it('defaults every time argument to the clock', () => {
    const c = clock(0);
    const tr = new Transport(c);
    tr.setBpm(120);
    c.currentTime = 2;
    expect(tr.beatAt()).toBeCloseTo(4, 9);
    tr.setBpm(60); // re-anchors at now, old tempo
    c.currentTime = 3;
    expect(tr.beatAt()).toBeCloseTo(5, 9);
    c.currentTime = 3.4; // beat 5.4 → nearest is 5
    tr.nudgePhaseTo();
    expect(tr.beatAt()).toBeCloseTo(5, 9);
  });
  it('assigning bpm clamps and re-anchors like setBpm', () => {
    const c = clock(0);
    const tr = new Transport(c);
    tr.setBpm(120, 0);
    c.currentTime = 2; // beat 4
    tr.bpm = 600;
    expect(tr.bpm).toBe(300);
    expect(tr.beatAt(2)).toBeCloseTo(4, 9);
  });
  it('nextGrid works on sub-beat sequencer grids', () => {
    const tr = new Transport(clock());
    expect(tr.nextGrid(0, 0.5)).toBeCloseTo(0.5, 9);
    expect(tr.nextGrid(0.5, 0.5)).toBeCloseTo(1, 9);
    expect(tr.nextGrid(1.2, 0.25)).toBeCloseTo(1.25, 9);
  });
  it('treats a boundary missed by float error as already emitted', () => {
    const tr = new Transport(clock());
    expect(tr.nextGrid(4 - 1e-12, 4)).toBe(8); // 3.999999999999 IS beat 4
  });
  it('timeAt inverts beatAt at an arbitrary tempo and anchor', () => {
    const tr = new Transport(clock(1.5));
    tr.setBpm(137, 1.5);
    for (const beat of [0, 0.25, 3, 17.75]) {
      expect(tr.beatAt(tr.timeAt(beat))).toBeCloseTo(beat, 9);
    }
  });
});
