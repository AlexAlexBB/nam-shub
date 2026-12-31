/**
 * The always-visible header strip.
 *
 * Left to right: beat lamp + BPM field + tempo tools, PLAY / STOP ALL, the four
 * bank tabs and RANDOMIZE, the EDIT / SEQ / FX latches, the master fader, and an overflow menu
 * holding everything that doesn't earn permanent space (installing the app,
 * accessibility toggles, POPULATE, board save/load/delete/share/import/export,
 * NEW BOARD).
 *
 * Nothing here owns state. Tempo and transport go out through `actions`; the
 * three latches are pure session UI and write the store directly.
 *
 * Sync strategy: `sync()` runs on one subscription and drives both halves: the
 * factory controls via `SyncGroup.refreshAll` (which skips only the control
 * mid-write, so a drag can't be snapped back) and the hand-built DOM (lamp, play
 * state, bank tabs, BPM field). `SyncGroup.bind` would cover just the first half
 * and cost a second subscription.
 */

import type { Board, Store } from '../state';
import { POPULATE_MODES, type PopulateMode } from '../board/populate';
import { makeButton, makeSlider, makeToggle, section, SyncGroup, wireConfirm } from './factory';
import { relabel } from '../util/dom';
import type { Installer } from '../app/install';
import '../styles/transport.css';

/** The transport-facing half of `BoardActions`. */
export interface TransportActions {
  setTempo(bpm: number): void;
  tap(): void;
  resync(): void;
  playStop(): void;
  stopAll(): void;
  setBank(bank: number): void;
  setMasterGain(gain: number): void;
  saveBoard(name: string): void;
  loadBoard(name: string): void;
  listBoards(): string[];
  /** The text stored under a name, or null. */
  storedBoard(name: string): string | null;
  /** Remove a saved board. Never touches the board that is loaded. */
  deleteBoard(name: string): void;
  /** Replace the current board with a blank one. */
  newBoard(): void;
  /**
   * Hands back the shareable URL when it has one. Async in the real
   * implementation: the hash is deflated through `CompressionStream`.
   */
  shareUrl(): string | void | Promise<string>;
  exportBoard(): void;
  importBoard(file: File): void;
  setReduceMotion(on: boolean): void;
  setReduceFlashing(on: boolean): void;
  /**
   * Drops tap-tempo's integer rounding. Optional: a host that does not supply
   * it gets an inert FREE TEMPO toggle.
   */
  setFreeTempo?(on: boolean): void;
  /** Overwrite the active bank with generated lines and voices. */
  populateBank(mode: PopulateMode): void;
  /** Overwrite all four banks, each in a different style. */
  randomizeBoard(): void;
}

/** Lamp flash length, ms. */
const FLASH_MS = 90;
const BANK_NAMES = ['A', 'B', 'C', 'D'];

/**
 * When the header cannot hold everything at a usable size, the tempo tools and
 * the master fader move into the overflow menu and the row keeps what a
 * performance actually reaches for: BPM, TAP, PLAY, STOP ALL, the bank tabs and
 * the three latches.
 *
 * Short counts as well as narrow. A landscape phone is 844 px wide and 390 tall:
 * wide enough for the desktop layout, but every header row it spends is a row
 * the pad grid does not get.
 */
const NARROW_QUERY = '(max-width: 760px), (max-height: 460px)';

/**
 * The two panels the SEQ and FX latches disclose. They are declared in
 * index.html rather than built here, so the ids are the contract between them.
 */
const SEQ_PANEL_ID = 'seq-drawer';
const FX_PANEL_ID = 'fx-panel';

/**
 * How long an armed POPULATE or RANDOMIZE waits for its confirming press before standing
 * down. Mirrors the inspector's CLEAR_CONFIRM_MS: the same gesture guarding the
 * same kind of loss, and the two should be retuned together.
 */
const POPULATE_CONFIRM_MS = 3000;

/** What an armed confirm (POPULATE, RANDOMIZE, SAVE, NEW BOARD, DELETE) reads, face and name. */
const ARMED_LABEL = 'SURE?';

const NEW_LABEL = 'NEW BOARD';
const NEW_NAME = 'REPLACE THIS BOARD WITH A BLANK ONE';
const DELETE_LABEL = 'DELETE';
const DELETE_NAME = 'REMOVE THE SELECTED SAVED BOARD FROM THIS DEVICE';

const SAVE_LABEL = 'SAVE';
const SAVE_NAME = 'STORE THIS BOARD ON THIS DEVICE';

/**
 * The BOARD controls that take a confirming press. SAVE takes one only when it
 * would replace a stored board other than the one on screen.
 */
type BoardConfirm = 'save' | 'new' | 'delete';

const RANDOMIZE_LABEL = 'RANDOMIZE';
const RANDOMIZE_NAME = 'REPLACE ALL FOUR BANKS, EACH IN A DIFFERENT STYLE';

/** Menu ids must be unique per instance for `aria-controls` to mean anything. */
let menuSeq = 0;

function div(className: string): HTMLDivElement {
  const el = document.createElement('div');
  el.className = className;
  return el;
}

/** Mark a latch as the control that shows and hides `panelId`. */
function discloses(input: HTMLElement, panelId: string): void {
  input.setAttribute('aria-controls', panelId);
  input.setAttribute('aria-expanded', 'false');
}

export class TransportBar {
  private root: HTMLElement;
  private store: Store;
  private actions: TransportActions;

  private syncs = new SyncGroup();
  private unsub: () => void;

