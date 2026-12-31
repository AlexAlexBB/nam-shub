/**
 * Builds the audio stack and the UI. Runs from the ENERGIZE GRID click, because
 * the AudioContext must be created inside a user gesture and everything
 * downstream of it needs one. The board is hydrated before the click so the
 * stack can take its tempo the instant it exists.
 *
 * This is the one place the store, the audio stack, the transport, the render
 * pipeline and the UI are all in scope at once, and so the only place that
 * knows how they fit together.
 */

import { EMPTY_RUNTIME, bankOf, defaultState, Store, type PadId } from '../state';

import { AudioEngine } from '../audio/AudioEngine';
import { EffectsRack } from '../audio/EffectsRack';
import { GlitchEngine } from '../glitch/GlitchEngine';

import { makeRng } from '../util/rng';
import {
  keepOwnBoard,
  putDamagedSlotAside,
  saveAutosave,
  shelfDamaged,
  startAutosave,
} from '../board/storage';

import { createBoardActions } from './actions';
import { watchAudioContext } from './contextState';
import { createEngineRegistry, createRender } from './engines';
import { createFire } from './fire';
import { commitTypingOnLeave } from './typing';
import { createPrerenderer } from './prerender';
import { startFrameLoop } from './frame';
import type { Notify } from './notifier';
import type { Hydration } from './hydrate';
import type { Installer } from './install';
import { Transport } from '../transport/Transport';
import { Scheduler } from '../transport/Scheduler';
import { LoopManager } from '../transport/loops';
import { StepSource } from '../transport/steps';
import { WordRhythmManager } from '../transport/words';
import { TapTempo } from '../transport/tap';

import { RenderCache } from '../playback/RenderCache';
import { RenderQueue } from '../playback/RenderQueue';
import { VoiceManager } from '../playback/VoiceManager';

import { CRT } from '../ui/crt';
import { FxPanel } from '../ui/FxPanel';
import { Grid } from '../ui/Grid';
import { Inspector } from '../ui/Inspector';
// Imported from the shared module rather than through the Inspector: the
// diagnostics use it and should not pull the whole editor rail (and its
// stylesheet) into the graph ahead of the boot listener.
import { padLabel } from '../ui/padLabel';
import { SeqDrawer } from '../ui/SeqDrawer';
import { TransportBar } from '../ui/TransportBar';
import { bindKeyboard } from '../ui/keyboard';
import { mountScope } from '../ui/scope';

/** How long boot waits for the audio unlock before carrying on without it. */
const UNLOCK_TIMEOUT_MS = 1500;

/**
 * Build the audio stack and the UI. Called from the ENERGIZE GRID click, after
 * the AudioContext has already been constructed inside that gesture.
 */
