/**
 * Lookahead scheduler: the only thing in the app that decides when a voice
 * starts.
 *
 * Every tick it asks each `EventSource` for the events falling inside a short
 * window ahead of the audio clock, sorts them, and hands them to `fire` so the
 * caller can schedule them on `AudioContext.currentTime` with real lead time.
 * Two invariants make it safe to tick as fast as the clock likes:
 *
 * - the window starts at `horizon` (the end of the last window), so an event is
 *   committed exactly once, and
 * - `horizon` is clamped forward to `now`, so a tab that was throttled for ten
 *   seconds resumes in silence instead of dumping ten seconds of backlog into
 *   the speakers.
 */

import type { PadId } from '../state';
import { startClock, type RunningClock } from './clockWorker';
import type { Transport } from './Transport';

/** One scheduled pad hit. `beat` is present when a beat-locked source made it. */
export interface TriggerEvent {
  padId: PadId;
  time: number;
  beat?: number;
  /**
   * Which word of the pad's text this hit speaks, for a pad in word-rhythm
   * mode. Absent means the whole utterance, as for every pad without the mode.
   */
  word?: number;
  /**
   * Which run of that pad's sentence the word belongs to.
   *
   * A window is collected in full and only then fired, so a hit that restarts a
   * sentence (a loop repeat, a sequencer step) is fired from inside the same
   * window the outgoing cursor was already collected into. Without this stamp
   * the two runs interleave and the pad speaks two words at the same instant.
   * `WordRhythmManager.isCurrent` is what the trigger path asks.
   */
  wordRun?: number;
}

/**
 * Anything that can name the events inside a time window. Implementations push
 * into `out` rather than returning, so a whole tick allocates one array.
 * `from` is inclusive, `to` exclusive.
 */
export interface EventSource {
  collect(from: number, to: number, tr: Transport, out: TriggerEvent[]): void;
}

export interface SchedulerOptions {
  /** How far ahead of the clock to commit, in seconds. */
  lookaheadS?: number;
  /** Worker tick period in ms; must be well under `lookaheadS`. */
  tickMs?: number;
  /**
   * Told about anything `fire` throws, and about a source that throws while
   * being asked for its events. Without it the throw is swallowed. The event is
   * absent for a source failure, since nothing had been named yet.
   */
  onFireError?: (error: unknown, event?: TriggerEvent) => void;
}

/** Slack for the float error in a beat that should land on the window edge. */
const BEAT_EPSILON = 1e-9;

/**
 * Fold -0 back to +0. Sources find their first beat with
 * `Math.ceil(beatAt(from) - ε)`, which returns -0 for a beat sitting exactly on
 * the window start — arithmetically the same number, but one that compares
 * unequal to 0 under `Object.is`. Normalising at the one funnel every event
 * passes through spares each consumer from defending against it.
 */
const foldZero = (beat: number): number => beat + 0;

/** Sort tiebreak within one instant: a whole-pad hit outranks a word hit. */
const rank = (ev: TriggerEvent): number => (ev.word === undefined ? 0 : 1);

/**
 * Ceiling on undrained beat markers. Nothing drains them while the tab is
 * hidden (no animation frames), so without a cap a backgrounded board would
 * grow the queue forever. Markers are only good for flashing the beat that is
 * happening now, so the oldest are the ones to drop.
 */
const MAX_BEAT_QUEUE = 64;

/** Widest window we will ever commit. Past a couple of seconds, scheduling
 *  early stops buying anything and makes every live edit feel late, and an
 *  unbounded value would walk the beat grid forever. */
const MAX_LOOKAHEAD = 2;

/** "Now" on the transport's own clock. `Transport` keeps its `ClockSource`
 *  private, and `timeAt` is the exact inverse of `beatAt`, so the round-trip
 *  reads the clock back through the public API. */
export const transportNow = (tr: Transport): number => tr.timeAt(tr.beatAt());

export class Scheduler {
  private lookaheadS: number;
  private readonly tickMs: number;
  private readonly onFireError?: (error: unknown, event?: TriggerEvent) => void;
  private readonly sources: EventSource[] = [];
  private horizon = 0;
  private beatQueue: { beat: number; time: number }[] = [];
  /** Highest beat already queued as a marker. The horizon is in seconds but
   *  beats are not: slowing the tempo slides a committed beat to a later time,
   *  back inside a future window, so time alone cannot keep markers unique. */
  private lastBeatEmitted = -Infinity;
  private running?: RunningClock;