  private lamp!: HTMLElement;
  private beats!: HTMLElement;
  private beatCells: HTMLElement[] = [];
  private flashTimer = 0;

  private bpmInput!: HTMLInputElement;
  private playBtn!: HTMLButtonElement;
  private bankTabs: HTMLButtonElement[] = [];

  private seqLatch!: HTMLElement;
  private fxLatch!: HTMLElement;

  private more!: HTMLElement;
  private moreBtn!: HTMLButtonElement;
  private menu!: HTMLElement;
  private saveName!: HTMLInputElement;
  private loadSelect!: HTMLSelectElement;
  private loadBtn!: HTMLButtonElement;
  private shareOut!: HTMLInputElement;

  /** Controls that live in the header when there is room and in the menu when
   *  there is not — see `applyLayout`. */
  private clockEl!: HTMLElement;
  private tempoTools!: HTMLElement;
  private masterEl!: HTMLElement;
  private menuTempoHost!: HTMLElement;
  private menuOutput!: HTMLElement;
  private menuOutputHost!: HTMLElement;
  private narrowQuery: MediaQueryList | null = null;
  private onNarrowChange = (): void => this.applyLayout();

  /** POPULATE's genre buttons, and which one is waiting to be confirmed. */
  private populateBtns = new Map<PopulateMode, HTMLButtonElement>();
  private populateArmed: PopulateMode | null = null;
  private populateTimer = 0;

  /**
   * SAVE, NEW BOARD and DELETE: one armed slot between them, so arming one
   * stands the others down. `deleteTarget` is the name DELETE was armed for; the
   * confirming press deletes that board and no other.
   */
  private saveBtn!: HTMLButtonElement;
  private newBtn!: HTMLButtonElement;
  private deleteBtn!: HTMLButtonElement;
  private boardArmed: BoardConfirm | null = null;
  /** The stored name an armed SAVE will replace. */
  private saveTarget = '';
  /** The board on screen. What any armed confirm would replace is this one only. */
  private shownBoard: Board | null = null;
  /** The board last saved or loaded here, the name it is stored under, and what was put there. */
  private stored: { board: Board; name: string; text: string | null } | null = null;
  private boardTimer = 0;
  private deleteTarget = '';

  private randomizeBtn!: HTMLButtonElement;
  private randomizeArmed = false;
  private randomizeTimer = 0;

  /** Absent in tests and hosts with no install story; the APP section stays hidden. */
  private installer?: Installer;
  private unsubInstall?: () => void;
  private appSec!: HTMLElement;
  private installBtn!: HTMLButtonElement;
  private installHint!: HTMLElement;

  private blurTimer = 0;

  private onDocDown = (e: MouseEvent): void => {
    if (this.menu.hidden || this.more.contains(e.target as Node)) return;
    this.openMenu(false);
  };
  /**
   * Escape closes the menu, and the menu goes first: it is the innermost thing
   * on screen, and one press should dismiss one thing.
   *
   * Two mechanisms, because the effects rack answers Escape too and would
   * otherwise close on the same press:
   *
   * - `preventDefault` marks the key answered. The rack stands down on it, and
   *   so does the global map (keyboard.ts), so the dismissal never reads as
   *   STOP ALL. `stopPropagation` alone could not do the first job: the rack
   *   listens on the same node, and stopping propagation does not stop a
   *   sibling listener there.
   * - Bound on `window` rather than `document`, so this runs one step earlier
   *   in the capture path than the rack's own listener. That makes the
   *   precedence a fact of the event model rather than of which component
   *   app/boot.ts constructed first.
   */
  private onKeyDown = (e: KeyboardEvent): void => {
    if (e.key !== 'Escape' || this.menu.hidden) return;
    this.openMenu(false);
    this.moreBtn.focus();
    e.preventDefault();
    e.stopPropagation();
  };
  /**
   * Tabbing out of the last control in the menu dismisses it, the way clicking
   * outside does. Deferred one turn because during `focusout` the incoming
   * element has not been focused yet, and a click on a non-focusable part of
   * the menu parks focus on the body, which is not "left the menu".
   */
  private onFocusOut = (): void => {
    if (this.menu.hidden) return;
    window.clearTimeout(this.blurTimer);
    this.blurTimer = window.setTimeout(() => {
      const active = document.activeElement;
      if (this.menu.hidden || !active || active === document.body) return;
      if (this.more.contains(active)) return;
      this.openMenu(false);
    }, 0);
  };

  constructor(el: HTMLElement, store: Store, actions: TransportActions, installer?: Installer) {
    this.root = el;
    this.store = store;
    this.actions = actions;
    this.installer = installer;

    this.build();
    // Both above the menu, not on it: Escape and a click outside have to close
    // it even when focus has moved on past it. Escape goes on `window`; see
    // `onKeyDown` for why one step further out than the rack matters.
    window.addEventListener('keydown', this.onKeyDown, true);
    document.addEventListener('mousedown', this.onDocDown);
    this.more.addEventListener('focusout', this.onFocusOut);

    // Absent under jsdom; the header simply keeps everything when the query
    // cannot be asked.
    if (typeof matchMedia === 'function') {
      this.narrowQuery = matchMedia(NARROW_QUERY);
      this.narrowQuery.addEventListener?.('change', this.onNarrowChange);
    }
    this.applyLayout();

    this.unsub = store.subscribe(() => this.sync());
    this.sync();
  }