export async function boot(
  audio: AudioEngine,
  unlocking: Promise<void>,
  hydration: Promise<Hydration>,
  notify: Notify,
  onMounted: () => void,
  installer?: Installer,
): Promise<void> {
  const status = (message: string): void => {
    const el = document.getElementById('boot-status');
    if (el) el.textContent = message;
  };

  status('SPINNING UP THE VOICE STACK…');
  const { board, source, shareFailed } = await hydration;
  const store = new Store({ ...defaultState(), board });
  // Seeded from the OS before anything mounts, so the first frame the user sees
  // already respects the preference instead of strobing once and then settling.
  // The in-app toggles still win afterwards; the session is never persisted, so
  // this is re-read every boot rather than fighting a saved choice.
  const prefersReducedMotion =
    typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;
  if (prefersReducedMotion) {
    store.state.session.reduceMotion = true;
    // No media query says "no strobing", and someone who has asked for less
    // motion is not asking for a flashing lamp either.
    store.state.session.reduceFlashing = true;
  }
  // A phone starts with the sequencer drawer collapsed. Open, it takes a third
  // of a phone screen from the pads, and the pads are what a first visit is
  // for. Same breakpoint as the phone layout in shell.css.
  if (typeof matchMedia === 'function' && matchMedia('(max-width: 760px)').matches) {
    store.state.session.seqDrawerOpen = false;
  }
  // Asked before a copy goes on the shelf, which puts a damaged one aside.
  const damaged = shelfDamaged();
  // With a link, keepOwnBoard sees to it.
  const lastBoard = source === 'autosave' ? putDamagedSlotAside() : 'nothing';
  if (lastBoard === 'kept') {
    notify('YOUR LAST BOARD CANNOT BE READ — ITS DATA IS KEPT IN THIS BROWSER');
  } else if (lastBoard === 'no room') {
    notify('NO ROOM TO KEEP A LAST BOARD THAT CANNOT BE READ — NOTHING WILL BE AUTOSAVED');
  }
  let ownBoard: ReturnType<typeof keepOwnBoard> = { safe: true, name: null };
  if (source === 'share') {
    // Order matters twice. The visitor's own board is copied to the shelf before
    // the shared one takes its slot, and the hash is the only copy of a shared
    // board until the slot has one, so it is written first and cleared second.
    //
    // The hash is also only cleared if that write was actually taken. Storage
    // refuses on quota and in some privacy modes, and clearing the hash on top
    // of a refusal destroys the last copy there is, so on failure the link stays
    // in the address bar, where a reload can still recover it.
    ownBoard = keepOwnBoard(board);
    if (!ownBoard.safe) {
      notify(
        'NO ROOM TO KEEP YOUR OWN BOARD — NOTHING WILL BE AUTOSAVED UNTIL YOU RELOAD WITHOUT THE LINK',
      );
    } else if (saveAutosave(board)) {
      history.replaceState(null, '', `${location.pathname}${location.search}`);
    } else {
      notify('NOWHERE TO SAVE THIS SHARED BOARD — KEEPING THE LINK IN THE ADDRESS BAR');
    }
  }
  commitTypingOnLeave();
  // Without a copy of the visitor's own board, the slot holds the only one, so
  // nothing may write there for the rest of this visit.
  if (ownBoard.safe && lastBoard !== 'no room') {
    // Once per session: the write is retried on every edit, and a quota that is
    // full stays full, so repeating this would be a permanent banner.
    let autosaveWarned = false;
    startAutosave(
      store,
      undefined,
      () => {
        if (autosaveWarned) return;
        autosaveWarned = true;
        notify('AUTOSAVE UNAVAILABLE — SAVE OR EXPORT TO KEEP THIS BOARD');
      },
      (name) => notify(`ANOTHER TAB IS IN USE — THIS TAB'S BOARD IS NOW KEPT AS "${name}"`),
    );
  }
  if (damaged) {
    notify('SOME SAVED BOARDS CANNOT BE READ — THEIR DATA IS KEPT IN THIS BROWSER');
  }

  // Waited for, but never depended on. `unlock()` awaits `ctx.resume()`, which
  // in some contexts (a document the browser does not consider user-activated,
  // an iOS interruption) never settles. Awaiting it outright leaves the boot
  // gate up forever behind a disabled button with nothing said. The app builds
  // fine against a suspended context: the state is shown on the transport bar
  // and every later gesture retries the resume.
  await Promise.race([
    unlocking.catch(() => undefined),
    new Promise((resolve) => setTimeout(resolve, UNLOCK_TIMEOUT_MS)),
  ]);

  const rack = new EffectsRack(audio.ctx);
  await rack.init();
  audio.setInsert(rack.input, rack.output);
  rack.bindStore(store);
  const degraded = rack.degradedEffects();
  if (degraded.length) notify(`REDUCED CAPABILITY: ${degraded.join(' · ').toUpperCase()}`);

  const registry = createEngineRegistry(audio.ctx, status, notify);

  const glitch = new GlitchEngine(audio.ctx);
  const transport = new Transport(audio.ctx);
  const voices = new VoiceManager(audio.ctx, audio.input);
  const tapTempo = new TapTempo();
  tapTempo.round = !store.state.session.freeTempo;

  const render = createRender(registry, glitch);

  const renderQueue = new RenderQueue({
    cache: new RenderCache(),
    render,
    onState: (id, state) => {
      store.set((s) => {
        // Merged, never replaced: `queued` belongs to the loop manager.
        s.session.padRuntime[id] = { ...(s.session.padRuntime[id] ?? EMPTY_RUNTIME), ...state };
      });
    },
    onError: (id, err) => {
      console.warn('[nam-shub] render failed', id, err);
      notify(`SYNTHESIS FAULT ON PAD ${padLabel(id)}`);
    },
  });

  const { engineReadyFor, prerenderBoard } = createPrerenderer({
    store,
    registry,
    renderQueue,
    notify,
  });

  /** Pad flashes waiting for their audible moment; see the frame loop. */
  const flashes: { padId: PadId; time: number }[] = [];
  /** Nothing drains these while the tab is hidden, so they cannot grow forever. */
  const MAX_FLASH_QUEUE = 128;

  const loops = new LoopManager(store, transport);
  const wordRhythm = new WordRhythmManager(store, transport);
  const steps = new StepSource(store);

  const fire = createFire({
    store,
    buffers: renderQueue,
    voices,
    words: wordRhythm,
    now: () => audio.ctx.currentTime,
    onFired: (ev) => {
      flashes.push({ padId: ev.padId, time: ev.time });
      if (flashes.length > MAX_FLASH_QUEUE) flashes.splice(0, flashes.length - MAX_FLASH_QUEUE);
    },
    onError: (padId, err) => {
      console.warn('[nam-shub] trigger failed', padId, err);
      notify(`TRIGGER FAULT ON PAD ${padLabel(padId)}`);
    },
  });
  const scheduler = new Scheduler(transport, fire, {
    // `fire` handles its own faults, so what reaches here is a source that threw
    // while being asked what to play: the loop manager or the sequencer.
    onFireError: (err, ev) => {
      console.warn('[nam-shub] scheduling failed', ev?.padId ?? '(source)', err);
      notify(
        ev
          ? `TRIGGER FAULT ON PAD ${padLabel(ev.padId)}`
          : 'SCHEDULING FAULT — SOME EVENTS WERE DROPPED',
      );
    },
  });
  scheduler.addSource(loops);
  scheduler.addSource(wordRhythm);
  scheduler.addSource(steps);
  // Started at boot, not at PLAY: loops latch independently of the sequencer.
  scheduler.start();

  const actions = createBoardActions({
    store,
    audio,
    transport,
    voices,
    loops,
    words: wordRhythm,
    renders: renderQueue,
    tapTempo,
    fire,
    prerenderBoard,
    engineReadyFor,
    notify,
    // A fresh 32-bit seed per press, so pressing one genre twice re-rolls the
    // bank instead of planning it again.
    newRng: () => makeRng((Math.random() * 0x1_0000_0000) >>> 0),
  });

  // Board tempo is authoritative at load; every later change goes through the
  // same funnel, so the transport and the document can never disagree.
  actions.setTempo(board.tempo);

  // AudioEngine constructs at 0.85 and the board defaults to 0.9; they disagree
  // until this runs. Per-pad gains are inert until they are pushed here too.
  let lastMaster = Number.NaN;
  const padGains = new Map<PadId, number>();
  const mirrorAudioState = (): void => {
    const { masterGain, pads } = store.state.board;
    if (masterGain !== lastMaster) {
      lastMaster = masterGain;
      audio.setMasterGain(masterGain);
    }
    for (const pad of pads) {
      const gain = pad.gain ?? 1;
      if (padGains.get(pad.id) !== gain) {
        padGains.set(pad.id, gain);
        voices.setPadGain(pad.id, gain);
      }
    }
  };
  mirrorAudioState();
  store.subscribe(mirrorAudioState);

  document.getElementById('boot')!.hidden = true;
  const app = document.getElementById('app')!;
  app.hidden = false;
  // The start button had the focus and has just gone, which would leave a keyboard or a screen reader
  // at the top of the page with nothing said. The heading rather than a pad: on a pad, Space would
  // play that pad and not the sequencer.
  app.querySelector('h1')?.focus({ preventScroll: true });
  // Marked mounted here, where the gate goes away, not at the end of boot. A
  // failure after this point must not offer "press again to retry", because the
  // button it is talking about is no longer on screen.
  onMounted();

  const transportBarEl = document.getElementById('transport-bar')!;
  const transportBar = new TransportBar(transportBarEl, store, actions, installer);
  const grid = new Grid(document.getElementById('grid')!, store, actions);

  // The scope goes at the top of the inspector rail, but the Inspector rebuilds
  // its own element with `replaceChildren` on every selection change, so it
  // gets a host of its own underneath the scope rather than sharing one.
  const rail = document.getElementById('inspector')!;
  mountScope(rail, audio, () => Math.min(1, voices.activeCount() / 4), {
    getReduceMotion: () => store.state.session.reduceMotion,
    getReduceFlashing: () => store.state.session.reduceFlashing,
  });
  const inspectorHost = document.createElement('div');
  inspectorHost.className = 'app__inspector-panel';
  rail.appendChild(inspectorHost);
  new Inspector(inspectorHost, store, actions);

  const seqDrawer = new SeqDrawer(document.getElementById('seq-drawer')!, store, actions);
  new FxPanel(document.getElementById('fx-panel')!, store, actions);

  const crtEl = document.createElement('div');
  crtEl.className = 'crt';
  document.body.appendChild(crtEl);
  new CRT(crtEl, store).start();

  bindKeyboard(actions, store);

  const liveRegion = document.getElementById('live-region');
  const playingPads = new Set<PadId>();
  const bankLive = [0, 0, 0, 0];

  voices.onPadPlaying = (padId, playing) => {
    // Fires at commit time, up to a lookahead before the sound arrives, so the
    // glow can lead the audio by about 120 ms.
    grid.setPlaying(padId, playing);
    if (playing) playingPads.add(padId);
    else playingPads.delete(padId);
    const bank = bankOf(padId);
    bankLive[bank] = Math.max(0, bankLive[bank] + (playing ? 1 : -1));
    transportBar.setBankLive(bank, bankLive[bank] > 0);
  };

  const reflectContextState = watchAudioContext({ audio, transportBarEl, scheduler, notify });

  startFrameLoop({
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
  });

  // Also kicks off the neural model when a pad wants it (see `warmKokoro`).
  prerenderBoard();

  if (source === 'share' && ownBoard.safe) {
    notify(
      ownBoard.name === null
        ? 'SHARED BOARD LOADED — SAVE IT TO KEEP IT'
        : `SHARED BOARD LOADED — YOUR OWN IS KEPT AS "${ownBoard.name}"`,
      'info',
    );
  }
  if (shareFailed) notify('SHARE LINK UNREADABLE — LOADED YOUR OWN BOARD INSTEAD');
  reflectContextState();
  // The grid is up and playable either way; it just has nothing to play through
  // until the context wakes, which the gesture listeners above will do.
  if (audio.ctx.state !== 'running')
    notify('AUDIO ASLEEP — TAP THE GRID OR PRESS A KEY TO WAKE IT');
}
