/**
 * The control primitives every panel is built from.
 *
 * Each factory returns a detached element plus a `refresh()` that pulls the
 * current value back out of the app via the caller's `get` closure. Controls
 * never touch the Store directly: the owning panel supplies `get`/`set`, so the
 * same slider works over store state, a pad field or a plain local variable.
 *
 * Feedback loops are the hazard. A control's input handler calls `set()`, which
 * usually ends in `store.set()`, which emits synchronously, which would re-run
 * that control's own `refresh()` and snap the thumb back under the user's
 * finger when the setter clamps or quantizes the value.
 *
 * The suppression is scoped to the one control doing the writing: `writing`
 * holds the originating Sync for the duration of its own `set()`, and
 * `refreshAll` skips exactly those entries. Sibling controls and every other
 * panel's group still refresh on that emission, which keeps cross-panel state
 * consistent (a transport slider must update the grid and the inspector as it
 * moves).
 */

import type { Store } from '../state';

export interface Sync {
  refresh(): void;
}

/** Controls currently inside their own `set` callback. Empty at rest. */
const writing = new Set<Sync>();

/** Run `origin`'s write with `origin`, and only `origin`, guarded. */
function apply(origin: Sync, write: () => void): void {
  writing.add(origin);
  try {
    write();
  } finally {
    writing.delete(origin);
  }
}

/**
 * A collection of controls kept in sync with a Store. Panels build their
 * controls, `add()` each one, then `bind()` once to subscribe and replay.
 */
export class SyncGroup {
  private syncs: Sync[] = [];

  add(s: Sync): void {
    this.syncs.push(s);
  }

  /**
   * Refresh every member except any that is mid-write. At rest `writing` is
   * empty, so a manual call refreshes the whole group.
   */
  refreshAll(): void {
    for (const s of this.syncs) {
      if (writing.has(s)) continue;
      s.refresh();
    }
  }

  /** Replay once, then re-sync on every store emit. Returns unsubscribe. */
  bind(store: Store): () => void {
    this.refreshAll();
    return store.subscribe(() => this.refreshAll());
  }
}

export interface SliderOpts {
  label: string;
  min: number;
  max: number;
  step: number;
  get: () => number;
  set: (v: number) => void;
  format?: (v: number) => string;
}

/** A labelled range slider with a live numeric readout, built on a native range input. */
export function makeSlider(opts: SliderOpts): { el: HTMLElement } & Sync {
  const wrap = document.createElement('label');
  wrap.className = 'ctl ctl-slider';

  const head = document.createElement('div');
  head.className = 'ctl-slider__head';
  const name = document.createElement('span');
  name.className = 'ctl-slider__label';
  name.textContent = opts.label;
  const val = document.createElement('span');
  val.className = 'ctl-slider__val';
  head.append(name, val);

  const input = document.createElement('input');
  input.type = 'range';
  input.min = String(opts.min);
  input.max = String(opts.max);
  input.step = String(opts.step);
  input.className = 'ctl-slider__input';
  input.setAttribute('aria-label', opts.label);

  const fmt =
    opts.format ?? ((v: number): string => (opts.step >= 1 ? String(Math.round(v)) : v.toFixed(2)));

  const refresh = (): void => {
    const v = opts.get();
    input.value = String(v);
    input.setAttribute('aria-valuetext', fmt(v));
    val.textContent = fmt(v);
  };

  // Built before the listener so the handler can name itself as the write's
  // origin, which is the identity a SyncGroup holds.
  const ctl: { el: HTMLElement } & Sync = { el: wrap, refresh };

  input.addEventListener('input', () => {
    const v = parseFloat(input.value);
    apply(ctl, () => opts.set(v));
    input.setAttribute('aria-valuetext', fmt(v));
    val.textContent = fmt(v);
  });

  refresh();
  wrap.append(head, input);
  return ctl;
}

export interface ToggleOpts {
  label: string;
  get: () => boolean;
  set: (v: boolean) => void;
}

