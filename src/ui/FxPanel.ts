/**
 * The master effects rack.
 *
 * A row of the shell on a desktop, between the pad grid and the sequencer
 * drawer, and a bottom sheet over the drawer on a phone. Both shapes are
 * shell.css's; nothing here knows which one it is in.
 *
 * One section per effect in `EFFECT_ORDER` (the audible chain order), each with
 * an ENGAGE latch, a wet/dry fader and that effect's parameters, then GLITCH
 * DRIVE and the master gain, the two sections that act on the whole rack.
 * Every board write leaves through `actions.setEffect` /
 * `actions.setMasterGain`; the panel reads `board.effects` and never mutates it.
 * GLITCH DRIVE is the one exception, because it is session state rather than
 * part of the document (see `setGlitch`).
 *
 * Param writes send the whole merged `params` map rather than a single key, so
 * the patch is correct whether the action merges or replaces.
 *
 * Visibility follows `session.fxOpen` via the `hidden` attribute; the toggle
 * that flips it lives in the transport bar. One subscription covers both that
 * and the control replay, so `SyncGroup.bind` (which would only do the latter,
 * on a second subscription) isn't used.
 */

import {
  GLITCH_BAR_VALUES,
  GLITCH_FREE_MAX,
  GLITCH_FREE_MIN,
  sanitizeGlitchConfig,
  type GlitchConfig,
  type GlitchMode,
} from '../audio/fxGlitch';
import { EFFECT_ORDER, type EffectId, type EffectState, type Store } from '../state';
import { makeButton, makeSelect, makeSlider, makeToggle, section, SyncGroup } from './factory';
import { relabel } from '../util/dom';
import '../styles/transport.css';

/** The effects-facing half of `BoardActions`. */
export interface FxActions {
  setEffect(id: EffectId, patch: Partial<EffectState>): void;
  setMasterGain(gain: number): void;
}

interface ParamSpec {
  key: string;
  label: string;
  min: number;
  max: number;
  step: number;
}

/** The parameters each effect exposes; keys match `defaultEffects()`. */
const EFFECT_PARAMS: Record<EffectId, ParamSpec[]> = {
  drive: [{ key: 'amount', label: 'AMOUNT', min: 0, max: 1, step: 0.01 }],
  bitcrush: [
    { key: 'bits', label: 'BITS', min: 1, max: 16, step: 1 },
    { key: 'reduction', label: 'DOWNSAMPLE', min: 1, max: 16, step: 1 },
  ],
  ringmod: [{ key: 'frequency', label: 'FREQ Hz', min: 10, max: 1200, step: 1 }],
  formant: [{ key: 'shift', label: 'SHIFT st', min: -12, max: 12, step: 1 }],
  filter: [
    { key: 'cutoff', label: 'CUTOFF Hz', min: 60, max: 12000, step: 10 },
    { key: 'resonance', label: 'Q', min: 0, max: 24, step: 0.5 },
  ],
  delay: [
    { key: 'time', label: 'TIME s', min: 0, max: 1, step: 0.01 },
    { key: 'feedback', label: 'FEEDBACK', min: 0, max: 0.95, step: 0.01 },
  ],
  reverb: [
    { key: 'size', label: 'SIZE', min: 0, max: 1, step: 0.01 },
    { key: 'decay', label: 'DECAY s', min: 0.1, max: 8, step: 0.1 },
  ],
};

const EFFECT_LABELS: Record<EffectId, string> = {
  drive: 'OVERDRIVE',
  bitcrush: 'BIT DEGRADE',
  ringmod: 'RING MODULATOR',
  formant: 'FORMANT SHIFT',
  filter: 'SPECTRAL FILTER',
  delay: 'ECHO CHAMBER',
  reverb: 'REVERBERANT SPACE',
};

/** `filter.params.type` is an index into the biquad types (see audio/effects). */
const FILTER_TYPES: [string, string][] = [
  ['0', 'LOWPASS'],
  ['1', 'HIGHPASS'],
  ['2', 'BANDPASS'],
];

