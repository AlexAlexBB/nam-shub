import {
  BANK_SIZE,
  STEP_BEATS_VALUES,
  defaultBoardState,
  defaultPad,
  padIndex,
  snapStepCount,
  type Board,
  type EffectId,
  type EffectState,
  type Pad,
  type PadId,
  type Store,
} from '../state';
import { toHash } from '../board/codec';
import {
  POPULATE_MODES,
  patternHasSteps,
  planBoard,
  planPopulate,
  starterRows,
  type PadPlan,
  type PopulateMode,
} from '../board/populate';
import {
  deleteLocal,
  exportBoardFile,
  importBoardFile,
  listLocal,
  loadLocal,
  saveLocal,
  storedLocal,
} from '../board/storage';
import type { Rng } from '../util/rng';
import type { TriggerEvent } from '../transport/Scheduler';
import type { LoopManager, LoopStatus } from '../transport/loops';
import type { WordRhythmManager } from '../transport/words';
import type { TapTempo } from '../transport/tap';
import type { Transport } from '../transport/Transport';
import type { RenderQueue } from '../playback/RenderQueue';
import type { VoiceManager } from '../playback/VoiceManager';
import type { FxActions } from '../ui/FxPanel';
import type { GridActions } from '../ui/Grid';
import type { InspectorActions } from '../ui/Inspector';
import { padLabel } from '../ui/padLabel';
import type { SeqDrawerActions } from '../ui/SeqDrawer';
import type { TransportActions } from '../ui/TransportBar';
import type { KeyboardActions } from '../ui/keyboard';
import { presetById, presetFields } from '../ui/voicePresets';

/**
 * The whole action surface. Each UI component declares the structural subset it
 * drives; this is the one object that satisfies all of them at once.
 */
export interface BoardActions
  extends
    GridActions,
    InspectorActions,
    TransportActions,
    FxActions,
    SeqDrawerActions,
    KeyboardActions {
  shareUrl(): Promise<string>;
  setFreeTempo(on: boolean): void;
}

/** The audio stack, narrowed to what the actions actually touch. */
export interface ActionAudio {
  readonly ctx: { readonly currentTime: number };
  setMasterGain(value: number): void;
}

export type ActionVoices = Pick<
  VoiceManager,
  'stopPad' | 'panic' | 'activeCount' | 'setPadGain' | 'voiceCountOf'
>;
export type ActionLoops = Pick<
  LoopManager,
  'toggle' | 'stop' | 'stopAllSync' | 'panic' | 'isActive' | 'activeCount'
>;
/**
 * The stop-and-ask half of the word-rhythm source. Starting a sentence is not
 * here on purpose: that happens inside `fire`, so every route to a pad (a
 * press, a loop repeat, a sequencer step) starts one the same way.
 */
export type ActionWords = Pick<
  WordRhythmManager,
  'stop' | 'stopAllSync' | 'panic' | 'isActive' | 'activeCount'
>;
export type ActionRenders = Pick<RenderQueue, 'request' | 'prerender' | 'reset' | 'defer'>;

export interface ActionDeps {
  store: Store;
  audio: ActionAudio;
  transport: Transport;
  voices: ActionVoices;
  loops: ActionLoops;
  words: ActionWords;
  renders: ActionRenders;
  tapTempo: TapTempo;
  /** Turn one pad hit into sound; the funnel the scheduler uses too. */
  fire(ev: TriggerEvent): void;
  /** Warm the render cache for the whole board, active bank first. */
  prerenderBoard(): void;
  /**
   * Can this pad's engine render right now? False for a heavy engine whose
   * model has not arrived; asking anyway would take a render slot for a
   * minute. Calling this also starts that download if nothing has yet.
   */
  engineReadyFor(pad: Pad): boolean;
  /** Tell the user something went wrong (or landed). Visible, not just logged. */
  notify(message: string, tone?: 'info' | 'alert'): void;
  /**
   * A fresh random stream for one POPULATE press. Injected for the same reason
   * the clock is: it is the action layer's only other source of
   * nondeterminism, and a test that cannot pin it cannot assert what a fill
   * produced. The app hands back a new seed every press, so pressing the same
   * genre twice re-rolls rather than repeating.
   */
  newRng(): Rng;
}

