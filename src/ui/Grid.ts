/**
 * The 4x4 pad grid, the instrument's playing surface.
 *
 * Sixteen buttons are built once and then repainted in place from the store.
 * Only the active bank is on screen, so slot 0 is `p0` in bank 0 and `p32` in
 * bank 2 while the key hint stays `1`: hints are positional, pad ids are not.
 * Repainting rather than rebuilding keeps keyboard focus alive across the
 * constant churn of runtime flags (a pad re-rendering mid-hold would otherwise
 * drop focus on every store emit).
 *
 * Two kinds of state meet here. Board/session state arrives through the store
 * and is painted by `update()`. Playback state arrives imperatively from the
 * scheduler — it changes far too often to route through the store — so
 * `setPlaying`/`setFallback`/`setArmed` record it in local sets and paint from
 * those, which is also what makes it survive a repaint or a trip through
 * another bank.
 *
 * Input is delegated from the container: click plays (or selects, under the
 * edit latch or on an empty pad), right-click and a 500 ms hold select, and
 * arrows walk a roving tabindex through `selectPad`.
 */

import '../styles/grid.css';

import {
  BANK_SIZE,
  bankOf,
  effectiveOffset,
  padIndex,
  rhythmOf,
  rhythmPatternOf,
  speaksInWords,
} from '../state';
import type { Pad, PadId, PadRuntime, Store } from '../state';
import { padLabel } from './padLabel';

/** Positional within the active bank: the QWERTY block under the left hand. */
const KEY_HINTS = ['1', '2', '3', '4', 'Q', 'W', 'E', 'R', 'A', 'S', 'D', 'F', 'Z', 'X', 'C', 'V'];

const COLS = 4;
const LONG_PRESS_MS = 500;
const FLASH_MS = 120;
/** A press that travels this far is a scroll, not a hold. */
const DRAG_CANCEL_PX = 12;
/** Pad faces are two clamped lines; anything longer is decoration. */
const EXCERPT_CHARS = 72;

/**
 * The slice of `BoardActions` the grid drives. `toggleLoop` is listed because
 * the pad action surface travels as one object; the grid itself never calls it.
 */
export interface GridActions {
  padPressed(padId: PadId): void;
  selectPad(padId: PadId): void;
  toggleLoop(padId: PadId): void;
}

interface Cell {
  btn: HTMLButtonElement;
  hint: HTMLElement;
  voice: HTMLElement;
  loop: HTMLElement;
  rhythm: HTMLElement;
  text: HTMLElement;
}

function excerpt(s: string): string {
  const flat = s.replace(/\s+/g, ' ').trim();
  return flat.length > EXCERPT_CHARS ? `${flat.slice(0, EXCERPT_CHARS - 1)}…` : flat;
}

/** The offset a beats-mode loop is showing, or 0 for one with no grid at all. */
function chipOffset(pad: Pad): number {
  return pad.loop.mode === 'beats' ? effectiveOffset(pad.loop.offsetBeats, pad.loop.value) : 0;
}

/**
 * `4b` / `2.5s` / `128b+32`, short enough for the corner of a pad. The offset
 * is spelled out because it is the only thing telling two pads on the same
 * chorus length apart.
 *
 * The leading `~` the chip wears is a `::before` in the stylesheet rather than
 * a character here, so a phone can drop the decoration and keep the number: the
 * longest reading, `128b+127.5`, is a character and a half wider than the
 * corner it has to fit in.
 */
function loopChip(pad: Pad): string {
  const unit = pad.loop.mode === 'beats' ? 'b' : 's';
  const offset = chipOffset(pad);
  return `${pad.loop.value}${unit}${offset > 0 ? `+${offset}` : ''}`;
}

/**
 * `w1` (a word every beat), with the groove appended when there is one to
 * name: `w½·tre`. STRAIGHT carries no tag: it is the plain pulse, and a mark
 * for it would be noise on every pad that has one.
 *
 * Terse on purpose. A phone pad is 88px wide and this shares its row with the
 * engine chip, so every character matters: the unit letter is dropped (the
 * loop chip beside it already establishes that this face counts in beats), and
 * a half beat is the `½` the inspector's menu uses rather than `0.5`.
 */
