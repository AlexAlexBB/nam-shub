/**
 * Per-pad loops. A pure `EventSource`: it owns no timers and holds no audio
 * state, and only answers "what fires between these two clock times?". The
 * loop configuration is read out of the store on every call, so an edit lands
 * on the very next window instead of needing the loop to be restarted.
 */

import { padIndex, snapLoopOffset, type Pad, type PadId, type PadLoop, type Store } from '../state';
import { transportNow, type EventSource, type TriggerEvent } from './Scheduler';
import type { Transport } from './Transport';
import { EPSILON, LATE_SNAP_BEATS, MAX_LAUNCH_LATENESS, MAX_SLOT_LATENESS } from './timing';

/**
 * Two hits closer together than this read as one flammed hit rather than two.
 * Used to keep a loop's first repeat off the heels of the launch hit the
 * caller just fired.
 *
 * Exported for a word-rhythm guard test: a dragged-in launch is refused past
 * half the clearance to the next onset, so an onset table whose tightest gap
 * fell under twice this at the top tempo would start flamming instead.
 */
export const FLAM_S = 0.03;

/** Floors that keep a corrupt preset from asking for an infinitely fast loop. */
const MIN_LOOP_BEATS = 1 / 16;
const MIN_LOOP_SECONDS = 0.05;

export type LoopStatus = 'queued' | 'started' | 'stopped';

/**
 * The pad's repeat grid, which is the absolute one slid along by its offset:
 * slots at `n * gridBeats + offset` rather than `n * gridBeats`. Absolute either
 * way, so two pads with the same length and offset always agree no matter when
 * they were started, and two with different offsets never collide.
 *
 * `beat - offset` goes negative whenever the offset is ahead of the playhead
 * (a 32-beat offset asked about beat 0), which `nextGrid`'s floor handles: the
 * slot before beat 32 on a 128-beat grid is -96, and the one after 0 is 32.
 */
function nextSlot(tr: Transport, beat: number, gridBeats: number, offset: number): number {
  return offset + tr.nextGrid(beat - offset, gridBeats);
}

/** First slot of the offset grid at or after `beat`, where a skipped-past
 *  cursor rejoins, in phase. */
function slotAtOrAfter(beat: number, gridBeats: number, offset: number): number {
  return offset + Math.ceil((beat - offset) / gridBeats - EPSILON) * gridBeats;
}

/** A pad's offset as the scheduler may use it: zero for a loop with no grid. */
function offsetOf(loop: PadLoop): number {
  return loop.mode === 'beats' ? snapLoopOffset(loop.offsetBeats) : 0;
}

/**
 * Where a running loop has got to. This lives outside the store on purpose:
 * it changes several times a second, it is meaningless to persist, and the
 * board document should never be dirtied by playback.
 *
 * Both cursors point at the next event `collect` may emit, which, for a loop
 * that started immediately, is its first repeat. See `toggle`.
 */
interface LoopRuntime {
  /** Beat the next tempo-locked event lands on. */
  nextBeat: number;
  /**
   * When `nextBeat` was due, as of the last window: ahead of the horizon then,
   * so not yet sounded. Null until a window has looked at this cursor.
   */
  dueTime: number | null;
  /** When this loop last sounded, the caller's launch hit included. */
  lastHit: number;
  /** Wall-clock anchor for free loops; events at `originTime + n * period`. */
  originTime: number;
  /** Index of the next free event. */
  nextIndex: number;
  /** Period the free cursor is anchored to, so an edit to it can be noticed. */
  period: number;
  /** Mode the cursors were anchored for, so a switch can be noticed. */
  mode: PadLoop['mode'];
  /**
   * This loop was queued and its boundary, the first sound it will make, has
   * not been emitted yet. It is the one event `collect` may not silently fast-
   * forward past; see `collectSync`.
   */
  pendingLaunch: boolean;
  /** Beat the launch lands on. Kept alongside `firstTime` because a tempo
   *  change moves the beat's time: for a tempo-locked loop the beat is the
   *  source of truth and the time is recomputed on demand. */
  firstBeat: number;
  /** The launch instant, for free loops, which answer to the wall clock only. */
  firstTime: number;
}

