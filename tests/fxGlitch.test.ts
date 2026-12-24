import { describe, it, expect } from 'vitest';
import {
  GLITCH_BAR_VALUES,
  GLITCH_EFFECTS,
  GLITCH_FREE_MAX,
  GLITCH_FREE_MIN,
  GLITCH_MAX_TARGETS,
  GLITCH_MIN_TARGETS,
  GLITCH_PARAM_RANGES,
  GLITCH_SLOTS,
  GLITCH_WET_RANGE,
  defaultGlitchConfig,
  firstDue,
  glitchInterval,
  glitchUnit,
  mutationPatch,
  planGlitch,
  pollGlitch,
  rangeOf,
  sanitizeGlitchConfig,
  slotKey,
  type GlitchConfig,
  type GlitchMutation,
  type GlitchRange,
} from '../src/audio/fxGlitch';
import { normalizeBoard, serializeBoard } from '../src/board/codec';
import { stepGlitch } from '../src/app/frame';
import {
  EFFECT_ORDER,
  Store,
  defaultEffects,
  defaultSession,
  defaultState,
  type EffectId,
  type EffectState,
} from '../src/state';
import { BEATS_PER_BAR } from '../src/transport/Transport';
import { FxPanel } from '../src/ui/FxPanel';
import { makeRng } from '../src/util/rng';

/** Seeds far apart in the mulberry32 stream, for the statistical assertions. */
const seeds = (n: number): number[] => Array.from({ length: n }, (_, i) => 1000 + i * 7919);

/** A fresh effects map with every effect engaged — the "loud board" fixture. */
function allOn(): Record<EffectId, EffectState> {
  const fx = defaultEffects();
  for (const id of EFFECT_ORDER) fx[id].enabled = true;
  return fx;
}

/** Every mutation a run of `count` seeds produces over one effects map. */
function sample(effects: Record<EffectId, EffectState>, count: number): GlitchMutation[] {
  return seeds(count).flatMap((s) => planGlitch(effects, makeRng(s)));
}

/** The field a mutation names, in the same spelling `slotKey` uses. */
function mutationKey(m: GlitchMutation): string {
  return m.kind === 'param' ? `${m.effect}.params.${m.param}` : `${m.effect}.${m.kind}`;
}

/** What that field currently holds. */
function currentOf(effects: Record<EffectId, EffectState>, m: GlitchMutation): boolean | number {
  const eff = effects[m.effect];
  if (m.kind === 'enabled') return eff.enabled;
  if (m.kind === 'wet') return eff.wet;
  return eff.params[m.param];
}

describe('glitch config', () => {
  it('starts disabled, bar-locked, and at the same feel in either mode', () => {
    const d = defaultGlitchConfig();
    expect(d.enabled).toBe(false);
    expect(d.mode).toBe('bars');
    expect(GLITCH_BAR_VALUES).toContain(d.bars);
    expect(d.seconds).toBeGreaterThanOrEqual(GLITCH_FREE_MIN);
    expect(d.seconds).toBeLessThanOrEqual(GLITCH_FREE_MAX);
    // The two dials start on the same period at the default 120 BPM, so
    // flipping the mode latch does not change how often the rack moves.
    expect((d.bars * BEATS_PER_BAR * 60) / 120).toBe(d.seconds);
  });

  it('hands back a fresh object every call', () => {
    const a = defaultGlitchConfig();
    a.bars = 999;
    expect(defaultGlitchConfig().bars).not.toBe(999);
  });

  it('answers junk with the defaults instead of throwing', () => {
    const d = defaultGlitchConfig();
    for (const junk of [
      null,
      undefined,
      0,
      1,
      'bars',
      true,
      [],
      [1, 2],
      NaN,
      () => 0,
      Symbol('x'),
    ]) {
      expect(sanitizeGlitchConfig(junk), String(junk?.toString?.() ?? junk)).toEqual(d);
    }
  });

  it('keeps the fields it can read and defaults the ones it cannot', () => {
    expect(sanitizeGlitchConfig({ enabled: true, mode: 'free', bars: 4, seconds: 12 })).toEqual({
      enabled: true,
      mode: 'free',
      bars: 4,
      seconds: 12,
    });
    // A half-read object keeps its good half.
    expect(
      sanitizeGlitchConfig({ enabled: true, mode: 'sideways', bars: 'four', seconds: null }),
    ).toEqual({ ...defaultGlitchConfig(), enabled: true });
  });

  it('refuses a truthy non-boolean for the latch', () => {
    // 'yes' and 1 are the shapes a hand-edited payload arrives in, and an
    // enable that was never typed is the one field that starts making noise.
    for (const junk of ['yes', 1, 'true', {}]) {
      expect(sanitizeGlitchConfig({ enabled: junk }).enabled, String(junk)).toBe(false);
    }
    expect(sanitizeGlitchConfig({ enabled: false }).enabled).toBe(false);
  });

  it('is case-sensitive about the mode, as the codec is about every enum', () => {
    expect(sanitizeGlitchConfig({ mode: 'BARS' }).mode).toBe('bars');
    expect(sanitizeGlitchConfig({ mode: 'FREE' }).mode).toBe('bars');
    expect(sanitizeGlitchConfig({ mode: 'free' }).mode).toBe('free');
  });

  it('snaps the bar dial onto its ladder and never off the ends', () => {
    for (const v of GLITCH_BAR_VALUES) expect(sanitizeGlitchConfig({ bars: v }).bars).toBe(v);
    // Ties go to the lower entry, matching the codec's `nearest`.
    expect(sanitizeGlitchConfig({ bars: 3 }).bars).toBe(2);
    expect(sanitizeGlitchConfig({ bars: 3.1 }).bars).toBe(4);
    expect(sanitizeGlitchConfig({ bars: 1e9 }).bars).toBe(Math.max(...GLITCH_BAR_VALUES));
    expect(sanitizeGlitchConfig({ bars: -1e9 }).bars).toBe(Math.min(...GLITCH_BAR_VALUES));
    for (const junk of [NaN, Infinity, -Infinity, '4', null]) {
      expect(GLITCH_BAR_VALUES, String(junk)).toContain(sanitizeGlitchConfig({ bars: junk }).bars);
    }
  });

  it('clamps the free dial to a period a rack can survive', () => {
    expect(sanitizeGlitchConfig({ seconds: 0 }).seconds).toBe(GLITCH_FREE_MIN);
    expect(sanitizeGlitchConfig({ seconds: -40 }).seconds).toBe(GLITCH_FREE_MIN);
    expect(sanitizeGlitchConfig({ seconds: 1e9 }).seconds).toBe(GLITCH_FREE_MAX);
    expect(sanitizeGlitchConfig({ seconds: 7.5 }).seconds).toBe(7.5);
    for (const junk of [NaN, Infinity, -Infinity, '3']) {
      const { seconds } = sanitizeGlitchConfig({ seconds: junk });
      expect(seconds, String(junk)).toBeGreaterThanOrEqual(GLITCH_FREE_MIN);
      expect(seconds, String(junk)).toBeLessThanOrEqual(GLITCH_FREE_MAX);
    }
  });

  it('is idempotent, so a re-sanitized config is the same config', () => {
    for (const input of [
      {},
      { bars: 3 },
      { seconds: 1e9 },
      { mode: 'free', enabled: true },
      { enabled: 'yes', bars: NaN, seconds: -1, mode: 7 },
    ]) {
      const once = sanitizeGlitchConfig(input);
      expect(sanitizeGlitchConfig(once)).toEqual(once);
    }
  });

  it('ignores keys it does not know, including inherited ones', () => {
    const carrier = Object.create({ enabled: true, bars: 8 }) as Record<string, unknown>;
    carrier.seconds = 9;
    const out = sanitizeGlitchConfig(carrier);
    expect(out.seconds).toBe(9);
    // Inherited values are not the user's config; only own keys count.
    expect(out.enabled).toBe(false);
    expect(out.bars).toBe(defaultGlitchConfig().bars);
    expect(Object.keys(out).sort()).toEqual(['bars', 'enabled', 'mode', 'seconds']);
    expect(sanitizeGlitchConfig({ nonsense: 1, __proto__: { enabled: true } }).enabled).toBe(false);
  });
});

