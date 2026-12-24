import {
  mutationPatch,
  planGlitch,
  pollGlitch,
  type GlitchConfig,
  type GlitchMode,
  type GlitchPoll,
} from '../audio/fxGlitch';
import type { AudioEngine } from '../audio/AudioEngine';
import { EMPTY_RUNTIME, type PadId, type Store } from '../state';
import type { Scheduler } from '../transport/Scheduler';
import type { Transport } from '../transport/Transport';
import type { LoopManager } from '../transport/loops';
import { currentStep } from '../transport/steps';
import type { WordRhythmManager } from '../transport/words';
import type { RenderQueue } from '../playback/RenderQueue';
import { makeRng } from '../util/rng';
import type { Grid } from '../ui/Grid';
import type { SeqDrawer } from '../ui/SeqDrawer';
import type { TransportBar } from '../ui/TransportBar';
import type { BoardActions } from './actions';
import type { Notify } from './notifier';

/** How often the playing-pad count is announced. Screen readers need pauses. */
const ANNOUNCE_MS = 500;

/**
 * The frame sweep's change gate: hand `paint` a flag only on the frame it
 * actually moved on.
 *
 * The sweep visits all 64 pads every frame, so an ungated paint is 64 class
 * writes 60 times a second for a board that is sitting still. `last` is the
 * caller's memory of what it painted, one map per flag.
 */
export function paintFlag(
  last: Map<PadId, boolean>,
  padId: PadId,
  value: boolean,
  paint: (padId: PadId, value: boolean) => void,
): void {
  if (last.get(padId) === value) return;
  last.set(padId, value);
  paint(padId, value);
}

/**
 * One frame of the FX glitch mode: which clock its cursor is counted against,
 * and whether it is running at all. The mutations themselves are
 * `planGlitch`'s; this only decides when to ask for them.
 *
 * Exported and pure for the same reason `paintFlag` is: it is the one
 * decision in the glitch wiring that carries logic, and boot()'s internals are
 * otherwise unreachable from a test.
 *
 * The two modes follow the two behaviours the loops already have. BAR LOCK is
 * tempo-locked, so it pauses with the transport exactly as a beat-loop does,
 * and its cursor is dropped rather than frozen while stopped, so resuming puts
 * the next event back on the absolute bar grid instead of firing the backlog
 * that built up during the stop. FREE RUN counts seconds off the audio clock
 * and survives STOP, as a free-running loop does.
 *
 * The cursor carries the mode it was written in, because the two count in
 * different units. Flip the latch and a cursor of 104 seconds read as beats
 * 200 beats into a set is long overdue, so the rack mutated on the click, off
 * the bar line. A cursor from the other mode is dropped and re-seeded, exactly
 * as a freshly armed one is.
 */
export function stepGlitch(
  config: GlitchConfig,
  cursor: GlitchCursor | null,
  playing: boolean,
  clock: { beat: number; seconds: number },
): GlitchStep {
  const { mode } = config;
  if (mode !== 'free' && !playing) return { fire: false, cursor: null };
  const due = cursor?.mode === mode ? cursor.due : null;
  const poll: GlitchPoll = pollGlitch(config, due, mode === 'free' ? clock.seconds : clock.beat);
  return { fire: poll.fire, cursor: poll.due === null ? null : { due: poll.due, mode } };
}

/** Where the glitch mode's next event falls, and the unit that is counted in. */
export interface GlitchCursor {
  /** Beats for BAR LOCK, seconds for FREE RUN. */
  due: number;
  mode: GlitchMode;
}

/** One frame's answer from `stepGlitch`. */
export interface GlitchStep {
  /** Fire one event now. */
  fire: boolean;
  /** The cursor to hold until the next frame; `null` means "not running". */
  cursor: GlitchCursor | null;
}

