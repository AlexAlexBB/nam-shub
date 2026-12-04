/**
 * Word-rhythm pads walking their sentence along the grid. A pure
 * `EventSource`: it owns no timers and holds no audio state, and the pad's
 * rhythm settings are read out of the store on every call.
 */

import {
  padIndex,
  padWords,
  rhythmOf,
  rhythmPatternOf,
  speaksInWords,
  type Pad,
  type PadId,
  type RhythmPattern,
  type Store,
} from '../state';
import { transportNow, type EventSource, type TriggerEvent } from './Scheduler';
import type { Transport } from './Transport';
import { EPSILON, LATE_SNAP_BEATS, MAX_LAUNCH_LATENESS } from './timing';

/**
 * Longest a word sequence will wait for the top of its pattern's cycle before
 * giving up and joining the grid part-way through the figure instead. Two bars
 * at 4/4 is already longer than any loop quantize makes a player wait, and is
 * the point past which a silent pad stops reading as "about to start".
 */
const MAX_START_WAIT_BEATS = 8;

/**
 * One word-rhythm pad's slot grid: the pattern's onsets, laid end to end from
 * beat 0 with each cycle `cycle * interval` beats long.
 *
 * Absolute, like every other grid here, so two pads on the same pattern and
 * spacing always agree about where the groove falls. Positions are exact (an
 * onset is a whole number of intervals, or for SWUNG an exact third of one)
 * and derived from the beat rather than accumulated, so nothing drifts.
 */
class OnsetGrid {
  private readonly cycleBeats: number;

  constructor(
    private readonly pattern: RhythmPattern,
    private readonly interval: number,
  ) {
    this.cycleBeats = pattern.cycle * interval;
  }

  /** Top of the cycle at or before `beat`, where a sequence may start. */
  cycleStart(beat: number): number {
    return Math.floor(beat / this.cycleBeats) * this.cycleBeats;
  }

  /** Length of one full turn of the pattern, in beats. */
  get cycleLength(): number {
    return this.cycleBeats;
  }

  /** The pattern's first onset measured from a cycle top; OFFBEAT starts late. */
  get firstOffset(): number {
    return this.pattern.onsets[0] * this.interval;
  }

  /** First onset strictly after `beat`. */
  after(beat: number): number {
    return this.scan(beat, false);
  }

  /** First onset at or after `beat`, where a skipped-past cursor rejoins. */
  atOrAfter(beat: number): number {
    return this.scan(beat, true);
  }

  /**
   * The cycle holding `beat` and the one after it are guaranteed to contain the
   * answer: every onset is inside `[0, cycle)`, so nothing in an earlier cycle
   * can reach `beat`, and the next cycle's first onset always does. Two cycles
   * of a five-onset table is ten comparisons.
   */
  private scan(beat: number, inclusive: boolean): number {
    const first = Math.floor(beat / this.cycleBeats);
    for (let c = first; c <= first + 1; c++) {
      const base = c * this.cycleBeats;
      for (const onset of this.pattern.onsets) {
        const slot = base + onset * this.interval;
        if (inclusive ? slot >= beat - EPSILON : slot > beat + EPSILON) return slot;
      }
    }
    // Unreachable: the loop above always finds the next cycle's first onset.
    return (first + 2) * this.cycleBeats;
  }
}

/** Where one word-rhythm pad has got to in its sentence. Kept outside the store
 *  for the same reasons as `LoopRuntime`: it moves several times a second and
 *  the board document should not be dirtied by playback. */
interface WordRuntime {
  /** Beat the next word lands on. */
  nextBeat: number;
  /** Which word of the sentence that is. */
  nextIndex: number;
  /** Interval the cursor is anchored to, so an edit to it can be noticed. */
  intervalBeats: number;
  /** The groove the cursor is anchored to, for the same reason. */
  pattern: RhythmPattern['id'];
  /** Which run of this pad's sentence these events belong to; see `isCurrent`. */
  run: number;
  /**
   * Beat the run's first word lands on. Fixed at the start and never moved, so
   * `start` can tell a sentence that has got going from one still waiting for
   * its opening word, which decides whether a fresh hit replaces the run or
   * joins it. See the adopt rule in `start`.
   */
  firstBeat: number;
  /**
   * The first word has not been emitted yet. As for a queued loop, it is the
   * one event `collect` may not silently fast-forward past: the pad has made no
   * sound at all, so dropping it is a start the player never hears.
   */
  pendingLaunch: boolean;
}