/** Every mutable field, flattened, so a table can be walked in one loop. */
const RANGE_TABLE: Array<{ id: EffectId; key: string | null; range: GlitchRange }> =
  EFFECT_ORDER.flatMap((id) => [
    { id, key: null, range: GLITCH_WET_RANGE },
    ...Object.entries(GLITCH_PARAM_RANGES[id]).map(([key, range]) => ({ id, key, range })),
  ]);

describe('glitch ranges agree with the codec', () => {
  it('names exactly the parameters an effect actually has', () => {
    // Derived from the shipped defaults, so a new parameter that nobody added
    // a range for shows up here rather than as an unclamped mutation.
    const defaults = defaultEffects();
    for (const id of EFFECT_ORDER) {
      expect(Object.keys(GLITCH_PARAM_RANGES[id]).sort(), id).toEqual(
        Object.keys(defaults[id].params).sort(),
      );
    }
  });

  it('walks the effects in the rack order, without importing it', () => {
    // The module reads its own table's key order instead of `EFFECT_ORDER`,
    // because state.ts imports it for the session config and a runtime import
    // back would be a boot-time cycle (see GLITCH_EFFECTS). This is what stops
    // the local copy drifting: same effects, same audible chain order.
    expect(GLITCH_EFFECTS).toEqual(EFFECT_ORDER);
    expect(Object.keys(GLITCH_PARAM_RANGES)).toEqual(EFFECT_ORDER);
  });

  it('clamps to the same bounds the codec clamps to', () => {
    // The codec's `EFFECT_PARAM_RANGES` is module-private, so agreement is
    // pinned through its BEHAVIOUR: a value pushed far past each rail comes
    // back sitting exactly on the rail this module believes in.
    for (const { id, key, range } of RANGE_TABLE) {
      const under =
        key === null ? { wet: range.min - 1000 } : { params: { [key]: range.min - 1000 } };
      const over =
        key === null ? { wet: range.max + 1000 } : { params: { [key]: range.max + 1000 } };
      const read = (patch: unknown): number => {
        const eff = normalizeBoard({ effects: { [id]: patch } }).effects[id];
        return key === null ? eff.wet : eff.params[key];
      };
      const name = `${id}.${key ?? 'wet'}`;
      expect(read(under), `${name} floor`).toBe(range.min);
      expect(read(over), `${name} ceiling`).toBe(range.max);
    }
  });

  it('lands every rail on the step grid, so a snap can reach both ends', () => {
    for (const { id, key, range } of RANGE_TABLE) {
      const name = `${id}.${key ?? 'wet'}`;
      expect(range.min, name).toBeLessThan(range.max);
      expect(range.step, name).toBeGreaterThan(0);
      const steps = (range.max - range.min) / range.step;
      expect(Math.abs(steps - Math.round(steps)), name).toBeLessThan(1e-9);
    }
  });

  it('gives a range to every slot but the enable latches', () => {
    for (const slot of GLITCH_SLOTS) {
      const range = rangeOf(slot);
      if (slot.kind === 'enabled') expect(range, slotKey(slot)).toBeNull();
      else expect(range, slotKey(slot)).not.toBeNull();
    }
    // One slot per mutable field, plus one latch per effect. Nothing doubled.
    expect(GLITCH_SLOTS.length).toBe(RANGE_TABLE.length + EFFECT_ORDER.length);
    expect(new Set(GLITCH_SLOTS.map(slotKey)).size).toBe(GLITCH_SLOTS.length);
  });
});