function rhythmChip(pad: Pad): string {
  const { intervalBeats, pattern } = rhythmOf(pad);
  const tag = rhythmPatternOf(pattern).tag;
  const beats = intervalBeats === 0.5 ? '½' : String(intervalBeats);
  return `w${beats}${tag ? `·${tag}` : ''}`;
}

function span(className: string, hidden = false): HTMLElement {
  const el = document.createElement('span');
  el.className = className;
  if (hidden) el.setAttribute('aria-hidden', 'true');
  return el;
}

export class Grid {
  private store: Store;
  private actions: GridActions;

  private root: HTMLDivElement;
  private cells: Cell[] = [];
  /** Pad id currently shown in each slot; the bank offset lives here. */
  private ids: PadId[] = [];
  /** Slot holding the tabbable stop, so we only chase focus when it moves. */
  private rovingSlot = 0;

  private playing = new Set<PadId>();
  private fallback = new Set<PadId>();
  private armed = new Set<PadId>();

  /**
   * A live flash, remembered with the cell it was painted onto. The cells are
   * shared between banks, so re-deriving the cell when the timer fires would
   * strip the class off whatever pad has since taken that slot — or, worse,
   * bail out and leave it latched. See `flash`.
   */
  private flashTimers = new Map<PadId, { timer: number; btn: HTMLButtonElement }>();
  /** Bank the cells currently show; a change retires every live flash. */
  private paintedBank = -1;
  private holdTimer = 0;
  private holdFrom = { x: 0, y: 0 };
  /** A hold already fired; the click the browser sends afterwards is noise. */
  private swallowClick = false;

  private unsub: (() => void) | null = null;
  private handlers: [string, EventListener][];

  constructor(el: HTMLElement, store: Store, actions: GridActions) {
    this.store = store;
    this.actions = actions;

    this.root = document.createElement('div');
    this.root.className = 'pad-grid';
    for (let slot = 0; slot < BANK_SIZE; slot++) this.cells.push(this.buildCell(slot));
    el.appendChild(this.root);

    this.handlers = [
      ['click', this.onClick as EventListener],
      ['keydown', this.onKeyDown as EventListener],
      ['contextmenu', this.onContextMenu as EventListener],
      ['pointerdown', this.onPointerDown as EventListener],
      ['pointermove', this.onPointerMove as EventListener],
      ['pointerup', this.endHold as EventListener],
      ['pointercancel', this.endHold as EventListener],
    ];
    for (const [type, fn] of this.handlers) this.root.addEventListener(type, fn);

    this.update();
    this.unsub = store.subscribe(() => this.update());
  }

  private buildCell(slot: number): Cell {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'pad';
    btn.dataset.slot = String(slot);

    const hint = span('pad__hint', true);
    hint.textContent = KEY_HINTS[slot];
    const loop = span('pad__loop', true);
    const text = span('pad__text', true);
    const dot = span('pad__dot', true);
    const progress = span('pad__progress', true);

    // The engine and the word-rhythm chips share the pad's bottom strip, in
    // their own flex row rather than in grid columns. Two chips crowded into
    // the top corner beside the loop chip left neither of them readable at
    // phone width, and a grid column shared with the loop chip above would size
    // this one to the loop chip's width whatever it holds.
    const foot = span('pad__foot', true);
    const voice = span('pad__voice', true);
    const rhythm = span('pad__rhythm', true);
    foot.append(voice, rhythm);

    btn.append(hint, loop, text, foot, dot, progress);
    this.root.appendChild(btn);
    return { btn, hint, voice, loop, rhythm, text };
  }

