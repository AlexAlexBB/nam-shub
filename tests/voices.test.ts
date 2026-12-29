// @vitest-environment node
/**
 * VoiceManager: per-pad gains, per-trigger voices, choke modes.
 *
 * jsdom has no Web Audio, so we install a tiny mock context (same approach as
 * effects-graph.test.ts) that records connect() calls and exposes spy-able
 * AudioParams. Crucially the mock never fires `onended` — exactly the condition
 * the manager has to survive, since its `skip` decisions come from
 * `startTime + duration` bookkeeping rather than from node callbacks.
 */

import { describe, it, expect, vi } from 'vitest';
import {
  VoiceManager,
  CHOKE_FADE,
  CHOKE_STOP,
  MAX_VOICES_PER_PAD,
} from '../src/playback/VoiceManager';

type Spy = ReturnType<typeof vi.fn>;

interface MockParam {
  value: number;
  setValueAtTime: Spy;
  setTargetAtTime: Spy;
  linearRampToValueAtTime: Spy;
  cancelScheduledValues: Spy;
}

interface MockGain {
  gain: MockParam;
  connect: Spy;
  disconnect: Spy;
}

interface MockSource {
  buffer: AudioBuffer | null;
  connect: Spy;
  start: Spy;
  stop: Spy;
  onended: (() => void) | null;
}

function makeParam(value: number): MockParam {
  // Spies stay loosely typed on purpose (vitest Mock generics are invariant).
  const p = { value } as MockParam;
  p.setValueAtTime = vi.fn();
  p.setTargetAtTime = vi.fn();
  p.linearRampToValueAtTime = vi.fn();
  p.cancelScheduledValues = vi.fn();
  // Pad volume is written with setTargetAtTime; reflect it so tests read .value.
  p.setTargetAtTime.mockImplementation((v: number) => {
    p.value = v;
  });
  return p;
}

function fakeCtx() {
  const gains: MockGain[] = [];
  const sources: MockSource[] = [];
  const ctx = {
    currentTime: 0,
    createGain: (): MockGain => {
      const g: MockGain = { gain: makeParam(1), connect: vi.fn(), disconnect: vi.fn() };
      gains.push(g);
      return g;
    },
    createBufferSource: (): MockSource => {
      const s: MockSource = {
        buffer: null,
        connect: vi.fn(),
        start: vi.fn(),
        stop: vi.fn(),
        onended: null,
      };
      sources.push(s);
      return s;
    },
  };
  return { ctx: ctx as unknown as BaseAudioContext, gains, sources };
}

const buf = (dur: number) => ({ duration: dur }) as AudioBuffer;
const mkDest = () => ({ connect: vi.fn() }) as unknown as AudioNode;

/** Args of the first recorded call to a spy. */
const firstCall = (spy: Spy): unknown[] => spy.mock.calls[0] as unknown[];
/** Args of the most recent recorded call to a spy. */
const lastCall = (spy: Spy): unknown[] => spy.mock.calls[spy.mock.calls.length - 1] as unknown[];

describe('VoiceManager wiring', () => {
  it('creates one persistent pad gain per pad, connected to the destination', () => {
    const { ctx, gains } = fakeCtx();
    const dest = mkDest();
    const vm = new VoiceManager(ctx, dest);

    vm.trigger('p0', buf(1), 0, 'overlap');
    vm.trigger('p0', buf(1), 0.1, 'overlap');
    vm.trigger('p1', buf(1), 0.2, 'overlap');

    // Pad gains: created lazily, once each — p0's first, then p1's.
    const padGain = gains[0];
    expect(padGain.connect).toHaveBeenCalledWith(dest);
    // 2 pad gains + 3 envelope gains.
    expect(gains.length).toBe(5);
  });

  it('routes each voice src -> envelope gain -> pad gain', () => {
    const { ctx, gains, sources } = fakeCtx();
    const vm = new VoiceManager(ctx, mkDest());

    vm.trigger('p0', buf(1), 0, 'cut');

    const padGain = gains[0];
    const env = gains[1];
    const src = sources[0];
    expect(src.buffer).toEqual(buf(1));
    expect(src.connect).toHaveBeenCalledWith(env);
    expect(env.connect).toHaveBeenCalledWith(padGain);
    expect(firstCall(src.start)[0]).toBe(0);
  });
});

