// @vitest-environment node
import { describe, it, expect } from 'vitest';
import { TapTempo } from '../src/transport/tap';

const tapAll = (t: TapTempo, times: number[]) => times.map((ms) => t.tap(ms)).pop()!;

describe('TapTempo', () => {
  it('returns null bpm on first tap', () => {
    expect(new TapTempo().tap(1000).bpm).toBeNull();
  });
  it('computes 120 from steady 500ms taps and rounds when steady', () => {
    const r = tapAll(new TapTempo(), [0, 500, 1000, 1500, 2000]);
    expect(r.bpm).toBe(120);
  });
  it('keeps only the last 4 intervals', () => {
    const r = tapAll(new TapTempo(), [0, 1000, 2000, 2500, 3000, 3500, 4000]);
    expect(r.bpm).toBe(120); // early 1000ms taps aged out
  });
  it('drops outlier intervals (double-bounce)', () => {
    const r = tapAll(new TapTempo(), [0, 500, 560, 1060, 1560]); // 60ms bounce dropped
    expect(r.bpm).toBeGreaterThan(110);
    expect(r.bpm).toBeLessThan(130);
  });
  it('resets after >2200ms silence', () => {
    const t = new TapTempo();
    tapAll(t, [0, 500, 1000]);
    expect(t.tap(9000).bpm).toBeNull(); // fresh window
  });
  it('clamps to 30–300', () => {
    expect(tapAll(new TapTempo(), [0, 100, 200, 300]).bpm).toBe(300);
  });
});

describe('TapTempo (additional invariants)', () => {
  it('reports tempo unrounded from the second tap', () => {
    const t = new TapTempo();
    t.tap(0);
    const r = t.tap(510); // 60000/510, one interval → no snapping
    expect(r.bpm).toBeCloseTo(117.647, 3);
    expect(r.count).toBe(2);
  });
  it('counts taps in the window and caps at 5', () => {
    const t = new TapTempo();
    expect([0, 500, 1000, 1500, 2000, 2500, 3000].map((ms) => t.tap(ms).count)).toEqual([
      1, 2, 3, 4, 5, 5, 5,
    ]);
  });
  it('reset() starts a fresh window', () => {
    const t = new TapTempo();
    expect(tapAll(t, [0, 500]).bpm).toBe(120);
    t.reset();
    const r = t.tap(1000);
    expect(r.bpm).toBeNull();
    expect(r.count).toBe(1);
  });
  it('snaps a steady tempo to whole BPM, or leaves it raw when round is off', () => {
    expect(new TapTempo().round).toBe(true);
    const snapped = new TapTempo();
    expect(tapAll(snapped, [0, 501, 1002, 1503, 2004]).bpm).toBe(120);
    const raw = new TapTempo();
    raw.round = false; // free-tempo mode: take the taps literally
    expect(tapAll(raw, [0, 501, 1002, 1503, 2004]).bpm).toBeCloseTo(119.7605, 3);
  });
  it('widens the idle window at slow tempos (2.2 x mean)', () => {
    // 1500ms taps → limit max(2200, 3300) = 3300ms.
    const kept = new TapTempo();
    tapAll(kept, [0, 1500, 3000]);
    expect(kept.tap(6000).bpm).toBeCloseTo(40, 9); // 3000ms gap survives
    const dropped = new TapTempo();
    tapAll(dropped, [0, 1500, 3000]);
    expect(dropped.tap(6400).bpm).toBeNull(); // 3400ms gap resets
  });
});
