/**
 * The brain of the FX GLITCH mode: what to mutate, and when.
 *
 * The rack is a fixed set of knobs. This module turns them on its own: every so
 * often it picks one to three at random (enable latches and continuous
 * parameters together) and moves each one somewhere new but legal. Nothing here
 * touches a store, a DOM node or an AudioContext. It is two pure halves that the
 * caller composes:
 *
 *  - A rate model. `pollGlitch` answers "is an event due?" against a cursor the
 *    caller holds. It works in beats (BARS mode, tempo-locked to the absolute
 *    bar grid) or in seconds (FREE mode, running off any monotonic clock). It
 *    never reads a clock itself; the caller feeds it `transport.beatAt()` or
 *    `ctx.currentTime`.
 *  - A planner. `planGlitch` turns an rng and the current effects state into a
 *    list of mutations, and `mutationPatch` turns one of those into the patch
 *    the normal `setEffect` path takes, so the rack's knobs track a glitch
 *    exactly as they track a hand on a slider, and autosave coalesces the same
 *    way.
 *
 * They are separate because the caller owns the clocks and the store, and a
 * "glitch now" gesture is `planGlitch` with no rate model at all.
 *
 * Seeded throughout via util/rng, so a plan is reproducible from a seed and the
 * tests can assert exact output.
 */

import type { EffectId, EffectState } from '../state';
import { BEATS_PER_BAR } from '../transport/Transport';
import type { Rng } from '../util/rng';

function isObj(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function num(v: unknown, fallback: number): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : fallback;
}

function clamp(n: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, n));
}

/** Closest entry of a fixed value ladder; ties go to the lower entry. */
function nearest(values: readonly number[], v: number): number {
  let best = values[0];
  let bestDist = Math.abs(v - best);
  for (const candidate of values) {
    const dist = Math.abs(v - candidate);
    if (dist < bestDist) {
      best = candidate;
      bestDist = dist;
    }
  }
  return best;
}

/** What a mutable field may hold, and the grid its values land on. */
export interface GlitchRange {
  min: number;
  max: number;
  step: number;
}

/**
 * Per-effect parameter ranges, mirrored here because the two tables they come
 * from are module-private:
 *
 *  - `min`/`max` are `EFFECT_PARAM_RANGES` in src/board/codec.ts. Those bounds
 *    are a safety boundary: an unclamped `reverb.decay` makes `buildImpulse`
 *    allocate a multi-hundred-megabyte impulse response, and an unclamped
 *    `filter.resonance` puts a non-finite Q into a biquad and silences the graph
 *    permanently. A mutation outside them would be the bug the codec exists to
 *    stop.
 *  - `step` is the slider grid in `EFFECT_PARAMS` in src/ui/FxPanel.ts, which
 *    cannot be imported without dragging the DOM into a pure module. Landing on
 *    it makes the rack's knob show the value the glitch actually wrote instead
 *    of a rounded neighbour.
 *
 * tests/fxGlitch.test.ts pins both against the real thing: the bounds by
 * pushing values past each rail through `normalizeBoard`, the steps by building
 * an FxPanel and reading its inputs.
 *
 * `filter.type` is an index into the biquad types rather than a continuous
 * parameter (the rack shows it as a select), which its step of 1 over a
 * three-wide range expresses. See `nextValue`, which moves a parameter that
 * narrow by a whole position.
 */
export const GLITCH_PARAM_RANGES: Record<EffectId, Record<string, GlitchRange>> = {
  drive: { amount: { min: 0, max: 1, step: 0.01 } },
  bitcrush: { bits: { min: 1, max: 16, step: 1 }, reduction: { min: 1, max: 16, step: 1 } },
  ringmod: { frequency: { min: 10, max: 1200, step: 1 } },
  formant: { shift: { min: -12, max: 12, step: 1 } },
  filter: {
    cutoff: { min: 60, max: 12000, step: 10 },
    resonance: { min: 0, max: 24, step: 0.5 },
    type: { min: 0, max: 2, step: 1 },
  },
  delay: { time: { min: 0, max: 1, step: 0.01 }, feedback: { min: 0, max: 0.95, step: 0.01 } },
  reverb: { size: { min: 0, max: 1, step: 0.01 }, decay: { min: 0.1, max: 8, step: 0.1 } },
};