export class LoopManager implements EventSource {
  private readonly runtime = new Map<PadId, LoopRuntime>();

  constructor(
    private readonly store: Store,
    private readonly tr: Transport,
  ) {}

  /**
   * Start the pad's loop, or stop it if it is already running. The caller
   * decides whether a pad loops at all (`pad.loop.enabled`); this is only the
   * start/stop switch.
   *
   * `'queued'`: the loop is waiting for a grid boundary that is still in the
   * future, so `collect` will deliver that first hit; the pad UI pulses until
   * it arrives. `'started'`: the loop begins on this instant, which the
   * scheduler's window has already passed, so the caller fires that hit itself,
   * exactly as it does for a pad with no loop, and `collect` picks up from the
   * first repeat. `'stopped'`: the press ended a running loop.
   */
  toggle(padId: PadId): LoopStatus {
    if (this.runtime.delete(padId)) return 'stopped';

    const pad = this.padOf(padId);
    if (!pad) return 'stopped';

    const nowBeat = this.tr.beatAt();
    const now = this.tr.timeAt(nowBeat);
    const { mode, quantize, value } = pad.loop;
    const offset = offsetOf(pad.loop);

    // The launch answers to quantize, not to the offset: the player pressed for
    // the beat or the bar, and landing them somewhere else because the pad is
    // sequenced late in a phrase would make the button feel broken. Only the
    // repeats below join the offset grid.
    let firstBeat = nowBeat;
    if (mode === 'beats' && quantize !== 'off') {
      const gridBeats = quantize === 'bar' ? this.tr.beatsPerBar : 1;
      const boundary = Math.floor(nowBeat / gridBeats) * gridBeats;
      if (nowBeat - boundary >= LATE_SNAP_BEATS) firstBeat = boundary + gridBeats;
    }

    const firstTime = this.tr.timeAt(firstBeat);
    const queued = firstTime > now;
    const beats = Math.max(MIN_LOOP_BEATS, value);

    // The first repeat sits on the absolute grid, which can put it a hair
    // after the launch: press just before beat 12 on a 4-beat loop and the
    // slot at 12 is a fraction of a millisecond behind the hit the caller
    // fired. Take the next slot rather than flamming the launch.
    let nextBeat = firstBeat;
    if (!queued) {
      nextBeat = nextSlot(this.tr, firstBeat, beats, offset);
      const periodS = this.tr.timeAt(firstBeat + beats) - firstTime;
      const gap = this.tr.timeAt(nextBeat) - firstTime;
      if (gap < Math.min(FLAM_S, 0.25 * periodS))
        nextBeat = nextSlot(this.tr, nextBeat, beats, offset);
    }

    // A loop starting on this instant does not emit its own launch hit: the
    // scheduler's next window opens at the previous horizon, already past it,
    // so `collect` could never deliver it and the caller fires it instead.
    // Both cursors therefore start at the first repeat. A queued loop's
    // boundary is still ahead of the window, so `collect` keeps that one.
    // Both are anchored either way, so a pad switched between beats and
    // seconds mid-loop picks up the other cursor already in phase.
    this.runtime.set(padId, {
      nextBeat,
      dueTime: null,
      lastHit: queued ? -Infinity : now,
      originTime: now,
      nextIndex: queued ? 0 : 1,
      period: Math.max(MIN_LOOP_SECONDS, value),
      mode,
      pendingLaunch: queued,
      firstBeat,
      firstTime,
    });
    return queued ? 'queued' : 'started';
  }