  /** Repaint every slot from the store. Cheap: sixteen buttons, no rebuild. */
  private update(): void {
    const { board, session } = this.store.state;
    const base = session.activeBank * BANK_SIZE;

    const selected = session.selectedPadId;
    const onScreen = selected !== undefined && bankOf(selected) === session.activeBank;
    // With nothing selected here, slot 0 keeps the grid reachable by Tab.
    const roving = onScreen ? padIndex(selected!) % BANK_SIZE : 0;

    // Same hook base.css uses for the CRT: the in-app switch damps motion even
    // where the OS preference says nothing.
    this.root.classList.toggle('pad-grid--reduce-motion', session.reduceMotion);

    const hadFocus = this.root.contains(document.activeElement);
    const movedStop = roving !== this.rovingSlot;
    this.rovingSlot = roving;

    // The cells are about to show a different set of pads, so any flash still
    // burning belongs to a pad that has just left the screen.
    if (session.activeBank !== this.paintedBank) {
      this.paintedBank = session.activeBank;
      this.clearFlashes();
    }

    for (let slot = 0; slot < BANK_SIZE; slot++) {
      const id: PadId = `p${base + slot}`;
      const pad = board.pads[base + slot] as Pad | undefined;
      this.ids[slot] = id;

      const cell = this.cells[slot];
      cell.btn.dataset.padId = id;
      cell.btn.hidden = !pad;
      cell.btn.tabIndex = slot === roving ? 0 : -1;
      if (!pad) continue;

      // A named pad shows its name even before it has anything to say; the
      // "+" placeholder is CSS on an empty face, so both cases read right.
      const empty = !pad.text.trim();
      cell.text.textContent = pad.label?.trim() || excerpt(pad.text);
      cell.voice.textContent = pad.engineId.toUpperCase();
      cell.loop.hidden = !pad.loop.enabled;
      cell.loop.textContent = pad.loop.enabled ? loopChip(pad) : '';
      const words = speaksInWords(pad);
      cell.rhythm.hidden = !words;
      cell.rhythm.textContent = words ? rhythmChip(pad) : '';

      const rt = session.padRuntime[id];
      cell.btn.classList.toggle('pad--empty', empty);
      cell.btn.classList.toggle('pad--rendering', !!rt?.rendering);
      cell.btn.classList.toggle('pad--stale', !!rt?.stale);
      cell.btn.classList.toggle('pad--queued', !!rt?.queued);
      cell.btn.classList.toggle('pad--selected', id === selected);
      // `aria-current` is what tells a screen reader which pad the inspector is
      // editing; `pad--selected` is only a border.
      if (id === selected) cell.btn.setAttribute('aria-current', 'true');
      else cell.btn.removeAttribute('aria-current');

      // Writes the label too — it carries playback state, which lives in
      // `paintLive`'s half of the world.
      this.paintLive(slot);
    }

    // Focus follows the roving stop, which is how arrow navigation moves it —
    // but only when the grid already had focus to give.
    if (movedStop && hadFocus) this.cells[roving].btn.focus();
  }

  /** Paint the imperative (scheduler-owned) state of one slot. */
  private paintLive(slot: number): void {
    const cell = this.cells[slot];
    const id = this.ids[slot];
    const pad = this.store.state.board.pads[padIndex(id)] as Pad | undefined;
    const playing = this.playing.has(id);
    const fallback = this.fallback.has(id);
    // Only a pad that still has something to be armed for: a loop, or a
    // sentence to walk. A cursor can outlive the block it was launched for
    // (clearPad and duplicatePad both replace the whole pad), and a pad wearing
    // the armed border while its chips are hidden and its label describes
    // neither reads as a stuck light.
    const armed = this.armed.has(id) && !!pad && (pad.loop.enabled || speaksInWords(pad));

    cell.btn.classList.toggle('pad--playing', playing);
    cell.btn.classList.toggle('pad--looping', playing && !!pad?.loop.enabled);
    cell.btn.classList.toggle('pad--armed', armed);
    cell.btn.classList.toggle('pad--fallback', fallback);

    // A pad is a toggle when a press can stop something that outlives the press
    // itself: a latched loop, or a sentence that goes on speaking for tens of
    // seconds. A plain one-shot is momentary; announcing a pressed state for
    // the length of one word would be noise.
    if (pad && (pad.loop.enabled || speaksInWords(pad))) {
      cell.btn.setAttribute('aria-pressed', String(playing || armed));
    } else {
      cell.btn.removeAttribute('aria-pressed');
    }

    // Every state the face shows in colour is spelled out here too, because a
    // dimmed lamp and a tinted border say nothing to a screen reader.
    if (pad) {
      const rt = this.store.state.session.padRuntime[id];
      cell.btn.setAttribute('aria-label', ariaLabel(pad, { playing, fallback, armed, ...rt }));
    }
  }