/** Wet/dry mix, which every effect carries outside its `params` map. */
export const GLITCH_WET_RANGE: GlitchRange = { min: 0, max: 1, step: 0.01 };

/** One field the glitch may move. */
export type GlitchSlot =
  | { effect: EffectId; kind: 'enabled' }
  | { effect: EffectId; kind: 'wet' }
  | { effect: EffectId; kind: 'param'; param: string };

/**
 * The effects this module moves, in the rack's audible chain order.
 *
 * Read off the range table's own key order rather than imported from
 * `EFFECT_ORDER`, deliberately. state.ts imports this module for the session's
 * glitch config, so a runtime import back into state.ts would close a cycle,
 * and a line like this one, which reads an imported binding while state.ts is
 * still evaluating its own body, would hit `EFFECT_ORDER` in its temporal dead
 * zone and throw at boot rather than at build. Type-only imports are erased and
 * stay safe.
 *
 * tests/fxGlitch.test.ts pins this list against `EFFECT_ORDER`, order included,
 * so the two cannot drift apart.
 */
export const GLITCH_EFFECTS = Object.keys(GLITCH_PARAM_RANGES) as EffectId[];

/**
 * Every slot in the rack, derived from that list and the range table rather
 * than written out, so a new effect or parameter joins the draw as soon as it
 * has a range.
 */
export const GLITCH_SLOTS: readonly GlitchSlot[] = GLITCH_EFFECTS.flatMap(
  (effect): GlitchSlot[] => [
    { effect, kind: 'enabled' },
    { effect, kind: 'wet' },
    ...Object.keys(GLITCH_PARAM_RANGES[effect]).map((param): GlitchSlot => ({
      effect,
      kind: 'param',
      param,
    })),
  ],
);

/** A slot's identity, for logging and for tests that count coverage. */
export function slotKey(slot: GlitchSlot): string {
  return slot.kind === 'param'
    ? `${slot.effect}.params.${slot.param}`
    : `${slot.effect}.${slot.kind}`;
}

/** The range a slot's value lives in; `null` for the enable latches. */
export function rangeOf(slot: GlitchSlot): GlitchRange | null {
  if (slot.kind === 'enabled') return null;
  if (slot.kind === 'wet') return GLITCH_WET_RANGE;
  return GLITCH_PARAM_RANGES[slot.effect][slot.param] ?? null;
}

export type GlitchMode = 'bars' | 'free';

/**
 * Bars between events in BARS mode. Half a bar is the every-two-beats flutter
 * that reads as an effect rather than as automation, and 16 bars is a slow
 * drift that lasts a whole section without wearing out.
 */
export const GLITCH_BAR_VALUES = [0.5, 1, 2, 4, 8, 16] as const;

/**
 * Free-run period bounds, in seconds. Below a quarter second this is a
 * modulation source rather than a glitch, and above a minute it is
 * indistinguishable from nothing happening.
 */
export const GLITCH_FREE_MIN = 0.25;
export const GLITCH_FREE_MAX = 60;

/** Targets per event: several parameters may change at once, within bounds. */
export const GLITCH_MIN_TARGETS = 1;
export const GLITCH_MAX_TARGETS = 3;

export interface GlitchConfig {
  enabled: boolean;
  mode: GlitchMode;
  /** BARS mode: bars between events. One of `GLITCH_BAR_VALUES`. */
  bars: number;
  /** FREE mode: seconds between events, `GLITCH_FREE_MIN`…`GLITCH_FREE_MAX`. */
  seconds: number;
}