describe('VoiceManager choke modes', () => {
  it('cut mode ramps the old voice down at the new trigger time', () => {
    const { ctx, gains, sources } = fakeCtx();
    const vm = new VoiceManager(ctx, mkDest());
    vm.trigger('p0', buf(3), 0, 'cut');
    vm.trigger('p0', buf(3), 1, 'cut');

    // gains: [0] pad gain, [1] first voice env, [2] second voice env.
    const oldEnv = gains[1];
    const newEnv = gains[2];

    // The old voice's envelope is pinned at the trigger time, then ramped to 0.
    expect(oldEnv.gain.setValueAtTime).toHaveBeenCalled();
    expect(firstCall(oldEnv.gain.setValueAtTime)[1]).toBeCloseTo(1, 9);
    const [rampTo, rampAt] = firstCall(oldEnv.gain.linearRampToValueAtTime) as number[];
    expect(rampTo).toBe(0);
    expect(rampAt).toBeCloseTo(1 + CHOKE_FADE, 9);

    // ...and its source is stopped just after the fade completes.
    expect(firstCall(sources[0].stop)[0]).toBeCloseTo(1 + CHOKE_STOP, 9);

    // The new voice is untouched.
    expect(newEnv.gain.linearRampToValueAtTime).not.toHaveBeenCalled();
    expect(sources[1].stop).not.toHaveBeenCalled();

    expect(vm.activeCount()).toBe(2); // old voice still counted until stop time/onended
  });

  it('cut mode ramps the voice gain, never the pad gain', () => {
    const { ctx, gains } = fakeCtx();
    const vm = new VoiceManager(ctx, mkDest());
    vm.trigger('p0', buf(3), 0, 'cut');
    vm.trigger('p0', buf(3), 1, 'cut');

    const padGain = gains[0];
    expect(padGain.gain.linearRampToValueAtTime).not.toHaveBeenCalled();
    expect(padGain.gain.setValueAtTime).not.toHaveBeenCalled();
    expect(padGain.gain.value).toBe(1);
  });

  it('cut mode does not choke voices on other pads', () => {
    const { ctx, sources } = fakeCtx();
    const vm = new VoiceManager(ctx, mkDest());
    vm.trigger('p0', buf(3), 0, 'cut');
    vm.trigger('p1', buf(3), 1, 'cut');

    expect(sources[0].stop).not.toHaveBeenCalled();
    expect(vm.voiceCountOf('p0')).toBe(1);
    expect(vm.voiceCountOf('p1')).toBe(1);
  });

  it('skip mode refuses while audible, allows after end', () => {
    const { ctx } = fakeCtx();
    const vm = new VoiceManager(ctx, mkDest());
    expect(vm.trigger('p0', buf(0.8), 0, 'skip')).toBe(true);
    expect(vm.trigger('p0', buf(0.8), 0.5, 'skip')).toBe(false);
    expect(vm.trigger('p0', buf(0.8), 1.0, 'skip')).toBe(true);
  });

  it('a refused skip trigger starts no source and adds no voice', () => {
    const { ctx, sources } = fakeCtx();
    const vm = new VoiceManager(ctx, mkDest());
    vm.trigger('p0', buf(0.8), 0, 'skip');
    vm.trigger('p0', buf(0.8), 0.5, 'skip');

    expect(sources.length).toBe(1);
    expect(vm.voiceCountOf('p0')).toBe(1);
  });

  it('a choked voice stops blocking skip once its stop time passes', () => {
    const { ctx } = fakeCtx();
    const vm = new VoiceManager(ctx, mkDest());
    vm.trigger('p0', buf(10), 0, 'cut'); // long phrase
    vm.trigger('p0', buf(0.1), 1, 'cut'); // cuts it short: voice 1 retires at 1 + CHOKE_STOP
    expect(vm.voiceCountOf('p0')).toBe(2);

    // By 1.05 the 10-second voice is long gone despite its buffer length — the
    // short voice is the only thing refusing this trigger. (The clock is there
    // too: the books drop a voice once it has ended, not before.)
    (ctx as { currentTime: number }).currentTime = 1.05;
    expect(vm.trigger('p0', buf(1), 1.05, 'skip')).toBe(false);
    expect(vm.voiceCountOf('p0')).toBe(1);

    // Once the short voice ends too, the pad is free again.
    expect(vm.trigger('p0', buf(1), 1.1, 'skip')).toBe(true);
  });

  it('a choke pulls a voice in to chokeTime + CHOKE_STOP, never past it', () => {
    const { ctx } = fakeCtx();
    const vm = new VoiceManager(ctx, mkDest());
    vm.trigger('p0', buf(10), 0, 'overlap');
    vm.trigger('p0', buf(10), 1, 'cut'); // chokes voice 1 at t=1
    expect(vm.voiceCountOf('p0')).toBe(2);

    // Still booked a hair before its stop time...
    const clock = ctx as { currentTime: number };
    clock.currentTime = 1 + CHOKE_STOP - 0.001;
    vm.trigger('p0', buf(10), clock.currentTime, 'overlap');
    expect(vm.voiceCountOf('p0')).toBe(3);

    // ...and retired at it, even though its own buffer runs for 10 seconds.
    clock.currentTime = 1 + CHOKE_STOP;
    vm.trigger('p0', buf(10), clock.currentTime, 'overlap');
    expect(vm.voiceCountOf('p0')).toBe(3);
  });

  it('overlap caps at 4 voices per pad', () => {
    const { ctx } = fakeCtx();
    const vm = new VoiceManager(ctx, mkDest());
    const clock = ctx as { currentTime: number };
    for (let i = 0; i < 6; i++) {
      clock.currentTime = i * 0.1; // the books drop a choked voice once it has stopped
      vm.trigger('p0', buf(10), clock.currentTime, 'overlap');
    }
    expect(vm.voiceCountOf('p0')).toBeLessThanOrEqual(MAX_VOICES_PER_PAD + 1); // 4 live + 1 choking-out
  });

  it('overlap stacks up to the cap without choking, then chokes the oldest', () => {
    const { ctx, sources } = fakeCtx();
    const vm = new VoiceManager(ctx, mkDest());

    for (let i = 0; i < MAX_VOICES_PER_PAD; i++) {
      expect(vm.trigger('p0', buf(10), i * 0.1, 'overlap')).toBe(true);
    }
    // Four simultaneous voices — nothing choked yet.
    expect(vm.voiceCountOf('p0')).toBe(MAX_VOICES_PER_PAD);
    for (const s of sources) expect(s.stop).not.toHaveBeenCalled();

    // The fifth trigger chokes the OLDEST voice, not a newer one.
    vm.trigger('p0', buf(10), 0.4, 'overlap');
    expect(firstCall(sources[0].stop)[0]).toBeCloseTo(0.4 + CHOKE_STOP, 9);
    expect(sources[1].stop).not.toHaveBeenCalled();
  });
});