describe('glitch ranges agree with the rack', () => {
  /** The rack's own sliders, read off a real panel rather than described. */
  function rackSliders(): Map<string, { min: number; max: number; step: number }> {
    document.body.innerHTML = '<div id="fx"></div>';
    const el = document.getElementById('fx')!;
    const store = new Store(defaultState());
    const panel = new FxPanel(el, store, {
      setEffect: () => undefined,
      setMasterGain: () => undefined,
    });
    const out = new Map<string, { min: number; max: number; step: number }>();
    try {
      for (const sec of Array.from(el.querySelectorAll<HTMLElement>('[data-effect]'))) {
        const id = sec.dataset.effect!;
        for (const ctl of Array.from(sec.querySelectorAll<HTMLElement>('.fx__wet, .fx__param'))) {
          const input = ctl.querySelector('input[type=range]') as HTMLInputElement;
          const key = ctl.classList.contains('fx__wet')
            ? `${id}.wet`
            : `${id}.params.${ctl.dataset.param}`;
          out.set(key, {
            min: Number(input.min),
            max: Number(input.max),
            step: Number(input.step),
          });
        }
      }
    } finally {
      panel.destroy();
      document.body.innerHTML = '';
    }
    return out;
  }

  it('mirrors every slider bound and step the rack shows', () => {
    // The rack's `EFFECT_PARAMS` is module-private too, so this walks the built
    // DOM. Landing on the slider's own step is what makes a knob show the value
    // the glitch wrote instead of a rounded neighbour.
    const sliders = rackSliders();
    const covered = new Set<string>();
    for (const { id, key, range } of RANGE_TABLE) {
      const name = key === null ? `${id}.wet` : `${id}.params.${key}`;
      // `filter.type` is a select in the rack, not a slider; covered below.
      if (name === 'filter.params.type') continue;
      const slider = sliders.get(name);
      expect(slider, `${name} has no slider`).toBeDefined();
      expect(slider, name).toEqual({ min: range.min, max: range.max, step: range.step });
      covered.add(name);
    }
    // And nothing the rack exposes is missing from the glitch table.
    expect([...sliders.keys()].filter((k) => !covered.has(k))).toEqual([]);
  });

  it('mirrors the filter type as the whole set of options the rack offers', () => {
    document.body.innerHTML = '<div id="fx"></div>';
    const el = document.getElementById('fx')!;
    const panel = new FxPanel(el, new Store(defaultState()), {
      setEffect: () => undefined,
      setMasterGain: () => undefined,
    });
    const options = Array.from(
      el.querySelectorAll<HTMLOptionElement>('.fx__filter-type option'),
    ).map((o) => o.value);
    panel.destroy();
    document.body.innerHTML = '';

    const range = GLITCH_PARAM_RANGES.filter.type;
    expect(options.length).toBeGreaterThan(1);
    // Every option is reachable, and nothing outside them is.
    const reachable: string[] = [];
    for (let v = range.min; v <= range.max + 1e-9; v += range.step) reachable.push(String(v));
    expect(reachable).toEqual(options);
  });
});