/**
 * Both dials are kept, rather than one field reinterpreted per mode the way
 * `PadLoop` reinterprets `value`, so flipping the mode latch and back returns
 * the dial you set. The config is session state, so the second number costs no
 * persisted format.
 *
 * The defaults meet at the same period: two bars at the default 120 BPM is four
 * seconds, so the mode latch changes what the rate is locked to and not how
 * often the rack moves.
 */
export function defaultGlitchConfig(): GlitchConfig {
  return { enabled: false, mode: 'bars', bars: 2, seconds: 4 };
}

/** Merge arbitrary input over the defaults. Any input yields a complete config; it never throws. */
export function sanitizeGlitchConfig(input: unknown): GlitchConfig {
  const base = defaultGlitchConfig();
  if (!isObj(input)) return base;
  const own = (key: string): unknown =>
    Object.prototype.hasOwnProperty.call(input, key) ? input[key] : undefined;
  const mode = own('mode');
  return {
    // Only a real boolean arms this. 'yes' and 1 are what a hand-edited payload
    // carries, and an enable nobody typed is the one field that makes noise.
    enabled: own('enabled') === true,
    mode: mode === 'bars' || mode === 'free' ? mode : base.mode,
    bars: nearest(GLITCH_BAR_VALUES, num(own('bars'), base.bars)),
    seconds: clamp(num(own('seconds'), base.seconds), GLITCH_FREE_MIN, GLITCH_FREE_MAX),
  };
}

/** Which clock a config's cursor is counted against. */
export function glitchUnit(config: GlitchConfig): 'beats' | 'seconds' {
  return config.mode === 'free' ? 'seconds' : 'beats';
}

/**
 * How far apart two events are, in that unit. Guarded rather than trusting the
 * config: a junk dial would make a NaN cursor, which compares false against
 * everything, so the mode would arm and then never fire again.
 */
export function glitchInterval(config: GlitchConfig): number {
  const raw = config.mode === 'free' ? config.seconds : config.bars * BEATS_PER_BAR;
  if (Number.isFinite(raw) && raw > 0) return raw;
  const base = defaultGlitchConfig();
  return config.mode === 'free' ? base.seconds : base.bars * BEATS_PER_BAR;
}

/**
 * Guard so a position sitting exactly on a boundary, or a hair past it after
 * float error, advances to the next slot. Mirrors `Transport.nextGrid`, which
 * is the same arithmetic on the same beat grid.
 */
const GRID_EPSILON = 1e-6;
/** Float-equality slack on "has the cursor been reached". */
const DUE_EPSILON = 1e-9;

/** The first event position strictly after `after`. */
function nextSlot(config: GlitchConfig, after: number): number {
  const interval = glitchInterval(config);
  if (config.mode === 'free') return after + interval;
  // BARS is absolute, counted from beat 0 like every other grid in the app, so
  // the glitch lands on the same bar lines as the loops and the sequencer
  // however long after the transport started it was armed.
  return (Math.floor(after / interval + GRID_EPSILON) + 1) * interval;
}

/** Where a freshly armed cursor belongs, given the clock reads `now`. */
export function firstDue(config: GlitchConfig, now: number): number {
  return nextSlot(config, now);
}

export interface GlitchPoll {
  /** Fire one event now. */
  fire: boolean;
  /** The cursor to hold until the next poll; `null` means "not running". */
  due: number | null;
}

/**
 * Advance the cursor against the clock. The caller holds `due` between polls
 * and does nothing else: catching up, re-seeding and stopping are all decided
 * here.
 *
 * Three rules beyond the obvious one:
 *
 *  - A cursor further out than a whole interval is stale and re-seeds. That one
 *    rule covers a dial turned down (8 bars to 1 leaves a cursor thirty beats
 *    away, and the new rate must be audible now), a tempo change or a
 *    `nudgePhaseTo` sliding the beat grid under it, and a transport that
 *    restarted behind the cursor. Turning the dial up is deliberately not
 *    re-seeded: the next event lands early, once, and the new grid takes over.
 *  - A backlog collapses to a single event. A backgrounded tab hands back a
 *    clock that jumped minutes, and ninety events in one frame would be ninety
 *    store writes.
 *  - Disabled clears the cursor rather than freezing it, so re-arming puts the
 *    first event back on the grid instead of firing on the click.
 */