/** How the glitch ladder reads on its select. Derived, so a new rung is named. */
function barLabel(n: number): string {
  if (n === 0.5) return 'HALF BAR';
  return n === 1 ? '1 BAR' : `${n} BARS`;
}

export class FxPanel {
  private root: HTMLElement;
  private store: Store;
  private actions: FxActions;

  private syncs = new SyncGroup();
  private unsub: () => void;

  /** Open state as last painted, so the focus handoff runs once per change. */
  private wasOpen = false;
  /** Where focus came from, to be handed back when the rack closes. */
  private returnTo: HTMLElement | null = null;
  /** The glitch rate controls; only the one its mode counts in is shown. */
  private glitchBars: HTMLElement | null = null;
  private glitchSeconds: HTMLElement | null = null;

  /**
   * Escape closes the rack from wherever focus is, since the panel takes focus
   * when it opens. Capture phase and swallowed only while open, so a closed
   * rack leaves the key to the global STOP ALL binding, the same contract the
   * transport bar's menu and the sequencer drawer keep.
   *
   * The rack and the drawer can be open together, and one press must close
   * exactly one of them. `preventDefault` marks the key as answered: the
   * drawer's own listener stands down on it, and so does the global map
   * (keyboard.ts). Marking it, rather than relying on `stopPropagation` alone,
   * makes the registration order of the two capture listeners irrelevant.
   *
   * The rack reads the same mark as well as writing it. The transport bar's
   * overflow menu outranks it: it is nearer the user and claims Escape from
   * `window`, one step earlier in the capture path. Without the check, the menu
   * and the rack both closed on a single press, and an armed POPULATE standing
   * down took the rack with it.
   */
  private onKeyDown = (e: KeyboardEvent): void => {
    if (e.key !== 'Escape' || !this.store.state.session.fxOpen) return;
    if (e.defaultPrevented) return;
    this.close();
    e.preventDefault();
    e.stopPropagation();
  };

  constructor(el: HTMLElement, store: Store, actions: FxActions) {
    this.root = el;
    this.store = store;
    this.actions = actions;

    this.build();
    document.addEventListener('keydown', this.onKeyDown, true);
    this.unsub = store.subscribe(() => this.sync());
    this.sync();
  }

  destroy(): void {
    this.unsub();
    document.removeEventListener('keydown', this.onKeyDown, true);
  }

  private close(): void {
    this.store.set((s) => {
      s.session.fxOpen = false;
    });
  }

  private build(): void {
    this.root.classList.add('fx');
    // A non-modal dialog: dismissed with Escape or its own close button, and
    // the grid stays playable while it is up. It takes room from the grid on a
    // desktop rather than lying over it, and on a phone the close button is one
    // press away.
    this.root.setAttribute('role', 'dialog');
    this.root.setAttribute('aria-label', 'Master effects rack');
    // Focus lands here on open so the name is announced before the controls.
    this.root.tabIndex = -1;

    const head = document.createElement('div');
    head.className = 'fx__head';
    const title = document.createElement('h2');
    title.className = 'fx__title';
    title.textContent = 'MASTER EFFECTS RACK';

    // One gesture back to a dry signal: seven separate ENGAGE switches is a long
    // way to travel when the rack is the reason you cannot hear yourself.
    const bypass = makeButton({
      label: 'BYPASS ALL',
      onClick: () => {
        for (const id of EFFECT_ORDER) this.actions.setEffect(id, { enabled: false });
      },
    }).el;
    bypass.classList.add('fx__bypass');
    // Carries the words on the button, so "click bypass all" reaches it
    // (WCAG 2.5.3); the clause after says what it does. The ✕ beside it needs
    // no such name match, since an icon has no visible words.
    bypass.setAttribute('aria-label', 'BYPASS ALL — bypass every effect');

    const close = document.createElement('button');
    close.type = 'button';
    close.className = 'ctl-btn fx__close';
    close.textContent = '✕';
    close.setAttribute('aria-label', 'Close the effects rack');
    close.addEventListener('click', () => this.close());
    head.append(title, bypass, close);

    const grid = document.createElement('div');
    grid.className = 'fx__grid';
    for (const id of EFFECT_ORDER) grid.appendChild(this.effectSection(id));
    // Last, beside OUTPUT: the two sections that act on the whole rack belong
    // together, after the chain they operate on.
    grid.appendChild(this.glitchSection());
    grid.appendChild(this.masterSection());

    this.root.replaceChildren(head, grid);
  }

