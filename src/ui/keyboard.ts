/**
 * The global key map, the instrument's other playing surface.
 *
 * One listener on `document`, bubble phase. Everything it drives goes out
 * through `BoardActions` or a session write; it owns no state of its own, so it
 * can be bound and unbound freely.
 *
 * Three rules decide whether a key is ours at all:
 *
 * 1. `defaultPrevented` means someone closer to the user already answered it.
 *    The Grid claims Enter/Space/arrows for a focused pad and calls
 *    `preventDefault`, so a pad button gets activated once rather than twice.
 *    (The transport bar's open menu goes further and stops Escape from
 *    propagating at all, so a menu dismissal never reads as STOP ALL.)
 * 2. While something that takes text holds focus (a text-like input, a
 *    textarea, a select, a contenteditable) nothing here fires: typing "vacate
 *    the platform" into a pad must not play eleven pads. Escape is the single
 *    exception, being the way back out of the field. A checkbox, radio or fader
 *    is an `<input>` too but nobody types into one; treating them as typing
 *    would disable the whole keyboard as soon as a player touched a slider.
 * 3. Keys a focused control already answers are left to it: Space and Enter for
 *    a button, link or checkbox; the arrows for a fader.
 *
 * Pad keys are positional and bank-relative, matching the hints the Grid paints:
 * `Q` is slot 4, which is `p4` in bank A and `p20` in bank B. They are matched on
 * `key` rather than `code` so the map follows the printed legend on a non-QWERTY
 * layout, with the shifted digit row (`!@#$`) folded back to `1234`: a browser
 * reports Shift+1 as `!`, and Shift+pad is the loop toggle.
 *
 * EDIT and SEQ are on Alt+E and Alt+S rather than bare keys, because `E` and
 * `S` are pad hints (slots 6 and 9) and the sixteen playing keys outrank two
 * latches that are also a click away in the transport bar. Alt is the only free
 * modifier: Shift is the loop toggle, and Ctrl/Cmd belong to the browser. Those
 * two are matched on `code` as well as `key`, because Alt+E on macOS is a dead
 * key that arrives as `´`.
 */

import { BANK_SIZE, bankOf, padIndex, type PadId, type Store } from '../state';

/** The slice of `BoardActions` the key map drives. */
export interface KeyboardActions {
  padPressed(padId: PadId): void;
  toggleLoop(padId: PadId): void;
  playStop(): void;
  stopAll(): void;
  tap(): void;
  setBank(bank: number): void;
  selectPad(padId: PadId): void;
}

/** Positional, in the Grid's slot order: `KEY_HINTS` lowercased. */
const PAD_KEYS = ['1', '2', '3', '4', 'q', 'w', 'e', 'r', 'a', 's', 'd', 'f', 'z', 'x', 'c', 'v'];

/** Shift+digit arrives as its symbol, and Shift+pad is a binding we want. */
const SHIFTED_DIGITS: Record<string, string> = { '!': '1', '@': '2', '#': '3', $: '4' };

const COLS = 4;
const BANKS = 4;

/** Slot this key plays, or -1. */
function slotFor(key: string): number {
  return PAD_KEYS.indexOf(SHIFTED_DIGITS[key] ?? key.toLowerCase());
}

/** Same physical key, whichever character the layout put on it. */
function isKey(e: KeyboardEvent, key: string, code: string): boolean {
  return e.key.toLowerCase() === key || e.code === code;
}

/**
 * `<input>` types that take text. A checkbox, radio or fader is focusable and
 * is an `<input>`, but nobody types into one, and treating them as typing would
 * disable the keyboard whenever a hand rests on a slider while mixing.
 */
const TEXT_INPUT_TYPES = new Set([
  'text',
  'number',
  'search',
  'url',
  'email',
  'tel',
  'password',
  'date',
  'datetime-local',
  'month',
  'week',
  'time',
]);

/** Somewhere the user could be typing; every binding but Escape stands down. */
function isTextEntry(el: Element | null): boolean {
  if (!(el instanceof HTMLElement)) return false;
  if (el instanceof HTMLInputElement) return TEXT_INPUT_TYPES.has(el.type.toLowerCase());
  const tag = el.tagName;
  // A `<select>` counts: it takes arrows to change option and letters to jump.
  if (tag === 'TEXTAREA' || tag === 'SELECT') return true;
  return !!el.closest('[contenteditable]:not([contenteditable="false"])');
}

