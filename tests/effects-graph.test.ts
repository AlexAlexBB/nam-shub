// @vitest-environment node
/**
 * Graph wiring tests for the effects rack.
 *
 * jsdom has no Web Audio, so we install a tiny mock AudioContext that records
 * connect() calls and exposes spy-able AudioParams. We test wiring order,
 * enable/disable (wet→0), and setParam routing — NOT DSP correctness.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { EFFECT_ORDER, Store, defaultState } from '../src/state';
import { EffectsRack } from '../src/audio/EffectsRack';

interface MockParam {
  value: number;
  // Loosely-typed spies (vitest Mock generics are invariant; keep it simple).
  setTargetAtTime: (...args: number[]) => void;
  setValueAtTime: (...args: number[]) => void;
}

function makeParam(value = 0): MockParam {
  const p = { value } as MockParam;
  p.setTargetAtTime = vi.fn((v: number) => {
    p.value = v;
  });
  p.setValueAtTime = vi.fn((v: number) => {
    p.value = v;
  });
  return p;
}

let nodeSeq = 0;

class MockNode {
  id: number;
  kind: string;
  connect = vi.fn();
  disconnect = vi.fn();
  constructor(kind: string) {
    this.id = nodeSeq++;
    this.kind = kind;
  }
}

class MockGain extends MockNode {
  gain = makeParam(1);
  constructor() {
    super('gain');
  }
}

class MockBiquad extends MockNode {
  type = 'lowpass';
  frequency = makeParam(350);
  Q = makeParam(1);
  constructor() {
    super('biquad');
  }
}

class MockDelay extends MockNode {
  delayTime = makeParam(0);
  constructor() {
    super('delay');
  }
}

class MockOsc extends MockNode {
  type = 'sine';
  frequency = makeParam(440);
  start = vi.fn();
  stop = vi.fn();
  constructor() {
    super('osc');
  }
}

class MockWaveShaper extends MockNode {
  curve: Float32Array | null = null;
  oversample = 'none';
  constructor() {
    super('waveshaper');
  }
}

class MockConvolver extends MockNode {
  buffer: unknown = null;
  constructor() {
    super('convolver');
  }
}

class MockBuffer {
  constructor(
    public channels: number,
    public length: number,
    public sampleRate: number,
  ) {}
  getChannelData() {
    return new Float32Array(this.length);
  }
}

class MockAudioContext {
  currentTime = 0;
  sampleRate = 44100;
  // No audioWorklet => forces the bitcrush WaveShaper fallback (sync-ish path).
  createGain = vi.fn(() => new MockGain());
  createBiquadFilter = vi.fn(() => new MockBiquad());
  createDelay = vi.fn(() => new MockDelay());
  createWaveShaper = vi.fn(() => new MockWaveShaper());
  createOscillator = vi.fn(() => new MockOsc());
  createConvolver = vi.fn(() => new MockConvolver());
  createBuffer = vi.fn((ch: number, len: number, sr: number) => new MockBuffer(ch, len, sr));
}

function ctx(): AudioContext {
  return new MockAudioContext() as unknown as AudioContext;
}

beforeEach(() => {
  nodeSeq = 0;
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('EffectsRack.init wiring', () => {
  it('wires effects in EFFECT_ORDER from input to output', async () => {
    const c = ctx();
    const rack = new EffectsRack(c);
    await rack.init();

    // Each EffectNode exposes input/output gains. Verify there is a connect()
    // path input → e1.input → ... → output by following the recorded connects.
    // Build a map of "who connected to whom" using node ids.
    const reachableFromInput = new Set<number>();
    const inputNode = rack.input as unknown as MockGain;
    reachableFromInput.add(inputNode.id);

    // The input node must connect to the FIRST effect's input.
    const firstEffectInput = (
      rack as unknown as { nodes: Map<string, { input: MockGain }> }
    ).nodes.get(EFFECT_ORDER[0])!.input;
    const inputTargets = inputNode.connect.mock.calls.map((c2) => (c2[0] as MockNode).id);
    expect(inputTargets).toContain(firstEffectInput.id);

    // Each effect's output must connect to the next effect's input (in order).
    const nodes = (rack as unknown as { nodes: Map<string, { input: MockGain; output: MockGain }> })
      .nodes;
    for (let i = 0; i < EFFECT_ORDER.length - 1; i++) {
      const cur = nodes.get(EFFECT_ORDER[i])!;
      const next = nodes.get(EFFECT_ORDER[i + 1])!;
      const targets = cur.output.connect.mock.calls.map((c2) => (c2[0] as MockNode).id);
      expect(targets).toContain(next.input.id);
    }

    // Last effect output connects to rack.output.
    const last = nodes.get(EFFECT_ORDER[EFFECT_ORDER.length - 1])!;
    const outId = (rack.output as unknown as MockGain).id;
    const lastTargets = last.output.connect.mock.calls.map((c2) => (c2[0] as MockNode).id);
    expect(lastTargets).toContain(outId);
  });

  it('is idempotent (second init does not rewire)', async () => {
    const c = ctx();
    const rack = new EffectsRack(c);
    await rack.init();
    const createGainCalls = (c.createGain as unknown as ReturnType<typeof vi.fn>).mock.calls.length;
    await rack.init();
    expect((c.createGain as unknown as ReturnType<typeof vi.fn>).mock.calls.length).toBe(
      createGainCalls,
    );
  });
});

describe('EffectsRack enable/disable + params', () => {
  it('disabled effects have wet forced to 0; enabled restores wet', async () => {
    const c = ctx();
    const rack = new EffectsRack(c);
    await rack.init();

    const store = new Store(defaultState());
    rack.bindStore(store);

    // Access the filter node's wetGain via the rack internals.
    const nodes = (rack as unknown as { nodes: Map<string, { output: MockGain }> }).nodes;
    // There are no direct wetGain handles, so verify through a spy on the
    // node's setWet.
    const filterNode = (rack as unknown as { nodes: Map<string, unknown> }).nodes.get('filter') as {
      setWet: (w: number) => void;
    };
    const wetSpy = vi.spyOn(filterNode, 'setWet');

    store.set((s) => {
      s.board.effects.filter.enabled = true;
      s.board.effects.filter.wet = 0.8;
    });
    expect(wetSpy).toHaveBeenLastCalledWith(0.8);

    store.set((s) => {
      s.board.effects.filter.enabled = false;
    });
    expect(wetSpy).toHaveBeenLastCalledWith(0);

    expect(nodes.size).toBe(EFFECT_ORDER.length);
  });

  it('setParam routes to the right node param (filter cutoff -> biquad.frequency)', async () => {
    const c = ctx();
    const rack = new EffectsRack(c);
    await rack.init();

    const filterNode = (
      rack as unknown as { nodes: Map<string, { setParam: (k: string, v: number) => void }> }
    ).nodes.get('filter')!;
    const paramSpy = vi.spyOn(filterNode, 'setParam');

    const store = new Store(defaultState());
    rack.bindStore(store);

    store.set((s) => {
      s.board.effects.filter.params.cutoff = 5000;
    });

    expect(paramSpy).toHaveBeenCalledWith('cutoff', 5000);
  });

  it('ringmod oscillator frequency updates via setParam', async () => {
    const c = ctx();
    const rack = new EffectsRack(c);
    await rack.init();

    const store = new Store(defaultState());
    store.state.board.effects.ringmod.enabled = true;
    rack.bindStore(store);

    store.set((s) => {
      s.board.effects.ringmod.params.frequency = 220;
    });

    // Find the oscillator created during ringmod construction and assert its
    // frequency param was set to 220.
    const oscCalls = (c.createOscillator as unknown as ReturnType<typeof vi.fn>).mock.results;
    const osc = oscCalls[0].value as MockOsc;
    expect(osc.frequency.value).toBe(220);
    expect(osc.start).toHaveBeenCalled();
  });
});

describe('formant shift mapping', () => {
  it('treats shift as SEMITONES (12 -> 2x, -12 -> 0.5x)', async () => {
    const c = ctx();
    const rack = new EffectsRack(c);
    await rack.init();

    // The formant bank is the only bandpass trio; the filter effect's biquad is
    // a lowpass, so select by type rather than by creation order.
    const bands = (c.createBiquadFilter as unknown as ReturnType<typeof vi.fn>).mock.results
      .map((r) => r.value as MockBiquad)
      .filter((b) => b.type === 'bandpass');
    expect(bands.map((b) => b.frequency.value)).toEqual([700, 1220, 2600]);

    const formant = (
      rack as unknown as { nodes: Map<string, { setParam: (k: string, v: number) => void }> }
    ).nodes.get('formant')!;

    formant.setParam('shift', 12);
    expect(bands.map((b) => b.frequency.value)).toEqual([1400, 2440, 5200]);

    formant.setParam('shift', -12);
    expect(bands.map((b) => b.frequency.value)).toEqual([350, 610, 1300]);

    // The endpoints alone do NOT catch the octave/semitone confusion: a
    // mapping that clamped to +/-1 would still agree at +/-12. The middle of the
    // slider is where such a mapping goes wrong, so pin it there.
    formant.setParam('shift', 1);
    expect(bands[0].frequency.value).toBeCloseTo(700 * Math.pow(2, 1 / 12), 6);
    expect(bands[0].frequency.value).toBeCloseTo(741.6, 1); // one semitone up, not an octave

    formant.setParam('shift', 6);
    expect(bands[0].frequency.value).toBeCloseTo(700 * Math.SQRT2, 6);
    expect(bands[2].frequency.value).toBeCloseTo(2600 * Math.SQRT2, 6);

    // Out-of-range input saturates at the octave rather than running away.
    formant.setParam('shift', 400);
    expect(bands.map((b) => b.frequency.value)).toEqual([1400, 2440, 5200]);
  });
});

describe('worklet degradation', () => {
  it('reports bitcrush degraded when there is no worklet support at all', async () => {
    const rack = new EffectsRack(ctx());
    await rack.init();
    expect(rack.degradedEffects()).toEqual(['bitcrush']);
  });

  it('flags degradation and warns ONCE when addModule rejects', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.stubGlobal('AudioWorkletNode', class {});

    const c1 = new MockAudioContext() as unknown as AudioContext & { audioWorklet: unknown };
    const addModule = vi.fn().mockRejectedValue(new Error('module blocked'));
    c1.audioWorklet = { addModule };

    const rack = new EffectsRack(c1 as AudioContext);
    await rack.init();

    expect(addModule).toHaveBeenCalled();
    expect(rack.degradedEffects()).toContain('bitcrush');
    expect(warn).toHaveBeenCalledTimes(1);

    // The warning is once per process, not once per rack.
    const c2 = new MockAudioContext() as unknown as AudioContext & { audioWorklet: unknown };
    c2.audioWorklet = { addModule: vi.fn().mockRejectedValue(new Error('module blocked')) };
    await new EffectsRack(c2 as AudioContext).init();
    expect(warn).toHaveBeenCalledTimes(1);

    warn.mockRestore();
  });
});

describe('EffectsRack.applyEffect dirty-check', () => {
  it('skips node writes when the incoming values are unchanged', async () => {
    const c = ctx();
    const rack = new EffectsRack(c);
    await rack.init();

    const filterNode = (
      rack as unknown as {
        nodes: Map<
          string,
          { setParam: (k: string, v: number) => void; setWet: (w: number) => void }
        >;
      }
    ).nodes.get('filter')!;
    const paramSpy = vi.spyOn(filterNode, 'setParam');
    const wetSpy = vi.spyOn(filterNode, 'setWet');

    const store = new Store(defaultState());
    rack.bindStore(store); // one full apply: cutoff, resonance, type
    const afterFirst = paramSpy.mock.calls.length;
    expect(afterFirst).toBe(3);
    expect(wetSpy).toHaveBeenCalledTimes(1);

    // The store emits on every sequencer step; repeated setTargetAtTime restarts
    // the ramp, so an unchanged value must not reach the node at all.
    store.set(() => {});
    store.set(() => {});
    expect(paramSpy.mock.calls.length).toBe(afterFirst);
    expect(wetSpy).toHaveBeenCalledTimes(1);

    // A real change still lands — and only the key that actually moved.
    store.set((s) => {
      s.board.effects.filter.params.cutoff = 5000;
    });
    expect(paramSpy).toHaveBeenLastCalledWith('cutoff', 5000);
    expect(paramSpy.mock.calls.length).toBe(afterFirst + 1);

    // Enable flips wet without touching params again.
    store.set((s) => {
      s.board.effects.filter.enabled = true;
    });
    expect(wetSpy).toHaveBeenCalledTimes(2);
    expect(paramSpy.mock.calls.length).toBe(afterFirst + 1);
  });
});

describe('non-finite params never reach an AudioParam', () => {
  // A NaN or infinite value on a biquad or gain param silences the whole graph
  // for the rest of the session, so every write must land on a finite number.
  type Node = { setParam: (k: string, v: number) => void; setWet: (w: number) => void };

  async function rig() {
    const c = ctx();
    const rack = new EffectsRack(c);
    await rack.init();
    const nodes = (rack as unknown as { nodes: Map<string, Node> }).nodes;
    const made = <T>(factory: unknown) =>
      (factory as ReturnType<typeof vi.fn>).mock.results.map((r) => r.value as T);
    // Every value any effect has ever written to any AudioParam.
    const writes = () =>
      [c.createGain, c.createBiquadFilter, c.createDelay, c.createOscillator]
        .flatMap((factory) => made<Record<string, unknown>>(factory))
        .flatMap((node) => Object.values(node))
        .filter((p): p is MockParam => typeof (p as MockParam)?.setTargetAtTime === 'function')
        .flatMap((p) => [
          p.value,
          ...(p.setTargetAtTime as ReturnType<typeof vi.fn>).mock.calls.map((a) => a[0]),
        ]);
    return { c, nodes, made, writes };
  }

  it.each([NaN, Infinity, -Infinity])('setParam(%s) falls back to the range floor', async (bad) => {
    const { c, nodes, made, writes } = await rig();
    const biquads = made<MockBiquad>(c.createBiquadFilter);
    const lowpass = biquads.find((b) => b.type === 'lowpass')!;
    const bands = biquads.filter((b) => b.type === 'bandpass');
    const delay = made<MockDelay>(c.createDelay)[0];
    const osc = made<MockOsc>(c.createOscillator)[0];

    nodes.get('filter')!.setParam('cutoff', bad);
    nodes.get('filter')!.setParam('resonance', bad);
    nodes.get('delay')!.setParam('time', bad);
    nodes.get('delay')!.setParam('feedback', bad);
    nodes.get('ringmod')!.setParam('frequency', bad);
    nodes.get('formant')!.setParam('shift', bad);
    for (const node of nodes.values()) node.setParam('bits', bad);

    expect(lowpass.frequency.value).toBe(20);
    expect(lowpass.Q.value).toBe(0.0001);
    expect(delay.delayTime.value).toBe(0);
    expect(osc.frequency.value).toBe(0);
    expect(bands.map((b) => b.frequency.value)).toEqual([350, 610, 1300]); // shift -12
    expect(writes().every(Number.isFinite)).toBe(true);
  });

  it.each([NaN, Infinity, -Infinity])('setWet(%s) never writes a non-finite gain', async (bad) => {
    const { nodes, writes } = await rig();
    for (const node of nodes.values()) node.setWet(bad);
    expect(writes().every(Number.isFinite)).toBe(true);
  });
});