describe('planGlitch', () => {
  it('repeats exactly under one seed and diverges under another', () => {
    const fx = allOn();
    expect(planGlitch(fx, makeRng(2024))).toEqual(planGlitch(fx, makeRng(2024)));
    const signatures = new Set(seeds(40).map((s) => JSON.stringify(planGlitch(fx, makeRng(s)))));
    expect(signatures.size).toBeGreaterThan(35);
  });

  it('picks one to three targets, never none and never four', () => {
    const counts = new Set<number>();
    for (const fx of [defaultEffects(), allOn()]) {
      for (const seed of seeds(400)) {
        const plan = planGlitch(fx, makeRng(seed));
        expect(plan.length).toBeGreaterThanOrEqual(GLITCH_MIN_TARGETS);
        expect(plan.length).toBeLessThanOrEqual(GLITCH_MAX_TARGETS);
        counts.add(plan.length);
      }
    }
    // All three sizes actually occur — "may update multiple params at once".
    expect([...counts].sort()).toEqual([1, 2, 3]);
  });

  it('never names the same field twice in one event', () => {
    // Two writes to one field inside a single event is one wasted target and a
    // knob that jumps twice in a frame.
    for (const fx of [defaultEffects(), allOn()]) {
      for (const seed of seeds(500)) {
        const keys = planGlitch(fx, makeRng(seed)).map(mutationKey);
        expect(new Set(keys).size, `seed ${seed}`).toBe(keys.length);
      }
    }
  });

  it('keeps every value inside its range and on its step', () => {
    for (const fx of [defaultEffects(), allOn()]) {
      for (const m of sample(fx, 600)) {
        if (m.kind === 'enabled') {
          expect(typeof m.value).toBe('boolean');
          continue;
        }
        const range = m.kind === 'wet' ? GLITCH_WET_RANGE : GLITCH_PARAM_RANGES[m.effect][m.param];
        const name = mutationKey(m);
        expect(Number.isFinite(m.value), name).toBe(true);
        expect(m.value, name).toBeGreaterThanOrEqual(range.min);
        expect(m.value, name).toBeLessThanOrEqual(range.max);
        const steps = (m.value - range.min) / range.step;
        expect(Math.abs(steps - Math.round(steps)), `${name} = ${m.value}`).toBeLessThan(1e-9);
      }
    }
  });

  it('writes numbers the readout can show, not binary residue', () => {
    // 0.1 * 57 is 5.700000000000001, and the rack's numeric readout would show
    // every digit of it.
    for (const m of sample(allOn(), 300)) {
      if (m.kind === 'enabled') continue;
      expect(String(m.value).replace('-', '').length, String(m.value)).toBeLessThanOrEqual(8);
    }
  });

  it('survives the codec untouched, so nothing it writes can be clamped away', () => {
    // The end-to-end form of the range pin: a whole plan applied to a board and
    // normalized comes back as the board the plan asked for.
    const board = normalizeBoard({});
    for (const id of EFFECT_ORDER) board.effects[id].enabled = true;
    for (const seed of seeds(200)) {
      for (const m of planGlitch(board.effects, makeRng(seed))) {
        Object.assign(board.effects[m.effect], mutationPatch(m, board.effects[m.effect]));
      }
      expect(normalizeBoard(board).effects, `seed ${seed}`).toEqual(board.effects);
    }
  });

  it('always changes the field it names', () => {
    // A mutation that writes back the value already there is a wasted event: a
    // knob that does not move and an autosave for nothing.
    for (const fx of [defaultEffects(), allOn()]) {
      for (const seed of seeds(600)) {
        for (const m of planGlitch(fx, makeRng(seed))) {
          expect(m.value, `seed ${seed} ${mutationKey(m)}`).not.toBe(currentOf(fx, m));
        }
      }
    }
  });

  it('flips an enable latch both ways', () => {
    const off = sample(defaultEffects(), 200).filter((m) => m.kind === 'enabled');
    const on = sample(allOn(), 200).filter((m) => m.kind === 'enabled');
    expect(off.length).toBeGreaterThan(20);
    expect(on.length).toBeGreaterThan(20);
    // The value is the opposite of what the board holds, so a bypassed rack
    // switches on and a fully engaged one switches off.
    expect(off.every((m) => m.value === true)).toBe(true);
    expect(on.every((m) => m.value === false)).toBe(true);
  });

  it('leaves the effects map it was given untouched', () => {
    const fx = allOn();
    const before = structuredClone(fx);
    for (const seed of seeds(50)) planGlitch(fx, makeRng(seed));
    expect(fx).toEqual(before);
  });

  it('reaches every slot, and hammers none of them', () => {
    // With the whole rack engaged the draw is uniform, so this is the honest
    // test of "no dead targets": a slot that can never be picked shows up as a
    // zero, and one that dominates shows up against the even share.
    const picks = sample(allOn(), 3000).map(mutationKey);
    const counts = new Map<string, number>();
    for (const key of picks) counts.set(key, (counts.get(key) ?? 0) + 1);
    const missing = GLITCH_SLOTS.map(slotKey).filter((k) => !counts.has(k));
    expect(missing).toEqual([]);
    expect(counts.size).toBe(GLITCH_SLOTS.length);
    const even = 1 / GLITCH_SLOTS.length;
    for (const [key, n] of counts) {
      expect(n / picks.length, key).toBeGreaterThan(even * 0.5);
      expect(n / picks.length, key).toBeLessThan(even * 2);
    }
  });

  it('turns effects on before it fiddles with a rack nobody can hear', () => {
    // A parameter nudge on a bypassed effect makes no sound, so a dry board
    // would arm the mode and then appear to do nothing for several events.
    const dry = sample(defaultEffects(), 800);
    const wet = sample(allOn(), 800);
    const share = (ms: GlitchMutation[]): number =>
      ms.filter((m) => m.kind === 'enabled').length / ms.length;
    expect(share(dry)).toBeGreaterThan(0.6);
    expect(share(wet)).toBeLessThan(0.35);
    // A bias, not a filter: a bypassed effect's parameters still drift, so the
    // rack is already somewhere new by the time its latch comes back on.
    expect(dry.some((m) => m.kind !== 'enabled')).toBe(true);
  });

  it('drifts the parameters of the one effect that is engaged', () => {
    // The mixed case the two fixtures above miss: weights are per effect, not
    // global, so an engaged effect's parameters must outrank a bypassed one's.
    const fx = defaultEffects();
    fx.filter.enabled = true;
    const params = sample(fx, 800).filter((m) => m.kind !== 'enabled');
    const onFilter = params.filter((m) => m.effect === 'filter').length / params.length;
    // Four of the twenty parameter slots are the filter's; weighted, it takes
    // far more than its even share.
    expect(onFilter).toBeGreaterThan(0.5);
  });

  it('repairs a value that was out of range rather than mutating from it', () => {
    // A NaN or a wild number can only get into `board.effects` by a code path
    // that skipped the codec, but a mutation computed from one would put a NaN
    // into a biquad, which silences the whole graph permanently.
    const fx = allOn();
    fx.filter.params.cutoff = Number.NaN;
    fx.filter.params.resonance = 1e9;
    fx.reverb.params.decay = -1e9;
    fx.delay.wet = Number.POSITIVE_INFINITY;
    for (const m of sample(fx, 400)) {
      if (m.kind === 'enabled') continue;
      const range = m.kind === 'wet' ? GLITCH_WET_RANGE : GLITCH_PARAM_RANGES[m.effect][m.param];
      expect(Number.isFinite(m.value), mutationKey(m)).toBe(true);
      expect(m.value, mutationKey(m)).toBeGreaterThanOrEqual(range.min);
      expect(m.value, mutationKey(m)).toBeLessThanOrEqual(range.max);
    }
  });

  it('walks off a rail instead of piling up against it', () => {
    // A random walk that CLAMPS collapses every nudge heading off the end onto
    // the same value: with a quarter-range nudge that is a third of all events
    // landing on exactly one step inside the rail, which reads as a stuck knob
    // rather than a moving one. Reflection folds them back into the range.
    //
    // Sticking to the rail ITSELF is not what this measures — the no-op guard
    // would hide that — so the assertion is about where the crowd goes.
    const range = GLITCH_PARAM_RANGES.filter.cutoff;
    const cutoffs = (effects: Record<EffectId, EffectState>): number[] =>
      sample(effects, 900)
        .filter((m) => m.kind === 'param' && m.effect === 'filter' && m.param === 'cutoff')
        .map((m) => (m as { value: number }).value);

    for (const rail of [range.min, range.max]) {
      const fx = allOn();
      fx.filter.params.cutoff = rail;
      const values = cutoffs(fx);
      const at = `from ${rail}`;
      expect(values.length, at).toBeGreaterThan(30);
      expect(Math.min(...values), at).toBeGreaterThanOrEqual(range.min);
      expect(Math.max(...values), at).toBeLessThanOrEqual(range.max);
      expect(
        values.every((v) => v !== rail),
        at,
      ).toBe(true);
      const neighbour = rail === range.min ? range.min + range.step : range.max - range.step;
      expect(
        values.filter((v) => v === neighbour).length / values.length,
        `${at} to ${neighbour}`,
      ).toBeLessThan(0.1);
    }
  });

  it('moves a three-position parameter by a whole position', () => {
    // `filter.type` has two steps of headroom in total, so a nudge sized as a
    // fraction of the range would round back to where it started every time.
    const fx = allOn();
    for (const start of [0, 1, 2]) {
      fx.filter.params.type = start;
      const values = sample(fx, 500)
        .filter((m) => m.kind === 'param' && m.effect === 'filter' && m.param === 'type')
        .map((m) => (m as { value: number }).value);
      expect(values.length, `start ${start}`).toBeGreaterThan(10);
      expect(
        values.every((v) => Number.isInteger(v) && v >= 0 && v <= 2),
        `start ${start}`,
      ).toBe(true);
      expect(
        values.every((v) => v !== start),
        `start ${start}`,
      ).toBe(true);
    }
  });
});