describe('VoiceManager pad-playing events', () => {
  it('fires (id, true) only on 0 -> 1 voices', () => {
    const { ctx } = fakeCtx();
    const vm = new VoiceManager(ctx, mkDest());
    const events: [string, boolean][] = [];
    vm.onPadPlaying = (id, p) => events.push([id, p]);

    vm.trigger('p0', buf(10), 0, 'overlap');
    vm.trigger('p0', buf(10), 0.1, 'overlap');
    vm.trigger('p1', buf(10), 0.2, 'overlap');

    expect(events).toEqual([
      ['p0', true],
      ['p1', true],
    ]);
  });

  it('fires (id, false) when a pad is stopped, once', () => {
    const { ctx } = fakeCtx();
    const vm = new VoiceManager(ctx, mkDest());
    const events: [string, boolean][] = [];
    vm.trigger('p0', buf(10), 0, 'overlap');
    vm.trigger('p0', buf(10), 0.1, 'overlap');
    vm.onPadPlaying = (id, p) => events.push([id, p]);

    vm.stopPad('p0');
    vm.stopPad('p0'); // already silent — no second event

    expect(events).toEqual([['p0', false]]);
    expect(vm.voiceCountOf('p0')).toBe(0);
  });

  it('panic stops everything and fires onPadPlaying(false)', () => {
    const { ctx } = fakeCtx();
    const vm = new VoiceManager(ctx, mkDest());
    const events: [string, boolean][] = [];
    vm.onPadPlaying = (id, p) => events.push([id, p]);
    vm.trigger('p0', buf(5), 0, 'cut');
    vm.panic();
    expect(events).toContainEqual(['p0', true]);
    expect(events).toContainEqual(['p0', false]);
    expect(vm.activeCount()).toBe(0);
  });

  it('onended removes the voice and reports the pad idle', () => {
    const { ctx, sources } = fakeCtx();
    const vm = new VoiceManager(ctx, mkDest());
    const events: [string, boolean][] = [];
    vm.onPadPlaying = (id, p) => events.push([id, p]);

    vm.trigger('p0', buf(1), 0, 'cut');
    expect(sources[0].onended).toBeTypeOf('function');
    sources[0].onended!();

    expect(vm.voiceCountOf('p0')).toBe(0);
    expect(events).toEqual([
      ['p0', true],
      ['p0', false],
    ]);

    // A second (spurious) onended must not fire a duplicate event.
    sources[0].onended!();
    expect(events.length).toBe(2);
  });
});