export function pollGlitch(config: GlitchConfig, due: number | null, now: number): GlitchPoll {
  if (!config.enabled || !Number.isFinite(now)) return { fire: false, due: null };

  const interval = glitchInterval(config);
  if (due === null || !Number.isFinite(due) || due > now + interval + DUE_EPSILON) {
    return { fire: false, due: firstDue(config, now) };
  }
  if (now + DUE_EPSILON < due) return { fire: false, due };

  if (config.mode === 'free') {
    // Advance from the cursor, not from the clock, so a short period does not
    // accumulate a frame of error every event, unless the clock has already
    // run past the next slot (a stall).
    const next = due + interval;
    return { fire: true, due: next > now ? next : now + interval };
  }
  return { fire: true, due: nextSlot(config, now) };
}

/** One field of the rack, and what the glitch wants it to say. */
export type GlitchMutation =
  | { effect: EffectId; kind: 'enabled'; value: boolean }
  | { effect: EffectId; kind: 'wet'; value: number }
  | { effect: EffectId; kind: 'param'; param: string; value: number };

/**
 * The patch for one mutation, shaped for `actions.setEffect(effect, patch)`.
 *
 * A parameter write carries the whole merged params map, the same contract the
 * rack's own sliders keep, so the patch is correct whether the action merges or
 * replaces and sibling values cannot be dropped.
 */
export function mutationPatch(m: GlitchMutation, current: EffectState): Partial<EffectState> {
  if (m.kind === 'enabled') return { enabled: m.value };
  if (m.kind === 'wet') return { wet: m.value };
  return { params: { ...current.params, [m.param]: m.value } };
}

/**
 * Draw weights. An enable latch is always worth picking, since flipping one is
 * the most audible thing this mode can do, while a parameter is worth much less
 * on a bypassed effect, because nudging a knob nothing is listening to makes no
 * sound. Without that split, a dry board (every board at boot) would spend
 * three quarters of its events inaudibly and the mode would look broken for the
 * first half minute.
 *
 * It is a bias, not a filter: a bypassed effect's parameters still drift, so it
 * is already somewhere new by the time its latch comes back on.
 */
const WEIGHT_LATCH = 1;
const WEIGHT_LIVE = 1;
const WEIGHT_DORMANT = 0.15;

function slotWeight(slot: GlitchSlot, effects: Record<EffectId, EffectState>): number {
  if (slot.kind === 'enabled') return WEIGHT_LATCH;
  return effects[slot.effect]?.enabled ? WEIGHT_LIVE : WEIGHT_DORMANT;
}

/** How much of a range one nudge may cover, before reflection. */
const NUDGE_SPAN = 0.25;
/** How often a value teleports across its whole range instead of nudging. */
const JUMP_CHANCE = 0.3;

/**
 * Fold a value back off the rail it overshot.
 *
 * A random walk that clamps piles up on its ends (a cutoff that reaches 60Hz
 * would spend half its life there), and a rail is where a parameter is least
 * interesting. One fold is always enough: the nudge is a quarter of the range
 * and starts inside it, so it cannot overshoot both ends.
 */
function reflect(v: number, range: GlitchRange): number {
  if (v > range.max) return range.max - (v - range.max);
  if (v < range.min) return range.min + (range.min - v);
  return v;
}

/** The nearest legal value on `range`'s step grid. */
function snap(v: number, range: GlitchRange): number {
  const steps = Math.round((v - range.min) / range.step);
  const on = range.min + steps * range.step;
  // Strip binary residue: 0.1 * 79 is 7.900000000000001, and the rack's numeric
  // readout would show every digit. Every step in the table is a plain decimal,
  // so six places is exact for all of them.
  return clamp(Math.round(on * 1e6) / 1e6, range.min, range.max);
}