  destroy(): void {
    this.unsub();
    window.removeEventListener('keydown', this.onKeyDown, true);
    document.removeEventListener('mousedown', this.onDocDown);
    this.more.removeEventListener('focusout', this.onFocusOut);
    this.narrowQuery?.removeEventListener?.('change', this.onNarrowChange);
    window.clearTimeout(this.flashTimer);
    window.clearTimeout(this.blurTimer);
    window.clearTimeout(this.populateTimer);
    window.clearTimeout(this.boardTimer);
    window.clearTimeout(this.randomizeTimer);
    this.unsubInstall?.();
  }

  /**
   * Move the tempo tools and the master fader between the header and the
   * overflow menu. They are the same nodes either way; duplicating them would
   * mean two controls disagreeing about one value.
   */
  private applyLayout(): void {
    const narrow = this.narrowQuery?.matches ?? false;
    if (narrow) {
      this.menuTempoHost.appendChild(this.tempoTools);
      this.menuOutputHost.appendChild(this.masterEl);
    } else {
      this.clockEl.appendChild(this.tempoTools);
      this.root.insertBefore(this.masterEl, this.more);
    }
    this.tempoTools.classList.toggle('tb__tools--stacked', narrow);
    this.menuOutput.hidden = !narrow;
  }

  /**
   * Flash the beat lamp, brighter on the downbeat. Under REDUCE FLASHING the
   * lamp is replaced by a static 1·2·3·4 readout that simply moves.
   */
  beatPulse(beat: number): void {
    const pos = ((Math.floor(beat) % 4) + 4) % 4;

    if (this.store.state.session.reduceFlashing) {
      this.beatCells.forEach((c, i) => c.classList.toggle('tb__beat--on', i === pos));
      return;
    }

    window.clearTimeout(this.flashTimer);
    this.lamp.classList.add('tb__lamp--on');
    this.lamp.classList.toggle('tb__lamp--bar', pos === 0);
    this.flashTimer = window.setTimeout(() => {
      this.lamp.classList.remove('tb__lamp--on', 'tb__lamp--bar');
    }, FLASH_MS);
  }

  /** Activity dot on a bank tab; main drives this from the voice manager. */
  setBankLive(bank: number, live: boolean): void {
    this.bankTabs[bank]?.classList.toggle('tb__bank--live', live);
  }

  private build(): void {
    this.root.classList.add('tb');
    this.root.replaceChildren(
      this.clockGroup(),
      this.playGroup(),
      this.bankGroup(),
      this.randomizeGroup(),
      this.latchGroup(),
      this.masterGroup(),
      this.overflow(),
    );
  }