describe('mutationPatch', () => {
  const eff = (): EffectState => ({
    enabled: false,
    wet: 0.5,
    params: { cutoff: 1800, resonance: 6, type: 0 },
  });

  it('patches a latch and a wet mix on their own', () => {
    expect(mutationPatch({ effect: 'filter', kind: 'enabled', value: true }, eff())).toEqual({
      enabled: true,
    });
    expect(mutationPatch({ effect: 'filter', kind: 'wet', value: 0.25 }, eff())).toEqual({
      wet: 0.25,
    });
  });

  it('sends the whole params map so siblings cannot be dropped en route', () => {
    // Same contract the rack's own sliders keep: the patch is correct whether
    // the action merges or replaces.
    const patch = mutationPatch(
      { effect: 'filter', kind: 'param', param: 'cutoff', value: 400 },
      eff(),
    );
    expect(patch).toEqual({ params: { cutoff: 400, resonance: 6, type: 0 } });
  });

  it('does not write through to the effect it read', () => {
    const current = eff();
    mutationPatch({ effect: 'filter', kind: 'param', param: 'cutoff', value: 400 }, current);
    expect(current.params.cutoff).toBe(1800);
  });
});

/** A live rack over a real store, torn down by the caller. */
function mountRack(): { el: HTMLElement; store: Store; panel: FxPanel; effects: number } {
  document.body.innerHTML = '<div id="fx"></div>';
  const el = document.getElementById('fx')!;
  const store = new Store(defaultState());
  const effects: EffectId[] = [];
  const panel = new FxPanel(el, store, {
    setEffect: (id) => effects.push(id),
    setMasterGain: () => undefined,
  });
  return { el, store, panel, effects: effects.length };
}

const glitchOf = (store: Store): GlitchConfig => store.state.session.glitch;
const ctl = <T extends HTMLElement>(el: HTMLElement, sel: string): T => el.querySelector<T>(sel)!;
/** Drive a control the way a person does: set the value, then fire its event. */
function set(input: HTMLInputElement | HTMLSelectElement, value: string, event: string): void {
  input.value = value;
  input.dispatchEvent(new Event(event, { bubbles: true }));
}

describe('session glitch config', () => {
  it('arrives on every fresh session, disarmed', () => {
    expect(defaultSession().glitch).toEqual(defaultGlitchConfig());
    expect(defaultState().session.glitch.enabled).toBe(false);
  });

  it('gives each session its own config object', () => {
    // Session state is rebuilt per session; a shared object would let one
    // board's arming follow the next one in.
    expect(defaultSession().glitch).not.toBe(defaultSession().glitch);
  });

  it('stays out of the board, so no persisted format gains a field', () => {
    // The frozen formats are the whole reason this is session state. The board
    // carries the EFFECTS a glitch moves, never the thing moving them.
    expect(JSON.parse(serializeBoard(defaultState().board))).not.toHaveProperty('glitch');
    expect(Object.keys(normalizeBoard({ glitch: { enabled: true } }))).not.toContain('glitch');
  });
});

