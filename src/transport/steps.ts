/**
 * The step sequencer's event source and playhead. Like the other sources it
 * owns no timers; the pattern is read out of the store on every call.
 */

import type { SequencerPattern, Store } from '../state';
import type { EventSource, TriggerEvent } from './Scheduler';
import type { Transport } from './Transport';
import { EPSILON } from './timing';

/**
 * Shortest step the sequencer will walk: a 64th note, well under the 0.25
 * beats the UI offers. A merely positive guard is not enough: at a denormal
 * like 1e-320, `n * stepBeats` stays 0 however far `n` climbs, so the walk
 * never reaches the end of the window. Written `!(x >= MIN)` so NaN is caught
 * by the same test.
 */
const MIN_STEP_BEATS = 1 / 64;

/**
 * The step sequencer. Steps are placed on the absolute beat grid rather than
 * counted from a start button, so the pattern keeps its phase across tempo
 * changes and across being stopped and started again.
 */
export class StepSource implements EventSource {
  /**
   * Earliest beat this source may still emit on.
   *
   * It has to exist because the scheduler's horizon is in seconds while steps
   * are placed in beats: drop the tempo and a step already committed at its old
   * time slides to a later one, back inside a window that has not been walked
   * yet. And it is counted in beats rather than step indices, because the step
   * length is a live control: an index means something different the moment it
   * changes, and a cursor of 480 steps re-read at 4 beats apiece would mute the
   * sequencer for a quarter of an hour.
   */
  private nextBeat = -Infinity;

  constructor(private readonly store: Store) {}

  collect(from: number, to: number, tr: Transport, out: TriggerEvent[]): void {
    const { session, board } = this.store.state;
    // Stopped: forget the cursor so the next start is free to begin anywhere.
    if (!session.playing) {
      this.nextBeat = -Infinity;
      return;
    }

    const { stepCount, stepBeats, rows } = board.pattern;
    if (stepCount < 1 || !(stepBeats >= MIN_STEP_BEATS)) return;

    const rowEntries = Object.entries(rows);
    let n = Math.ceil(tr.beatAt(from) / stepBeats - EPSILON);
    const earliest = Math.ceil(this.nextBeat / stepBeats - EPSILON);
    if (n < earliest) n = earliest;

    for (; ; n++) {
      const beat = n * stepBeats;
      const time = tr.timeAt(beat);
      if (!(time < to)) break; // negated so a NaN time exits instead of spinning
      if (time < from) continue;
      const step = ((n % stepCount) + stepCount) % stepCount;
      for (const [padId, row] of rowEntries) {
        if (row[step] === true) out.push({ padId, time, beat });
      }
      // Just past the step just emitted, by half the shortest step the walk
      // accepts: always beyond it, and always short of the next slot at any
      // step length, since no step is shorter than MIN_STEP_BEATS. Half the
      // CURRENT step would not do: shorten the step from 4 beats to 0.25 just
      // after beat 4 and a guard at beat 6 mutes the sixteenths in between.
      this.nextBeat = beat + MIN_STEP_BEATS * 0.5;
    }
  }
}

/**
 * Which step the playhead is on right now, the sequencer's cursor. Pure, so
 * the UI can call it every frame without touching any scheduling state.
 */
export function currentStep(tr: Transport, pattern: SequencerPattern, at?: number): number {
  const { stepCount, stepBeats } = pattern;
  if (stepCount < 1 || !(stepBeats >= MIN_STEP_BEATS)) return 0;
  const step = Math.floor(tr.beatAt(at) / stepBeats + EPSILON);
  // Clamp below beat 0 to step 0 rather than wrapping like `StepSource` does:
  // this one faces the UI, where a playhead that runs backwards off the start
  // of the pattern reads as a bug. Unreachable today because the transport is
  // anchored on the clock at construction, but the two must not silently
  // disagree if that changes.
  return step > 0 ? step % stepCount : 0;
}