  collect(from: number, to: number, tr: Transport, out: TriggerEvent[]): void {
    for (const [padId, rt] of this.runtime) {
      const pad = this.padOf(padId);
      // The pad went away (a preset load with a shorter board). Drop the
      // cursor rather than skipping it on every window.
      if (!pad) {
        this.runtime.delete(padId);
        continue;
      }
      const { mode, value } = pad.loop;
      const offset = offsetOf(pad.loop);
      if (mode !== rt.mode) this.reanchor(rt, mode, value, offset, from, tr);
      if (mode === 'seconds') this.collectFree(padId, rt, value, from, to, out);
      else this.collectSync(padId, rt, value, offset, from, to, tr, out);
    }
  }

  /**
   * The pad changed mode under a running loop. The cursor for the new mode was
   * anchored at launch against a value that meant something else entirely (8
   * beats would be read as 8 seconds), so start it fresh from the window
   * rather than carrying that over as if it were a length edit.
   */
  private reanchor(
    rt: LoopRuntime,
    mode: PadLoop['mode'],
    value: number,
    offset: number,
    from: number,
    tr: Transport,
  ): void {
    if (mode === 'seconds') {
      rt.originTime = from;
      // A loop still waiting on its launch has made no sound yet, so its first
      // hit lands on the window; a running one carries on a period from here.
      rt.nextIndex = rt.pendingLaunch ? 0 : 1;
      rt.period = Math.max(MIN_LOOP_SECONDS, value);
    } else {
      rt.nextBeat = nextSlot(tr, tr.beatAt(from), Math.max(MIN_LOOP_BEATS, value), offset);
      rt.firstBeat = rt.nextBeat;
    }
    rt.dueTime = null;
    rt.pendingLaunch = false;
    rt.mode = mode;
  }

  /**
   * Tempo-locked: the launch beat once, then the pad's repeat grid, which is the
   * absolute grid of the loop length slid by the pad's offset. Absolute rather
   * than relative to the launch, so two pads on the same length and offset
   * always agree no matter when they were started.
   */
  private collectSync(
    padId: PadId,
    rt: LoopRuntime,
    value: number,
    offset: number,
    from: number,
    to: number,
    tr: Transport,
    out: TriggerEvent[],
  ): void {
    const beats = Math.max(MIN_LOOP_BEATS, value);
    const fromBeat = tr.beatAt(from);

    if (rt.nextBeat < fromBeat - EPSILON) {
      // A queued loop's boundary is the first sound it makes, and the pad has
      // been pulsing "queued" waiting for it. The scheduler's horizon leads
      // every press by a lookahead, so that boundary routinely lands just
      // behind the window; dropping it would mean a whole loop length of
      // silence the UI is calling a start. Drag it into the window instead.
      // Not more than halfway to the loop's own first repeat, though: drag a
      // boundary further than that and it lands on the heels of that slot,
      // turning the launch into a flam or, past it, into a second hit of the
      // one boundary the pad was promised. At that point the loop may as well
      // just join the grid and let the slot be its first sound.
      //
      // The clearance is measured against the actual next slot, not against a
      // period: the launch sits on the quantize grid and the repeats on the
      // offset grid, so the two are a period apart only when the offset happens
      // to agree with the launch beat. At offset 2 on a 4-beat loop launched on
      // beat 16 the first repeat is beat 18, one second at 120 BPM, not two.
      const slotTime = tr.timeAt(rt.nextBeat);
      const lateness = from - slotTime;
      const slot = nextSlot(tr, rt.nextBeat, beats, offset);
      const clearS = tr.timeAt(slot) - slotTime;
      //
      // A running loop's repeat is dragged in only when the grid moved under
      // it: it was due ahead of the horizon, and a tempo rise or a RE-SYNC
      // brought it forward. On a 32-bar loop dropping it is a whole pass of
      // silence. A slot that was behind the horizon all along (the first repeat
      // of a loop started just before it, or one lost to a stall) is skipped,
      // and so is one that would land on the heels of the loop's previous hit.
      const wanted = rt.pendingLaunch
        ? lateness <= MAX_LAUNCH_LATENESS
        : rt.dueTime !== null &&
          slotTime < rt.dueTime - 1e-6 &&
          lateness <= MAX_SLOT_LATENESS &&
          from - rt.lastHit >= clearS / 2;
      if (wanted && lateness <= clearS / 2) {
        out.push({ padId, time: from, beat: rt.nextBeat });
        rt.lastHit = from;
        rt.nextBeat = slot;
      }
      rt.pendingLaunch = false;
      // Everything else the scheduler walked past is gone, not late: skip it
      // and rejoin the grid at the window, in phase.
      if (rt.nextBeat < fromBeat - EPSILON) rt.nextBeat = slotAtOrAfter(fromBeat, beats, offset);
    }

    for (let time = tr.timeAt(rt.nextBeat); time < to; time = tr.timeAt(rt.nextBeat)) {
      out.push({ padId, time, beat: rt.nextBeat });
      rt.lastHit = time;
      rt.pendingLaunch = false;
      rt.nextBeat = nextSlot(tr, rt.nextBeat, beats, offset);
    }
    rt.dueTime = tr.timeAt(rt.nextBeat);
  }