/**
 * Word-rhythm pads: one word of the pad's text per onset, walking the pattern's
 * absolute grid.
 *
 * Absolute rather than counted from the press, like everything else rhythmic
 * here: two pads on the same pattern and spacing put their words on the same
 * slots however far apart they were started. Words take the onsets in order and
 * the table repeats until the sentence runs out, so a four-word line on a
 * three-onset groove wraps into the next cycle rather than stopping at it.
 *
 * A sequence is started by whatever made the pad speak (a press, a loop
 * repeat, a sequencer step) through the one trigger funnel, so a loop-enabled
 * word-rhythm pad repeats its whole sentence on the loop's grid with the words
 * riding their own interval inside it, and the loop launch contract does not
 * need to know this mode exists.
 */
export class WordRhythmManager implements EventSource {
  private readonly runtime = new Map<PadId, WordRuntime>();
  /** Monotonic id for sentence runs; see `isCurrent`. */
  private runs = 0;
  /**
   * The newest run started on each pad. Kept after its cursor is retired, so
   * the last word of a finished sentence, emitted by the same `collect` that
   * dropped the cursor, is still recognised as current and still speaks. One
   * entry per pad, so this is bounded at 64.
   */
  private readonly latestRun = new Map<PadId, number>();

  constructor(
    private readonly store: Store,
    private readonly tr: Transport,
  ) {}

  /**
   * Does this event still belong to the sentence the pad is speaking?
   *
   * The scheduler collects a whole window before firing any of it, so a hit
   * that restarts a sentence is fired from inside the same window the outgoing
   * cursor was collected into: its remaining words are already sitting in the
   * array, and without this check they would speak on top of the new run's. On
   * a default groove over a four-beat loop that put two words on the identical
   * instant every repeat, and under `cut` the first was choked by the second.
   *
   * Events that are not words are always current — they have no run to be
   * stale against.
   */
  isCurrent(ev: TriggerEvent): boolean {
    if (ev.wordRun === undefined) return true;
    return this.latestRun.get(ev.padId) === ev.wordRun;
  }