describe('FxPanel GLITCH DRIVE section', () => {
  it('adds one rack-wide section without becoming an effect', () => {
    // The range pin walks `[data-effect]`; a glitch section that looked like an
    // effect would join that walk and ask for ranges it does not have.
    const { el, panel } = mountRack();
    const sec = ctl(el, '.fx__glitch');
    expect(sec).toBeTruthy();
    expect(sec.dataset.effect).toBeUndefined();
    expect(el.querySelectorAll('[data-effect]')).toHaveLength(EFFECT_ORDER.length);
    expect(sec.querySelector('.ctl-section__title')?.textContent).toBe('GLITCH DRIVE');
    // Last of the per-effect sections, beside OUTPUT.
    const sections = Array.from(el.querySelectorAll('.fx__grid > .ctl-section'));
    expect(sections.indexOf(sec)).toBe(EFFECT_ORDER.length);
    panel.destroy();
  });

  it('arms and disarms the mode from its latch', () => {
    const { el, store, panel } = mountRack();
    const input = ctl<HTMLInputElement>(el, '.fx__glitch-enable input');
    expect(glitchOf(store).enabled).toBe(false);
    input.checked = true;
    input.dispatchEvent(new Event('change', { bubbles: true }));
    expect(glitchOf(store).enabled).toBe(true);
    input.checked = false;
    input.dispatchEvent(new Event('change', { bubbles: true }));
    expect(glitchOf(store).enabled).toBe(false);
    panel.destroy();
  });

  it('writes the mode and swaps which rate dial is on screen', () => {
    const { el, store, panel } = mountRack();
    const bars = ctl(el, '.fx__glitch-bars');
    const seconds = ctl(el, '.fx__glitch-seconds');
    // BAR LOCK is the default, so the ladder is up and the period dial is not.
    expect(glitchOf(store).mode).toBe('bars');
    expect(bars.hidden).toBe(false);
    expect(seconds.hidden).toBe(true);

    set(ctl<HTMLSelectElement>(el, '.fx__glitch-mode select'), 'free', 'change');
    expect(glitchOf(store).mode).toBe('free');
    expect(bars.hidden).toBe(true);
    expect(seconds.hidden).toBe(false);
    panel.destroy();
  });

  it('offers exactly the bar ladder, labelled, and writes the rung picked', () => {
    const { el, store, panel } = mountRack();
    const select = ctl<HTMLSelectElement>(el, '.fx__glitch-bars select');
    expect(Array.from(select.options).map((o) => o.value)).toEqual(GLITCH_BAR_VALUES.map(String));
    expect(Array.from(select.options).map((o) => o.textContent)).toEqual([
      'HALF BAR',
      '1 BAR',
      '2 BARS',
      '4 BARS',
      '8 BARS',
      '16 BARS',
    ]);
    for (const rung of GLITCH_BAR_VALUES) {
      set(select, String(rung), 'change');
      expect(glitchOf(store).bars, String(rung)).toBe(rung);
    }
    panel.destroy();
  });

  it('bounds the period dial to the free-run range and writes it', () => {
    const { el, store, panel } = mountRack();
    const input = ctl<HTMLInputElement>(el, '.fx__glitch-seconds input');
    expect(Number(input.min)).toBe(GLITCH_FREE_MIN);
    expect(Number(input.max)).toBe(GLITCH_FREE_MAX);
    set(input, '12.5', 'input');
    expect(glitchOf(store).seconds).toBe(12.5);
    panel.destroy();
  });

  it('sanitizes what it stores, so the session can never hold a junk rate', () => {
    // A select handed a value none of its options carry reports an EMPTY
    // string, which is the one junk value these controls really can produce —
    // `Number('')` is 0, and a zero-bar interval is a cursor that fires every
    // frame. The slider cannot get here: a range input clamps its own value
    // before the handler ever sees it, which is why this goes through the
    // ladder instead.
    const { el, store, panel } = mountRack();
    const bars = ctl<HTMLSelectElement>(el, '.fx__glitch-bars select');
    set(bars, '99', 'change');
    expect(bars.value).toBe(''); // the junk really reached the handler
    expect(GLITCH_BAR_VALUES).toContain(glitchOf(store).bars);
    expect(glitchOf(store)).toEqual(sanitizeGlitchConfig(glitchOf(store)));

    const mode = ctl<HTMLSelectElement>(el, '.fx__glitch-mode select');
    set(mode, 'sideways', 'change');
    expect(['bars', 'free']).toContain(glitchOf(store).mode);
    panel.destroy();
  });

  it('tracks a config changed from outside the panel', () => {
    // The wiring and a future keyboard binding write the same session field,
    // and the controls have to follow — this is the store subscription, not a
    // local echo of the click.
    const { el, store, panel } = mountRack();
    store.set((s) => {
      s.session.glitch = { enabled: true, mode: 'free', bars: 8, seconds: 30 };
    });
    expect(ctl<HTMLInputElement>(el, '.fx__glitch-enable input').checked).toBe(true);
    expect(ctl<HTMLSelectElement>(el, '.fx__glitch-mode select').value).toBe('free');
    expect(ctl<HTMLSelectElement>(el, '.fx__glitch-bars select').value).toBe('8');
    expect(ctl<HTMLInputElement>(el, '.fx__glitch-seconds input').value).toBe('30');
    expect(ctl(el, '.fx__glitch-bars').hidden).toBe(true);
    panel.destroy();
  });

  it('touches no board state, so arming the mode is not an edit', () => {
    const { el, store, panel } = mountRack();
    const before = structuredClone(store.state.board);
    ctl<HTMLInputElement>(el, '.fx__glitch-enable input').checked = true;
    ctl<HTMLInputElement>(el, '.fx__glitch-enable input').dispatchEvent(
      new Event('change', { bubbles: true }),
    );
    set(ctl<HTMLSelectElement>(el, '.fx__glitch-mode select'), 'free', 'change');
    expect(store.state.board).toEqual(before);
    panel.destroy();
  });

  it("keeps every rack control's visible word inside its accessible name (WCAG 2.5.3)", () => {
    // Voice control matches what the user can SEE: a knob captioned EVERY whose
    // accessible name says "interval in bars" cannot be reached by saying
    // "click every". Swept across the WHOLE rack rather than the glitch section
    // alone, so the section that introduced the rule also protects its
    // neighbours — the transport bar pins the same rule on its own buttons.
    //
    // Containment, not `startsWith`: the rack's convention is to prefix the
    // section name ("SPECTRAL FILTER CUTOFF Hz"), which the transport bar's
    // bare buttons have no need of. Case-insensitive, because speech engines
    // are — "ENGAGE" is answered by "OVERDRIVE engaged".
    //
    // The whole panel, both kinds of naming: the factory-built controls, whose
    // caption is a label span beside an input, and the two buttons in the rack
    // head, which are captioned and named by hand.
    const { el, panel } = mountRack();
    const named: Array<{ caption: string; name: string | null }> = [];

    const controls = Array.from(el.querySelectorAll<HTMLElement>('.ctl'));
    for (const control of controls) {
      named.push({
        caption:
          control
            .querySelector('.ctl-slider__label, .ctl-select__label, .ctl-toggle__label')
            ?.textContent?.trim() ?? '',
        name: control.querySelector('input, select')?.getAttribute('aria-label') ?? null,
      });
    }
    const buttons = Array.from(el.querySelectorAll<HTMLButtonElement>('.fx__head button'));
    for (const button of buttons) {
      named.push({
        caption: button.textContent?.trim() ?? '',
        name: button.getAttribute('aria-label'),
      });
    }

    const offenders: string[] = [];
    let exempt = 0;
    for (const { caption, name } of named) {
      if (name === null) {
        offenders.push(`"${caption}" has no accessible name at all`);
        continue;
      }
      // A caption of pure symbol — the close button's ✕ — is an icon, not a
      // text label, so 2.5.3 has nothing to match it against. Every such
      // control still needs a name, which the branch above already required.
      if (!/[a-z0-9]/i.test(caption)) {
        exempt++;
        continue;
      }
      if (!name.trim().toLowerCase().includes(caption.toLowerCase())) {
        offenders.push(`"${caption}" not in "${name}"`);
      }
    }
    expect(offenders).toEqual([]);

    // Guards against a vacuous pass: an empty query, or a selector that stopped
    // matching, would otherwise sail through with nothing to report.
    expect(controls.length).toBeGreaterThan(20);
    expect(buttons).toHaveLength(2);
    // Exactly one icon-only control, and it is the close button. If ✕ ever
    // gains a word, this drops to zero and the sweep starts holding it too.
    expect(exempt).toBe(1);
    expect(ctl(el, '.fx__close').textContent).toBe('✕');
    panel.destroy();
  });

  it('adds no hop to the Escape dismissal chain', () => {
    // The section lives INSIDE the rack, so one press from inside
    // it closes the rack itself — it must not need a press of its own first.
    const { el, store, panel } = mountRack();
    store.set((s) => {
      s.session.fxOpen = true;
    });
    ctl<HTMLSelectElement>(el, '.fx__glitch-mode select').focus();
    const esc = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
    document.dispatchEvent(esc);
    expect(store.state.session.fxOpen).toBe(false);
    expect(esc.defaultPrevented).toBe(true);
    panel.destroy();
  });
});