/**
 * Pad fields that change what the pad sounds like, so a render has to follow.
 * `rhythm` is one of them because turning the mode on is what asks for the
 * per-word renders, and turning it off is what releases them.
 */
const AUDIBLE_FIELDS = ['text', 'engineId', 'params', 'glitch', 'granular', 'rhythm'] as const;

const clamp = (v: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, v));

/**
 * Best-effort clipboard copy, deliberately not awaited by its caller.
 *
 * `writeText` rejects outright in an insecure context and, in Chrome, never
 * settles while the document is hidden. Awaiting it would hang `shareUrl`
 * forever and leave the transport bar's link field empty, which is the one
 * place the user could otherwise copy the link from by hand. The copy is the
 * convenience; handing back the URL is the job.
 */
function copyToClipboard(text: string): void {
  try {
    void Promise.resolve(navigator.clipboard?.writeText(text)).catch(() => undefined);
  } catch {
    /* no clipboard API in this context at all */
  }
}

export function createBoardActions(deps: ActionDeps): BoardActions {
  const {
    store,
    audio,
    transport,
    voices,
    loops,
    words,
    renders,
    tapTempo,
    fire,
    prerenderBoard,
    engineReadyFor,
    notify,
    newRng,
  } = deps;

  const now = (): number => audio.ctx.currentTime;

  /**
   * The lines the last fill of each mode used, so pressing a genre a second
   * time gives sixteen new ones instead of repeating about a third of them.
   *
   * Session state, deliberately, held in this closure rather than in the
   * board: it is never serialized, never travels in a share link, and does not
   * survive a reload. It is a convenience about the last few seconds of use,
   * not a fact about the document, and the persisted format stays as it is.
   *
   * Keyed by mode. The corpora are disjoint, so one mode's history has nothing
   * to say about another's, and a single shared set would only shrink the pool
   * every mode draws from.
   *
   * Only the last fill, not every fill: remembering more would walk a corpus
   * toward exhaustion, and `planPopulate` would start handing back repeats
   * anyway once the exclusion left it too little to draw from.
   */
  const lastFill = new Map<PopulateMode, ReadonlySet<string>>();

  /** Sequences share requests so a slow one cannot overwrite a newer clipboard. */
  let shareToken = 0;
  /** The most recently started share, for a superseded one to defer to. */
  let newestShare: Promise<string> | null = null;

  /** Deflate the current board into a shareable URL; the newest press copies it. */
  const buildShareUrl = async (token: number): Promise<string> => {
    let hash: string;
    try {
      hash = await toHash(store.state.board);
    } catch (err) {
      // No CompressionStream (older Safari), or the board would not deflate.
      // The transport bar blanks its field either way, and an empty field looks
      // like nothing happened rather than like a failure.
      console.warn('[nam-shub] share link failed', err);
      notify('SHARE LINK UNAVAILABLE — THIS BOARD COULD NOT BE COMPRESSED');
      throw err;
    }
    // The address bar is deliberately not touched. Parking the hash there made
    // every later reload re-import the link and discard whatever the user had
    // done since. The field and the clipboard carry the URL; the address bar
    // keeps meaning "the board I am working on".
    const url = `${location.origin}${location.pathname}${location.search}${hash}`;
    if (token === shareToken) copyToClipboard(url);
    return url;
  };

  const padOf = (id: PadId): Pad | undefined => {
    const pad = store.state.board.pads[padIndex(id)];
    return pad?.id === id ? pad : undefined;
  };

  /**
   * Give a loop toggle the hit (or the silence) its result implies.
   *
   * `'started'`: the loop begins on an instant the scheduler's window has
   * already passed, so `collect` can never deliver it and the caller fires the
   * launch; the manager emits only repeats from here. `'queued'`: the boundary
   * is still ahead of the window, so firing now would double it. `'stopped'`:
   * nothing more is coming and the tail has to be choked.
   */
  const settleLoop = (padId: PadId, status: LoopStatus): void => {
    if (status === 'started') fire({ padId, time: now() });
    else if (status === 'stopped') {
      // The sentence goes with the loop that was speaking it. Choking the voice
      // alone would silence the word in the air and leave the cursor running,
      // so the rest of the line would keep arriving on the grid after the press
      // that stopped it. Every other stop path cancels the remaining words too.
      words.stop(padId);
      voices.stopPad(padId);
    }
  };

  const select = (padId: PadId): void => {
    if (store.state.session.selectedPadId === padId) return;
    store.set((s) => {
      s.session.selectedPadId = padId;
    });
  };

  /**
   * Nudge a pad that has nothing to play back into the render queue. Guarded on
   * the rendering flag so a mashed pad can't queue a job per press and starve
   * itself: every new request supersedes the render in flight.
   */
  const ensureRendered = (pad: Pad): void => {
    if (!pad.text.trim()) return;
    if (store.state.session.padRuntime[pad.id]?.rendering) return;
    // Kokoro pads wait for the model exactly as `prerenderBoard` makes them
    // wait. Without this, pressing two of them takes both render slots for up
    // to a minute and the rest of the board goes quiet behind them.
    if (!engineReadyFor(pad)) return;
    renders.prerender([pad]); // no-op when the cache already has this exact input
  };

  /** Write a tempo through, without disturbing the tap window. */
  const applyTempo = (bpm: number): void => {
    // NaN would spread into the transport's anchor and stop the clock for good.
    if (!Number.isFinite(bpm)) return;
    transport.setBpm(bpm);
    // Read the clamp back rather than trusting the input. This is the only
    // writer of `board.tempo`, so the two cannot drift.
    if (store.state.board.tempo !== transport.bpm) {
      store.set((s) => {
        s.board.tempo = transport.bpm;
      });
    }
  };

  /**
   * Every tempo entry point except tapping: ±1, ×2, ½, a typed BPM, a board
   * load. Each one drops the tap window, so taps only ever average with taps;
   * otherwise a tap after typing 128 would be measured against a keystroke.
   */
  const setTempo = (bpm: number): void => {
    if (!Number.isFinite(bpm)) return;
    tapTempo.reset();
    applyTempo(bpm);
  };

  /** True while the board is making, or about to make, a sound. */
  const idle = (): boolean =>
    !store.state.session.playing &&
    voices.activeCount() === 0 &&
    loops.activeCount() === 0 &&
    words.activeCount() === 0;

  /**
   * Write a patch onto a pad and hand back the updated pad, without asking for
   * a render. Split out of `editPad` because a bulk fill has to decide about
   * each render for itself; see `populateBank`.
   */
  const writePad = (padId: PadId, patch: Partial<Pad>): Pad | null => {
    if (!padOf(padId)) return null;
    store.set((s) => {
      const target = s.board.pads[padIndex(padId)] as unknown as Record<string, unknown>;
      for (const [key, value] of Object.entries(patch)) {
        if (key === 'id') continue; // a pad's identity is its slot, never patched
        target[key] = value;
      }
    });
    return padOf(padId)!;
  };

  const editPad = (padId: PadId, patch: Partial<Pad>): void => {
    const pad = writePad(padId, patch);
    if (!pad) return;
    // `gain` is the deliberate exception: it rides the pad's gain node live.
    if (AUDIBLE_FIELDS.some((k) => k in patch)) renders.request(pad);
  };

  /** Replace the whole board: a load, an import, or a share link. */
  const applyBoard = (board: Board): void => {
    // The old board's loops are anchored to pads that now say something else,
    // and so is any sentence half spoken.
    loops.panic();
    words.panic();
    voices.panic();
    // Retained audio is keyed by pad ID, not by content, so without this the
    // new p0 would speak the old board's line until its own render lands.
    renders.reset();
    store.replace({
      board,
      session: { ...store.state.session, playing: false, padRuntime: {} },
    });
    setTempo(board.tempo);
    audio.setMasterGain(board.masterGain);
    for (const pad of board.pads) voices.setPadGain(pad.id, pad.gain ?? 1);
    prerenderBoard();
  };

  /**
   * Write a planned fill onto one bank and send each pad to render.
   *
   * What a pad says and which voice says it are replaced; its `loop` block is
   * not, so a bank that has been sequenced keeps its groove and the words
   * underneath it can be re-rolled at will. That also makes this a bulk edit
   * rather than a clear: a loop already running stays running and starts
   * speaking the new line, as it does when the line is retyped in the
   * inspector.
   *
   * Renders go out one per pad, through the same readiness gate
   * `ensureRendered` and `prerenderBoard` use. The gate matters because there
   * are only two render slots, and a fill that queued an unready kokoro pad
   * would hold one of them for up to a minute while the rest of the bank waited
   * behind it. Asking `engineReadyFor` is also what starts the model download,
   * and `warmKokoro` re-sweeps the board through `prerenderBoard` when it
   * lands, so a deferred pad renders itself without anything here remembering
   * it.
   */
  const fillBank = (bank: number, mode: PopulateMode, plan: readonly PadPlan[]): void => {
    const first = bank * BANK_SIZE;
    for (const [i, entry] of plan.entries()) {
      const preset = presetById(entry.presetId);
      // A hand-given pad name would outlive the line it was given for, and the
      // grid prints the label over the text, so the fill takes it back.
      const patch: Partial<Pad> = { text: entry.text, label: undefined };
      if (preset) Object.assign(patch, presetFields(preset));
      const pad = writePad(`p${first + i}`, patch);
      if (!pad) continue;
      // Defer, not skip. A fill can land on a pad an earlier fill already armed
      // a debounce for (the menu stays open so a bank can be re-rolled), and
      // that timer would otherwise fire into the pad's new contents and render
      // the engine this branch exists to hold back.
      if (engineReadyFor(pad)) renders.request(pad);
      else renders.defer(pad);
    }
    lastFill.set(mode, new Set(plan.map((entry) => entry.text)));
  };

  const actions: BoardActions = {
    /**
     * The manual press: a pad button, or its key. Sequencer steps and loop
     * repeats do not come through here; they reach audio through `fire`, which
     * is deliberately left alone, because a pattern playing a pad that is still
     * speaking must keep playing it.
     */
    padPressed(padId) {
      const pad = padOf(padId);
      if (!pad) return;
      select(padId);
      ensureRendered(pad);
      // One-shots bypass quantize entirely; the grid is an instrument first.
      if (pad.loop.enabled) settleLoop(padId, loops.toggle(padId));
      // A one-shot that is still sounding is stopped by the next press instead
      // of retriggered, and the press after that plays it again. The voice
      // count checked is the one the grid paints `pad--playing` from, so a pad
      // that looks silent can never eat a press as a stop. This changes the
      // rapid-drumming feel (every second hit on a held-open phrase is a stop),
      // which is the deliberate trade.
      //
      // A sentence counts as sounding through the silences between its words
      // too. Otherwise a press landing in one of those gaps would start a
      // second sentence over the first instead of cancelling it, and the pad is
      // painted armed through those gaps, so the face already promises that.
      else if (voices.voiceCountOf(padId) > 0 || words.isActive(padId)) {
        words.stop(padId);
        voices.stopPad(padId);
      } else fire({ padId, time: now() });
    },

    selectPad(padId) {
      if (padOf(padId)) select(padId);
    },

    /**
     * Arm or disarm looping for this pad: the LOOP switch in the inspector and
     * Shift+pad on the keyboard. Arming launches it, so enabling a loop on two
     * pads is enough to hear them lock together; the running loop is then
     * started and stopped by pressing the pad itself.
     */
    toggleLoop(padId) {
      const pad = padOf(padId);
      if (!pad) return;
      const enabled = !pad.loop.enabled;
      store.set((s) => {
        s.board.pads[padIndex(padId)].loop.enabled = enabled;
      });

      if (!enabled) {
        if (loops.isActive(padId)) {
          loops.stop(padId);
          // As in `settleLoop`: the sentence the loop was speaking has nothing
          // left driving it, and a cursor left running would keep delivering
          // words onto a pad the player has just disarmed.
          words.stop(padId);
          voices.stopPad(padId);
        }
        return;
      }
      ensureRendered(pad);
      // A loop should never be running on a pad that is not armed. If one
      // somehow is, retire it through `settleLoop` so its voice is choked;
      // discarding the `'stopped'` here would leave the old audio sounding
      // underneath the new launch.
      if (loops.isActive(padId)) settleLoop(padId, loops.toggle(padId));
      settleLoop(padId, loops.toggle(padId));
    },

    editPad,

    /** Stamp a voice preset onto a pad. */
    applyVoicePreset(padId, presetId) {
      const preset = presetById(presetId);
      if (!preset || !padOf(padId)) return;
      editPad(padId, presetFields(preset));
    },

    triggerTest(padId) {
      const pad = padOf(padId);
      if (!pad) return;
      ensureRendered(pad);
      fire({ padId, time: now() });
    },

    clearPad(padId) {
      if (!padOf(padId)) return;
      loops.stop(padId);
      words.stop(padId);
      voices.stopPad(padId);
      store.set((s) => {
        s.board.pads[padIndex(padId)] = defaultPad(padId);
      });
      // An empty pad settles the queue: it drops the audio and takes the render
      // id with it, so nothing in flight can install a substitution afterwards.
      renders.request(store.state.board.pads[padIndex(padId)]);
    },

    /**
     * Fill the active bank (sixteen pads) with a freshly planned set of lines and
     * voices; see `fillBank`. The other three banks are not touched.
     *
     * The confirm gesture lives in the UI, not here; by the time this is called
     * the user has pressed twice.
     */
    populateBank(mode) {
      const bank = store.state.session.activeBank;
      const first = bank * BANK_SIZE;
      const plan = planPopulate(mode, newRng(), { exclude: lastFill.get(mode) });
      fillBank(bank, mode, plan);
      const blurb = POPULATE_MODES.find((m) => m.id === mode)?.blurb ?? 'NEW LINES';
      notify(
        `POPULATED ${padLabel(`p${first}`)} THROUGH ${padLabel(`p${first + BANK_SIZE - 1}`)} WITH ${blurb}`,
      );
    },

    /**
     * Re-roll every bank at once, each in a different style. The same bulk edit
     * as `populateBank`, four times over: loops, the pattern and the effects
     * are kept. A pattern with no steps on gets a starter groove on the bank
     * on screen, so PLAY does something. The confirm gesture lives in the UI,
     * as it does for a bank. The bank on screen is filled first so its renders
     * queue first.
     */
    randomizeBoard() {
      const plan = planBoard(newRng(), { excludeFor: (mode) => lastFill.get(mode) });
      const active = store.state.session.activeBank;
      const banks = plan.map((_, bank) => bank);
      for (const bank of [active, ...banks.filter((b) => b !== active)]) {
        fillBank(bank, plan[bank].mode, plan[bank].pads);
      }
      if (!patternHasSteps(store.state.board.pattern)) {
        store.set((s) => {
          const first = active * BANK_SIZE;
          s.board.pattern.rows = starterRows(
            s.board.pads.slice(first, first + BANK_SIZE),
            s.board.pattern.stepCount,
          );
        });
      }
      const styles = plan.map(
        (entry, bank) =>
          `${'ABCD'[bank]} ${POPULATE_MODES.find((m) => m.id === entry.mode)?.label ?? entry.mode}`,
      );
      notify(`NEW BOARD — ${styles.join(' · ')}`, 'info');
    },

    duplicatePad(from, to) {
      const src = padOf(from);
      if (!src || !padOf(to) || from === to) return;
      // The target's whole loop block is about to be replaced with the source's,
      // which may not loop at all. A cursor left running belongs to a loop the
      // board no longer has: it keeps the pad armed and its voice sounding
      // under the line it now says. Retired as `clearPad` retires one.
      loops.stop(to);
      words.stop(to);
      voices.stopPad(to);
      store.set((s) => {
        s.board.pads[padIndex(to)] = {
          ...src,
          id: to,
          params: { ...src.params },
          loop: { ...src.loop },
          glitch: src.glitch ? { ...src.glitch } : undefined,
          granular: src.granular ? { ...src.granular } : undefined,
          // Copied like every other nested block: aliasing it would make the
          // two pads share one groove, so changing the interval on either would
          // silently change it on the other.
          rhythm: src.rhythm ? { ...src.rhythm } : undefined,
        };
      });
      renders.request(store.state.board.pads[padIndex(to)]);
      notify(`PAD ${padLabel(from)} COPIED TO ${padLabel(to)}`);
    },

    setTempo,

    /**
     * Tap tempo. The phase anchor only moves while the board is silent:
     * yanking the grid under a running performance is worse than being a beat
     * out of phase, which is what RE-SYNC is for.
     */
    tap() {
      const { bpm } = tapTempo.tap(performance.now());
      // `applyTempo`, not `setTempo`: this must not clear the window it is
      // reading from, or every tap would be the first tap forever.
      if (bpm !== null) applyTempo(bpm);
      if (idle()) transport.nudgePhaseTo(now());
    },

    resync() {
      transport.nudgePhaseTo(now());
    },

    /**
     * PLAY / STOP for the sequencer. The scheduler keeps running either way;
     * `StepSource` is the only source that gates on `session.playing`, and free
     * loops are left alone.
     */
    playStop() {
      if (!store.state.session.playing) {
        store.set((s) => {
          s.session.playing = true;
        });
        return;
      }
      // Captured before stopAllSync, which clears the map being read.
      // Sentences are captured the same way and for the same reason, and all of
      // them go: unlike loops there is no free-running kind to spare, because
      // words only ever ride the beat grid.
      const stopped = new Set<PadId>();
      for (const pad of store.state.board.pads) {
        if (pad.loop.mode === 'beats' && loops.isActive(pad.id)) stopped.add(pad.id);
        if (words.isActive(pad.id)) stopped.add(pad.id);
      }
      loops.stopAllSync();
      words.stopAllSync();
      store.set((s) => {
        s.session.playing = false;
      });
      for (const padId of stopped) voices.stopPad(padId);
    },

    /**
     * PANIC. Every layer: booked voices, loop cursors, half-spoken sentences.
     */
    stopAll() {
      store.set((s) => {
        s.session.playing = false;
        // The glitch drive is disarmed, not merely interrupted. Clearing its
        // cursor under a latch that stayed on would re-seed on the next frame
        // and have the rack moving again a bar later, which is not what a
        // panic key promises. Dropping the latch also says on screen why
        // nothing is moving, and re-arming it is one click.
        s.session.glitch.enabled = false;
      });
      loops.panic();
      words.panic();
      voices.panic();
    },

    setBank(bank) {
      if (!Number.isFinite(bank)) return;
      const next = clamp(Math.round(bank), 0, 3) as 0 | 1 | 2 | 3;
      if (store.state.session.activeBank === next) return;
      store.set((s) => {
        s.session.activeBank = next;
      });
      prerenderBoard();
    },

    setMasterGain(gain) {
      if (!Number.isFinite(gain)) return;
      const next = clamp(gain, 0, 1);
      if (store.state.board.masterGain === next) return;
      store.set((s) => {
        s.board.masterGain = next;
      });
    },

    saveBoard(name) {
      const key = name.trim() || store.state.board.name;
      notify(
        saveLocal(key, store.state.board) ? `BOARD "${key}" STORED` : 'STORAGE REFUSED THE WRITE',
      );
    },

    loadBoard(name) {
      const board = loadLocal(name);
      if (!board) {
        notify(`NO BOARD STORED UNDER "${name}"`);
        return;
      }
      applyBoard(board);
      notify(`BOARD "${board.name}" LOADED`);
    },

    listBoards() {
      return listLocal();
    },

    storedBoard(name) {
      return storedLocal(name);
    },

    /**
     * Replace the board with a blank one: the same swap a load makes, with the
     * defaults as the board being loaded. The confirm gesture lives in the UI.
     *
     * The autosave slot is deliberately not cleared here. `applyBoard` goes
     * through `store.replace`, which emits, so the running autosave writes the
     * blank board into the slot a moment later and a reload comes back to it.
     * Clearing the slot instead would be undone by that same write, and if it
     * ever did stick it would be wrong: `hydrate` reads an empty slot as a
     * first visit and hands out a board filled at random, which is not what
     * was asked for. Named boards are not touched.
     */
    newBoard() {
      applyBoard(defaultBoardState());
      notify('BLANK BOARD LOADED');
    },

    /**
     * Remove a named board from the shelf. Storage only: the board on screen
     * stays as it is, even when it was loaded from the name being deleted.
     */
    deleteBoard(name) {
      const key = name.trim();
      // Asked first because `deleteLocal` answers false for both a missing name
      // and a refused write, and the user is owed the difference.
      if (!listLocal().includes(key)) {
        notify(`NO BOARD STORED UNDER "${name}"`);
        return;
      }
      notify(deleteLocal(key) ? `BOARD "${key}" DELETED` : 'STORAGE REFUSED THE WRITE');
    },

    async shareUrl() {
      const token = ++shareToken;
      const mine = buildShareUrl(token);
      // Recorded synchronously, so a press that starts after this one can be
      // found by this one when it turns out to have been superseded.
      newestShare = mine;

      const url = await mine;
      if (token === shareToken) return url;
      // Superseded while this was still deflating. Hand back what the newest
      // press produced rather than this stale link: the caller paints its field
      // from whichever call resolves last, and the clipboard belongs to the
      // newest, so if those two disagree the user copies one board and reads
      // the link of another.
      return newestShare ?? url;
    },

    exportBoard() {
      // A blocked download otherwise looks exactly like a finished one.
      if (!exportBoardFile(store.state.board)) {
        notify('EXPORT BLOCKED BY THE BROWSER — TRY THE SHARE LINK INSTEAD');
      }
    },

    importBoard(file) {
      void importBoardFile(file)
        .then((board) => {
          // Null means "this was not a board file". Loading a default board over
          // the user's work instead would silently destroy it.
          if (!board) {
            notify('IMPORT REJECTED — NOT A BOARD FILE');
            return;
          }
          applyBoard(board);
          notify(`BOARD "${board.name}" IMPORTED`);
        })
        .catch((err) => {
          // `applyBoard` throwing leaves the board half-replaced (panicked and
          // reset, but not repopulated), which the user needs to be told about.
          console.error('[nam-shub] import failed', err);
          notify('IMPORT FAILED — RELOAD TO RECOVER');
        });
    },

    // No document-level data attributes go with these: every component that
    // damps its motion (Grid, CRT, TransportBar, the scope) reads the session
    // directly, so a `data-reduce-motion` hook would be a write nothing reads.
    setReduceMotion(on) {
      store.set((s) => {
        s.session.reduceMotion = on;
      });
    },

    setReduceFlashing(on) {
      store.set((s) => {
        s.session.reduceFlashing = on;
      });
    },

    setFreeTempo(on) {
      store.set((s) => {
        s.session.freeTempo = on;
      });
      tapTempo.round = !on;
    },

    setEffect(id: EffectId, patch: Partial<EffectState>) {
      store.set((s) => {
        s.board.effects[id] = { ...s.board.effects[id], ...patch };
      });
    },

    toggleStep(padId, step) {
      store.set((s) => {
        const pattern = s.board.pattern;
        if (!Number.isInteger(step) || step < 0 || step >= pattern.stepCount) return;
        const row =
          pattern.rows[padId] ??
          (pattern.rows[padId] = Array.from({ length: pattern.stepCount }, () => false));
        row[step] = !row[step];
      });
    },

    addLane(padId) {
      if (!padOf(padId) || padId in store.state.board.pattern.rows) return;
      store.set((s) => {
        s.board.pattern.rows[padId] = Array.from(
          { length: s.board.pattern.stepCount },
          () => false,
        );
      });
    },

    removeLane(padId) {
      if (!(padId in store.state.board.pattern.rows)) return;
      store.set((s) => {
        delete s.board.pattern.rows[padId];
      });
    },

    setPattern(patch) {
      store.set((s) => {
        const pattern = s.board.pattern;
        if (
          patch.stepBeats !== undefined &&
          (STEP_BEATS_VALUES as readonly number[]).includes(patch.stepBeats)
        ) {
          pattern.stepBeats = patch.stepBeats;
        }
        if (patch.stepCount !== undefined && Number.isFinite(patch.stepCount)) {
          const count = snapStepCount(patch.stepCount);
          pattern.stepCount = count;
          // Rows are read by index, so they have to follow the length rather
          // than leave a shortened pattern indexing off the end of its array.
          for (const [id, row] of Object.entries(pattern.rows)) {
            pattern.rows[id] = Array.from({ length: count }, (_, i) => row[i] === true);
          }
        }
      });
    },
  };

  return actions;
}