/** A checkbox styled as an illuminated indicator switch. */
export function makeToggle(opts: ToggleOpts): { el: HTMLElement } & Sync {
  const wrap = document.createElement('label');
  wrap.className = 'ctl ctl-toggle';

  const input = document.createElement('input');
  input.type = 'checkbox';
  input.className = 'ctl-toggle__input';
  input.setAttribute('aria-label', opts.label);
  const box = document.createElement('span');
  box.className = 'ctl-toggle__box';
  box.setAttribute('aria-hidden', 'true');
  const name = document.createElement('span');
  name.className = 'ctl-toggle__label';
  name.textContent = opts.label;

  const refresh = (): void => {
    input.checked = opts.get();
    wrap.classList.toggle('is-on', input.checked);
  };

  const ctl: { el: HTMLElement } & Sync = { el: wrap, refresh };

  input.addEventListener('change', () => {
    const v = input.checked;
    apply(ctl, () => opts.set(v));
    wrap.classList.toggle('is-on', v);
  });

  refresh();
  wrap.append(input, box, name);
  return ctl;
}

export interface SelectOpts<T extends string> {
  label: string;
  options: [T, string][];
  get: () => T;
  set: (v: T) => void;
}

/** A labelled `<select>`; options are `[value, label]` pairs. */
export function makeSelect<T extends string>(opts: SelectOpts<T>): { el: HTMLElement } & Sync {
  const wrap = document.createElement('label');
  wrap.className = 'ctl ctl-select';

  const name = document.createElement('span');
  name.className = 'ctl-select__label';
  name.textContent = opts.label;

  const select = document.createElement('select');
  select.className = 'ctl-select__el';
  select.setAttribute('aria-label', opts.label);
  for (const [value, text] of opts.options) {
    const opt = document.createElement('option');
    opt.value = value;
    opt.textContent = text;
    select.appendChild(opt);
  }

  const refresh = (): void => {
    select.value = opts.get();
  };

  const ctl: { el: HTMLElement } & Sync = { el: wrap, refresh };

  select.addEventListener('change', () => {
    const v = select.value as T;
    apply(ctl, () => opts.set(v));
  });

  refresh();
  wrap.append(name, select);
  return ctl;
}

export interface ButtonOpts {
  label: string;
  onClick: () => void;
  variant?: 'alert' | 'default';
}

export function makeButton(opts: ButtonOpts): { el: HTMLElement } {
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = opts.variant === 'alert' ? 'ctl-btn ctl-btn--alert' : 'ctl-btn';
  btn.textContent = opts.label;
  btn.addEventListener('click', opts.onClick);
  return { el: btn };
}

/** A titled panel block. */
export function section(title: string, children: HTMLElement[]): HTMLElement {
  const sec = document.createElement('section');
  sec.className = 'ctl-section';
  const h = document.createElement('h2');
  h.className = 'ctl-section__title';
  h.textContent = title;
  sec.appendChild(h);
  sec.append(...children);
  return sec;
}

/** A sub-heading inside a section. */
export function label(text: string): HTMLElement {
  const el = document.createElement('div');
  el.className = 'ctl-grouplabel';
  el.textContent = text;
  return el;
}

/**
 * A second click sooner than this is the tail of a double-click, not a yes.
 * Windows calls anything up to 500 ms a double-click by default.
 */
const DOUBLE_CLICK_MS = 500;

/**
 * What every two-press button shares. Its label is the whole feedback, so
 * it has to be spoken when it changes; and focus leaving it while armed stands
 * it down, the same "I did not mean that" as the menu closing. A pointer that
 * never focused the button (Safari and Firefox on macOS do not focus on click)
 * still has the timeout.
 *
 * Two presses have to be two decisions. A held Enter repeats the click, which
 * would arm, confirm, and on DELETE carry on through the next boards; and a
 * double-click is one gesture. Neither gets as far as the button's handler.
 */
export function wireConfirm(btn: HTMLButtonElement, standDown: () => void): void {
  btn.setAttribute('aria-live', 'polite');
  btn.addEventListener('blur', standDown);
  btn.addEventListener('keydown', (e) => {
    if (e.repeat && (e.key === 'Enter' || e.key === ' ')) e.preventDefault();
  });
  let lastClick = -Infinity;
  btn.addEventListener(
    'click',
    (e) => {
      const gap = e.timeStamp - lastClick;
      lastClick = e.timeStamp;
      // `detail` counts pointer clicks in a run; keyboard clicks carry 0.
      if (e.detail > 1 && gap < DOUBLE_CLICK_MS) e.stopImmediatePropagation();
    },
    { capture: true },
  );
}
