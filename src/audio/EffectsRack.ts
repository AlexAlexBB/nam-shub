/**
 * The ordered, toggleable effects chain that sits between AudioEngine.input and
 * AudioEngine.master.
 *
 * Wiring (built once in `init`):
 *
 *   rackInput → drive → bitcrush → ringmod → formant → filter → delay → reverb → rackOutput
 *
 * The order is EFFECT_ORDER from state. The chain is wired once and never re-wired.
 *
 * Enable/disable is click-free: a disabled effect stays in the graph with its
 * internal wet level forced to 0, so its dry path passes the signal through
 * unchanged. No nodes are connected or disconnected at runtime, which avoids the
 * clicks and ordering hazards of live re-routing. When enabled, the wet level is
 * restored to the state's `wet` value. All gain changes are ramped
 * (setTargetAtTime, inside the EffectNode) so toggles and slider drags are smooth.
 *
 * Integration: after `await rack.init()`, call
 *   audioEngine.setInsert(rack.input, rack.output);
 * then `rack.bindStore(store)` to make it reactive.
 */

import { EFFECT_ORDER, type EffectId, type EffectState, type Store } from '../state';
import { createEffect, type EffectNode } from './effects';

export class EffectsRack {
  /** Entry node — connect AudioEngine.input here. */
  input: GainNode;
  /** Exit node — connect to AudioEngine.master from here. */
  output: GainNode;

  private ctx: AudioContext;
  private nodes = new Map<EffectId, EffectNode>();
  private unsubscribe: (() => void) | null = null;
  private initialized = false;
  /** Last values written to each node, so unchanged ones can be skipped. */
  private lastApplied = new Map<EffectId, { wet: number; params: Record<string, number> }>();

  constructor(ctx: AudioContext) {
    this.ctx = ctx;
    this.input = ctx.createGain();
    this.output = ctx.createGain();
  }

  /**
   * Create every effect (awaiting async ones) and wire them in EFFECT_ORDER.
   * Idempotent: a second call is a no-op.
   */
  async init(): Promise<void> {
    if (this.initialized) return;

    // createEffect may return a node or a Promise<node> (bitcrush is async).
    for (const id of EFFECT_ORDER) {
      const node = await createEffect(this.ctx, id);
      this.nodes.set(id, node);
    }

    let prev: AudioNode = this.input;
    for (const id of EFFECT_ORDER) {
      const node = this.nodes.get(id)!;
      prev.connect(node.input);
      prev = node.output;
    }
    prev.connect(this.output);

    this.initialized = true;
  }

  /** Subscribe to the store and apply effect state to the nodes, starting with the current state. */
  bindStore(store: Store): void {
    const apply = (state: { board: { effects: Record<EffectId, EffectState> } }) => {
      for (const id of EFFECT_ORDER) {
        this.applyEffect(id, state.board.effects[id]);
      }
    };
    apply(store.state);
    this.unsubscribe = store.subscribe((s) => apply(s));
  }

  /**
   * Effects running in a reduced-capability fallback (currently only bitcrush,
   * when its AudioWorklet cannot load). Empty when everything is at full
   * capability. The UI can surface this rather than degrading silently.
   */
  degradedEffects(): EffectId[] {
    return EFFECT_ORDER.filter((id) => this.nodes.get(id)?.degraded === true);
  }

  /**
   * Apply a single effect's enabled / wet / params to its node.
   *
   * Writes are dirty-checked against the last applied snapshot. The store emits
   * on every sequencer step, and each `setTargetAtTime` restarts its ramp from
   * the current value — so re-sending an unchanged param would keep a dragged
   * control perpetually approaching its target without ever settling.
   */
  applyEffect(id: EffectId, eff: EffectState): void {
    const node = this.nodes.get(id);
    if (!node || !eff) return;

    const last = this.lastApplied.get(id);

    // Click-free enable/disable: wet → 0 when disabled, otherwise the wet value.
    const wet = eff.enabled ? eff.wet : 0;
    if (!last || last.wet !== wet) node.setWet(wet);

    const params: Record<string, number> = {};
    for (const key in eff.params) {
      const value = eff.params[key];
      params[key] = value;
      if (!last || last.params[key] !== value) node.setParam(key, value);
    }

    this.lastApplied.set(id, { wet, params });
  }

  /** Tear down: unsubscribe and dispose effect nodes. */
  dispose(): void {
    this.unsubscribe?.();
    this.unsubscribe = null;
    for (const node of this.nodes.values()) node.dispose?.();
    this.nodes.clear();
    // Clear alongside the nodes: a re-init builds fresh nodes that have
    // had nothing written to them yet, so a stale snapshot would suppress
    // their first apply and leave them silently at their construction values.
    this.lastApplied.clear();
    this.initialized = false;
  }
}