const bars = (n: number, enabled = true): GlitchConfig => ({
  ...defaultGlitchConfig(),
  enabled,
  mode: 'bars',
  bars: n,
});
const free = (s: number, enabled = true): GlitchConfig => ({
  ...defaultGlitchConfig(),
  enabled,
  mode: 'free',
  seconds: s,
});

describe('glitch rate model', () => {
  it('names the unit each mode counts in', () => {
    expect(glitchUnit(bars(2))).toBe('beats');
    expect(glitchUnit(free(2))).toBe('seconds');
  });

  it('measures a bar interval in beats and a free one in seconds', () => {
    expect(glitchInterval(bars(1))).toBe(BEATS_PER_BAR);
    expect(glitchInterval(bars(0.5))).toBe(BEATS_PER_BAR / 2);
    expect(glitchInterval(bars(8))).toBe(8 * BEATS_PER_BAR);
    expect(glitchInterval(free(0.25))).toBe(0.25);
  });

  it('refuses to turn a junk dial into a cursor that never fires', () => {
    // A NaN due compares false against everything, so the mode would arm and
    // then sit silent for the session.
    for (const junk of [NaN, Infinity, -Infinity, 0, -4]) {
      expect(glitchInterval({ ...bars(2), bars: junk }), `bars ${junk}`).toBeGreaterThan(0);
      expect(glitchInterval({ ...free(2), seconds: junk }), `seconds ${junk}`).toBeGreaterThan(0);
    }
  });

  it('puts the first bar-locked event on the absolute grid', () => {
    // Absolute, like every other grid in the app: two things counting bars
    // always agree about where a bar starts, whenever they were armed.
    expect(firstDue(bars(1), 0)).toBe(4);
    expect(firstDue(bars(1), 3.9)).toBe(4);
    expect(firstDue(bars(1), 4)).toBe(8);
    expect(firstDue(bars(1), 4.1)).toBe(8);
    expect(firstDue(bars(2), 9)).toBe(16);
    expect(firstDue(bars(0.5), 5)).toBe(6);
  });

  it('puts the first free event one period from now', () => {
    expect(firstDue(free(3), 10)).toBe(13);
    expect(firstDue(free(0.25), 0)).toBe(0.25);
  });

  it('holds a null cursor while the mode is off', () => {
    expect(pollGlitch(bars(2, false), 8, 4)).toEqual({ fire: false, due: null });
    expect(pollGlitch(free(2, false), 8, 4)).toEqual({ fire: false, due: null });
  });

  it('seeds an empty cursor without firing on the spot', () => {
    // Arming the mode must not fire immediately: the first event belongs on
    // the grid, not on the frame the latch was clicked.
    expect(pollGlitch(bars(1), null, 2)).toEqual({ fire: false, due: 4 });
    expect(pollGlitch(free(5), null, 100)).toEqual({ fire: false, due: 105 });
    expect(pollGlitch(bars(1), NaN, 2)).toEqual({ fire: false, due: 4 });
  });

  it('waits until the cursor is reached', () => {
    expect(pollGlitch(bars(1), 8, 7.999)).toEqual({ fire: false, due: 8 });
    expect(pollGlitch(free(2), 8, 7.999)).toEqual({ fire: false, due: 8 });
  });

  it('fires on the boundary and re-grids a bar-locked cursor', () => {
    expect(pollGlitch(bars(1), 8, 8)).toEqual({ fire: true, due: 12 });
    expect(pollGlitch(bars(1), 8, 8.01)).toEqual({ fire: true, due: 12 });
    expect(pollGlitch(bars(2), 16, 16)).toEqual({ fire: true, due: 24 });
  });

  it('keeps a free cursor in phase across a run of polls', () => {
    // Advanced from the CURSOR, not from the clock, so a period of 0.25s does
    // not accumulate a frame of error every event.
    let due: number | null = firstDue(free(0.25), 0);
    const fired: number[] = [];
    // Positions computed, not accumulated: a clock the app reads off an
    // AudioContext does not drift, and neither should the fixture.
    for (let frame = 0; frame <= 600; frame++) {
      const poll = pollGlitch(free(0.25), due, frame / 60);
      due = poll.due;
      if (poll.fire) fired.push(frame / 60);
    }
    expect(fired.length).toBe(40);
    expect(due).toBe(10.25);
    // Forty events over ten seconds, each exactly a period after the last.
    expect(fired.map((t, i) => t - i * 0.25)).toEqual(fired.map(() => 0.25));
  });

  it('lands every bar-locked event on a multiple of the interval', () => {
    let due: number | null = null;
    const fired: number[] = [];
    for (let beat = 0; beat <= 64; beat += 0.37) {
      const poll = pollGlitch(bars(1), due, beat);
      due = poll.due;
      if (poll.fire) fired.push(beat);
    }
    expect(fired.length).toBeGreaterThan(10);
    // The cursor only ever sits on the grid; the beats it FIRES on are whatever
    // the poll cadence happens to be, which is the wiring's business.
    expect(due! % BEATS_PER_BAR).toBe(0);
  });

  it('fires once after a stall instead of emptying the backlog into one frame', () => {
    // A backgrounded tab hands back a clock that jumped minutes. Ninety events
    // in one frame would be ninety store writes and a rack full of noise.
    expect(pollGlitch(bars(1), 8, 400)).toEqual({ fire: true, due: 404 });
    const stalled = pollGlitch(free(1), 8, 400);
    expect(stalled.fire).toBe(true);
    expect(stalled.due).toBe(401);
  });

  it('re-seeds when the dial moves the cursor further away than a whole period', () => {
    // Turning 8 BARS down to 1 leaves a cursor thirty beats out; without this
    // the new rate would not be heard until the old one came round.
    expect(pollGlitch(bars(1), 32, 1)).toEqual({ fire: false, due: 4 });
    expect(pollGlitch(free(2), 90, 10)).toEqual({ fire: false, due: 12 });
    // Turning it UP does not re-seed: the next event lands early, once, and
    // the grid takes over from there.
    expect(pollGlitch(bars(8), 4, 3)).toEqual({ fire: false, due: 4 });
  });

  it('re-seeds when the clock moves backwards under it', () => {
    // `nudgePhaseTo` slides the beat grid, and a tempo change re-anchors it, so
    // the beat a cursor was written against can be behind the clock's new one.
    expect(pollGlitch(bars(1), 40, 2)).toEqual({ fire: false, due: 4 });
  });

  it('drops the cursor rather than trusting a broken clock', () => {
    for (const now of [NaN, Infinity, -Infinity]) {
      expect(pollGlitch(bars(1), 8, now), String(now)).toEqual({ fire: false, due: null });
    }
  });

  it('is the same cursor whichever clock drives it', () => {
    // `stepGlitch` only chooses a clock and a running rule; the arithmetic
    // underneath is `pollGlitch`'s, so the two must agree exactly.
    const clock = { beat: 8, seconds: 8 };
    const unwrap = (s: { fire: boolean; cursor: { due: number } | null }) => ({
      fire: s.fire,
      due: s.cursor?.due ?? null,
    });
    const b = stepGlitch(bars(1), { due: 8, mode: 'bars' }, true, clock);
    const f = stepGlitch(free(2), { due: 8, mode: 'free' }, true, clock);
    expect(unwrap(b)).toEqual(pollGlitch(bars(1), 8, 8));
    expect(unwrap(f)).toEqual(pollGlitch(free(2), 8, 8));
  });

  it('runs the two modes off the same cursor arithmetic at every ladder entry', () => {
    for (const n of GLITCH_BAR_VALUES) {
      const interval = n * BEATS_PER_BAR;
      const first = firstDue(bars(n), 0);
      expect(first, `${n} bars`).toBe(interval);
      expect(pollGlitch(bars(n), first, first), `${n} bars`).toEqual({
        fire: true,
        due: interval * 2,
      });
    }
  });
});

