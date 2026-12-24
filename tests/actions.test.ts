/**
 * The action layer, exercised against a real Store and a real Transport with
 * mocked engine deps. These are the seams most likely to break:
 * the loop launch contract, STOP's capture-before-clear, panic's three calls,
 * the tempo funnel, and preset aliasing.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createBoardActions, type BoardActions } from '../src/app/actions';
import { paintFlag } from '../src/app/frame';
import {
  Store,
  defaultBoardState,
  defaultState,
  BANK_SIZE,
  type Pad,
  type PadId,
} from '../src/state';
import { loadAutosave, saveAutosave, startAutosave } from '../src/board/storage';
import { Transport } from '../src/transport/Transport';
import { TapTempo } from '../src/transport/tap';
import type { LoopStatus } from '../src/transport/loops';
import { presetById, VOICE_PRESETS } from '../src/ui/voicePresets';
import { planBoard, planPopulate } from '../src/board/populate';
import { makeRng } from '../src/util/rng';
import { RenderCache } from '../src/playback/RenderCache';
import { RenderQueue } from '../src/playback/RenderQueue';

/** The seed every populate press in this file plans from. */
const POPULATE_SEED = 987654;

function harness() {
  const clock = { currentTime: 0 };
  const store = new Store(defaultState());
  const transport = new Transport(clock);
  const tapTempo = new TapTempo();

  const audio = { ctx: clock, setMasterGain: vi.fn() };
  const voices = {
    stopPad: vi.fn(),
    panic: vi.fn(),
    setPadGain: vi.fn(),
    activeCount: vi.fn(() => 0),
    voiceCountOf: vi.fn((_id: PadId) => 0),
  };
  const loops = {
    toggle: vi.fn((_id: PadId): LoopStatus => 'started'),
    stop: vi.fn(),
    stopAllSync: vi.fn(),
    panic: vi.fn(),
    isActive: vi.fn((_id: PadId) => false),
    activeCount: vi.fn(() => 0),
  };
  const words = {
    stop: vi.fn(),
    stopAllSync: vi.fn(),
    panic: vi.fn(),
    isActive: vi.fn((_id: PadId) => false),
    activeCount: vi.fn(() => 0),
  };
  const renders = { request: vi.fn(), prerender: vi.fn(), reset: vi.fn(), defer: vi.fn() };
  const fire = vi.fn();
  const prerenderBoard = vi.fn();
  const engineReadyFor = vi.fn((_pad: Pad) => true);
  const notify = vi.fn();
  /** Fixed seed: a populate press plans the same bank every run. */
  const newRng = vi.fn(() => makeRng(POPULATE_SEED));

  const actions: BoardActions = createBoardActions({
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
  });

  return {
    clock,
    store,
    transport,
    tapTempo,
    audio,
    voices,
    loops,
    words,
    renders,
    fire,
    prerenderBoard,
    engineReadyFor,
    notify,
    newRng,
    actions,
  };
}

type Harness = ReturnType<typeof harness>;

let h: Harness;
beforeEach(() => {
  h = harness();
  h.clock.currentTime = 5;
});

describe('padPressed — the loop launch contract', () => {
  it('fires a one-shot immediately and never consults the loop manager', () => {
    h.store.set((s) => {
      s.board.pads[0].text = 'hello';
    });
    h.actions.padPressed('p0');
    expect(h.fire).toHaveBeenCalledWith({ padId: 'p0', time: 5 });
    expect(h.loops.toggle).not.toHaveBeenCalled();
  });

  it('fires the launch hit itself when the loop STARTED', () => {
    h.store.set((s) => {
      s.board.pads[0].text = 'hi';
      s.board.pads[0].loop.enabled = true;
    });
    h.loops.toggle.mockReturnValue('started');
    h.actions.padPressed('p0');
    expect(h.loops.toggle).toHaveBeenCalledWith('p0');
    expect(h.fire).toHaveBeenCalledTimes(1);
    expect(h.fire).toHaveBeenCalledWith({ padId: 'p0', time: 5 });
    expect(h.voices.stopPad).not.toHaveBeenCalled();
  });

  it('fires nothing when the loop is QUEUED — collect delivers that boundary', () => {
    h.store.set((s) => {
      s.board.pads[0].text = 'hi';
      s.board.pads[0].loop.enabled = true;
    });
    h.loops.toggle.mockReturnValue('queued');
    h.actions.padPressed('p0');
    expect(h.fire).not.toHaveBeenCalled();
    expect(h.voices.stopPad).not.toHaveBeenCalled();
  });

  it('chokes the pad and fires nothing when the loop STOPPED', () => {
    h.store.set((s) => {
      s.board.pads[0].text = 'hi';
      s.board.pads[0].loop.enabled = true;
    });
    h.loops.toggle.mockReturnValue('stopped');
    h.actions.padPressed('p0');
    expect(h.fire).not.toHaveBeenCalled();
    expect(h.voices.stopPad).toHaveBeenCalledWith('p0');
  });

  it('selects the pad it plays, and ignores ids with no pad behind them', () => {
    h.store.set((s) => {
      s.board.pads[3].text = 'hi';
    });
    h.actions.padPressed('p3');
    expect(h.store.state.session.selectedPadId).toBe('p3');
    h.actions.padPressed('p900' as PadId);
    expect(h.store.state.session.selectedPadId).toBe('p3');
    expect(h.fire).toHaveBeenCalledTimes(1);
  });

  it('nudges an unrendered pad into the queue, but not a blank one', () => {
    h.store.set((s) => {
      s.board.pads[0].text = 'hi';
    });
    h.actions.padPressed('p0');
    expect(h.renders.prerender).toHaveBeenCalledWith([h.store.state.board.pads[0]]);

    h.renders.prerender.mockClear();
    h.actions.padPressed('p1'); // still empty
    expect(h.renders.prerender).not.toHaveBeenCalled();

    // Already rendering: a mashed pad must not queue a job per press, each one
    // superseding the render in flight.
    h.store.set((s) => {
      s.session.padRuntime['p0'] = { rendering: true, stale: true, queued: false };
    });
    h.actions.padPressed('p0');
    expect(h.renders.prerender).not.toHaveBeenCalled();
  });
});

describe('padPressed — a sounding one-shot stops on the next press', () => {
  /**
   * Say which pads have voices booked on them. This is the same book the grid
   * paints `pad--playing` from (`VoiceManager.notify` fires off exactly this
   * count), so what the player sees and what the button does cannot disagree.
   */
  const sounding = (...ids: PadId[]): void => {
    h.voices.voiceCountOf.mockImplementation((id: PadId) => (ids.includes(id) ? 1 : 0));
  };

  it('stops the pad rather than retriggering it, and plays again on the press after', () => {
    h.store.set((s) => {
      s.board.pads[0].text = 'hello';
    });

    h.actions.padPressed('p0');
    expect(h.fire).toHaveBeenCalledTimes(1);
    expect(h.voices.stopPad).not.toHaveBeenCalled();

    sounding('p0');
    h.actions.padPressed('p0');
    expect(h.voices.stopPad).toHaveBeenCalledWith('p0');
    expect(h.fire).toHaveBeenCalledTimes(1); // no second hit

    sounding(); // the voice has gone quiet
    h.actions.padPressed('p0');
    expect(h.fire).toHaveBeenCalledTimes(2);
    expect(h.voices.stopPad).toHaveBeenCalledTimes(1);
  });

  it('never eats a press meant for a pad that is silent', () => {
    h.store.set((s) => {
      s.board.pads[0].text = 'hi';
    });
    sounding('p1'); // a DIFFERENT pad is talking
    h.actions.padPressed('p0');
    expect(h.fire).toHaveBeenCalledWith({ padId: 'p0', time: 5 });
    expect(h.voices.stopPad).not.toHaveBeenCalled();
  });

  it('leaves a loop-enabled pad on its latch semantics', () => {
    h.store.set((s) => {
      s.board.pads[0].text = 'hi';
      s.board.pads[0].loop.enabled = true;
    });
    sounding('p0');

    h.loops.toggle.mockReturnValue('started');
    h.actions.padPressed('p0');
    expect(h.loops.toggle).toHaveBeenCalledWith('p0');
    expect(h.fire).toHaveBeenCalledWith({ padId: 'p0', time: 5 });
    expect(h.voices.stopPad).not.toHaveBeenCalled();

    // ...and a queued launch on a pad that is still sounding stays silent, the
    // way the launch contract says: collect delivers that boundary.
    h.fire.mockClear();
    h.loops.toggle.mockReturnValue('queued');
    h.actions.padPressed('p0');
    expect(h.fire).not.toHaveBeenCalled();
    expect(h.voices.stopPad).not.toHaveBeenCalled();
  });

  it('is the manual press path only — nothing else consults the voice book', () => {
    // Sequencer steps and loop repeats reach audio through the injected `fire`,
    // which is not the action layer's to reinterpret: a pattern playing a pad
    // that is already speaking must keep speaking it. TRIGGER TEST is an
    // audition button and stays one.
    h.store.set((s) => {
      s.board.pads[0].text = 'hi';
    });
    sounding('p0');
    h.actions.triggerTest('p0');
    expect(h.fire).toHaveBeenCalledWith({ padId: 'p0', time: 5 });
    h.actions.toggleLoop('p0');
    expect(h.voices.voiceCountOf).not.toHaveBeenCalled();
  });
});