/** Something Space and Enter already activate on their own. */
function isActivatable(el: Element | null): boolean {
  if (!(el instanceof HTMLElement)) return false;
  // Space toggles a focused checkbox or radio natively; claiming it for the
  // transport would make the FX and accessibility latches unusable by keyboard.
  if (el instanceof HTMLInputElement) {
    return ['checkbox', 'radio', 'button', 'submit', 'reset'].includes(el.type.toLowerCase());
  }
  return !!el.closest('button, a[href], summary, [role="button"]');
}

/** Something the arrow keys already drive, mainly a fader being nudged. */
function usesArrowKeys(el: Element | null): boolean {
  if (el instanceof HTMLInputElement && el.type.toLowerCase() === 'range') return true;
  return el instanceof HTMLElement && !!el.closest('[role="slider"]');
}

/**
 * Bind the global key map. Returns the unbind; call it before binding a second
 * time, or both maps answer every press.
 */
export function bindKeyboard(actions: KeyboardActions, store: Store): () => void {
  const bank = (): number => store.state.session.activeBank;
  const padAt = (slot: number): PadId => `p${bank() * BANK_SIZE + slot}`;

  /** Slot the selection sits in, or -1 when it is elsewhere (or nowhere). */
  const selectedSlot = (): number => {
    const id = store.state.session.selectedPadId;
    if (id === undefined || bankOf(id) !== bank()) return -1;
    return padIndex(id) % BANK_SIZE;
  };

  const moveSelection = (step: number): void => {
    const from = selectedSlot();
    // Nothing selected on screen: an arrow is a request to start somewhere.
    if (from < 0) {
      actions.selectPad(padAt(0));
      return;
    }
    const col = from % COLS;
    // Rows don't wrap, and neither do banks, matching the Grid's own arrow
    // handling so focus and selection can't disagree.
    if ((step === 1 && col === COLS - 1) || (step === -1 && col === 0)) return;
    const to = from + step;
    if (to < 0 || to >= BANK_SIZE) return;
    actions.selectPad(padAt(to));
  };

  const onKeyDown = (e: KeyboardEvent): void => {
    // Auto-repeat: a held pad key is one hit, and a leaned-on Space is one
    // transport toggle rather than thirty.
    if (e.defaultPrevented || e.repeat) return;

    const active = document.activeElement;
    const typing = isTextEntry(active);

    if (e.key === 'Escape') {
      // Out of the field first; panic only once there is nothing to leave.
      if (typing) (active as HTMLElement).blur();
      else actions.stopAll();
      return;
    }
    if (typing) return;

    if (e.altKey && !e.ctrlKey && !e.metaKey) {
      if (isKey(e, 'e', 'KeyE')) {
        e.preventDefault();
        store.set((s) => {
          s.session.editLatch = !s.session.editLatch;
        });
      } else if (isKey(e, 's', 'KeyS')) {
        e.preventDefault();
        // Leaves `fxOpen` alone: the rack is a shell row above the drawer and
        // the two can be open together, like the handle and transport latch.
        store.set((s) => {
          s.session.seqDrawerOpen = !s.session.seqDrawerOpen;
        });
      }
      return;
    }
    if (e.ctrlKey || e.metaKey) return;

    switch (e.key) {
      case ' ':
      case 'Spacebar':
        if (isActivatable(active)) return;
        e.preventDefault();
        actions.playStop();
        return;
      case 'Enter': {
        if (isActivatable(active)) return;
        const id = store.state.session.selectedPadId;
        if (id === undefined) return;
        e.preventDefault();
        actions.padPressed(id);
        return;
      }
      case '[':
      case '{':
        e.preventDefault();
        actions.setBank((bank() + BANKS - 1) % BANKS);
        return;
      case ']':
      case '}':
        e.preventDefault();
        actions.setBank((bank() + 1) % BANKS);
        return;
      case 'ArrowRight':
      case 'ArrowLeft':
      case 'ArrowDown':
      case 'ArrowUp':
        // A focused fader is being nudged; moving the pad selection at the same
        // time would fight the drag the player is actually making.
        if (usesArrowKeys(active)) return;
        e.preventDefault();
        moveSelection(
          e.key === 'ArrowRight'
            ? 1
            : e.key === 'ArrowLeft'
              ? -1
              : e.key === 'ArrowDown'
                ? COLS
                : -COLS,
        );
        return;
    }

    if (isKey(e, 't', 'KeyT')) {
      e.preventDefault();
      actions.tap();
      return;
    }

    const slot = slotFor(e.key);
    if (slot < 0) return;
    e.preventDefault();
    const padId = padAt(slot);
    if (e.shiftKey) actions.toggleLoop(padId);
    else actions.padPressed(padId);
  };

  document.addEventListener('keydown', onKeyDown);
  return () => document.removeEventListener('keydown', onKeyDown);
}
