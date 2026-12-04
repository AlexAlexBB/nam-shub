/**
 * Tap tempo: pure math over a rolling window of tap timestamps in
 * milliseconds (`performance.now()` at the call site).
 *
 * Only tempo lives here. Phase is the caller's business: it re-anchors the
 * downbeat with `Transport.nudgePhaseTo(ctx.currentTime)` when nothing is
 * playing, because yanking the grid mid-performance is worse than being a
 * beat out of phase.
 */

import { MIN_BPM, MAX_BPM } from './Transport';

/** Taps kept in the window: 5 taps give 4 intervals. */
const MAX_TAPS = 5;
/** A gap longer than this (or than `IDLE_FACTOR` times the current mean) starts
 *  a fresh window rather than averaging in a stale tempo. */
const IDLE_MS = 2200;
const IDLE_FACTOR = 2.2;
/** Intervals outside this band around the window median are double-bounces
 *  or missed taps, not tempo. */
const OUTLIER_LO = 0.5;
const OUTLIER_HI = 1.5;
/** Tapping this steadily (coefficient of variation) reads as an intended
 *  round tempo, so snap to whole BPM. */
const STEADY_CV = 0.04;
const STEADY_MIN_INTERVALS = 3;

export interface TapResult {
  /** Best tempo estimate, or null until a second tap gives us an interval. */
  bpm: number | null;
  /** Taps in the current window (1 to 5), for the UI's tap indicator. */
  count: number;
}

const mean = (xs: readonly number[]): number => xs.reduce((a, b) => a + b, 0) / xs.length;

const median = (xs: readonly number[]): number => {
  const s = [...xs].sort((a, b) => a - b);
  const mid = s.length >> 1;
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
};

/** Coefficient of variation (population sd / mean): how steady the tapping is. */
const cv = (xs: readonly number[]): number => {
  const m = mean(xs);
  if (m === 0) return Infinity;
  const variance = mean(xs.map((x) => (x - m) ** 2));
  return Math.sqrt(variance) / m;
};

export class TapTempo {
  /**
   * Snap a steadily-tapped tempo to whole BPM. On by default because someone
   * tapping evenly almost always means a round number. Turn it off to take the
   * taps literally, for example to match a record that sits at 119.7.
   */
  round = true;

  private taps: number[] = [];

  /** Register a tap at `nowMs` and return the tempo it implies. */
  tap(nowMs: number): TapResult {
    const last = this.taps[this.taps.length - 1];
    if (last !== undefined && nowMs - last > this.idleLimit()) this.taps.length = 0;

    this.taps.push(nowMs);
    if (this.taps.length > MAX_TAPS) this.taps.shift();

    return { bpm: this.estimate(), count: this.taps.length };
  }

  /** Drop the window; the next tap starts counting again. */
  reset(): void {
    this.taps.length = 0;
  }

  private intervals(): number[] {
    const out: number[] = [];
    for (let i = 1; i < this.taps.length; i++) out.push(this.taps[i] - this.taps[i - 1]);
    return out;
  }

  private idleLimit(): number {
    const iv = this.intervals();
    return iv.length ? Math.max(IDLE_MS, IDLE_FACTOR * mean(iv)) : IDLE_MS;
  }

  private estimate(): number | null {
    const iv = this.intervals();
    if (!iv.length) return null;

    const mid = median(iv);
    const kept = iv.filter((x) => x >= mid * OUTLIER_LO && x <= mid * OUTLIER_HI);
    // A two-interval window straddling the median can reject both; the raw
    // intervals are a better answer than none.
    const use = kept.length ? kept : iv;

    const m = mean(use);
    if (!(m > 0)) return null;

    const bpm = Math.min(MAX_BPM, Math.max(MIN_BPM, 60000 / m));
    const steady = this.round && use.length >= STEADY_MIN_INTERVALS && cv(use) < STEADY_CV;
    return steady ? Math.round(bpm) : bpm;
  }
}