describe('word rhythm — the action layer half', () => {
  const speaking = (...ids: PadId[]): void => {
    h.words.isActive.mockImplementation((id: PadId) => ids.includes(id));
    h.words.activeCount.mockImplementation(() => ids.length);
  };

  it('cancels the rest of a sentence on the press that lands mid-silence', () => {
    // The gap BETWEEN two words is the case that matters: no voice is booked,
    // so a check that only asked the voice book would find nothing sounding
    // and start a second sentence over the top of the first.
    h.store.set((s) => {
      s.board.pads[0].text = 'ALL DOORS SEALED';
      s.board.pads[0].rhythm = { mode: 'word', intervalBeats: 1, pattern: 'straight' };
    });
    speaking('p0');
    h.actions.padPressed('p0');
    expect(h.words.stop).toHaveBeenCalledWith('p0');
    expect(h.voices.stopPad).toHaveBeenCalledWith('p0');
    expect(h.fire).not.toHaveBeenCalled();

    // ...and the press after that starts a fresh one, through the same funnel
    // every other route to this pad uses.
    speaking();
    h.actions.padPressed('p0');
    expect(h.fire).toHaveBeenCalledWith({ padId: 'p0', time: 5 });
  });

  it('unlatching a loop-enabled word pad cancels the rest of its sentence', () => {
    h.store.set((s) => {
      s.board.pads[0].text = 'ALL DOORS SEALED';
      s.board.pads[0].loop.enabled = true;
      s.board.pads[0].rhythm = { mode: 'word', intervalBeats: 1, pattern: 'tresillo' };
    });
    speaking('p0');
    h.loops.toggle.mockReturnValue('stopped');
    h.actions.padPressed('p0');
    // The launch contract still decides — a latched pad goes through the loop
    // manager. But choking the VOICE is only half a stop: the word cursor is
    // what schedules the rest of the line, so it has to be retired too or the
    // sentence keeps arriving on the grid after the press that stopped it.
    expect(h.loops.toggle).toHaveBeenCalledWith('p0');
    expect(h.voices.stopPad).toHaveBeenCalledWith('p0');
    expect(h.words.stop).toHaveBeenCalledWith('p0');
    expect(h.fire).not.toHaveBeenCalled();
  });

  it('disarming the LOOP switch retires the sentence with it', () => {
    h.store.set((s) => {
      s.board.pads[0].text = 'ALL DOORS SEALED';
      s.board.pads[0].loop.enabled = true;
      s.board.pads[0].rhythm = { mode: 'word', intervalBeats: 1, pattern: 'straight' };
    });
    h.loops.isActive.mockReturnValue(true);
    h.actions.toggleLoop('p0');
    expect(h.store.state.board.pads[0].loop.enabled).toBe(false);
    expect(h.loops.stop).toHaveBeenCalledWith('p0');
    expect(h.words.stop).toHaveBeenCalledWith('p0');
    expect(h.voices.stopPad).toHaveBeenCalledWith('p0');
  });

  it('STOP takes every running sentence, captured before the map is cleared', () => {
    h.store.set((s) => {
      s.session.playing = true;
      s.board.pads[2].rhythm = { mode: 'word', intervalBeats: 1, pattern: 'straight' };
      s.board.pads[5].rhythm = { mode: 'word', intervalBeats: 1, pattern: 'straight' };
    });
    // The real manager empties its map inside stopAllSync, so anything read
    // afterwards reports nothing running.
    let cleared = false;
    h.words.isActive.mockImplementation((id) => !cleared && (id === 'p2' || id === 'p5'));
    h.words.stopAllSync.mockImplementation(() => {
      cleared = true;
    });

    h.actions.playStop();
    expect(h.words.stopAllSync).toHaveBeenCalled();
    expect(h.voices.stopPad).toHaveBeenCalledWith('p2');
    expect(h.voices.stopPad).toHaveBeenCalledWith('p5');
    expect(h.store.state.session.playing).toBe(false);
  });

  it('panic, board load, clear and duplicate all retire the cursor', () => {
    h.actions.stopAll();
    expect(h.words.panic).toHaveBeenCalled();

    h.store.set((s) => {
      s.board.pads[0].text = 'hi';
    });
    h.actions.clearPad('p0');
    expect(h.words.stop).toHaveBeenCalledWith('p0');

    h.store.set((s) => {
      s.board.pads[1].text = 'hi';
    });
    h.actions.duplicatePad('p1', 'p3');
    expect(h.words.stop).toHaveBeenCalledWith('p3');
  });

  it('copies the rhythm block on a duplicate instead of sharing it', () => {
    // Aliasing it would make the two pads share one groove: changing the
    // interval on either would silently change it on the other.
    h.store.set((s) => {
      s.board.pads[1].text = 'ALL DOORS SEALED';
      s.board.pads[1].rhythm = { mode: 'word', intervalBeats: 2, pattern: 'clave' };
    });
    h.actions.duplicatePad('p1', 'p3');
    const from = h.store.state.board.pads[1];
    const to = h.store.state.board.pads[3];
    expect(to.rhythm).toEqual(from.rhythm);
    expect(to.rhythm).not.toBe(from.rhythm);
    h.actions.editPad('p3', { rhythm: { mode: 'word', intervalBeats: 0.5, pattern: 'gallop' } });
    expect(h.store.state.board.pads[1].rhythm).toEqual({
      mode: 'word',
      intervalBeats: 2,
      pattern: 'clave',
    });
  });

  it('re-renders the pad when the mode or the groove changes', () => {
    // `rhythm` is an audible field: turning the mode on is what asks for the
    // per-word renders, and turning it off is what releases them.
    h.store.set((s) => {
      s.board.pads[0].text = 'ALL DOORS SEALED';
    });
    h.renders.request.mockClear();
    h.actions.editPad('p0', { rhythm: { mode: 'word', intervalBeats: 1, pattern: 'straight' } });
    expect(h.renders.request).toHaveBeenCalledWith(h.store.state.board.pads[0]);
  });

  it('counts a running sentence as "not idle" for the tap-tempo anchor', () => {
    // Yanking the grid under a sentence is exactly the running performance the
    // phase anchor refuses to move under.
    speaking('p0');
    const anchored = h.transport.beatAt(5);
    h.actions.tap();
    expect(h.transport.beatAt(5)).toBe(anchored);
  });
});

describe('toggleLoop', () => {
  it('arms the pad and launches it', () => {
    h.store.set((s) => {
      s.board.pads[0].text = 'hi';
    });
    h.loops.toggle.mockReturnValue('started');
    h.actions.toggleLoop('p0');
    expect(h.store.state.board.pads[0].loop.enabled).toBe(true);
    expect(h.fire).toHaveBeenCalledWith({ padId: 'p0', time: 5 });
  });

  it('disarms the pad and chokes whatever it was playing', () => {
    h.store.set((s) => {
      s.board.pads[0].loop.enabled = true;
    });
    h.loops.isActive.mockReturnValue(true);
    h.actions.toggleLoop('p0');
    expect(h.store.state.board.pads[0].loop.enabled).toBe(false);
    expect(h.loops.stop).toHaveBeenCalledWith('p0');
    expect(h.voices.stopPad).toHaveBeenCalledWith('p0');
    expect(h.fire).not.toHaveBeenCalled();
  });

  // There is no Shift+click RESTART gesture, so this path should not be
  // reachable: a loop running on an unarmed pad. It is kept safe rather than
  // left latent: discarding the 'stopped' would leave the old voice
  // sounding underneath the new launch.
  it('chokes the old voice if it has to retire a loop running on an unarmed pad', () => {
    h.store.set((s) => {
      s.board.pads[0].text = 'hi';
    });
    h.loops.isActive.mockReturnValue(true);
    h.loops.toggle.mockReturnValueOnce('stopped').mockReturnValueOnce('started');
    h.actions.toggleLoop('p0');
    expect(h.loops.toggle).toHaveBeenCalledTimes(2);
    expect(h.voices.stopPad).toHaveBeenCalledWith('p0');
    expect(h.fire).toHaveBeenCalledTimes(1);
  });
});