/** One whole step away from `from`, turning back at the rails. */
function stepFrom(from: number, up: boolean, range: GlitchRange): number {
  const dir = up ? 1 : -1;
  const ahead = snap(from + dir * range.step, range);
  return ahead === from ? snap(from - dir * range.step, range) : ahead;
}

/**
 * Somewhere new inside `range`, mostly near where the value already is.
 *
 * The value is read back off the board rather than remembered, so a hand on a
 * slider and a glitch take turns on the same knob instead of fighting over it.
 * A non-finite or out-of-range reading is repaired rather than mutated from:
 * it can only come from a path that skipped the codec, and a NaN reaching a
 * biquad silences the graph for the session.
 */
function nextValue(rng: Rng, range: GlitchRange, current: unknown): number {
  const span = range.max - range.min;
  const from = snap(num(current, range.min + span / 2), range);

  // Fixed-width draw (three numbers whichever branch runs), so which shape a
  // mutation takes never depends on how the board happened to be set.
  const jump = rng.chance(JUMP_CHANCE);
  const roll = rng.next();
  const up = rng.chance(0.5);

  const raw = jump
    ? range.min + roll * span
    : reflect(from + (up ? 1 : -1) * roll * NUDGE_SPAN * span, range);
  const next = snap(raw, range);
  // A parameter only a few steps wide (`filter.type` has two steps of headroom)
  // rounds a fractional nudge straight back to where it started. Writing the
  // value already there would be a knob that does not move and an autosave for
  // nothing, so it moves a whole step instead.
  return next === from ? stepFrom(from, up, range) : next;
}

/** `count` distinct slots, drawn by weight without replacement. */
function drawSlots(rng: Rng, effects: Record<EffectId, EffectState>, count: number): GlitchSlot[] {
  const pool = GLITCH_SLOTS.slice();
  const weights = pool.map((slot) => slotWeight(slot, effects));
  let total = weights.reduce((a, b) => a + b, 0);
  const out: GlitchSlot[] = [];

  for (let n = 0; n < count && pool.length > 0; n++) {
    let r = rng.next() * total;
    // The last entry is the fallback for float drift.
    let at = pool.length - 1;
    for (let i = 0; i < pool.length; i++) {
      r -= weights[i];
      if (r < 0) {
        at = i;
        break;
      }
    }
    out.push(pool[at]);
    total -= weights[at];
    pool.splice(at, 1);
    weights.splice(at, 1);
  }
  return out;
}

function mutate(
  slot: GlitchSlot,
  effects: Record<EffectId, EffectState>,
  rng: Rng,
): GlitchMutation {
  const eff = effects[slot.effect];
  if (slot.kind === 'enabled') {
    // Always the opposite of what the board holds, so an event never writes a
    // latch back onto itself.
    return { effect: slot.effect, kind: 'enabled', value: !eff?.enabled };
  }
  if (slot.kind === 'wet') {
    return { effect: slot.effect, kind: 'wet', value: nextValue(rng, GLITCH_WET_RANGE, eff?.wet) };
  }
  const range = GLITCH_PARAM_RANGES[slot.effect][slot.param];
  return {
    effect: slot.effect,
    kind: 'param',
    param: slot.param,
    value: nextValue(rng, range, eff?.params?.[slot.param]),
  };
}

/**
 * Plan one glitch event: one to three distinct fields of the rack, each with a
 * value that differs from the one it is replacing.
 *
 * Pure: the same effects state and seed give the same plan, and `effects` is
 * only read. The caller applies the result through the normal `setEffect` path
 * (see `mutationPatch`).
 */
export function planGlitch(effects: Record<EffectId, EffectState>, rng: Rng): GlitchMutation[] {
  const count = rng.int(GLITCH_MIN_TARGETS, GLITCH_MAX_TARGETS);
  return drawSlots(rng, effects, count).map((slot) => mutate(slot, effects, rng));
}