  /** Slot showing `padId`, or -1 when it lives in another bank. */
  private slotOf(padId: PadId): number {
    if (bankOf(padId) !== this.store.state.session.activeBank) return -1;
    return padIndex(padId) % BANK_SIZE;
  }

  /** Slot owning an event target, or -1 for the gaps between pads. */
  private slotOfTarget(target: EventTarget | null): number {
    if (!(target instanceof Element)) return -1;
    const btn = target.closest('button.pad');
    return btn instanceof HTMLElement ? Number(btn.dataset.slot) : -1;
  }

  private activate(id: PadId): void {
    const { board, session } = this.store.state;
    const pad = board.pads[padIndex(id)] as Pad | undefined;
    // Nothing to say, or the latch says "edit, don't fire": open it instead.
    if (session.editLatch || !pad?.text.trim()) this.actions.selectPad(id);
    else this.actions.padPressed(id);
  }

  private onClick = (e: MouseEvent): void => {
    const slot = this.slotOfTarget(e.target);
    if (slot < 0) return;
    if (this.swallowClick) {
      this.swallowClick = false;
      return;
    }
    this.activate(this.ids[slot]);
  };

  private onKeyDown = (e: KeyboardEvent): void => {
    const slot = this.slotOfTarget(e.target);
    if (slot < 0) return;

    if (e.key === 'Enter' || e.key === ' ' || e.key === 'Spacebar') {
      // Own the activation rather than letting the button's default click race
      // it, or Space fires twice in a real browser.
      e.preventDefault();
      this.activate(this.ids[slot]);
      return;
    }

    const step =
      e.key === 'ArrowRight'
        ? 1
        : e.key === 'ArrowLeft'
          ? -1
          : e.key === 'ArrowDown'
            ? COLS
            : e.key === 'ArrowUp'
              ? -COLS
              : 0;
    if (step === 0) return;
    e.preventDefault();

    const col = slot % COLS;
    if ((step === 1 && col === COLS - 1) || (step === -1 && col === 0)) return;
    const next = slot + step;
    if (next < 0 || next >= BANK_SIZE) return;
    this.actions.selectPad(this.ids[next]);
  };

  private onContextMenu = (e: MouseEvent): void => {
    const slot = this.slotOfTarget(e.target);
    if (slot < 0) return;
    e.preventDefault();
    this.endHold();
    this.actions.selectPad(this.ids[slot]);
  };

  private onPointerDown = (e: PointerEvent): void => {
    const slot = this.slotOfTarget(e.target);
    if (slot < 0 || e.button !== 0) return;
    this.endHold();
    // A stale suppression from a hold whose click never arrived dies here.
    this.swallowClick = false;
    this.holdFrom = { x: e.clientX, y: e.clientY };
    const id = this.ids[slot];
    this.holdTimer = window.setTimeout(() => {
      this.holdTimer = 0;
      this.swallowClick = true;
      this.actions.selectPad(id);
    }, LONG_PRESS_MS);
  };

  private onPointerMove = (e: PointerEvent): void => {
    if (!this.holdTimer) return;
    if (Math.hypot(e.clientX - this.holdFrom.x, e.clientY - this.holdFrom.y) > DRAG_CANCEL_PX) {
      this.endHold();
    }
  };

  private endHold = (): void => {
    if (!this.holdTimer) return;
    clearTimeout(this.holdTimer);
    this.holdTimer = 0;
  };

  /** Scheduler hook: this pad is (or is no longer) sounding. */
  setPlaying(padId: PadId, playing: boolean): void {
    if (playing) this.playing.add(padId);
    else this.playing.delete(padId);
    const slot = this.slotOf(padId);
    if (slot >= 0) this.paintLive(slot);
  }

  /** Scheduler hook: this pad is speaking through a substituted engine. */
  setFallback(padId: PadId, on: boolean): void {
    if (on) this.fallback.add(padId);
    else this.fallback.delete(padId);
    const slot = this.slotOf(padId);
    if (slot >= 0) this.paintLive(slot);
  }