describe('VoiceManager panic beats a scheduled choke', () => {
  // The scheduler fires cuts up to a lookahead tick ahead of the clock, so by the
  // time a PANIC arrives a voice can already carry a choke scheduled in the
  // future — and until that ramp runs it is still at full volume.
  it('re-ramps a voice whose choke was scheduled in the future', () => {
    const { ctx, gains, sources } = fakeCtx();
    const vm = new VoiceManager(ctx, mkDest());
    vm.trigger('p0', buf(5), 0, 'cut');
    vm.trigger('p0', buf(5), 1, 'cut'); // lookahead cut: chokes voice 1 at t=1

    const oldEnv = gains[1];
    expect(firstCall(oldEnv.gain.linearRampToValueAtTime)[1]).toBeCloseTo(1 + CHOKE_FADE, 9);
    expect(firstCall(sources[0].stop)[0]).toBeCloseTo(1 + CHOKE_STOP, 9);

    vm.panic(); // ctx.currentTime is still 0

    // A second ramp, starting now, supersedes the one scheduled for t=1.
    expect(oldEnv.gain.linearRampToValueAtTime).toHaveBeenCalledTimes(2);
    const [rampTo, rampAt] = lastCall(oldEnv.gain.linearRampToValueAtTime) as number[];
    expect(rampTo).toBe(0);
    expect(rampAt).toBeCloseTo(CHOKE_FADE, 9);
    expect(lastCall(oldEnv.gain.setValueAtTime)[1]).toBeCloseTo(0, 9);
    // ...and the superseded automation is cancelled, so the old ramp can't
    // restore full volume at t=1 behind the panic.
    expect(oldEnv.gain.cancelScheduledValues).toHaveBeenCalled();
    expect(lastCall(oldEnv.gain.cancelScheduledValues)[0]).toBeCloseTo(0, 9);

    expect(lastCall(sources[0].stop)[0]).toBeCloseTo(CHOKE_STOP, 9);
    expect(vm.activeCount()).toBe(0);
  });

  it('panic also silences a voice scheduled to start in the future', () => {
    const { ctx, sources } = fakeCtx();
    const vm = new VoiceManager(ctx, mkDest());
    vm.trigger('p0', buf(5), 0, 'cut');
    vm.trigger('p0', buf(5), 1, 'cut'); // voice 2 starts at t=1

    vm.panic();

    expect(lastCall(sources[1].stop)[0]).toBeCloseTo(CHOKE_STOP, 9);
    expect(vm.activeCount()).toBe(0);
  });

  it('keeps a voice on the books until it ends, so a stop still reaches it', () => {
    // A loop's next hit is booked a lookahead ahead of the clock. The voice it
    // follows ends inside that lookahead: silent by the new hit, still sounding
    // now. Pruning against the hit's time dropped it from the books there and
    // then, so a STOP ALL in the gap left its tail playing.
    const { ctx, sources } = fakeCtx();
    const vm = new VoiceManager(ctx, mkDest());
    const clock = ctx as { currentTime: number };
    vm.trigger('p0', buf(0.5), 0, 'cut'); // sounds until t=0.5
    clock.currentTime = 0.45;
    vm.trigger('p0', buf(0.5), 0.55, 'cut'); // booked 0.1 s ahead
    expect(vm.voiceCountOf('p0')).toBe(2);
    // It ends before the new hit, so the hit has nothing of it to cut.
    expect(sources[0].stop).not.toHaveBeenCalled();

    vm.panic(); // still at t=0.45, with 50 ms of the first voice to go
    expect(lastCall(sources[0].stop)[0]).toBeCloseTo(0.45 + CHOKE_STOP, 9);
    expect(lastCall(sources[1].stop)[0]).toBeCloseTo(0.45 + CHOKE_STOP, 9);
    expect(vm.activeCount()).toBe(0);
  });

  it('lets a booked hit past a voice that ends before it, under skip', () => {
    const { ctx } = fakeCtx();
    const vm = new VoiceManager(ctx, mkDest());
    (ctx as { currentTime: number }).currentTime = 0.45;
    vm.trigger('p0', buf(0.1), 0.45, 'skip'); // ends at 0.55
    // Not audible at 0.56, so skip lets the hit through, though the first
    // voice is still sounding now and stays booked until it ends.
    expect(vm.trigger('p0', buf(0.1), 0.56, 'skip')).toBe(true);
    expect(vm.voiceCountOf('p0')).toBe(2);
    expect(vm.trigger('p0', buf(0.1), 0.6, 'skip')).toBe(false); // the second one is
  });

  it('a forced re-choke never pushes the stop time later', () => {
    const { ctx, sources } = fakeCtx();
    const vm = new VoiceManager(ctx, mkDest());
    vm.trigger('p0', buf(10), 0, 'cut');
    vm.trigger('p0', buf(10), 0.5, 'cut'); // voice 1 stops at 0.5 + CHOKE_STOP

    // A stopPad scheduled LATER than the pending choke must not extend it.
    vm.stopPad('p0', 2);

    for (const args of sources[0].stop.mock.calls as number[][]) {
      expect(args[0]).toBeLessThanOrEqual(0.5 + CHOKE_STOP + 1e-9);
    }
  });
});