  private effectSection(id: EffectId): HTMLElement {
    const name = EFFECT_LABELS[id];
    const eff = (): EffectState => this.store.state.board.effects[id];

    const enable = makeToggle({
      label: 'ENGAGE',
      get: () => eff().enabled,
      set: (v) => this.actions.setEffect(id, { enabled: v }),
    });
    enable.el.classList.add('fx__enable');
    relabel(enable.el, `${name} engaged`);
    this.syncs.add(enable);

    const wet = makeSlider({
      label: 'WET',
      min: 0,
      max: 1,
      step: 0.01,
      get: () => eff().wet,
      set: (v) => this.actions.setEffect(id, { wet: v }),
      format: (v) => `${Math.round(v * 100)}%`,
    });
    wet.el.classList.add('fx__wet');
    relabel(wet.el, `${name} wet mix`);
    this.syncs.add(wet);

    const children: HTMLElement[] = [enable.el, wet.el];

    for (const p of EFFECT_PARAMS[id]) {
      const ctl = makeSlider({
        label: p.label,
        min: p.min,
        max: p.max,
        step: p.step,
        get: () => eff().params[p.key] ?? 0,
        set: (v) => this.patchParam(id, p.key, v),
      });
      ctl.el.classList.add('fx__param');
      ctl.el.dataset.param = p.key;
      relabel(ctl.el, `${name} ${p.label}`);
      this.syncs.add(ctl);
      children.push(ctl.el);
    }

    if (id === 'filter') {
      const type = makeSelect({
        label: 'TYPE',
        options: FILTER_TYPES,
        get: () => String(Math.round(eff().params.type ?? 0)),
        set: (v) => this.patchParam(id, 'type', Number(v)),
      });
      type.el.classList.add('fx__filter-type');
      relabel(type.el, `${name} type`);
      this.syncs.add(type);
      children.push(type.el);
    }

    const sec = section(name, children);
    sec.classList.add('fx__effect');
    sec.dataset.effect = id;
    return sec;
  }

  /** Send the whole params map so sibling values can't be dropped en route. */
  private patchParam(id: EffectId, key: string, value: number): void {
    this.actions.setEffect(id, {
      params: { ...this.store.state.board.effects[id].params, [key]: value },
    });
  }