describe('playStop — STOP captures before the map is cleared', () => {
  beforeEach(() => {
    h.store.set((s) => {
      s.board.pads[0].loop = { ...s.board.pads[0].loop, enabled: true, mode: 'beats' };
      s.board.pads[1].loop = { ...s.board.pads[1].loop, enabled: true, mode: 'seconds' };
      s.board.pads[2].loop = { ...s.board.pads[2].loop, enabled: true, mode: 'beats' };
    });
    // The real LoopManager empties its map inside stopAllSync, so anything read
    // afterwards reports nothing running.
    let cleared = false;
    h.loops.isActive.mockImplementation((id) => !cleared && (id === 'p0' || id === 'p1'));
    h.loops.stopAllSync.mockImplementation(() => {
      cleared = true;
    });
  });

  it('starts the sequencer without touching the loops', () => {
    h.actions.playStop();
    expect(h.store.state.session.playing).toBe(true);
    expect(h.loops.stopAllSync).not.toHaveBeenCalled();
  });

  it('chokes the beat-locked pads that were running, and only those', () => {
    h.store.set((s) => {
      s.session.playing = true;
    });
    h.actions.playStop();

    expect(h.store.state.session.playing).toBe(false);
    expect(h.loops.stopAllSync).toHaveBeenCalledTimes(1);
    // p0: beat-locked and running. p1: running but FREE — stopping the grid has
    // nothing to say about it. p2: beat-locked but not running.
    expect(h.voices.stopPad).toHaveBeenCalledWith('p0');
    expect(h.voices.stopPad).toHaveBeenCalledTimes(1);
  });

  it('leaves the scheduler alone — free loops keep running by design', () => {
    h.store.set((s) => {
      s.session.playing = true;
    });
    h.actions.playStop();
    expect(h.loops.panic).not.toHaveBeenCalled();
  });
});

describe('stopAll — panic reaches every layer', () => {
  it('stops booked voices and loop cursors', () => {
    h.store.set((s) => {
      s.session.playing = true;
    });
    h.actions.stopAll();
    expect(h.voices.panic).toHaveBeenCalledTimes(1);
    expect(h.loops.panic).toHaveBeenCalledTimes(1);
    expect(h.store.state.session.playing).toBe(false);
  });
});

describe('the tempo funnel', () => {
  it('clamps through the transport and writes the clamped value back', () => {
    h.actions.setTempo(1000);
    expect(h.transport.bpm).toBe(300);
    expect(h.store.state.board.tempo).toBe(300);

    h.actions.setTempo(1);
    expect(h.transport.bpm).toBe(30);
    expect(h.store.state.board.tempo).toBe(30);
  });

  it('refuses a non-finite tempo rather than poisoning the clock', () => {
    h.actions.setTempo(140);
    h.actions.setTempo(Number.NaN);
    h.actions.setTempo(Number.POSITIVE_INFINITY);
    expect(h.transport.bpm).toBe(140);
    expect(h.store.state.board.tempo).toBe(140);
    // The grid still advances: a NaN anchor would make every beat NaN.
    expect(h.transport.beatAt(6) - h.transport.beatAt(5)).toBeCloseTo(140 / 60, 6);
  });

  it('keeps board.tempo and transport.bpm identical across every entry point', () => {
    for (const bpm of [90, 180, 45.5, 299.9, 12]) {
      h.actions.setTempo(bpm);
      expect(h.store.state.board.tempo).toBe(h.transport.bpm);
    }
  });

  it('taps re-anchor the phase only while the board is silent', () => {
    const nudge = vi.spyOn(h.transport, 'nudgePhaseTo');
    h.actions.tap();
    expect(nudge).toHaveBeenCalledWith(5);

    nudge.mockClear();
    h.voices.activeCount.mockReturnValue(2);
    h.actions.tap();
    expect(nudge).not.toHaveBeenCalled();

    h.voices.activeCount.mockReturnValue(0);
    h.loops.activeCount.mockReturnValue(1);
    h.actions.tap();
    expect(nudge).not.toHaveBeenCalled();

    h.loops.activeCount.mockReturnValue(0);
    h.store.set((s) => {
      s.session.playing = true;
    });
    h.actions.tap();
    expect(nudge).not.toHaveBeenCalled();
  });

  it('drops the tap window on every programmatic tempo change', () => {
    // Two taps establish an interval...
    h.actions.tap();
    h.actions.tap();
    const chained = h.tapTempo.tap(performance.now());
    expect(chained.count).toBeGreaterThan(1);

    // ...and typing a BPM (or ±1, ×2, ½, or a board load) ends that phrase.
    // Without this a tap after typing is measured against a keystroke.
    h.actions.setTempo(128);
    expect(h.tapTempo.tap(performance.now()).count).toBe(1);
  });

  it('but tapping does not clear the window it is reading from', () => {
    h.actions.tap();
    h.actions.tap();
    h.actions.tap();
    // If `tap` funnelled through `setTempo`, every tap would be the first tap
    // forever and no tempo could ever be established.
    expect(h.tapTempo.tap(performance.now()).count).toBeGreaterThan(1);
  });

  it('RE-SYNC re-anchors unconditionally', () => {
    const nudge = vi.spyOn(h.transport, 'nudgePhaseTo');
    h.store.set((s) => {
      s.session.playing = true;
    });
    h.voices.activeCount.mockReturnValue(3);
    h.actions.resync();
    expect(nudge).toHaveBeenCalledWith(5);
  });

  it('FREE TEMPO drops tap rounding', () => {
    expect(h.tapTempo.round).toBe(true);
    h.actions.setFreeTempo(true);
    expect(h.store.state.session.freeTempo).toBe(true);
    expect(h.tapTempo.round).toBe(false);
    h.actions.setFreeTempo(false);
    expect(h.tapTempo.round).toBe(true);
  });
});

describe('applyVoicePreset — presets are shared singletons', () => {
  it('clones every nested block onto the pad', () => {
    const preset = presetById('the-swarm')!;
    h.actions.applyVoicePreset('p0', 'the-swarm');

    const pad = h.store.state.board.pads[0];
    expect(pad.engineId).toBe(preset.engineId);
    expect(pad.params).toEqual(preset.params);
    expect(pad.glitch).toEqual(preset.glitch);
    expect(pad.granular).toEqual(preset.granular);

    // None of it may be the preset's own objects.
    expect(pad.params).not.toBe(preset.params);
    expect(pad.glitch).not.toBe(preset.glitch);
    expect(pad.granular).not.toBe(preset.granular);

    // The proof that matters: editing the pad must not rewrite the vocabulary
    // for every other pad stamped from it.
    h.store.set((s) => {
      s.board.pads[0].params.pitch = 999;
      s.board.pads[0].glitch!.intensity = 0.01;
      s.board.pads[0].granular!.density = 1;
    });
    expect(presetById('the-swarm')!.params.pitch).toBe(64);
    expect(presetById('the-swarm')!.glitch!.intensity).toBe(0.2);
    expect(presetById('the-swarm')!.granular!.density).toBe(85);
  });

  it('a clean preset clears the glitch it is stamped over', () => {
    h.actions.applyVoicePreset('p0', 'phoneme-soup');
    expect(h.store.state.board.pads[0].glitch?.intensity).toBe(1);
    h.actions.applyVoicePreset('p0', 'clean-standard');
    expect(h.store.state.board.pads[0].glitch).toBeUndefined();
    expect(h.store.state.board.pads[0].granular).toBeUndefined();
  });

  it('re-renders the pad, and ignores an unknown preset id', () => {
    h.actions.applyVoicePreset('p0', 'the-swarm');
    expect(h.renders.request).toHaveBeenCalledTimes(1);
    h.renders.request.mockClear();
    h.actions.applyVoicePreset('p0', 'no-such-preset');
    expect(h.renders.request).not.toHaveBeenCalled();
  });
});

describe('editPad decides what needs a re-render', () => {
  it('re-renders for anything audible', () => {
    for (const patch of [
      { text: 'x' },
      { engineId: 'sam' as const },
      { params: { pitch: 1, speed: 1, mouth: 1, throat: 1 } },
    ]) {
      h.renders.request.mockClear();
      h.actions.editPad('p0', patch);
      expect(h.renders.request).toHaveBeenCalledTimes(1);
    }
  });

  it('does not re-render for gain, label or loop settings', () => {
    h.actions.editPad('p0', { gain: 0.4 });
    h.actions.editPad('p0', { label: 'ALARM' });
    h.actions.editPad('p0', { loop: { ...h.store.state.board.pads[0].loop, quantize: 'bar' } });
    expect(h.renders.request).not.toHaveBeenCalled();
    expect(h.store.state.board.pads[0].gain).toBe(0.4);
    expect(h.store.state.board.pads[0].label).toBe('ALARM');
  });

  it('never lets a patch rewrite a pad s identity', () => {
    h.actions.editPad('p0', { id: 'p9', text: 'x' } as never);
    expect(h.store.state.board.pads[0].id).toBe('p0');
  });
});