  /**
   * Scheduler hook: this pad's loop cursor is running, whether or not the pad
   * is making a sound right now. A 32-bar loop is silent for most of a minute
   * between passes, and without this the pad looks exactly like one that was
   * never launched.
   */
  setArmed(padId: PadId, on: boolean): void {
    if (on) this.armed.add(padId);
    else this.armed.delete(padId);
    const slot = this.slotOf(padId);
    if (slot >= 0) this.paintLive(slot);
  }

  /** Trigger blink. Silent under reduced flashing: the class never lands. */
  flash(padId: PadId): void {
    if (this.store.state.session.reduceFlashing) return;
    const slot = this.slotOf(padId);
    if (slot < 0) return;

    const btn = this.cells[slot].btn;
    const pending = this.flashTimers.get(padId);
    if (pending) {
      clearTimeout(pending.timer);
      pending.btn.classList.remove('pad--fired');
    }
    btn.classList.add('pad--fired');
    // The cell is captured, not looked up again on expiry: by then the bank may
    // have moved and `slotOf` would either point at a different pad's cell or
    // refuse to answer at all, leaving this one lit for good.
    const timer = window.setTimeout(() => {
      this.flashTimers.delete(padId);
      btn.classList.remove('pad--fired');
    }, FLASH_MS);
    this.flashTimers.set(padId, { timer, btn });
  }

  /** Retire every live flash and scrub the class off the shared cells. */
  private clearFlashes(): void {
    for (const { timer } of this.flashTimers.values()) clearTimeout(timer);
    this.flashTimers.clear();
    for (const cell of this.cells) cell.btn.classList.remove('pad--fired');
  }

  destroy(): void {
    this.unsub?.();
    this.unsub = null;
    this.endHold();
    this.clearFlashes();
    for (const [type, fn] of this.handlers) this.root.removeEventListener(type, fn);
    this.root.remove();
    this.cells = [];
    this.ids = [];
  }
}

/** The runtime flags a label spells out, whatever their source. */
interface LiveState extends Partial<PadRuntime> {
  playing?: boolean;
  fallback?: boolean;
  armed?: boolean;
}

/** `Pad A-03: ALL CLEAR. Voice: sam. Loop every 2 beats. Playing.` */
function ariaLabel(pad: Pad, live: LiveState = {}): string {
  const body = pad.label?.trim() || excerpt(pad.text) || 'empty';
  // Bank-slot form, matching the inspector title and the sequencer lane heads;
  // "Pad 3" would name a different pad in every bank.
  const parts = [`Pad ${padLabel(pad.id)}: ${body}.`, `Voice: ${pad.engineId}.`];
  if (pad.loop.enabled) {
    const beats = pad.loop.mode === 'beats';
    // The residue, as the chip shows it: an offset the loop folds away is not
    // one a screen reader should be told about either.
    const offset = chipOffset(pad);
    const said = offset > 0 ? `, offset ${offset}` : '';
    parts.push(`Loop every ${pad.loop.value} ${beats ? 'beats' : 'seconds'}${said}.`);
  }
  // The chip is two glyphs in a corner, so the whole of what it means is spelt
  // out here: this pad speaks a word at a time, and how far apart.
  if (speaksInWords(pad)) {
    const { intervalBeats, pattern } = rhythmOf(pad);
    const groove = rhythmPatternOf(pattern);
    // The groove is named in full, not by the chip's three letters: "tre" is a
    // reminder to someone who chose it, not a word anyone should have to hear.
    const said = groove.id === 'straight' ? '' : `, ${groove.label.toLowerCase()}`;
    parts.push(`One word every ${intervalBeats} ${intervalBeats === 1 ? 'beat' : 'beats'}${said}.`);
  }
  // Before "Playing.", because it is the state that outlives it: the loop is
  // still running through every silence between passes, and so is a sentence.
  if (live.armed) parts.push(pad.loop.enabled ? 'Loop armed.' : 'Speaking a sentence.');
  if (live.playing) parts.push('Playing.');
  if (live.queued) parts.push('Queued.');
  if (live.rendering) parts.push('Synthesizing.');
  if (live.stale) parts.push('Awaiting re-synthesis.');
  if (live.fallback) parts.push('Substitute voice.');
  return parts.join(' ');
}
