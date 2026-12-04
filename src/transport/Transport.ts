/**
 * The single musical clock. Everything rhythmic in the app is expressed in
 * beats against this object, never in accumulated timer callbacks, so drift
 * cannot accumulate.
 *
 * State is just an anchor `(anchorTime, anchorBeat)` plus `bpm`; beats and
 * times convert both ways from that. Changing tempo re-anchors at the moment
 * of the change, which keeps the phase continuous: any event that has not been
 * committed to the audio clock yet lands on the new grid automatically.
 */

/** Anything that exposes a monotonically rising clock in seconds: in practice
 *  an `AudioContext`, and a plain object in tests. */
export interface ClockSource {
  readonly currentTime: number;
}

export const MIN_BPM = 30;
export const MAX_BPM = 300;

/** Guard (in grid units) so a beat sitting exactly on a boundary, or a hair
 *  past it after float error, advances to the next slot instead of handing
 *  back the slot the scheduler just emitted. */
const GRID_EPSILON = 1e-6;

const clampBpm = (bpm: number): number => Math.min(MAX_BPM, Math.max(MIN_BPM, bpm));

/**
 * Beats to the bar. Exported because the UI names lengths in bars and the
 * transport quantizes launches to them: two places counting to four
 * separately is one edit away from disagreeing about what a bar is.
 */
export const BEATS_PER_BAR = 4 as const;

export class Transport {
  readonly beatsPerBar = BEATS_PER_BAR;

  private _bpm = 120;
  private anchorTime: number;
  private anchorBeat = 0;

  constructor(private readonly clock: ClockSource) {
    this.anchorTime = clock.currentTime;
  }

  /** Current tempo. Assigning re-anchors exactly like `setBpm()`. */
  get bpm(): number {
    return this._bpm;
  }
  set bpm(next: number) {
    this.setBpm(next);
  }

  /** Beat position at clock time `t` (defaults to now). Fractional. */
  beatAt(t: number = this.clock.currentTime): number {
    return this.anchorBeat + ((t - this.anchorTime) * this._bpm) / 60;
  }

  /** Clock time at which `beat` falls. Inverse of `beatAt()`. */
  timeAt(beat: number): number {
    return this.anchorTime + ((beat - this.anchorBeat) * 60) / this._bpm;
  }

  /**
   * Change tempo, clamped to 30–300 BPM, without moving the beat that is
   * playing right now: re-anchor at `at` using the old tempo first, so the
   * grid pivots around that instant rather than around beat 0.
   */
  setBpm(bpm: number, at: number = this.clock.currentTime): void {
    this.anchorBeat = this.beatAt(at);
    this.anchorTime = at;
    this._bpm = clampBpm(bpm);
  }

  /** Slide the grid so the nearest whole beat lands exactly on `at`. This is the
   *  phase anchor behind tap tempo and the RE-SYNC button. Tempo is untouched. */
  nudgePhaseTo(at: number = this.clock.currentTime): void {
    const beat = Math.round(this.beatAt(at));
    this.anchorTime = at;
    this.anchorBeat = beat;
  }

  /** First multiple of `gridBeats` strictly after `beat`. Absolute (counted
   *  from beat 0), so two pads on the same grid always agree. */
  nextGrid(beat: number, gridBeats: number): number {
    return (Math.floor(beat / gridBeats + GRID_EPSILON) + 1) * gridBeats;
  }
}