describe('pad housekeeping', () => {
  it('clearPad silences the pad and resets it', () => {
    h.store.set((s) => {
      s.board.pads[0].text = 'hi';
      s.board.pads[0].label = 'X';
      s.board.pads[0].loop.enabled = true;
    });
    h.actions.clearPad('p0');
    expect(h.loops.stop).toHaveBeenCalledWith('p0');
    expect(h.voices.stopPad).toHaveBeenCalledWith('p0');
    expect(h.store.state.board.pads[0].text).toBe('');
    expect(h.store.state.board.pads[0].label).toBeUndefined();
    expect(h.store.state.board.pads[0].loop.enabled).toBe(false);
    expect(h.renders.request).toHaveBeenCalledTimes(1);
  });

  it('duplicatePad deep-copies rather than aliasing the source', () => {
    h.actions.applyVoicePreset('p0', 'the-swarm');
    h.store.set((s) => {
      s.board.pads[0].text = 'hi';
    });
    h.actions.duplicatePad('p0', 'p5');

    const [from, to] = [h.store.state.board.pads[0], h.store.state.board.pads[5]];
    expect(to.id).toBe('p5');
    expect(to.text).toBe('hi');
    expect(to.params).toEqual(from.params);
    expect(to.params).not.toBe(from.params);
    expect(to.loop).not.toBe(from.loop);
    expect(to.granular).not.toBe(from.granular);

    h.store.set((s) => {
      s.board.pads[5].params.pitch = 7;
    });
    expect(h.store.state.board.pads[0].params.pitch).not.toBe(7);
  });

  it('duplicatePad retires a loop still running on the pad it overwrites', () => {
    h.store.set((s) => {
      s.board.pads[0].text = 'source';
      s.board.pads[5].text = 'target';
      s.board.pads[5].loop.enabled = true;
    });
    h.loops.isActive.mockReturnValue(true);
    h.actions.duplicatePad('p0', 'p5');
    // p5's loop is replaced wholesale — with p0's, which may not loop at all.
    // A cursor left running belongs to a loop the board no longer has: the pad
    // keeps its armed border and announces "Loop armed." with nothing behind it.
    expect(h.loops.stop).toHaveBeenCalledWith('p5');
    expect(h.voices.stopPad).toHaveBeenCalledWith('p5');
    // The source is untouched: copying from a running pad must not stop it.
    expect(h.loops.stop).not.toHaveBeenCalledWith('p0');
    expect(h.voices.stopPad).not.toHaveBeenCalledWith('p0');
  });

  it('duplicatePad refuses to copy a pad onto itself', () => {
    h.store.set((s) => {
      s.board.pads[0].text = 'source';
      s.board.pads[0].loop.enabled = true;
    });
    h.loops.isActive.mockReturnValue(true);
    h.actions.duplicatePad('p0', 'p0');
    expect(h.renders.request).not.toHaveBeenCalled();
    // The early return earns its keep now that duplicating stops the target's
    // loop: a self-copy that got past it would choke the very pad it copied,
    // killing a running loop to write it back over itself unchanged.
    expect(h.loops.stop).not.toHaveBeenCalled();
    expect(h.voices.stopPad).not.toHaveBeenCalled();
  });
});

describe('banks, gain and effects', () => {
  it('setBank clamps, skips no-ops, and warms the new bank', () => {
    h.actions.setBank(2);
    expect(h.store.state.session.activeBank).toBe(2);
    expect(h.prerenderBoard).toHaveBeenCalledTimes(1);

    h.actions.setBank(2);
    expect(h.prerenderBoard).toHaveBeenCalledTimes(1);

    h.actions.setBank(99);
    expect(h.store.state.session.activeBank).toBe(3);
    h.actions.setBank(-4);
    expect(h.store.state.session.activeBank).toBe(0);
    h.actions.setBank(Number.NaN);
    expect(h.store.state.session.activeBank).toBe(0);
  });

  it('setMasterGain clamps into the board', () => {
    h.actions.setMasterGain(2);
    expect(h.store.state.board.masterGain).toBe(1);
    h.actions.setMasterGain(-1);
    expect(h.store.state.board.masterGain).toBe(0);
    h.actions.setMasterGain(Number.NaN);
    expect(h.store.state.board.masterGain).toBe(0);
  });

  it('setEffect merges rather than replacing', () => {
    h.actions.setEffect('delay', { enabled: true });
    expect(h.store.state.board.effects.delay.enabled).toBe(true);
    expect(h.store.state.board.effects.delay.params.time).toBe(0.28);
    h.actions.setEffect('delay', { params: { time: 0.5, feedback: 0.1 } });
    expect(h.store.state.board.effects.delay.enabled).toBe(true);
    expect(h.store.state.board.effects.delay.params.time).toBe(0.5);
  });

  it('the reduce toggles write the session, which is what components read', () => {
    h.actions.setReduceMotion(true);
    h.actions.setReduceFlashing(true);
    expect(h.store.state.session.reduceMotion).toBe(true);
    expect(h.store.state.session.reduceFlashing).toBe(true);
    h.actions.setReduceMotion(false);
    expect(h.store.state.session.reduceMotion).toBe(false);
  });
});

describe('shareUrl', () => {
  const original = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
  const setClipboard = (writeText: unknown): void => {
    Object.defineProperty(navigator, 'clipboard', {
      value: writeText === null ? undefined : { writeText },
      configurable: true,
    });
  };
  // Restored, so a stubbed clipboard cannot leak into any other suite.
  afterEach(() => {
    if (original) Object.defineProperty(navigator, 'clipboard', original);
    else delete (navigator as { clipboard?: unknown }).clipboard;
  });

  it('hands back the link without touching the address bar', async () => {
    setClipboard(vi.fn(() => Promise.resolve()));
    history.replaceState(null, '', location.pathname);
    h.store.set((s) => {
      s.board.pads[0].text = 'ALL CLEAR';
    });
    const url = await h.actions.shareUrl();
    expect(url).toContain('#rb1:');
    expect(url.startsWith(location.origin)).toBe(true);
    // Parking the hash here made every later reload re-import the snapshot and
    // discard whatever the user had done since. The address bar keeps meaning
    // "the board I am working on".
    expect(location.hash).toBe('');
  });

  it('resolves every in-flight press to the newest link, so field and clipboard agree', async () => {
    const written: string[] = [];
    setClipboard(
      vi.fn((t: string) => {
        written.push(t);
        return Promise.resolve();
      }),
    );

    h.store.set((s) => {
      s.board.name = 'FIRST';
    });
    const first = h.actions.shareUrl();
    h.store.set((s) => {
      s.board.name = 'SECOND';
    });
    const second = h.actions.shareUrl();
    const [a, b] = await Promise.all([first, second]);

    // The transport bar paints whichever call resolves LAST into its field,
    // and the clipboard belongs to the newest press. If those could differ the
    // user copies one board and reads the link of another — so a superseded
    // call hands back the winner's URL rather than its own.
    expect(a).toBe(b);
    expect(written).toEqual([b]);

    // And it really is the newer board, not the stale one held onto.
    const { fromHash } = await import('../src/board/codec');
    expect((await fromHash(b.slice(b.indexOf('#'))))?.name).toBe('SECOND');
  });

  it('resolves even when the clipboard never settles', async () => {
    // Chrome does exactly this in a hidden document: the promise stays pending
    // forever. Awaiting it would hang the caller and leave the share field —
    // the only place the link can be copied from by hand — empty.
    setClipboard(vi.fn(() => new Promise(() => {})));
    const url = await Promise.race([
      h.actions.shareUrl(),
      new Promise<string>((_, reject) =>
        setTimeout(() => reject(new Error('shareUrl hung')), 1000),
      ),
    ]);
    expect(url).toContain('#rb1:');
  });

  it('survives a clipboard that rejects or is missing entirely', async () => {
    setClipboard(vi.fn(() => Promise.reject(new Error('NotAllowedError'))));
    await expect(h.actions.shareUrl()).resolves.toContain('#rb1:');
    setClipboard(
      vi.fn(() => {
        throw new Error('no clipboard');
      }),
    );
    await expect(h.actions.shareUrl()).resolves.toContain('#rb1:');
    setClipboard(null);
    await expect(h.actions.shareUrl()).resolves.toContain('#rb1:');
  });

  it('says so when the board cannot be compressed at all', async () => {
    // Older Safari has no CompressionStream; the transport bar blanks its field
    // either way, and a field that just goes empty reads as "nothing happened".
    const ctor = (globalThis as Record<string, unknown>).CompressionStream;
    delete (globalThis as Record<string, unknown>).CompressionStream;
    try {
      await expect(h.actions.shareUrl()).rejects.toThrow();
      expect(h.notify).toHaveBeenCalledWith(expect.stringContaining('SHARE LINK UNAVAILABLE'));
    } finally {
      (globalThis as Record<string, unknown>).CompressionStream = ctor;
    }
  });
});