  /** Free-running: wall-clock seconds from the launch, ignoring tempo entirely. */
  private collectFree(
    padId: PadId,
    rt: LoopRuntime,
    value: number,
    from: number,
    to: number,
    out: TriggerEvent[],
  ): void {
    const period = Math.max(MIN_LOOP_SECONDS, value);
    if (period !== rt.period) {
      // The length changed under a running loop. Re-anchor on the pending hit
      // and count from there. The cursor is an index, so leaving the origin
      // where it was would rescale all the elapsed time with it and fling the
      // next hit minutes away on a loop that has been running for an hour.
      rt.originTime += rt.nextIndex * rt.period;
      rt.nextIndex = 0;
      rt.period = period;
    }

    const firstInWindow = Math.ceil((from - rt.originTime) / period - EPSILON);
    if (firstInWindow > rt.nextIndex) rt.nextIndex = firstInWindow;

    for (
      let time = rt.originTime + rt.nextIndex * period;
      time < to;
      time = rt.originTime + rt.nextIndex * period
    ) {
      out.push({ padId, time });
      rt.nextIndex++;
    }
  }

  /**
   * Stop every tempo-locked loop, as the transport's STOP does. Free loops are
   * deliberately left running: they were never on the grid, so stopping the
   * grid does not apply to them.
   */
  stopAllSync(): void {
    for (const padId of [...this.runtime.keys()]) {
      if (this.padOf(padId)?.loop.mode === 'beats') this.runtime.delete(padId);
    }
  }

  /** Stop everything, free loops included. */
  panic(): void {
    this.runtime.clear();
  }

  stop(padId: PadId): void {
    this.runtime.delete(padId);
  }

  isActive(padId: PadId): boolean {
    return this.runtime.has(padId);
  }

  /**
   * Active, but still waiting for its first event. Tempo-locked loops resolve
   * their launch beat against the current tempo every time this is asked:
   * slow the transport down while a bar-quantized pad is waiting and its
   * boundary genuinely moves later, so a launch time cached at press would
   * have the pad claiming to have started while it is still silent.
   */
  isQueued(padId: PadId): boolean {
    const rt = this.runtime.get(padId);
    if (!rt) return false;
    const launchTime = rt.mode === 'beats' ? this.tr.timeAt(rt.firstBeat) : rt.firstTime;
    return launchTime > transportNow(this.tr);
  }

  activeCount(): number {
    return this.runtime.size;
  }

  private padOf(padId: PadId): Pad | undefined {
    const pad = this.store.state.board.pads[padIndex(padId)];
    return pad?.id === padId ? pad : undefined;
  }
}