  /**
   * Start the pad's sentence over, anchored at clock time `at`.
   *
   * The first word joins the pad's own interval grid, which is what makes the
   * mode rhythmic rather than merely staggered. Returns the first word's event
   * when the caller has to fire it, and null when `collect` will deliver it:
   * the same division of labour as the loop launch contract, and for the same
   * reason. A slot the grace window pulls backwards is behind the scheduler's
   * horizon already, so nothing but the caller can voice it.
   */
  start(padId: PadId, at: number): TriggerEvent | null {
    // A hit that lands before the sentence already under way has sounded its
    // opening word adopts that run rather than replacing it.
    //
    // Without this a pad can be restarted into permanent silence. Minting a run
    // re-anchors the sentence and makes the outgoing run's pending word stale,
    // so when hits arrive faster than the pattern's first onset is far away
    // (OFFBEAT is a whole slot from the top of its cycle, and a one-beat loop
    // repeats sooner than that) every hit throws away a word that had not
    // sounded yet and pushes the next one further out. The cursor never lands:
    // the pad sits armed, pulsing queued, and never makes a sound.
    //
    // The test is the first word's time, not the queued flag: `collect` clears
    // that when it commits the word, a whole scheduler window before the word
    // is actually fired, so by the time a restart is being handled a sentence
    // that has not made a sound yet no longer looks queued.
    //
    // Loop repeats and sequencer steps are the usual arrivals here on a running
    // sentence. A press usually cancels in the action layer first, but not on
    // a loop-enabled word pad, whose press takes the loop branch without
    // consulting the sentence: that press lands here too, adopts a still-
    // pending run, and the queued sentence speaks on schedule (adopting beats
    // doubling it). Presses can arrive here.
    const pending = this.runtime.get(padId);
    if (pending && this.tr.timeAt(pending.firstBeat) >= at - EPSILON) return null;

    this.runtime.delete(padId);

    const pad = this.padOf(padId);
    if (!pad || !speaksInWords(pad)) return null;
    if (padWords(pad.text).length === 0) return null;

    // No floors to impose, unlike the loop lengths: `rhythmOf` snaps the
    // interval to its ladder and the pattern to a real table, so a 0, a NaN or
    // an empty onset list cannot reach this point.
    const { intervalBeats, pattern } = rhythmOf(pad);
    const grid = new OnsetGrid(rhythmPatternOf(pattern), intervalBeats);

    // The sequence starts at the top of a cycle, not merely on the next onset.
    // A syncopated figure is only itself from its beginning: dropping into the
    // middle of a tresillo gives you its offcuts in a different order, with no
    // way to hear the 3+3+2. STRAIGHT has a cycle of one slot, so for it this is
    // the plain "next interval" rule and costs nothing.
    const atBeat = this.tr.beatAt(at);
    const top = grid.cycleStart(atBeat);
    // A player aiming at that boundary is usually a few milliseconds late, and
    // making them wait a whole cycle for it is the wrong answer; this is the
    // same human reflex margin the loop launches use.
    const anchor = atBeat - top < LATE_SNAP_BEATS ? top : top + grid.cycleLength;
    // The first word lands on the pattern's first onset, which OFFBEAT
    // deliberately places a slot after the top of the cycle.
    let firstBeat = anchor + grid.firstOffset;

    // A long cycle can put that top a very long way off (CLAVE at a bar per
    // onset is a 64-beat cycle, half a minute of nothing at 120 BPM), and a pad
    // that sits silent that long after a press reads as broken however correct
    // it is. Past the cap, join the pattern's grid at its next onset instead:
    // the sentence starts part-way through the figure and the figure comes
    // round properly on the next cycle, which is a far smaller price than a
    // dead press. Word 0 is still word 0; only the entry point moves.
    //
    // This bounds the cycle wait, not every wait: the next onset can still be
    // one inter-onset gap away, which is at worst 16 beats (CLAVE at a 4-beat
    // interval: 8 s at 120 BPM, 31.7 s at the 30 BPM floor). Bringing that down
    // further would mean starting off the grid, which a rhythm mode may not do,
    // and the queued pulse shows on the pad's face that a wait is under way.
    if (firstBeat - atBeat > MAX_START_WAIT_BEATS) {
      firstBeat = grid.atOrAfter(atBeat - LATE_SNAP_BEATS);
    }

    // Behind the press means the scheduler's horizon has passed it and nothing
    // but the caller can voice it. Ahead of the press (a cycle we had to wait
    // for, or a groove that does not start on its own downbeat) belongs to
    // `collect`, as a queued loop's boundary does.
    const onTime = firstBeat <= atBeat + EPSILON;

    const run = ++this.runs;
    this.latestRun.set(padId, run);
    this.runtime.set(padId, {
      nextBeat: onTime ? grid.after(firstBeat) : firstBeat,
      nextIndex: onTime ? 1 : 0,
      intervalBeats,
      pattern,
      run,
      firstBeat,
      pendingLaunch: !onTime,
    });
    // Use `at`, not the onset's own time: that is behind us by up to the grace
    // window, and the audio clock refuses a time already spent.
    return onTime ? { padId, time: at, beat: firstBeat, word: 0, wordRun: run } : null;
  }