describe('loading a board replaces everything it should', () => {
  beforeEach(() => {
    localStorage.clear();
    h.store.set((s) => {
      s.board.name = 'SAVED';
      s.board.tempo = 90;
      s.board.pads[0].text = 'stored line';
    });
    h.actions.saveBoard('SAVED');
    // Drift the live board away from the saved one in every way that matters.
    h.store.set((s) => {
      s.board.name = 'LIVE';
      s.board.pads[0].text = 'live line';
      s.session.playing = true;
    });
    h.actions.setTempo(200);
    vi.clearAllMocks();
  });

  it('drops retained audio so the new board cannot speak the old board s lines', () => {
    h.actions.loadBoard('SAVED');
    expect(h.renders.reset).toHaveBeenCalledTimes(1);
    expect(h.loops.panic).toHaveBeenCalledTimes(1);
    expect(h.voices.panic).toHaveBeenCalledTimes(1);
  });

  it('re-funnels the tempo, re-applies gains, and warms the cache', () => {
    h.actions.loadBoard('SAVED');
    expect(h.store.state.board.tempo).toBe(90);
    expect(h.transport.bpm).toBe(90);
    expect(h.store.state.board.pads[0].text).toBe('stored line');
    expect(h.store.state.session.playing).toBe(false);
    expect(h.audio.setMasterGain).toHaveBeenCalledWith(0.9);
    expect(h.voices.setPadGain).toHaveBeenCalledWith('p0', 1);
    expect(h.prerenderBoard).toHaveBeenCalledTimes(1);
  });

  it('refuses to load a name that is not there, leaving the board alone', () => {
    h.actions.loadBoard('NO SUCH BOARD');
    expect(h.store.state.board.pads[0].text).toBe('live line');
    expect(h.renders.reset).not.toHaveBeenCalled();
    expect(h.notify).toHaveBeenCalledWith(expect.stringContaining('NO BOARD STORED'));
  });
});

describe('newBoard — a blank board over the current one', () => {
  beforeEach(() => {
    localStorage.clear();
    h.store.set((s) => {
      s.board.name = 'LIVE';
      s.board.masterGain = 0.4;
      s.board.pads[0].text = 'live line';
      s.board.pads[0].gain = 0.5;
      s.session.playing = true;
      s.session.activeBank = 2;
    });
    h.actions.setTempo(200);
    vi.clearAllMocks();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('swaps in the default board through store.replace', () => {
    const replace = vi.spyOn(h.store, 'replace');
    const before = h.store.state.board;
    h.actions.newBoard();
    expect(replace).toHaveBeenCalledTimes(1);
    // The board is a new object, which is what the UI rebuilds on, and nothing
    // was written onto the old one on the way.
    expect(h.store.state.board).not.toBe(before);
    expect(before.pads[0].text).toBe('live line');
    expect(h.store.state.board).toEqual(defaultBoardState());
  });

  it('silences the old board, drops its audio and re-renders the new one', () => {
    h.actions.newBoard();
    expect(h.loops.panic).toHaveBeenCalledTimes(1);
    expect(h.words.panic).toHaveBeenCalledTimes(1);
    expect(h.voices.panic).toHaveBeenCalledTimes(1);
    expect(h.renders.reset).toHaveBeenCalledTimes(1);
    expect(h.prerenderBoard).toHaveBeenCalledTimes(1);
    expect(h.store.state.session.playing).toBe(false);
    expect(h.store.state.session.padRuntime).toEqual({});
  });

  it('re-funnels tempo and gains from the defaults', () => {
    h.actions.newBoard();
    expect(h.transport.bpm).toBe(120);
    expect(h.store.state.board.tempo).toBe(120);
    expect(h.audio.setMasterGain).toHaveBeenCalledWith(0.9);
    expect(h.voices.setPadGain).toHaveBeenCalledWith('p0', 1);
  });

  it('keeps the session where the user left it', () => {
    h.actions.newBoard();
    expect(h.store.state.session.activeBank).toBe(2);
  });

  it('announces it', () => {
    h.actions.newBoard();
    expect(h.notify).toHaveBeenCalledTimes(1);
    expect(h.notify).toHaveBeenCalledWith(expect.stringContaining('BLANK BOARD'));
  });

  it('leaves the named boards alone', () => {
    h.actions.saveBoard('KEEP');
    h.actions.newBoard();
    expect(h.actions.listBoards()).toEqual(['KEEP']);
  });

  it('lands the blank board in the autosave slot, so a reload stays blank', () => {
    // The slot is overwritten rather than cleared: an empty slot reads as a
    // first visit, and a first visit is handed a board filled at random.
    vi.useFakeTimers();
    saveAutosave(h.store.state.board);
    expect(loadAutosave()!.pads[0].text).toBe('live line');
    const stop = startAutosave(h.store);
    h.actions.newBoard();
    vi.advanceTimersByTime(1000);
    stop();
    const slot = loadAutosave();
    expect(slot).not.toBeNull();
    expect(slot).toEqual(defaultBoardState());
  });
});

describe('deleteBoard', () => {
  beforeEach(() => {
    localStorage.clear();
    h.store.set((s) => {
      s.board.pads[0].text = 'first';
    });
    h.actions.saveBoard('ALPHA');
    h.store.set((s) => {
      s.board.pads[0].text = 'second';
    });
    h.actions.saveBoard('BETA');
    vi.clearAllMocks();
  });

  it('removes the named board and says so', () => {
    h.actions.deleteBoard('ALPHA');
    expect(h.actions.listBoards()).toEqual(['BETA']);
    expect(h.notify).toHaveBeenCalledWith('BOARD "ALPHA" DELETED');
  });

  it('does not touch the loaded board, even when that is the one deleted', () => {
    h.actions.loadBoard('BETA');
    const loaded = h.store.state.board;
    const replace = vi.spyOn(h.store, 'replace');
    const set = vi.spyOn(h.store, 'set');
    vi.clearAllMocks();
    h.actions.deleteBoard('BETA');
    expect(h.store.state.board).toBe(loaded);
    expect(loaded.pads[0].text).toBe('second');
    expect(replace).not.toHaveBeenCalled();
    expect(set).not.toHaveBeenCalled();
    expect(h.loops.panic).not.toHaveBeenCalled();
    expect(h.voices.panic).not.toHaveBeenCalled();
    expect(h.renders.reset).not.toHaveBeenCalled();
    expect(h.prerenderBoard).not.toHaveBeenCalled();
  });

  it('reports a name that is not there and deletes nothing', () => {
    h.actions.deleteBoard('NO SUCH BOARD');
    expect(h.actions.listBoards()).toEqual(['ALPHA', 'BETA']);
    expect(h.notify).toHaveBeenCalledWith(expect.stringContaining('NO BOARD STORED'));
  });

  it('saves, loads and deletes a board named __proto__ like any other', () => {
    h.store.set((s) => {
      s.board.pads[0].text = 'proto';
    });
    h.actions.saveBoard('__proto__');
    expect(h.notify).toHaveBeenLastCalledWith('BOARD "__proto__" STORED');
    expect(h.actions.listBoards()).toEqual(['__proto__', 'ALPHA', 'BETA']);
    h.actions.loadBoard('ALPHA');
    h.actions.loadBoard('__proto__');
    expect(h.store.state.board.pads[0].text).toBe('proto');
    h.actions.deleteBoard('__proto__');
    expect(h.notify).toHaveBeenLastCalledWith('BOARD "__proto__" DELETED');
    expect(h.actions.listBoards()).toEqual(['ALPHA', 'BETA']);
  });

  it('does not take an inherited name for a saved board', () => {
    h.actions.deleteBoard('constructor');
    expect(h.notify).toHaveBeenCalledWith(expect.stringContaining('NO BOARD STORED'));
    expect(h.actions.listBoards()).toEqual(['ALPHA', 'BETA']);
  });

  it('reports a refused write instead of claiming the delete', () => {
    const setItem = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('quota');
    });
    try {
      h.actions.deleteBoard('ALPHA');
    } finally {
      setItem.mockRestore();
    }
    expect(h.actions.listBoards()).toEqual(['ALPHA', 'BETA']);
    expect(h.notify).toHaveBeenCalledWith('STORAGE REFUSED THE WRITE');
  });
});