  private clockGroup(): HTMLElement {
    const g = div('tb__group tb__group--clock');
    this.clockEl = g;

    this.lamp = div('tb__lamp');
    this.lamp.setAttribute('aria-hidden', 'true');

    this.beats = div('tb__beats');
    this.beats.setAttribute('aria-hidden', 'true');
    this.beats.hidden = true;
    this.beatCells = [1, 2, 3, 4].map((n) => {
      const cell = div('tb__beat');
      cell.textContent = String(n);
      this.beats.appendChild(cell);
      return cell;
    });

    const bpm = document.createElement('label');
    bpm.className = 'tb__bpm';
    const cap = document.createElement('span');
    cap.className = 'tb__bpm-cap';
    cap.textContent = 'BPM';
    this.bpmInput = document.createElement('input');
    this.bpmInput.type = 'number';
    this.bpmInput.className = 'tb__bpm-input';
    this.bpmInput.min = '1';
    this.bpmInput.max = '999';
    // `any`: FREE TEMPO allows fractional bpm; the transport does the clamping.
    this.bpmInput.step = 'any';
    this.bpmInput.setAttribute('aria-label', 'Tempo, beats per minute');
    this.bpmInput.addEventListener('focus', () => this.bpmInput.select());
    this.bpmInput.addEventListener('change', () => this.commitBpm());
    this.bpmInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        this.commitBpm();
      }
    });
    bpm.append(cap, this.bpmInput);

    const tempoBtn = (cls: string, text: string, name: string, run: () => void): HTMLElement => {
      const b = makeButton({ label: text, onClick: run }).el;
      b.classList.add('tb__tempo-btn', cls);
      b.setAttribute('aria-label', name);
      b.title = name;
      return b;
    };
    const tempo = (): number => this.store.state.board.tempo;

    // The fine tempo tools travel as one block: on a phone they leave the
    // header together and reappear in the menu's CLOCK section. TAP stays,
    // because tapping a tempo is a performance gesture, not a setting.
    this.tempoTools = div('tb__tools');
    this.tempoTools.append(
      tempoBtn('tb__nudge-down', '−1', 'Tempo −1 bpm', () => this.actions.setTempo(tempo() - 1)),
      tempoBtn('tb__nudge-up', '+1', 'Tempo +1 bpm', () => this.actions.setTempo(tempo() + 1)),
      tempoBtn('tb__double', '×2', 'Tempo ×2', () => this.actions.setTempo(tempo() * 2)),
      tempoBtn('tb__half', '½', 'Tempo ½', () => this.actions.setTempo(tempo() / 2)),
      tempoBtn('tb__resync', 'RE-SYNC', 'Re-sync the clock to now', () => this.actions.resync()),
    );

    g.append(
      this.lamp,
      this.beats,
      bpm,
      tempoBtn('tb__tap', 'TAP', 'Tap tempo', () => this.actions.tap()),
      this.tempoTools,
    );
    return g;
  }

  /** Push a typed bpm out, then redraw from whatever the transport accepted. */
  private commitBpm(): void {
    const raw = this.bpmInput.value.trim();
    const n = Number(raw);
    if (raw !== '' && Number.isFinite(n)) this.actions.setTempo(n);
    this.bpmInput.value = String(this.store.state.board.tempo);
  }

  private playGroup(): HTMLElement {
    const g = div('tb__group tb__group--play');

    this.playBtn = makeButton({ label: 'PLAY', onClick: () => this.actions.playStop() })
      .el as HTMLButtonElement;
    this.playBtn.classList.add('tb__play');
    this.playBtn.setAttribute('aria-pressed', 'false');
    this.playBtn.setAttribute('aria-label', 'Play or stop the sequencer');

    const panic = makeButton({
      label: 'STOP ALL',
      variant: 'alert',
      onClick: () => this.actions.stopAll(),
    }).el;
    panic.classList.add('tb__panic');

    g.append(this.playBtn, panic);
    return g;
  }

  private bankGroup(): HTMLElement {
    const g = div('tb__banks');
    g.setAttribute('role', 'group');
    g.setAttribute('aria-label', 'Pad bank');
    this.bankTabs = BANK_NAMES.map((name, i) => {
      const tab = document.createElement('button');
      tab.type = 'button';
      tab.className = 'tb__bank';
      tab.dataset.bank = String(i);
      tab.textContent = name;
      tab.setAttribute('aria-label', `Bank ${name}`);
      tab.setAttribute('aria-pressed', 'false');
      tab.addEventListener('click', () => this.actions.setBank(i));
      g.appendChild(tab);
      return tab;
    });
    return g;
  }

  /**
   * RANDOMIZE: a new board in one gesture, in reach on a phone without opening
   * the menu. It overwrites sixty-four pads with no undo, so it takes two
   * presses, like POPULATE and the inspector's CLEAR.
   */
  private randomizeGroup(): HTMLElement {
    const g = div('tb__group tb__group--randomize');
    this.randomizeBtn = makeButton({
      label: RANDOMIZE_LABEL,
      onClick: () => this.pressRandomize(),
    }).el as HTMLButtonElement;
    this.randomizeBtn.classList.add('tb__randomize');
    this.describeRandomize(false);
    wireConfirm(this.randomizeBtn, () => this.disarmRandomize());
    g.appendChild(this.randomizeBtn);
    return g;
  }

  /** Leads with the visible text, for the reason given at `describePopulate`. */
  private describeRandomize(armed: boolean): void {
    const name = armed
      ? `${ARMED_LABEL} — CONFIRM: ${RANDOMIZE_NAME}`
      : `${RANDOMIZE_LABEL} — ${RANDOMIZE_NAME}`;
    this.randomizeBtn.title = name;
    this.randomizeBtn.setAttribute('aria-label', name);
  }

  private pressRandomize(): void {
    if (this.randomizeArmed) {
      this.disarmRandomize();
      this.actions.randomizeBoard();
      // Four new banks are a different board, so SAVE asks before it takes the
      // old one's place on the shelf, and an earlier yes does not count.
      this.stored = null;
      this.disarmBoard();
      return;
    }
    this.randomizeArmed = true;
    this.randomizeBtn.textContent = ARMED_LABEL;
    this.randomizeBtn.classList.add('tb__randomize--armed');
    this.describeRandomize(true);
    this.randomizeTimer = window.setTimeout(() => this.disarmRandomize(), POPULATE_CONFIRM_MS);
  }

  private disarmRandomize(): void {
    window.clearTimeout(this.randomizeTimer);
    this.randomizeTimer = 0;
    if (!this.randomizeArmed) return;
    this.randomizeArmed = false;
    this.randomizeBtn.textContent = RANDOMIZE_LABEL;
    this.randomizeBtn.classList.remove('tb__randomize--armed');
    this.describeRandomize(false);
  }

  private latchGroup(): HTMLElement {
    const g = div('tb__group tb__group--latch');
    const latch = (
      cls: string,
      label: string,
      name: string,
      get: () => boolean,
      set: (v: boolean) => void,
    ): HTMLElement => {
      const t = makeToggle({ label, get, set });
      t.el.classList.add(cls);
      relabel(t.el, name);
      this.syncs.add(t);
      return t.el;
    };
    // Accessible names lead with the visible label so speech input matches it.
    //
    // "EDIT" alone named the mode but gave a player no way to guess that the
    // latch is what stops a click from making a sound. SILENT EDIT leads with
    // the consequence, and the title spells the rest out for anyone who hovers.
    const edit = latch(
      'tb__edit',
      'SILENT EDIT',
      'SILENT EDIT latch — clicks select a pad for the inspector without playing it',
      () => this.store.state.session.editLatch,
      (v) =>
        this.store.set((s) => {
          s.session.editLatch = v;
        }),
    );
    edit.title = 'Silent edit — clicks select a pad for the inspector without playing it';

    // Neither latch writes the other: the rack is a shell row above the drawer
    // (shell.css), so both can be open at once.
    const seq = latch(
      'tb__seq',
      'SEQ',
      'SEQ — sequencer drawer',
      () => this.store.state.session.seqDrawerOpen,
      (v) =>
        this.store.set((s) => {
          s.session.seqDrawerOpen = v;
        }),
    );
    const fx = latch(
      'tb__fx',
      'FX',
      'FX — effects rack',
      () => this.store.state.session.fxOpen,
      (v) =>
        this.store.set((s) => {
          s.session.fxOpen = v;
        }),
    );

    this.seqLatch = seq.querySelector('input') as HTMLElement;
    this.fxLatch = fx.querySelector('input') as HTMLElement;
    discloses(this.seqLatch, SEQ_PANEL_ID);
    discloses(this.fxLatch, FX_PANEL_ID);

    g.append(edit, seq, fx);
    return g;
  }

  private masterGroup(): HTMLElement {
    const g = div('tb__group tb__group--master');
    this.masterEl = g;
    const master = makeSlider({
      label: 'MASTER',
      min: 0,
      max: 1,
      step: 0.01,
      get: () => this.store.state.board.masterGain,
      set: (v) => this.actions.setMasterGain(v),
      format: (v) => `${Math.round(v * 100)}%`,
    });
    master.el.classList.add('ctl-slider--big', 'tb__master');
    this.syncs.add(master);
    g.appendChild(master.el);
    return g;
  }

  private overflow(): HTMLElement {
    this.more = div('tb__more');

    this.moreBtn = document.createElement('button');
    this.moreBtn.type = 'button';
    this.moreBtn.className = 'ctl-btn tb__more-btn';
    this.moreBtn.textContent = '•••';
    this.moreBtn.setAttribute('aria-label', 'More controls');
    // A form panel, not a list of commands.
    this.moreBtn.setAttribute('aria-haspopup', 'dialog');
    this.moreBtn.setAttribute('aria-expanded', 'false');

    this.menu = div('tb__menu');
    this.menu.id = `tb-menu-${++menuSeq}`;
    this.menu.hidden = true;
    // A panel of controls, matching the button's `aria-haspopup="dialog"`. The
    // name tells a screen reader user what they have just opened.
    this.menu.setAttribute('role', 'dialog');
    this.menu.setAttribute('aria-label', 'More controls');
    this.moreBtn.setAttribute('aria-controls', this.menu.id);
    this.moreBtn.addEventListener('click', () => this.openMenu(this.menu.hidden));

    this.menu.append(
      this.appSection(),
      this.displaySection(),
      this.clockSection(),
      this.outputSection(),
      this.populateSection(),
      this.boardSection(),
    );
    this.more.append(this.moreBtn, this.menu);
    return this.more;
  }

  private openMenu(open: boolean): void {
    this.menu.hidden = !open;
    this.moreBtn.setAttribute('aria-expanded', String(open));
    // Opening or closing, an armed POPULATE, NEW BOARD or DELETE stands down.
    // The menu going away is exactly the "I did not mean that" the confirm
    // exists to catch, and every dismissal funnels through here: the •••
    // button, a click outside, tabbing out, and Escape, which the menu takes
    // before the global STOP ALL binding sees it.
    this.disarmPopulate();
    this.disarmBoard();
    // Saved-board names change behind our back (other tabs, this session's saves).
    if (open) this.populateBoards();
  }

  /**
   * POPULATE: one two-press button per genre.
   *
   * A fill overwrites sixteen pads and there is no undo, so the first press
   * only arms it, the way the inspector's CLEAR does. Arming is per mode, and
   * pressing a different genre re-arms that genre rather than firing it: a
   * click that lands one button off must not overwrite the bank with a genre
   * nobody confirmed.
   */
  private populateSection(): HTMLElement {
    // A grid, not a flex row. Eight modes need more than one line, and grid
    // tracks are sized by the container rather than by their contents, so a
    // button swapping SCI-FI for SURE? cannot change width and shove the
    // confirming press out from under the pointer. That is the reason not to
    // switch this to flex.
    const row = div('tb__populate-grid');
    for (const spec of POPULATE_MODES) {
      const btn = makeButton({
        label: spec.label,
        onClick: () => this.pressPopulate(spec.id),
      }).el as HTMLButtonElement;
      btn.classList.add('tb__populate');
      btn.dataset.mode = spec.id;
      this.describePopulate(btn, spec.id, false);
      wireConfirm(btn, () => {
        if (this.populateArmed === spec.id) this.disarmPopulate();
      });
      this.populateBtns.set(spec.id, btn);
      row.appendChild(btn);
    }
    return section('POPULATE', [row]);
  }

  /**
   * Name the button in both places a user can meet it. The visible label is the
   * genre alone, which does not say that pressing it costs a bank, so the
   * accessible name goes on to say what the press does, with the warning up
   * front once the press is armed. A screen reader user has no colour change to
   * read.
   *
   * The name leads with the visible text (WCAG 2.5.3, Label in Name). Voice
   * control matches what a user can see: with a name of "POPULATE THE ACTIVE
   * BANK WITH ..." on a button that reads SCI-FI, saying "click SCI-FI" matches
   * nothing, and armed there is no spoken command that works at all.
   */
  private describePopulate(btn: HTMLButtonElement, mode: PopulateMode, armed: boolean): void {
    const spec = POPULATE_MODES.find((m) => m.id === mode);
    if (!spec) return;
    const what = `POPULATE THE ACTIVE BANK WITH ${spec.blurb}`;
    const name = armed ? `${ARMED_LABEL} — CONFIRM ${what}` : `${spec.label} — ${what}`;
    btn.title = name;
    btn.setAttribute('aria-label', name);
  }

  private pressPopulate(mode: PopulateMode): void {
    if (this.populateArmed === mode) {
      this.disarmPopulate();
      this.actions.populateBank(mode);
      return;
    }
    // Anything else (nothing armed, or a different genre armed) arms this one
    // and fills nothing. One confirm at a time across the menu, so an armed
    // NEW BOARD or DELETE stands down as well.
    this.disarmPopulate();
    this.disarmBoard();
    const btn = this.populateBtns.get(mode);
    if (!btn) return;
    this.populateArmed = mode;
    btn.textContent = ARMED_LABEL;
    btn.classList.add('tb__populate--armed');
    this.describePopulate(btn, mode, true);
    this.populateTimer = window.setTimeout(() => this.disarmPopulate(), POPULATE_CONFIRM_MS);
  }

  private disarmPopulate(): void {
    window.clearTimeout(this.populateTimer);
    this.populateTimer = 0;
    const mode = this.populateArmed;
    this.populateArmed = null;
    if (!mode) return;
    const btn = this.populateBtns.get(mode);
    const spec = POPULATE_MODES.find((m) => m.id === mode);
    if (!btn || !spec) return;
    btn.textContent = spec.label;
    btn.classList.remove('tb__populate--armed');
    this.describePopulate(btn, mode, false);
  }

  /**
   * APP: install to a home screen or desktop. First in the menu because it is
   * the one thing here a newcomer might come looking for, and hidden whenever
   * there is nothing to offer (already installed, or a browser that cannot).
   */
  private appSection(): HTMLElement {
    this.installBtn = makeButton({
      label: 'INSTALL',
      onClick: () => void this.installer?.install(),
    }).el as HTMLButtonElement;
    this.installBtn.classList.add('tb__install', 'ctl-btn--wide');
    const name = 'INSTALL — ADD NAM-SHUB TO THIS DEVICE AS AN APP';
    this.installBtn.title = name;
    this.installBtn.setAttribute('aria-label', name);

    this.installHint = document.createElement('p');
    this.installHint.className = 'tb__install-hint';
    this.installHint.textContent = 'TO INSTALL: TAP SHARE, THEN ADD TO HOME SCREEN.';

    this.appSec = section('APP', [this.installBtn, this.installHint]);
    this.unsubInstall = this.installer?.subscribe(() => this.syncInstall());
    this.syncInstall();
    return this.appSec;
  }

  private syncInstall(): void {
    const state = this.installer?.state() ?? 'unavailable';
    this.appSec.hidden = state === 'installed' || state === 'unavailable';
    this.installBtn.hidden = state !== 'prompt';
    this.installHint.hidden = state !== 'ios';
  }

  private displaySection(): HTMLElement {
    const motion = makeToggle({
      label: 'REDUCE MOTION',
      get: () => this.store.state.session.reduceMotion,
      set: (v) => this.actions.setReduceMotion(v),
    });
    motion.el.classList.add('tb__reduce-motion');
    this.syncs.add(motion);

    const flashing = makeToggle({
      label: 'REDUCE FLASHING',
      get: () => this.store.state.session.reduceFlashing,
      set: (v) => this.actions.setReduceFlashing(v),
    });
    flashing.el.classList.add('tb__reduce-flashing');
    this.syncs.add(flashing);

    return section('DISPLAY', [motion.el, flashing.el]);
  }

  private clockSection(): HTMLElement {
    const free = makeToggle({
      label: 'FREE TEMPO',
      get: () => this.store.state.session.freeTempo,
      set: (v) => this.actions.setFreeTempo?.(v),
    });
    free.el.classList.add('tb__free-tempo');
    relabel(free.el, 'Free tempo — allow fractional tapped bpm');
    this.syncs.add(free);
    // Empty on a wide screen; `applyLayout` parks the tempo tools here when the
    // header has no room for them.
    this.menuTempoHost = div('tb__menu-tools');
    return section('CLOCK', [free.el, this.menuTempoHost]);
  }

  /** Home for the master fader while the header is too narrow to hold it. */
  private outputSection(): HTMLElement {
    this.menuOutputHost = div('tb__menu-output');
    this.menuOutput = section('OUTPUT', [this.menuOutputHost]);
    this.menuOutput.classList.add('tb__menu-sec--output');
    // An empty section with a heading and nothing under it is noise; the block
    // appears only when `applyLayout` has parked the fader in it.
    this.menuOutput.hidden = true;
    return this.menuOutput;
  }

  private boardSection(): HTMLElement {
    const row = (children: HTMLElement[]): HTMLElement => {
      const r = div('tb__menu-row');
      r.append(...children);
      return r;
    };

    this.saveName = document.createElement('input');
    this.saveName.type = 'text';
    this.saveName.className = 'ctl-text tb__save-name';
    this.saveName.placeholder = 'BOARD NAME';
    this.saveName.setAttribute('aria-label', 'Name to save this board under');
    // The confirm is for one name, so it must not follow an edit to another.
    this.saveName.addEventListener('input', () => {
      if (this.boardArmed === 'save') this.disarmBoard();
    });
    this.saveBtn = makeButton({
      label: SAVE_LABEL,
      onClick: () => this.pressSave(),
    }).el as HTMLButtonElement;
    this.saveBtn.classList.add('tb__save', 'tb__confirm');

    this.loadSelect = document.createElement('select');
    this.loadSelect.className = 'ctl-select__el tb__load-name';
    this.loadSelect.setAttribute('aria-label', 'Saved board to load');
    this.loadBtn = makeButton({
      label: 'LOAD',
      onClick: () => {
        const name = this.loadSelect.value;
        if (!name) return;
        const before = this.store.state.board;
        this.actions.loadBoard(name);
        // A refused load leaves the old board up, and it keeps its own entry.
        if (this.store.state.board === before) return;
        this.disarmBoard();
        this.stored = {
          board: this.store.state.board,
          name,
          text: this.actions.storedBoard(name),
        };
        // The next SAVE goes back where this came from, and says so.
        this.saveName.value = name;
      },
    }).el as HTMLButtonElement;
    this.loadBtn.classList.add('tb__load');
    // An armed DELETE is armed for one name. Moving the picker is a change of
    // aim, and the confirm must not follow it to a board nobody confirmed.
    this.loadSelect.addEventListener('change', () => this.disarmBoard());

    this.deleteBtn = makeButton({
      label: DELETE_LABEL,
      onClick: () => this.pressBoard('delete'),
    }).el as HTMLButtonElement;
    this.deleteBtn.classList.add('tb__delete', 'tb__confirm');

    this.newBtn = makeButton({
      label: NEW_LABEL,
      onClick: () => this.pressBoard('new'),
    }).el as HTMLButtonElement;
    this.newBtn.classList.add('tb__new', 'tb__confirm', 'ctl-btn--wide');
    this.describeBoard('save', false);
    this.describeBoard('new', false);
    this.describeBoard('delete', false);
    wireConfirm(this.saveBtn, () => {
      if (this.boardArmed === 'save') this.disarmBoard();
    });
    wireConfirm(this.newBtn, () => {
      if (this.boardArmed === 'new') this.disarmBoard();
    });
    wireConfirm(this.deleteBtn, () => {
      if (this.boardArmed === 'delete') this.disarmBoard();
    });

    const share = makeButton({ label: 'SHARE LINK', onClick: () => this.share() }).el;
    share.classList.add('tb__share', 'ctl-btn--wide');
    this.shareOut = document.createElement('input');
    this.shareOut.type = 'text';
    this.shareOut.readOnly = true;
    this.shareOut.className = 'ctl-text tb__share-out';
    this.shareOut.placeholder = 'LINK APPEARS HERE';
    this.shareOut.setAttribute('aria-label', 'Shareable board link');

    const exportBtn = makeButton({
      label: 'EXPORT JSON',
      onClick: () => this.actions.exportBoard(),
    }).el;
    exportBtn.classList.add('tb__export');

    // A bare file input can't be styled to match; the label is the button.
    const importLabel = document.createElement('label');
    importLabel.className = 'ctl-btn tb__import-label';
    importLabel.textContent = 'IMPORT JSON';
    const importInput = document.createElement('input');
    importInput.type = 'file';
    importInput.className = 'tb__import';
    importInput.accept = '.json,application/json';
    importInput.addEventListener('change', () => {
      const file = importInput.files?.[0];
      if (file) this.actions.importBoard(file);
      importInput.value = '';
    });
    importLabel.appendChild(importInput);

    this.populateBoards();
    return section('BOARD', [
      row([this.saveName, this.saveBtn]),
      row([this.loadSelect, this.loadBtn, this.deleteBtn]),
      share,
      this.shareOut,
      row([exportBtn, importLabel]),
      // Last, away from SAVE and LOAD: the one control here that discards the
      // board on screen.
      this.newBtn,
    ]);
  }

  /**
   * Accessible names for SAVE, NEW BOARD and DELETE, leading with the visible
   * text for the reason given at `describePopulate`. Armed, SAVE and DELETE
   * name the stored board they will cost.
   */
  private describeBoard(which: BoardConfirm, armed: boolean): void {
    const btn = this.boardBtn(which);
    let name: string;
    if (which === 'save') {
      name = armed
        ? `${ARMED_LABEL} — CONFIRM: REPLACE THE SAVED BOARD "${this.saveTarget}"`
        : `${SAVE_LABEL} — ${SAVE_NAME}`;
    } else if (which === 'new') {
      name = armed ? `${ARMED_LABEL} — CONFIRM: ${NEW_NAME}` : `${NEW_LABEL} — ${NEW_NAME}`;
    } else {
      name = armed
        ? `${ARMED_LABEL} — CONFIRM: DELETE THE SAVED BOARD "${this.deleteTarget}"`
        : `${DELETE_LABEL} — ${DELETE_NAME}`;
    }
    btn.title = name;
    btn.setAttribute('aria-label', name);
  }

  private boardBtn(which: BoardConfirm): HTMLButtonElement {
    return { save: this.saveBtn, new: this.newBtn, delete: this.deleteBtn }[which];
  }

  /**
   * SAVE writes straight away to a free name, or over the entry this very board
   * was last saved to or loaded from. Any other name that is already taken
   * holds a different board, which the write would destroy, so that asks first.
   * Unnamed boards are all UNTITLED, which makes it easy to do by accident.
   * So does its own entry, once another tab has stored something else there.
   */
  private pressSave(): void {
    const board = this.store.state.board;
    const confirmed = this.boardArmed === 'save';
    // The name inside a board is not the one it is stored under, so a blank
    // field means the entry this board came from, if it has one.
    const from = this.stored?.board === board ? this.stored.name : null;
    const name = confirmed
      ? this.saveTarget
      : this.saveName.value.trim() || (from ?? board.name.trim());
    const own = from === name && this.actions.storedBoard(name) === this.stored?.text;
    if (!confirmed && !own && this.actions.listBoards().includes(name)) {
      this.saveTarget = name;
      // SURE? has to say about what, and the field is where the eye already is.
      this.saveName.value = name;
      this.arm('save');
      return;
    }
    this.disarmBoard();
    this.actions.saveBoard(name);
    // Only once it is really there: storage can refuse the write.
    if (this.actions.listBoards().includes(name)) {
      this.stored = { board, name, text: this.actions.storedBoard(name) };
    }
    // So the board just saved can be loaded or deleted without closing the
    // menu first. The picker keeps its place; see `populateBoards`.
    this.populateBoards();
  }

  /**
   * The same two-press gesture as POPULATE, for the same reason: neither a
   * blanked board nor a deleted one can be brought back. Pressing the other
   * control re-arms that one and does nothing else.
   */
  private pressBoard(which: 'new' | 'delete'): void {
    if (this.boardArmed === which) {
      const target = this.deleteTarget;
      this.disarmBoard();
      if (which === 'new') {
        this.actions.newBoard();
        // The field still names the board just left behind, and the next SAVE
        // would write the new one over it.
        this.saveName.value = '';
      } else this.deleteSaved(target);
      return;
    }
    this.disarmBoard();
    if (which === 'delete') {
      const name = this.loadSelect.value;
      if (!name) return;
      this.deleteTarget = name;
    }
    this.arm(which);
  }

  /** One confirm at a time across the menu. The caller has set its target. */
  private arm(which: BoardConfirm): void {
    if (this.boardArmed !== which) this.disarmBoard();
    this.disarmPopulate();
    const btn = this.boardBtn(which);
    this.boardArmed = which;
    btn.textContent = ARMED_LABEL;
    btn.classList.add('tb__confirm--armed');
    this.describeBoard(which, true);
    this.boardTimer = window.setTimeout(() => this.disarmBoard(), POPULATE_CONFIRM_MS);
  }

  private disarmBoard(): void {
    window.clearTimeout(this.boardTimer);
    this.boardTimer = 0;
    const which = this.boardArmed;
    this.boardArmed = null;
    if (!which) return;
    const btn = this.boardBtn(which);
    btn.textContent = { save: SAVE_LABEL, new: NEW_LABEL, delete: DELETE_LABEL }[which];
    btn.classList.remove('tb__confirm--armed');
    this.describeBoard(which, false);
  }

  /** Delete a saved board and redraw the picker. The loaded board is not touched. */
  private deleteSaved(name: string): void {
    const hadFocus = document.activeElement === this.deleteBtn;
    this.actions.deleteBoard(name);
    this.populateBoards();
    // With the last board gone the button is disabled, and a disabled control
    // drops focus to the page. Hand it to the nearest thing still usable.
    if (hadFocus && this.deleteBtn.disabled) this.saveName.focus();
  }

  /**
   * One path for both shapes: `Promise.resolve` normalizes a plain string and a
   * promise alike. A void result (the action copied to the clipboard itself) and
   * a failure both clear the field rather than leaving a link from an older
   * board state sitting there looking current.
   */
  private share(): void {
    const out = this.shareOut;
    Promise.resolve(this.actions.shareUrl())
      .then((url) => {
        out.value = typeof url === 'string' ? url : '';
        if (out.value) out.select();
      })
      .catch(() => {
        out.value = '';
      });
  }

  /**
   * Redraw the saved-board picker. It keeps its place across a redraw: the same
   * name when that name is still there, otherwise the same position, so after
   * a delete the picker rests on the board that moved up into the gap.
   */
  private populateBoards(): void {
    const prevName = this.loadSelect.value;
    const prevIndex = this.loadSelect.selectedIndex;
    let names: string[];
    try {
      names = this.actions.listBoards() ?? [];
    } catch {
      names = [];
    }
    this.loadSelect.replaceChildren();
    for (const name of names) {
      const opt = document.createElement('option');
      opt.value = name;
      opt.textContent = name;
      this.loadSelect.appendChild(opt);
    }
    const empty = names.length === 0;
    this.loadSelect.disabled = empty;
    this.loadBtn.disabled = empty;
    this.deleteBtn.disabled = empty;
    if (empty) {
      const opt = document.createElement('option');
      opt.value = '';
      opt.textContent = '— NONE SAVED —';
      this.loadSelect.appendChild(opt);
    } else if (names.includes(prevName)) {
      this.loadSelect.value = prevName;
    } else {
      this.loadSelect.selectedIndex = Math.min(Math.max(prevIndex, 0), names.length - 1);
    }
  }

  private sync(): void {
    const { board, session } = this.store.state;

    // A SURE? was about the board that has just been swapped out. Blur is not
    // enough to stand it down: Safari and Firefox on macOS never focused the
    // button, and an import lands on its own time.
    if (this.shownBoard !== null && this.shownBoard !== board) {
      this.disarmRandomize();
      this.disarmPopulate();
      this.disarmBoard();
    }
    this.shownBoard = board;

    this.root.classList.toggle('tb--reduce-motion', session.reduceMotion);

    // Never rewrite the field mid-type; `commitBpm` redraws it on commit.
    if (document.activeElement !== this.bpmInput) this.bpmInput.value = String(board.tempo);

    this.playBtn.setAttribute('aria-pressed', String(session.playing));
    this.playBtn.classList.toggle('is-on', session.playing);

    this.bankTabs.forEach((tab, i) => {
      const active = i === session.activeBank;
      tab.classList.toggle('tb__bank--active', active);
      tab.setAttribute('aria-pressed', String(active));
    });

    // The latches are disclosure controls as well as switches: however a panel
    // was opened, the control that names it has to say so.
    this.seqLatch.setAttribute('aria-expanded', String(session.seqDrawerOpen));
    this.fxLatch.setAttribute('aria-expanded', String(session.fxOpen));

    const readout = session.reduceFlashing;
    this.lamp.hidden = readout;
    this.beats.hidden = !readout;
    if (readout) {
      window.clearTimeout(this.flashTimer);
      this.lamp.classList.remove('tb__lamp--on', 'tb__lamp--bar');
    }

    this.syncs.refreshAll();
  }
}