describe('VoiceManager panic and introspection', () => {
  it('panic stops sources across every pad', () => {
    const { ctx, sources } = fakeCtx();
    const vm = new VoiceManager(ctx, mkDest());
    vm.trigger('p0', buf(5), 0, 'overlap');
    vm.trigger('p1', buf(5), 0, 'overlap');
    vm.trigger('p2', buf(5), 0, 'overlap');

    vm.panic();

    for (const s of sources) expect(s.stop).toHaveBeenCalled();
    expect(vm.activeCount()).toBe(0);
    expect(vm.voiceCountOf('p1')).toBe(0);
  });

  it('stopPad clears the books immediately, tail still scheduled', () => {
    const { ctx, sources } = fakeCtx();
    const vm = new VoiceManager(ctx, mkDest());
    vm.trigger('p0', buf(10), 0, 'cut');

    vm.stopPad('p0');

    // Transport STOP wants "nothing playing" to read true at once, even though
    // the fade and stop() are scheduled a few milliseconds out.
    expect(vm.activeCount()).toBe(0);
    expect(vm.voiceCountOf('p0')).toBe(0);
    expect(firstCall(sources[0].stop)[0]).toBeCloseTo(CHOKE_STOP, 9);
  });

  it('voiceCountOf reports 0 for a pad that never played', () => {
    const { ctx } = fakeCtx();
    const vm = new VoiceManager(ctx, mkDest());
    expect(vm.voiceCountOf('p9')).toBe(0);
    expect(vm.activeCount()).toBe(0);
  });

  it('activeCount sums voices across pads', () => {
    const { ctx } = fakeCtx();
    const vm = new VoiceManager(ctx, mkDest());
    vm.trigger('p0', buf(5), 0, 'overlap');
    vm.trigger('p0', buf(5), 0.1, 'overlap');
    vm.trigger('p1', buf(5), 0.2, 'overlap');
    expect(vm.activeCount()).toBe(3);
  });

  it('setPadGain writes through the pad gain and survives retriggers', () => {
    const { ctx, gains } = fakeCtx();
    const vm = new VoiceManager(ctx, mkDest());
    vm.setPadGain('p0', 0.5);
    const padGain = gains[0];
    expect(padGain.gain.value).toBeCloseTo(0.5, 9);

    // Triggering must reuse the same pad gain, not build a new one.
    vm.trigger('p0', buf(1), 0, 'cut');
    vm.trigger('p0', buf(1), 0.5, 'cut');
    expect(padGain.gain.value).toBeCloseTo(0.5, 9);
    expect(gains.length).toBe(3); // 1 pad gain + 2 voice envelopes
  });
});