  collect(from: number, to: number, tr: Transport, out: TriggerEvent[]): void {
    for (const [padId, rt] of this.runtime) {
      const pad = this.padOf(padId);
      // The pad went away, or stopped being a word-rhythm pad, under a running
      // sentence. Retire the cursor rather than skipping it on every window.
      if (!pad || !speaksInWords(pad)) {
        this.runtime.delete(padId);
        continue;
      }
      const words = padWords(pad.text).length;
      if (rt.nextIndex >= words) {
        this.runtime.delete(padId);
        continue;
      }

      const { intervalBeats: interval, pattern } = rhythmOf(pad);
      const grid = new OnsetGrid(rhythmPatternOf(pattern), interval);
      if (interval !== rt.intervalBeats || pattern !== rt.pattern) {
        // The spacing or the groove changed under a running sentence. Rejoin
        // the new grid at the window rather than carrying a cursor anchored to
        // a slot the pad no longer has; the words that are left keep their
        // order and their place in the sentence.
        rt.nextBeat = grid.atOrAfter(tr.beatAt(from));
        rt.intervalBeats = interval;
        rt.pattern = pattern;
        rt.pendingLaunch = false;
      }

      const fromBeat = tr.beatAt(from);
      if (rt.nextBeat < fromBeat - EPSILON) {
        // The pad's first word, behind the window because the scheduler's
        // horizon leads every press by a lookahead. Dragged in on the same
        // terms as a queued loop's boundary, and refused past the same bound:
        // half the clearance to the slot it would otherwise flam against. On a
        // syncopated table that clearance is the gap to the next onset, which
        // varies through the cycle, and is the right measure because that is
        // the slot the drag would actually flam against.
        const lateness = from - tr.timeAt(rt.nextBeat);
        const slot = grid.after(rt.nextBeat);
        const clearS = tr.timeAt(slot) - tr.timeAt(rt.nextBeat);
        if (rt.pendingLaunch && lateness <= MAX_LAUNCH_LATENESS && lateness <= clearS / 2) {
          out.push({ padId, time: from, beat: rt.nextBeat, word: rt.nextIndex, wordRun: rt.run });
          rt.nextIndex++;
          rt.nextBeat = slot;
        }
        rt.pendingLaunch = false;
        // Whatever else the scheduler walked past rejoins the grid without
        // losing its place. A sentence differs from a loop here: a loop's
        // skipped slots are the same sound over again, so dropping them costs
        // only time, but every slot here is a different word and skipping them
        // would speak a mangled version of the line. A stalled tab picks the
        // sentence up where it left off, on the next onset of the pattern, in
        // phase with the groove.
        if (rt.nextBeat < fromBeat - EPSILON) rt.nextBeat = grid.atOrAfter(fromBeat);
      }

      for (let time = tr.timeAt(rt.nextBeat); time < to; time = tr.timeAt(rt.nextBeat)) {
        if (rt.nextIndex >= words) break;
        out.push({ padId, time, beat: rt.nextBeat, word: rt.nextIndex, wordRun: rt.run });
        rt.nextIndex++;
        rt.pendingLaunch = false;
        rt.nextBeat = grid.after(rt.nextBeat);
      }
      // Said in full. The cursor goes now rather than on the next window, so a
      // pad that has finished its sentence stops reading as still running.
      if (rt.nextIndex >= words) this.runtime.delete(padId);
    }
  }

  /**
   * Stop every sentence, as the transport's STOP does. Unlike loops there is no
   * free-running kind to spare: words only ever ride the beat grid, so stopping
   * the grid stops all of them.
   */
  stopAllSync(): void {
    this.runtime.clear();
  }

  /** PANIC. Reaches the same sentences as STOP here, because everything this
   *  source owns is tempo-locked; kept separate so the caller's two intents
   *  stay legible next to `LoopManager`'s, where they differ. */
  panic(): void {
    this.stopAllSync();
  }

  stop(padId: PadId): void {
    this.runtime.delete(padId);
  }

  /** A sentence is under way on this pad. True through the silences between
   *  its words, which is what tells a press to cancel it rather than start a
   *  second one on top. */
  isActive(padId: PadId): boolean {
    return this.runtime.has(padId);
  }

  /**
   * Under way, but still waiting for its first word. The pad is armed and says
   * it is speaking a sentence, and on a long cycle that wait can run to
   * seconds, so the face needs the same "queued" pulse a loop waiting for its
   * boundary gets, or the silence reads as a dead press.
   *
   * Resolved against the current tempo on every call, as the loop's is:
   * slow the transport down while a pad is waiting and its first onset genuinely
   * moves later.
   */
  isQueued(padId: PadId): boolean {
    const rt = this.runtime.get(padId);
    if (!rt?.pendingLaunch) return false;
    return this.tr.timeAt(rt.nextBeat) > transportNow(this.tr);
  }

  activeCount(): number {
    return this.runtime.size;
  }

  private padOf(padId: PadId): Pad | undefined {
    const pad = this.store.state.board.pads[padIndex(padId)];
    return pad?.id === padId ? pad : undefined;
  }
}