describe('the sequencer pattern', () => {
  it('toggleStep creates the row it needs and flips one cell', () => {
    h.actions.toggleStep('p0', 3);
    expect(h.store.state.board.pattern.rows['p0']).toHaveLength(16);
    expect(h.store.state.board.pattern.rows['p0'][3]).toBe(true);
    h.actions.toggleStep('p0', 3);
    expect(h.store.state.board.pattern.rows['p0'][3]).toBe(false);
  });

  it('toggleStep ignores a step outside the pattern', () => {
    h.actions.toggleStep('p0', 99);
    h.actions.toggleStep('p0', -1);
    expect(h.store.state.board.pattern.rows['p0']).toBeUndefined();
  });

  it('addLane and removeLane are idempotent', () => {
    h.actions.addLane('p0');
    h.actions.toggleStep('p0', 0);
    h.actions.addLane('p0'); // must not wipe it
    expect(h.store.state.board.pattern.rows['p0'][0]).toBe(true);
    h.actions.removeLane('p0');
    h.actions.removeLane('p0');
    expect('p0' in h.store.state.board.pattern.rows).toBe(false);
  });

  it('setPattern resizes every row so nothing indexes off the end', () => {
    h.actions.addLane('p0');
    h.actions.toggleStep('p0', 2);
    h.actions.setPattern({ stepCount: 4 });
    expect(h.store.state.board.pattern.stepCount).toBe(4);
    expect(h.store.state.board.pattern.rows['p0']).toHaveLength(4);
    expect(h.store.state.board.pattern.rows['p0'][2]).toBe(true);

    h.actions.setPattern({ stepCount: 8 });
    expect(h.store.state.board.pattern.rows['p0']).toEqual([
      false,
      false,
      true,
      false,
      false,
      false,
      false,
      false,
    ]);
  });

  it('setPattern reaches the full 256 and resizes every row to match', () => {
    h.actions.addLane('p0');
    h.actions.toggleStep('p0', 3);
    h.actions.setPattern({ stepCount: 256 });
    expect(h.store.state.board.pattern.stepCount).toBe(256);
    expect(h.store.state.board.pattern.rows['p0']).toHaveLength(256);
    expect(h.store.state.board.pattern.rows['p0'][3]).toBe(true);
    expect(h.store.state.board.pattern.rows['p0'][255]).toBe(false);
    // ...and a step only reachable at the new length really is settable.
    h.actions.toggleStep('p0', 200);
    expect(h.store.state.board.pattern.rows['p0'][200]).toBe(true);
  });

  it('setPattern clamps the length and refuses an off-ladder step', () => {
    h.actions.setPattern({ stepCount: 99 });
    // 99 is off the LENGTH ladder and stays 99: the ladder is what the menu
    // offers, not what the document may hold.
    expect(h.store.state.board.pattern.stepCount).toBe(99);
    h.actions.setPattern({ stepCount: 9999 });
    expect(h.store.state.board.pattern.stepCount).toBe(256);
    h.actions.setPattern({ stepCount: 0 });
    expect(h.store.state.board.pattern.stepCount).toBe(1);
    h.actions.setPattern({ stepBeats: 7 as never });
    expect(h.store.state.board.pattern.stepBeats).toBe(0.5);
    h.actions.setPattern({ stepBeats: 2 });
    expect(h.store.state.board.pattern.stepBeats).toBe(2);
  });
});

describe('panic and the FX glitch drive', () => {
  it('disarms the glitch drive rather than only interrupting it', () => {
    // Panic means the board goes quiet AND STAYS quiet. Clearing
    // the cursor under a latch still switched on would re-seed on the next
    // frame and have the rack moving itself again a bar later.
    h.store.set((s) => {
      s.session.glitch = { ...s.session.glitch, enabled: true, mode: 'free' };
    });
    h.actions.stopAll();
    expect(h.store.state.session.glitch.enabled).toBe(false);
    // Only the arming goes; the rate the player dialled in is still there for
    // the next press of the latch.
    expect(h.store.state.session.glitch.mode).toBe('free');
  });

  it('leaves the drive alone on a plain STOP, which the modes answer for themselves', () => {
    // STOP is not panic: BAR LOCK pauses because `stepGlitch` gates it on
    // `playing`, and FREE RUN is meant to keep going, so neither needs the
    // latch touched here.
    h.store.set((s) => {
      s.session.playing = true;
      s.session.glitch = { ...s.session.glitch, enabled: true };
    });
    h.actions.playStop();
    expect(h.store.state.session.playing).toBe(false);
    expect(h.store.state.session.glitch.enabled).toBe(true);
  });
});

describe('paintFlag — the frame sweep change gate', () => {
  it('paints a transition once and stays quiet on a steady frame', () => {
    const last = new Map<PadId, boolean>();
    const paint = vi.fn();
    // The sweep runs all 64 pads through this at 60 fps. Anything that paints
    // on a frame where nothing moved is 64 class writes for no reason.
    paintFlag(last, 'p0', false, paint);
    expect(paint).toHaveBeenCalledWith('p0', false);
    paintFlag(last, 'p0', false, paint);
    paintFlag(last, 'p0', false, paint);
    expect(paint).toHaveBeenCalledTimes(1);

    paintFlag(last, 'p0', true, paint);
    expect(paint).toHaveBeenLastCalledWith('p0', true);
    paintFlag(last, 'p0', false, paint);
    expect(paint).toHaveBeenCalledTimes(3);
  });

  it('tracks each pad separately', () => {
    const last = new Map<PadId, boolean>();
    const paint = vi.fn();
    paintFlag(last, 'p0', true, paint);
    paintFlag(last, 'p1', true, paint);
    expect(paint).toHaveBeenCalledTimes(2);
    paintFlag(last, 'p0', true, paint);
    expect(paint).toHaveBeenCalledTimes(2);
  });
});