/** What the frame loop reads and paints; each member is the slice it touches. */
export interface FrameDeps {
  audio: Pick<AudioEngine, 'ctx'>;
  store: Store;
  transport: Transport;
  scheduler: Pick<Scheduler, 'drainBeats'>;
  grid: Pick<Grid, 'flash' | 'setFallback' | 'setArmed'>;
  transportBar: Pick<TransportBar, 'beatPulse'>;
  seqDrawer: Pick<SeqDrawer, 'setPlayhead'>;
  renderQueue: Pick<RenderQueue, 'isFallback'>;
  loops: Pick<LoopManager, 'isActive' | 'isQueued'>;
  wordRhythm: Pick<WordRhythmManager, 'isActive' | 'isQueued'>;
  actions: Pick<BoardActions, 'setEffect'>;
  /** Pad flashes waiting for their audible moment. */
  flashes: { padId: PadId; time: number }[];
  playingPads: ReadonlySet<PadId>;
  liveRegion: HTMLElement | null;
  notify: Notify;
}

/**
 * The one animation frame: beat lamps, pad flashes, the sequencer playhead,
 * queued pulses, the fallback badges and the FX glitch clock, all drained
 * against the audible moment, plus the slow screen-reader announcer.
 */
export function startFrameLoop(deps: FrameDeps): void {
  const {
    audio,
    store,
    transport,
    scheduler,
    grid,
    transportBar,
    seqDrawer,
    renderQueue,
    loops,
    wordRhythm,
    actions,
    flashes,
    playingPads,
    liveRegion,
    notify,
  } = deps;

  let wasPlaying = false;
  let announced = -1;
  /** Last painted playhead column, and the last painted per-pad flags. */
  let lastHead = -1;
  const lastFallback = new Map<PadId, boolean>();
  const lastArmed = new Map<PadId, boolean>();
  const setFallback = (padId: PadId, on: boolean): void => grid.setFallback(padId, on);
  const setArmed = (padId: PadId, on: boolean): void => grid.setArmed(padId, on);

  /** The glitch mode's cursor (see `stepGlitch`); null whenever it is not running. */
  let glitchCursor: GlitchCursor | null = null;
  /**
   * One rng for the session, rolled forward by every event. A fresh one per
   * event would re-plan the same mutations from the same seed forever, and a
   * glitch that repeats is an arrangement.
   */
  const glitchRng = makeRng((Math.random() * 0x1_0000_0000) >>> 0);

  /**
   * Apply one glitch event through the normal FX path. `setEffect` is what the
   * rack's own sliders call, so the knobs track it live, the audio graph
   * follows on the same subscription, and autosave coalesces it as it would a
   * hand on a fader. Each patch is built against the board as it stands, so the
   * two or three mutations in one event cannot drop each other's writes.
   */
  const fireGlitch = (): void => {
    for (const m of planGlitch(store.state.board.effects, glitchRng)) {
      actions.setEffect(m.effect, mutationPatch(m, store.state.board.effects[m.effect]));
    }
  };

  const outputLatency = (): number => {
    const ctx = audio.ctx as AudioContext & { outputLatency?: number };
    const latency = ctx.outputLatency ?? ctx.baseLatency ?? 0;
    return Number.isFinite(latency) ? latency : 0;
  };

  let paintFaultReported = false;

  const paint = (): void => {
    // Everything below drains against the audible moment: an event scheduled at
    // T reaches the speakers at T + latency, so what is being heard right now
    // was scheduled at currentTime - latency.
    const audible = audio.ctx.currentTime - outputLatency();

    // Only the last marker: a tab coming back from the background drains a
    // backlog of beats nobody saw, and flashing all of them is a strobe.
    const beats = scheduler.drainBeats(audible);
    if (beats.length) transportBar.beatPulse(beats[beats.length - 1]);

    // Scanned in full, not as a prefix: the queue is in insertion order, and a
    // loop committed a lookahead into the future sits in front of the press the
    // player just made. A prefix scan would make the press wait behind it.
    if (flashes.length > 0) {
      const fired = new Set<PadId>();
      let keep = 0;
      for (const flash of flashes) {
        if (flash.time <= audible) fired.add(flash.padId);
        else flashes[keep++] = flash;
      }
      flashes.length = keep;
      for (const padId of fired) grid.flash(padId);
    }

    const { board, session } = store.state;
    // Change-gated: at 60 fps against a 16th-note grid this is the same step
    // ~15 times over, and `setPlayhead` moves the mark and re-reads the lane
    // list's scroll geometry to follow it. (The move itself is two cells per
    // lane; the drawer gates that again on its own painted column.)
    const head = session.playing ? currentStep(transport, board.pattern) : -1;
    if (head !== lastHead) {
      lastHead = head;
      if (session.playing || wasPlaying) seqDrawer.setPlayhead(head);
    }
    wasPlaying = session.playing;

    // Every bank, not just the visible one: a loop can be queued, or running
    // silently between passes, in a bank the player is not looking at, and its
    // flag would otherwise read stale when they come back to it. Every probe is
    // a map lookup or a memo validation, and the paints are change-gated, so a
    // steady frame does no DOM work at all.
    let queuedChanged = false;
    const queued: Record<PadId, boolean> = {};
    for (const pad of board.pads) {
      paintFlag(lastFallback, pad.id, renderQueue.isFallback(pad.id), setFallback);
      // A long loop spends most of its life silent, and so does a sentence
      // between its words. `isActive` is the only thing that knows either is
      // still running, so it is what lights the pad and tells the player that
      // the next press will cancel rather than restart.
      paintFlag(lastArmed, pad.id, loops.isActive(pad.id) || wordRhythm.isActive(pad.id), setArmed);
      // A sentence waiting for the top of its pattern's cycle pulses exactly as
      // a loop waiting for its boundary does. On a long cycle that wait runs to
      // seconds, and an armed pad making no sound with nothing on its face to
      // say why reads as a press that did nothing.
      const isQueued = loops.isQueued(pad.id) || wordRhythm.isQueued(pad.id);
      if ((session.padRuntime[pad.id]?.queued ?? false) !== isQueued) {
        queuedChanged = true;
        queued[pad.id] = isQueued;
      }
    }
    if (queuedChanged) {
      store.set((s) => {
        for (const [padId, value] of Object.entries(queued)) {
          s.session.padRuntime[padId] = {
            ...(s.session.padRuntime[padId] ?? EMPTY_RUNTIME),
            queued: value,
          };
        }
      });
    }

    // Not a paint. The glitch mode is a scheduler that happens to tick on the
    // frame: a bar line is the finest grid it needs, the sweep is already
    // running at 60fps, and unlike a voice it writes parameters rather than
    // booking audio, so it has nothing to schedule ahead. It is read against
    // `currentTime` rather than the audible moment for that reason: a
    // parameter written now is heard one latency later either way, and going
    // through `audible` would make it two.
    //
    // Last in the frame, so nothing above it depends on a store write made
    // here, and a fault in it costs the lamps nothing since they are already
    // painted by the time it runs.
    const glitch = stepGlitch(session.glitch, glitchCursor, session.playing, {
      beat: transport.beatAt(),
      seconds: audio.ctx.currentTime,
    });
    glitchCursor = glitch.cursor;
    if (glitch.fire) fireGlitch();
  };

  // Announcements run on their own slow timer rather than inside the frame:
  // a screen reader needs pauses to say anything at all, and re-announcing at
  // frame rate, or even on every change (several a second during a pattern),
  // produces a stutter of interruptions and no usable information.
  if (liveRegion) {
    window.setInterval(() => {
      if (playingPads.size === announced) return;
      announced = playingPads.size;
      liveRegion.textContent =
        announced === 0 ? '' : `${announced} pad${announced === 1 ? '' : 's'} playing`;
    }, ANNOUNCE_MS);
  }

  const frame = (): void => {
    // Re-armed first, and the paint is caught: one bad frame must not end every
    // beat lamp, playhead and pad flash for the rest of the session. Reported
    // once, because at 60 fps a throwing paint would otherwise bury the console.
    requestAnimationFrame(frame);
    try {
      paint();
    } catch (err) {
      if (!paintFaultReported) {
        paintFaultReported = true;
        console.warn('[nam-shub] frame paint failed', err);
        // The board still plays with a broken paint; it just stops showing what
        // it is doing, which is worth knowing before trusting the lamps.
        notify('DISPLAY FAULT — VISUAL FEEDBACK DEGRADED');
      }
    }
  };
  requestAnimationFrame(frame);
}