describe("stepGlitch — the sweep's glitch step", () => {
  const clock = (beat: number, seconds: number): { beat: number; seconds: number } => ({
    beat,
    seconds,
  });
  const inBars = (due: number) => ({ due, mode: 'bars' as const });
  const inSeconds = (due: number) => ({ due, mode: 'free' as const });

  it('does nothing at all while the mode is disarmed', () => {
    for (const mode of ['bars', 'free'] as const) {
      const off = { ...defaultGlitchConfig(), mode, enabled: false };
      const cursor = { due: 8, mode };
      expect(stepGlitch(off, cursor, true, clock(99, 99)), mode).toEqual({
        fire: false,
        cursor: null,
      });
    }
  });

  it('counts BAR LOCK in beats and FREE RUN in seconds', () => {
    // The clocks are deliberately far apart, so reading the wrong one cannot
    // pass by coincidence.
    expect(stepGlitch(bars(1), inBars(4), true, clock(4, 900))).toEqual({
      fire: true,
      cursor: inBars(8),
    });
    expect(stepGlitch(free(1), inSeconds(4), true, clock(900, 4))).toEqual({
      fire: true,
      cursor: inSeconds(5),
    });
  });

  it('pauses BAR LOCK with the transport and drops its cursor', () => {
    // A bar-locked glitch is a beat-loop as far as STOP is
    // concerned. Dropping the cursor rather than freezing it is what stops a
    // long stop from firing a backlog the moment PLAY comes back.
    const off = { fire: false, cursor: null };
    expect(stepGlitch(bars(1), inBars(8), false, clock(8, 8))).toEqual(off);
    expect(stepGlitch(bars(1), inBars(8), false, clock(400, 400))).toEqual(off);
    // And on resume the next event lands on the grid, not immediately.
    expect(stepGlitch(bars(1), null, true, clock(9, 9))).toEqual({
      fire: false,
      cursor: inBars(12),
    });
  });

  it('keeps FREE RUN going through a STOP, like a free-running loop', () => {
    expect(stepGlitch(free(2), inSeconds(8), false, clock(0, 8))).toEqual({
      fire: true,
      cursor: inSeconds(10),
    });
    expect(stepGlitch(free(2), inSeconds(8), false, clock(0, 7))).toEqual({
      fire: false,
      cursor: inSeconds(8),
    });
  });

  it('re-seeds rather than fire when the mode latch flips under a running cursor', () => {
    // 100 s into a set at 120 BPM is beat 200. FREE RUN's cursor says 104
    // SECONDS; read as beats, 104 is long overdue, and the rack mutated on the
    // click instead of on a bar line.
    const before = stepGlitch(free(4), null, true, clock(200, 100));
    expect(before).toEqual({ fire: false, cursor: inSeconds(104) });
    const flipped = stepGlitch(bars(2), before.cursor, true, clock(200.03, 100.016));
    expect(flipped).toEqual({ fire: false, cursor: inBars(208) });
    // And the other way: at 60 BPM beat and second counts run level, so a BAR
    // LOCK cursor of 208 beats read as seconds on a clock at 208.01 is due by
    // the same mistake. It re-seeds a whole free period out instead.
    const slow = stepGlitch(bars(1), inBars(208), true, clock(207.9, 207.9));
    expect(slow).toEqual({ fire: false, cursor: inBars(208) });
    const back = stepGlitch(free(4), slow.cursor, true, clock(208.01, 208.01));
    expect(back).toEqual({ fire: false, cursor: inSeconds(212.01) });
  });

  it('drives a whole bar-locked run without drifting off the grid', () => {
    // The wiring's real shape: one cursor, carried frame to frame, with the
    // transport stopping in the middle of it.
    const cfg = bars(1);
    let cursor: { due: number; mode: 'bars' | 'free' } | null = null;
    const fired: number[] = [];
    for (let frame = 0; frame <= 480; frame++) {
      const beat = frame / 30; // 120bpm at 60fps
      const playing = beat < 5 || beat >= 9; // stopped for four beats
      const step = stepGlitch(cfg, cursor, playing, clock(beat, beat));
      cursor = step.cursor;
      if (step.fire) fired.push(beat);
    }
    // Every event landed on or just after a bar line, and the stop swallowed
    // the one at beat 8 rather than banking it.
    expect(fired.every((b) => b % 4 < 0.05)).toBe(true);
    expect(fired).not.toContain(8);
    expect(fired.length).toBeGreaterThan(2);
  });
});