describe('populateBank', () => {
  /** The pads of `bank`, in slot order. */
  const bankPads = (h: Harness, bank: number) =>
    h.store.state.board.pads.slice(bank * BANK_SIZE, (bank + 1) * BANK_SIZE);

  it('fills the active bank with the plan its seed names', () => {
    const plan = planPopulate('scifi', makeRng(POPULATE_SEED));
    h.actions.populateBank('scifi');

    const pads = bankPads(h, 0);
    expect(pads.map((p) => p.text)).toEqual(plan.map((e) => e.text));
    pads.forEach((pad, i) => {
      const preset = presetById(plan[i].presetId)!;
      expect(pad.engineId, pad.id).toBe(preset.engineId);
      expect(pad.params, pad.id).toEqual(preset.params);
    });
  });

  it('touches nothing outside the active bank', () => {
    h.store.set((s) => {
      s.session.activeBank = 2;
    });
    h.actions.populateBank('radio');

    for (const pad of h.store.state.board.pads) {
      const inBank = Number(pad.id.slice(1)) >= 32 && Number(pad.id.slice(1)) < 48;
      expect(pad.text === '', `${pad.id} filled=${!inBank}`).toBe(!inBank);
    }
    expect(bankPads(h, 2).every((p) => p.text.length > 0)).toBe(true);
  });

  it('follows the active bank rather than a bank it captured earlier', () => {
    h.actions.populateBank('scifi');
    const bankA = bankPads(h, 0).map((p) => p.text);
    h.store.set((s) => {
      s.session.activeBank = 3;
    });
    h.actions.populateBank('scifi');
    // The write moved and nothing else did. The last-fill memory makes a second
    // press of a mode produce different lines, so the proof is that D is FULL,
    // A is UNCHANGED and the banks between are still empty.
    expect(bankPads(h, 3).every((p) => p.text.length > 0)).toBe(true);
    expect(bankPads(h, 0).map((p) => p.text)).toEqual(bankA);
    expect(bankPads(h, 1).every((p) => p.text === '')).toBe(true);
    expect(bankPads(h, 2).every((p) => p.text === '')).toBe(true);
  });

  it('requests exactly one render per filled pad', () => {
    // The fill reaches audio only through the normal render path, one request each, never a second for the same pad.
    h.actions.populateBank('alien');
    expect(h.renders.request).toHaveBeenCalledTimes(BANK_SIZE);
    const asked = h.renders.request.mock.calls.map((c) => (c[0] as { id: PadId }).id);
    expect(new Set(asked).size).toBe(BANK_SIZE);
  });

  it('draws a fresh stream per press, so two presses differ', () => {
    let seed = 1;
    h.newRng.mockImplementation(() => makeRng(seed++));
    h.actions.populateBank('scifi');
    const first = bankPads(h, 0).map((p) => p.text);
    h.actions.populateBank('scifi');
    expect(bankPads(h, 0).map((p) => p.text)).not.toEqual(first);
    expect(h.newRng).toHaveBeenCalledTimes(2);
  });

  it('clears a stale label so the grid shows what the pad now says', () => {
    // The grid prints `label || excerpt(text)`, so a label left behind would
    // keep announcing a line the pad no longer speaks.
    h.store.set((s) => {
      s.board.pads[0].label = 'OLD NAME';
    });
    h.actions.populateBank('scifi');
    expect(h.store.state.board.pads[0].label).toBeUndefined();
  });

  it('leaves the loop block alone so a sequenced bank keeps its groove', () => {
    h.store.set((s) => {
      s.board.pads[0].loop = {
        enabled: true,
        mode: 'beats',
        value: 16,
        offsetBeats: 4,
        retrigger: 'skip',
        quantize: 'bar',
      };
    });
    h.actions.populateBank('alien');
    expect(h.store.state.board.pads[0].loop).toEqual({
      enabled: true,
      mode: 'beats',
      value: 16,
      offsetBeats: 4,
      retrigger: 'skip',
      quantize: 'bar',
    });
    // A bulk edit, not a clear: a running loop keeps sounding under the new
    // line the way an inspector text edit does.
    expect(h.loops.stop).not.toHaveBeenCalled();
  });

  it('wipes the glitch a previous voice left on the pad', () => {
    h.store.set((s) => {
      s.board.pads[0].glitch = {
        intensity: 1,
        stutter: 1,
        drop: 0,
        shuffle: 0,
        substitute: 0,
        bitcrushGlitch: 0,
        granular: 0,
        reseed: true,
      };
    });
    h.actions.populateBank('scifi');
    const pad = h.store.state.board.pads[0];
    const preset = presetById(planPopulate('scifi', makeRng(POPULATE_SEED))[0].presetId)!;
    // Whatever the plan picked, the pad carries THAT preset's blocks and no
    // residue of the one before it — a clean voice has to clean the pad up.
    expect(pad.glitch).toEqual(preset.glitch);
    expect(pad.granular).toEqual(preset.granular);
  });

  it('copies preset blocks instead of aliasing the shared table', () => {
    h.actions.populateBank('alien');
    const pads = bankPads(h, 0);
    for (const pad of pads) {
      const preset = presetById(
        planPopulate('alien', makeRng(POPULATE_SEED))[Number(pad.id.slice(1))].presetId,
      )!;
      expect(pad.params).not.toBe(preset.params);
      if (preset.glitch) expect(pad.glitch).not.toBe(preset.glitch);
      if (preset.granular) expect(pad.granular).not.toBe(preset.granular);
    }
    // Mutating one filled pad must not reach the table or its bank-mates.
    const before = VOICE_PRESETS.map((p) => ({ ...p.params }));
    pads[0].params.pitch = 3;
    expect(VOICE_PRESETS.map((p) => ({ ...p.params }))).toEqual(before);
  });

  it('keeps a pad whose engine is not ready out of the render queue', () => {
    // There are only MAX_CONCURRENT_RENDERS (2) slots. A fill that queued an
    // unready kokoro pad would hold one of them for up to a minute while the
    // other fifteen pads of the bank waited behind it — the exact thing
    // `ensureRendered` and `prerenderBoard` already gate against.
    h.engineReadyFor.mockImplementation((pad: Pad) => pad.id !== 'p3');
    h.actions.populateBank('scifi');

    const asked = h.renders.request.mock.calls.map((c) => (c[0] as Pad).id);
    expect(asked).toHaveLength(BANK_SIZE - 1);
    expect(asked).not.toContain('p3');
    // Written all the same — it is only the RENDER that waits.
    expect(h.store.state.board.pads[3].text.length).toBeGreaterThan(0);
    // And the gate was asked about it, which is what starts the download that
    // eventually flips it ready (engineReadyFor calls warmKokoro).
    expect(h.engineReadyFor.mock.calls.map((c) => (c[0] as Pad).id)).toContain('p3');
  });

  it('cancels the unready pad rather than merely omitting it', () => {
    // Omitting would leave any debounce an earlier fill armed for this pad
    // still running — see the real-queue timing test below for what that costs.
    h.engineReadyFor.mockImplementation((pad: Pad) => pad.id !== 'p3');
    h.actions.populateBank('scifi');
    expect(h.renders.defer).toHaveBeenCalledTimes(1);
    expect((h.renders.defer.mock.calls[0][0] as Pad).id).toBe('p3');
    expect(h.renders.request).toHaveBeenCalledTimes(BANK_SIZE - 1);
  });

  it('defers exactly the kokoro pads while the neural model is missing', () => {
    // Find a seed whose plan actually lands a kokoro voice, rather than
    // assuming one — the draw is uniform over the whole preset table.
    let seed = 0;
    while (
      seed < 500 &&
      !planPopulate('scifi', makeRng(seed)).some(
        (e) => presetById(e.presetId)!.engineId === 'kokoro',
      )
    )
      seed++;
    expect(seed, 'no seed in range planned a kokoro pad').toBeLessThan(500);

    h.newRng.mockImplementation(() => makeRng(seed));
    h.engineReadyFor.mockImplementation((pad: Pad) => pad.engineId !== 'kokoro');
    h.actions.populateBank('scifi');

    const plan = planPopulate('scifi', makeRng(seed));
    const deferred = plan
      .map((e, i) => ({ i, engine: presetById(e.presetId)!.engineId }))
      .filter((p) => p.engine === 'kokoro')
      .map((p) => `p${p.i}`);
    expect(deferred.length).toBeGreaterThan(0);

    const asked = h.renders.request.mock.calls.map((c) => (c[0] as Pad).id);
    for (const id of deferred) expect(asked, id).not.toContain(id);
    expect(asked).toHaveLength(BANK_SIZE - deferred.length);
  });

  it('re-requests every pad on a second fill', () => {
    h.actions.populateBank('scifi');
    h.renders.request.mockClear();
    let seed = 5;
    h.newRng.mockImplementation(() => makeRng(seed++));
    h.actions.populateBank('alien');
    // The second fill supersedes the first's pending work rather than leaving
    // pads rendering a line they no longer say.
    const asked = h.renders.request.mock.calls.map((c) => (c[0] as Pad).id);
    expect(new Set(asked).size).toBe(BANK_SIZE);
  });

  it('leaves a running loop running, on the new line', () => {
    h.store.set((s) => {
      s.board.pads[0].loop.enabled = true;
    });
    h.loops.isActive.mockReturnValue(true);
    h.actions.populateBank('alien');
    // Nothing choked it: the cursor keeps its place and the pad simply starts
    // speaking what it now says (per-pad buffer retention covers the gap until
    // the new render lands).
    expect(h.loops.stop).not.toHaveBeenCalled();
    expect(h.voices.stopPad).not.toHaveBeenCalled();
    expect(h.store.state.board.pads[0].loop.enabled).toBe(true);
  });

  it('matches every pad to its preset, including granular present to absent', () => {
    // Seed a bank where each pad already carries a grain cloud, then assert the
    // fill leaves exactly what the plan's preset says — the absent case is the
    // one that rots, because clearing needs an explicit undefined.
    h.store.set((s) => {
      for (let i = 0; i < BANK_SIZE; i++) {
        s.board.pads[i].granular = {
          enabled: true,
          grainSize: 10,
          density: 1,
          spray: 0,
          pitchJitter: 0,
          reverseProb: 0,
          freeze: false,
        };
      }
    });
    h.actions.populateBank('scifi');
    const plan = planPopulate('scifi', makeRng(POPULATE_SEED));
    plan.forEach((entry, i) => {
      const preset = presetById(entry.presetId)!;
      const pad = h.store.state.board.pads[i];
      expect(pad.granular, `${pad.id} ${preset.id}`).toEqual(preset.granular);
      expect(pad.glitch, `${pad.id} ${preset.id}`).toEqual(preset.glitch);
    });
    // The seed has to actually exercise both sides or the test proves nothing.
    const engines = plan.map((e) => presetById(e.presetId)!);
    expect(engines.some((p) => p.granular)).toBe(true);
    expect(engines.some((p) => !p.granular)).toBe(true);
  });

  it('says what it filled and with what', () => {
    h.store.set((s) => {
      s.session.activeBank = 1;
    });
    h.actions.populateBank('radio');
    expect(h.notify).toHaveBeenCalledTimes(1);
    const msg = h.notify.mock.calls[0][0] as string;
    expect(msg).toContain('B-01');
    expect(msg).toContain('B-16');
    expect(msg).toContain('RADIO PROCEDURE');
  });
});

/** The first seed whose plan actually lands a kokoro voice in the bank. */
function seedWithKokoro(mode: 'scifi' | 'radio' | 'alien'): number {
  for (let seed = 0; seed < 500; seed++) {
    if (
      planPopulate(mode, makeRng(seed)).some((e) => presetById(e.presetId)!.engineId === 'kokoro')
    )
      return seed;
  }
  throw new Error('no seed in range planned a kokoro pad');
}