  /**
   * GLITCH DRIVE: the rack turning its own knobs.
   *
   * An arming latch and a rate, in the two modes loops already use: BAR LOCK is
   * tempo-locked and pauses with the transport, FREE RUN keeps going without
   * it. Only the dial the current mode counts in is on screen; showing a bar
   * ladder in seconds mode invites setting a number that does nothing, which
   * is also why the Inspector hides a loop's offset in seconds mode.
   *
   * This is a section of the rack, not a surface of its own: it adds no Escape
   * handler and so no hop to the dismissal chain. Escape inside these controls
   * closes the rack, as it does from any other knob.
   */
  private glitchSection(): HTMLElement {
    const cfg = (): GlitchConfig => this.store.state.session.glitch;

    const enable = makeToggle({
      label: 'ENGAGE',
      get: () => cfg().enabled,
      set: (v) => this.setGlitch({ enabled: v }),
    });
    enable.el.classList.add('fx__enable', 'fx__glitch-enable');
    // Each name carries its control's visible caption, prefixed with the
    // section as every effect's does ("OVERDRIVE AMOUNT"), because voice control
    // matches what the user can see: a knob captioned EVERY whose name said only
    // "interval in bars" would answer to nothing anyone could say (WCAG 2.5.3).
    // The trailing clause is where the unit goes instead.
    relabel(enable.el, 'GLITCH DRIVE engaged');
    this.syncs.add(enable);

    const mode = makeSelect<GlitchMode>({
      label: 'MODE',
      options: [
        ['bars', 'BAR LOCK'],
        ['free', 'FREE RUN'],
      ],
      get: () => cfg().mode,
      set: (v) => this.setGlitch({ mode: v }),
    });
    mode.el.classList.add('fx__glitch-mode');
    relabel(mode.el, 'GLITCH DRIVE MODE, bar lock or free run');
    this.syncs.add(mode);

    const bars = makeSelect({
      label: 'EVERY',
      options: GLITCH_BAR_VALUES.map((n): [string, string] => [String(n), barLabel(n)]),
      get: () => String(cfg().bars),
      set: (v) => this.setGlitch({ bars: Number(v) }),
    });
    bars.el.classList.add('fx__glitch-bars');
    relabel(bars.el, 'GLITCH DRIVE EVERY, in bars');
    this.syncs.add(bars);

    const seconds = makeSlider({
      label: 'PERIOD',
      min: GLITCH_FREE_MIN,
      max: GLITCH_FREE_MAX,
      step: 0.25,
      get: () => cfg().seconds,
      set: (v) => this.setGlitch({ seconds: v }),
      format: (v) => `${v}s`,
    });
    seconds.el.classList.add('fx__glitch-seconds');
    relabel(seconds.el, 'GLITCH DRIVE PERIOD, in seconds');
    this.syncs.add(seconds);

    this.glitchBars = bars.el;
    this.glitchSeconds = seconds.el;

    const sec = section('GLITCH DRIVE', [enable.el, mode.el, bars.el, seconds.el]);
    sec.classList.add('fx__glitch');
    return sec;
  }

  /**
   * The one write in this panel that does not leave through `actions`: the
   * glitch config is session state, not part of the board document, so there is
   * no board action to carry it and nothing to autosave. Sanitized on the way
   * in, so the store holds a legal value whatever a control hands over.
   */
  private setGlitch(patch: Partial<GlitchConfig>): void {
    this.store.set((s) => {
      s.session.glitch = sanitizeGlitchConfig({ ...s.session.glitch, ...patch });
    });
  }

  private masterSection(): HTMLElement {
    const master = makeSlider({
      label: 'MASTER GAIN',
      min: 0,
      max: 1,
      step: 0.01,
      get: () => this.store.state.board.masterGain,
      set: (v) => this.actions.setMasterGain(v),
      format: (v) => `${Math.round(v * 100)}%`,
    });
    master.el.classList.add('ctl-slider--big', 'fx__master');
    this.syncs.add(master);

    const sec = section('OUTPUT', [master.el]);
    sec.classList.add('fx__output');
    return sec;
  }

  private sync(): void {
    const doc = this.root.ownerDocument;
    const open = this.store.state.session.fxOpen;
    // Read before the visibility flip: hiding a subtree that holds focus makes
    // the browser move focus to the body, erasing the fact we need.
    const heldFocus = this.root.contains(doc.activeElement);

    this.root.hidden = !open;
    this.syncs.refreshAll();

    // Whichever rate dial the glitch mode does not count in leaves the panel.
    const mode = this.store.state.session.glitch.mode;
    if (this.glitchBars) this.glitchBars.hidden = mode !== 'bars';
    if (this.glitchSeconds) this.glitchSeconds.hidden = mode !== 'free';

    if (open === this.wasOpen) return;
    this.wasOpen = open;

    if (open) {
      // Whatever opened the rack gets focus back when it closes, normally the
      // FX latch in the transport bar.
      const from = doc.activeElement;
      this.returnTo = from instanceof HTMLElement && from !== doc.body ? from : null;
      this.root.focus();
      return;
    }
    // Only when the rack still had focus to give; the user may have clicked
    // away, and yanking them back would be worse than doing nothing.
    if (heldFocus && this.returnTo?.isConnected) this.returnTo.focus();
    this.returnTo = null;
  }
}