  constructor(
    private readonly tr: Transport,
    private readonly fire: (ev: TriggerEvent) => void,
    opts: SchedulerOptions = {},
  ) {
    this.lookaheadS = opts.lookaheadS ?? 0.12;
    this.tickMs = opts.tickMs ?? 25;
    this.onFireError = opts.onFireError;
  }

  addSource(source: EventSource): void {
    this.sources.push(source);
  }

  /**
   * True while a real Worker is driving the clock; false when stopped, and
   * false once it has fallen back to a throttled `setInterval` — including a
   * fallback that happens later, if the worker dies mid-session.
   */
  get usingWorker(): boolean {
    return this.running?.usingWorker ?? false;
  }

  /**
   * Change how far ahead to commit. A hidden tab on the `setInterval` fallback
   * gets ticked as little as once a second, so the window has to grow to cover
   * the gap. Clamped to between one tick (shorter and events fall between
   * ticks) and `MAX_LOOKAHEAD`. A non-finite value is refused outright rather
   * than clamped: NaN would spread into `horizon` and stop the scheduler for
   * good, and there is no sane number to guess in its place.
   */
  setLookahead(seconds: number): void {
    if (!Number.isFinite(seconds)) return;
    this.lookaheadS = Math.min(MAX_LOOKAHEAD, Math.max(this.tickMs / 1000, seconds));
  }

  /** Begin ticking off the worker clock. Calling it again is a no-op. */
  start(): void {
    if (this.running) return;
    this.running = startClock(() => this.tick(), this.tickMs);
  }

  stop(): void {
    this.running?.stop();
    this.running = undefined;
    // Markers queued before the stop describe beats nobody is going to see.
    this.beatQueue.length = 0;
    this.lastBeatEmitted = -Infinity;
  }

  /**
   * Commit one window. Public so tests can drive it without a real clock.
   *
   * `fire` should not throw: it is the boundary between scheduling and audio,
   * and a throw there would turn one pad's problem into every pad's. Anything
   * that escapes is caught and routed to `onFireError` so the rest of the
   * window still plays, and the window is marked committed before firing so
   * a failure cannot make the same events repeat on the next tick.
   */
  tick(): void {
    const now = transportNow(this.tr);
    const from = Math.max(this.horizon, now);
    const to = now + this.lookaheadS;
    if (to <= from) return;
    this.horizon = to;

    const out: TriggerEvent[] = [];
    // Sources are isolated from each other for the same reason `fire` is: a
    // throw inside one is that source's problem, and letting it escape would
    // abandon the whole window, including the events the other sources had
    // already pushed into `out`, on every tick from here on.
    for (const source of this.sources) {
      try {
        source.collect(from, to, this.tr, out);
      } catch (error) {
        this.onFireError?.(error);
      }
    }
    // Time first, then whole-pad hits ahead of word hits sharing that instant.
    //
    // A whole-pad hit on a word-rhythm pad restarts its sentence, which makes
    // the outgoing cursor's words stale, but only the ones fired after it.
    // Without the tiebreak, source order decided that: a loop repeat is
    // collected first and won, a sequencer step is collected last and lost, so
    // the same pad doubled a word on the beat or not depending on which source
    // drove it. The restart now goes first either way, and the words it
    // invalidated are dropped by `WordRhythmManager.isCurrent`.
    out.sort((a, b) => a.time - b.time || rank(a) - rank(b));
    for (const ev of out) {
      if (ev.beat !== undefined) ev.beat = foldZero(ev.beat);
      try {
        this.fire(ev);
      } catch (error) {
        this.onFireError?.(error, ev);
      }
    }

    for (let b = Math.ceil(this.tr.beatAt(from) - BEAT_EPSILON); this.tr.timeAt(b) < to; b++) {
      const time = this.tr.timeAt(b);
      if (time >= from && b > this.lastBeatEmitted) {
        this.beatQueue.push({ beat: foldZero(b), time });
        this.lastBeatEmitted = b;
      }
    }
    if (this.beatQueue.length > MAX_BEAT_QUEUE) {
      this.beatQueue.splice(0, this.beatQueue.length - MAX_BEAT_QUEUE);
    }
  }

  /**
   * Whole beats already committed that have now actually arrived. The UI drains
   * these each frame with the audio clock to flash on the beat instead of on
   * the (early) scheduling tick. Each beat comes back exactly once.
   */
  drainBeats(upToTime: number): number[] {
    let n = 0;
    while (n < this.beatQueue.length && this.beatQueue[n].time <= upToTime) n++;
    return this.beatQueue.splice(0, n).map((entry) => entry.beat);
  }
}