describe('populateBank against a real render queue', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("never lets an earlier fill's debounce render a pad the newer fill deferred", async () => {
    // The timing the menu invites: fill, then re-roll before the first fill's
    // debounce windows have closed. Fill one armed a timer for every pad; fill
    // two defers the kokoro one. Skipping `request` for it would leave fill one's
    // timer armed — and that timer's closure holds the pad
    // OBJECT, mutated in place since, so it would render the kokoro pad anyway
    // and take one of the two slots for the length of a model download.
    vi.useFakeTimers();
    const seed = seedWithKokoro('scifi');
    const store = new Store(defaultState());
    const clock = { currentTime: 0 };
    const renderedText: string[] = [];
    const renderedEngine: string[] = [];
    const queue = new RenderQueue({
      cache: new RenderCache(),
      onState: () => {},
      render: async (input) => {
        renderedText.push(input.text);
        renderedEngine.push(input.engineId);
        return { buffer: { length: 1 } as unknown as AudioBuffer, engineId: input.engineId };
      },
    });
    let ready = (_pad: Pad): boolean => true;
    const actions = createBoardActions({
      store,
      audio: { ctx: clock, setMasterGain: vi.fn() },
      transport: new Transport(clock),
      voices: {
        stopPad: vi.fn(),
        panic: vi.fn(),
        setPadGain: vi.fn(),
        activeCount: () => 0,
        voiceCountOf: () => 0,
      },
      words: {
        stop: vi.fn(),
        stopAllSync: vi.fn(),
        panic: vi.fn(),
        isActive: () => false,
        activeCount: () => 0,
      },
      loops: {
        toggle: vi.fn((): LoopStatus => 'started'),
        stop: vi.fn(),
        stopAllSync: vi.fn(),
        panic: vi.fn(),
        isActive: () => false,
        activeCount: () => 0,
      },
      renders: queue,
      tapTempo: new TapTempo(),
      fire: vi.fn(),
      prerenderBoard: vi.fn(),
      engineReadyFor: (pad) => ready(pad),
      notify: vi.fn(),
      newRng: () => makeRng(seed),
    });

    actions.populateBank('scifi'); // fill one: every engine ready
    await vi.advanceTimersByTimeAsync(200); // partway into the debounce
    expect(renderedText).toEqual([]);

    ready = (pad) => pad.engineId !== 'kokoro';
    actions.populateBank('scifi'); // fill two: the model is missing
    await vi.advanceTimersByTimeAsync(2000); // well past every armed window

    const deferred = store.state.board.pads
      .slice(0, BANK_SIZE)
      .filter((p) => p.engineId === 'kokoro');
    expect(deferred.length).toBeGreaterThan(0);
    expect(renderedEngine).not.toContain('kokoro');
    for (const pad of deferred) expect(renderedText, pad.id).not.toContain(pad.text);
    // The ready pads still rendered — the fix cancels one pad, not the fill.
    expect(renderedText.length).toBe(BANK_SIZE - deferred.length);

    // And cancelling must not hide the pad from the sweep that runs when the
    // model finally lands.
    queue.prerender(deferred);
    await vi.advanceTimersByTimeAsync(0);
    for (const pad of deferred) expect(renderedText, pad.id).toContain(pad.text);
  });
});

describe('populateBank remembers its last fill', () => {
  const bankTexts = (harnessed: Harness, bank = 0): string[] =>
    harnessed.store.state.board.pads
      .slice(bank * BANK_SIZE, (bank + 1) * BANK_SIZE)
      .map((p) => p.text);

  it('never repeats a line from the previous fill of the same mode', () => {
    // The harness seeds every press identically, so WITHOUT the memory the
    // second fill would come back character-for-character the same. That makes
    // this the strongest possible form of the assertion.
    for (const mode of ['scifi', 'radio', 'litany', 'empathy', 'deeptime', 'anomaly'] as const) {
      const h2 = harness();
      h2.actions.populateBank(mode);
      const first = bankTexts(h2);
      h2.actions.populateBank(mode);
      const second = bankTexts(h2);
      expect(
        second.filter((t) => first.includes(t)),
        mode,
      ).toEqual([]);
      expect(second, mode).toHaveLength(BANK_SIZE);
    }
  });

  it('keeps excluding only the LAST fill, not every fill ever', () => {
    // Remembering more would walk a corpus toward exhaustion. Three presses:
    // the third must differ from the second, which is the whole contract.
    h.actions.populateBank('scifi');
    h.actions.populateBank('scifi');
    const second = bankTexts(h);
    h.actions.populateBank('scifi');
    const third = bankTexts(h);
    expect(third.filter((t) => second.includes(t))).toEqual([]);
  });

  it('keeps one mode history out of another mode', () => {
    // Filling RADIO first must not change what SCI-FI then produces: the
    // corpora are disjoint, so a shared memory would only shrink both pools.
    h.actions.populateBank('radio');
    h.actions.populateBank('scifi');
    const afterRadio = bankTexts(h);

    const fresh = harness();
    fresh.actions.populateBank('scifi');
    expect(afterRadio).toEqual(bankTexts(fresh));
  });

  it('changes nothing else about a fill', () => {
    // The memory is an argument to the planner, not a new code path: the second
    // press still writes every pad, still requests every render and still says
    // what it did.
    h.actions.populateBank('alien');
    h.renders.request.mockClear();
    h.notify.mockClear();
    h.actions.populateBank('alien');

    expect(bankTexts(h).every((t) => t.length > 0)).toBe(true);
    expect(h.renders.request).toHaveBeenCalledTimes(BANK_SIZE);
    expect(h.notify).toHaveBeenCalledTimes(1);
    expect(h.store.state.board.pads.slice(BANK_SIZE).every((p) => p.text === '')).toBe(true);
  });

  it('follows the active bank, and remembers per mode not per bank', () => {
    // Same mode, different bank: still a second fill of that mode, so its lines
    // must be new — the memory is about what the MODE last said, not where.
    h.actions.populateBank('scifi');
    const bankA = bankTexts(h, 0);
    h.store.set((s) => {
      s.session.activeBank = 1;
    });
    h.actions.populateBank('scifi');
    expect(bankTexts(h, 1).filter((t) => bankA.includes(t))).toEqual([]);
    // And bank A is untouched by the second press.
    expect(bankTexts(h, 0)).toEqual(bankA);
  });
});

describe('randomizeBoard', () => {
  const bankTexts = (bank: number) =>
    h.store.state.board.pads.slice(bank * BANK_SIZE, (bank + 1) * BANK_SIZE).map((p) => p.text);

  it('fills all four banks with the plan its seed names', () => {
    const plan = planBoard(makeRng(POPULATE_SEED));
    h.actions.randomizeBoard();
    plan.forEach((bank, i) => expect(bankTexts(i)).toEqual(bank.pads.map((e) => e.text)));
  });

  it('requests one render per pad, the bank on screen first', () => {
    h.store.set((s) => {
      s.session.activeBank = 2;
    });
    h.actions.randomizeBoard();
    const asked = h.renders.request.mock.calls.map((c) => (c[0] as { id: PadId }).id);
    expect(new Set(asked).size).toBe(asked.length);
    expect(asked).toHaveLength(64);
    expect(
      asked
        .slice(0, BANK_SIZE)
        .every((id) => Number(id.slice(1)) >= 32 && Number(id.slice(1)) < 48),
    ).toBe(true);
  });

  it('keeps every loop block, as a bank fill does', () => {
    h.store.set((s) => {
      s.board.pads[40].loop = { ...s.board.pads[40].loop, value: 8, offsetBeats: 2 };
    });
    const before = h.store.state.board.pads.map((p) => ({ ...p.loop }));
    h.actions.randomizeBoard();
    h.store.state.board.pads.forEach((pad, i) => expect(pad.loop, pad.id).toEqual(before[i]));
  });

  it('writes a starter pattern on the bank on screen when the pattern is empty', () => {
    h.store.set((s) => {
      s.session.activeBank = 1;
    });
    h.actions.randomizeBoard();
    const lanes = Object.keys(h.store.state.board.pattern.rows).map((id) => Number(id.slice(1)));
    expect(lanes).toHaveLength(4);
    for (const index of lanes) expect(Math.floor(index / BANK_SIZE)).toBe(1);
    expect(Object.values(h.store.state.board.pattern.rows).some((r) => r.includes(true))).toBe(
      true,
    );
  });

  it('leaves a pattern that has steps alone', () => {
    h.store.set((s) => {
      s.board.pattern.rows = { p5: Array.from({ length: 16 }, (_, i) => i === 3) };
    });
    const before = structuredClone(h.store.state.board.pattern);
    h.actions.randomizeBoard();
    expect(h.store.state.board.pattern).toEqual(before);
  });

  it('names the style of every bank', () => {
    const plan = planBoard(makeRng(POPULATE_SEED));
    h.actions.randomizeBoard();
    const message = h.notify.mock.calls.at(-1)?.[0] as string;
    expect(message.startsWith('NEW BOARD')).toBe(true);
    expect(message.split('·')).toHaveLength(plan.length);
  });
});
