/**
 * The bottom step sequencer.
 *
 * Collapsed it is a 28 px handle carrying the pattern summary and the playhead
 * position; open it becomes length/step/ADD-LANE controls over a scrolling lane
 * matrix. One `.seq__lane` per key in `board.pattern.rows`, `stepCount` cells
 * wide. The row array is only read, never resized here (the codec and
 * `setPattern` own its length).
 *
 * Two rules shape the update path:
 *
 * - The playhead never touches the store. `setPlayhead` moves a class between
 *   columns; at 16ths and 300 BPM that is 20 moves a second, and routing them
 *   through `store.set` would re-render every subscriber for a purely visual
 *   marker. The step is remembered so a rebuild can restore it.
 * - Store emits only rebuild the matrix when its *shape* changes (open state,
 *   step count, lane set, lane names). A flipped step just re-syncs classes on
 *   the existing buttons, which keeps cell elements alive under a drag-paint
 *   gesture: rebuilding mid-drag would detach the very cells the pointer is
 *   about to enter.
 */

import '../styles/seq.css';

import {
  STEP_BEATS_VALUES,
  STEP_COUNT_VALUES,
  padIndex,
  stepsPerBar,
  type Board,
  type Pad,
  type PadId,
  type StepBeats,
  type Store,
} from '../state';
import { SyncGroup, makeSelect } from './factory';
import { padLabel } from './padLabel';

/** The slice of `BoardActions` the drawer drives. */
export interface SeqDrawerActions {
  toggleStep(padId: PadId, step: number): void;
  addLane(padId: PadId): void;
  removeLane(padId: PadId): void;
  setPattern(patch: { stepCount?: number; stepBeats?: StepBeats }): void;
}

const STEP_BEATS_LABELS = ['1/16', '1/8', '1/4', '1/2', 'BAR'];
const NAME_MAX = 24;

/**
 * Closest two ruler marks may ever be, in steps. At the BAR spacing a single
 * step is a bar, so a mark per bar would be a number every 22 px and a bright
 * line down every column: a ruler you cannot read and a grid with no grouping
 * left in it. Below this the ruler counts several bars to the mark instead.
 */
const MIN_MARK_STEPS = 4;

/**
 * How long a scroll by the player suspends the playhead following.
 *
 * This prevents dragging the matrix somewhere to look at it and having the view
 * yanked back a sixteenth later. Four seconds is long enough to read a bar and
 * short enough that following comes back on its own, so there is nothing to
 * switch off and back on. Any further scroll restarts it, so someone still
 * working is never interrupted.
 */
const FOLLOW_PAUSE_MS = 4000;

/**
 * Where in the step area the playhead is parked when following moves the view:
 * a quarter in from the left, so the next few steps are already on screen and
 * the matrix jumps by pages rather than creeping a column at a time.
 */
const FOLLOW_LEAD = 0.25;

function padName(pad: Pad | undefined): string {
  const label = pad?.label?.trim();
  if (label) return label;
  const text = pad?.text.trim() ?? '';
  return text.length > NAME_MAX ? `${text.slice(0, NAME_MAX - 1)}…` : text;
}

interface Lane {
  padId: PadId;
  cells: HTMLButtonElement[];
  /**
   * What each cell is currently painted as, so a re-sync writes only the cells
   * that actually changed. At 256 steps across eight lanes a blind pass is 4096
   * attribute writes, and every emit on this store (the rack, the transport,
   * the autosave) would pay for them.
   */
  on: boolean[];
}

/** How the pattern is ruled off: bars, and the span the ruler marks. */
interface Marks {
  /** Steps to one bar at the current spacing. */
  perBar: number;
  /** Steps between ruler marks: a whole number of bars, never under
   *  `MIN_MARK_STEPS`. Also the distance the Page keys jump. */
  markSteps: number;
}

export class SeqDrawer {
  private el: HTMLElement;
  private store: Store;
  private actions: SeqDrawerActions;

  private root!: HTMLElement;
  private handle!: HTMLButtonElement;
  private handleSummary!: HTMLElement;
  private handleStep!: HTMLElement;
  private body!: HTMLElement;
  private laneList!: HTMLElement;
  private addSelect!: HTMLSelectElement;
  private lengthSelect!: HTMLSelectElement;

  private group = new SyncGroup();
  private unsubs: Array<() => void> = [];
  private lanes: Lane[] = [];
  /** Lane element → its index in `lanes`, so a delegated pointer event resolves
   *  to a cell without searching the matrix. Rebuilt with the lanes. */
  private laneRows = new Map<Element, number>();

  /** Current playhead column, or -1 for "not running". */
  private head = -1;
  /** The column the playhead is currently painted on, so moving it is a write
   *  to two cells per lane rather than a pass over every cell in the matrix. */
  private painted = -1;
  /** Shape of the last build; a change here forces a full rebuild. */
  private shape = '';
  /** The LENGTH options currently built, so the ladder is not rebuilt per emit. */
  private lengthOptions = '';

  /** When the player last scrolled the matrix themselves (see `followHead`). */
  private userScrollAt = 0;
  /**
   * The offset this component last wrote. A scroll event landing on that exact
   * value is the browser reporting our own write back to us; anything else is
   * the player, and following stands down for them. Without the distinction
   * following would suspend itself the first time it ever worked.
   */
  private autoScrollLeft = -1;

  /** Drag-paint: the state being painted, and whether a gesture is live. */
  private painting = false;
  private paintValue = false;
  /**
   * The board the gesture started on. A load or an import mid-drag replaces
   * every row object, and carrying on would paint the incoming board with the
   * outgoing one's stroke.
   */
  private paintBoard: Board | null = null;
  /** Swallow the synthetic click a pointer gesture leaves behind. */
  private suppressClick = false;

  /** The cell holding the matrix's single tab stop, as [lane, step]. */
  private roving: [number, number] = [0, 0];
  /** ...and the element itself, so moving the stop is two writes instead of a
   *  pass over every cell. Null after a rebuild: those elements are gone. */
  private rovingCell: HTMLButtonElement | null = null;

  private onPointerUp = (): void => {
    if (!this.painting) return;
    this.endPaint();
    // The click for this gesture is still queued; drop the guard behind it.
    setTimeout(() => {
      this.suppressClick = false;
    }, 0);
  };

  /**
   * Escape closes the drawer for someone working inside it. Capture phase, and
   * swallowed only when it actually closes something, so Escape otherwise
   * reaches the global STOP ALL binding whichever order the listeners were
   * registered in.
   *
   * Two guards, because the drawer opens with the app and coexists with the
   * effects rack:
   *
   * - Focus. The drawer is furniture, not an overlay: it is up from the moment
   *   the grid appears. A drawer that swallowed Escape from anywhere would leave
   *   a fresh session with no panic key, which Escape must never stop being.
   *   Inside the lane matrix it is still the way out, and the handle takes
   *   focus back on the way.
   * - The rack. It sits above the drawer and answers Escape from anywhere, so
   *   one press dismisses the top panel only. Its listener is on `document` too
   *   and `stopPropagation` does not stop a sibling listener on the same node,
   *   so the precedence cannot lean on registration order: whichever ran first,
   *   one of these two reads true, `fxOpen` if the rack has yet to run,
   *   `defaultPrevented` if it already has.
   */
  private onKeyDown = (e: KeyboardEvent): void => {
    if (e.key !== 'Escape' || !this.store.state.session.seqDrawerOpen) return;
    if (this.store.state.session.fxOpen || e.defaultPrevented) return;
    const active = this.root.ownerDocument.activeElement;
    if (!active || !this.root.contains(active)) return;
    // Places the focus only rests, so whoever is there is playing rather than working in the drawer.
    if (active.matches('.seq, .seq__lane-code, .seq__empty')) return;
    this.store.set((s) => {
      s.session.seqDrawerOpen = false;
    });
    this.handle.focus();
    // Mark and stop, like every dismissing handler in the chain. The drawer is
    // last today, so the mark has no reader, but another dismissible surface
    // registered after this listener would otherwise see an unmarked Escape and
    // double-dismiss.
    e.preventDefault();
    e.stopPropagation();
  };

  constructor(el: HTMLElement, store: Store, actions: SeqDrawerActions) {
    this.el = el;
    this.store = store;
    this.actions = actions;

    this.build();
    this.render();
    this.unsubs.push(this.group.bind(store));
    this.unsubs.push(store.subscribe(() => this.render()));
    window.addEventListener('pointerup', this.onPointerUp);
    window.addEventListener('pointercancel', this.onPointerUp);
    document.addEventListener('keydown', this.onKeyDown, true);
  }

  /** Move the playhead marker. Pure DOM; deliberately never writes state. */
  setPlayhead(step: number): void {
    this.head = Number.isInteger(step) ? step : -1;
    this.paintHead();
    this.followHead();
    this.updateHandleStep();
  }

  destroy(): void {
    for (const off of this.unsubs) off();
    this.unsubs = [];
    window.removeEventListener('pointerup', this.onPointerUp);
    window.removeEventListener('pointercancel', this.onPointerUp);
    document.removeEventListener('keydown', this.onKeyDown, true);
    this.laneList.removeEventListener('scroll', this.onLanesScroll);
  }

  /** The persistent chrome: handle and controls are built once and kept. */
  private build(): void {
    this.root = document.createElement('div');
    this.root.className = 'seq';
    // Able to take the focus when it shuts (see `rebuild`), so it needs a name.
    this.root.tabIndex = -1;
    this.root.setAttribute('role', 'group');
    this.root.setAttribute('aria-label', 'Sequencer');

    const handle = document.createElement('button');
    handle.type = 'button';
    handle.className = 'seq__handle';
    const title = document.createElement('span');
    title.className = 'seq__handle-title';
    title.textContent = 'SEQ';
    this.handleSummary = document.createElement('span');
    this.handleSummary.className = 'seq__handle-summary';
    this.handleStep = document.createElement('span');
    this.handleStep.className = 'seq__handle-step';
    handle.append(title, this.handleSummary, this.handleStep);
    // Says nothing about `fxOpen`: the rack and drawer are separate shell rows
    // and can be open together.
    handle.addEventListener('click', () => {
      this.store.set((s) => {
        s.session.seqDrawerOpen = !s.session.seqDrawerOpen;
      });
    });
    this.handle = handle;

    this.body = document.createElement('div');
    this.body.className = 'seq__body';

    const controls = document.createElement('div');
    controls.className = 'seq__controls';

    // Options are owned by `syncLength` rather than fixed here, and the control
    // deliberately stays out of the SyncGroup: the group refreshes before this
    // component's own render, which for an off-ladder length would set a value
    // whose option does not exist yet. Owning both halves keeps them in step.
    const length = makeSelect({
      label: 'LENGTH',
      options: [],
      get: () => String(this.pattern.stepCount),
      set: (v) => this.actions.setPattern({ stepCount: Number(v) }),
    });
    length.el.classList.add('seq__ctl', 'seq__ctl--length');
    this.lengthSelect = length.el.querySelector('select')!;
    this.lengthSelect.title = 'Pattern length in steps';

    const step = makeSelect({
      label: 'STEP',
      options: STEP_BEATS_VALUES.map(
        (v, i) => [String(v), STEP_BEATS_LABELS[i]] as [string, string],
      ),
      get: () => String(this.pattern.stepBeats),
      set: (v) => this.actions.setPattern({ stepBeats: Number(v) as StepBeats }),
    });
    step.el.classList.add('seq__ctl', 'seq__ctl--step');
    this.group.add(step);

    controls.append(length.el, step.el, this.buildAddLane());

    this.laneList = document.createElement('div');
    this.laneList.className = 'seq__lanes';
    // Delegated: the cells are torn down and rebuilt on every shape change, so
    // per-cell listeners would be re-attached by the hundred.
    this.laneList.addEventListener('keydown', this.onLaneKeyDown);
    this.laneList.addEventListener('focusin', this.onLaneFocusIn);
    this.laneList.addEventListener('click', this.onLaneClick);
    this.laneList.addEventListener('pointerdown', this.onLanePointerDown);
    this.laneList.addEventListener('pointerover', this.onLanePointerOver);
    this.laneList.addEventListener('scroll', this.onLanesScroll, { passive: true });

    this.body.append(controls, this.laneList);
    this.root.append(handle, this.body);
    this.el.replaceChildren(this.root);
  }

  /**
   * ADD LANE is hand-rolled rather than a factory select: its options track the
   * pads that currently hold text, so they are repopulated on every render.
   */
  private buildAddLane(): HTMLElement {
    const wrap = document.createElement('label');
    wrap.className = 'ctl ctl-select seq__ctl seq__ctl--add';
    const name = document.createElement('span');
    name.className = 'ctl-select__label';
    name.textContent = 'ADD LANE';

    this.addSelect = document.createElement('select');
    this.addSelect.className = 'ctl-select__el';
    this.addSelect.setAttribute('aria-label', 'Add lane');
    this.addSelect.addEventListener('change', () => {
      const padId = this.addSelect.value;
      this.addSelect.value = '';
      if (padId) this.actions.addLane(padId);
    });

    wrap.append(name, this.addSelect);
    return wrap;
  }

  private get pattern() {
    return this.store.state.board.pattern;
  }

  private padOf(padId: PadId): Pad | undefined {
    return this.store.state.board.pads[padIndex(padId)];
  }

  /**
   * Everything the built DOM depends on apart from the step values themselves.
   * Cheap to recompute (64 pads worst case) and cheaper than a blind rebuild.
   */
  private shapeOf(): string {
    const p = this.pattern;
    const parts = [
      this.store.state.session.seqDrawerOpen ? 'open' : 'shut',
      String(p.stepCount),
      String(p.stepBeats),
    ];
    for (const padId of Object.keys(p.rows)) {
      const pad = this.padOf(padId);
      parts.push(`${padId}~${padName(pad)}~${pad?.text.trim() ? 1 : 0}`);
    }
    // Names, not just ids: retyping a candidate pad changes no lane and no id
    // set, but it does change the ADD LANE option that pad is rendered into.
    for (const id of this.candidates()) parts.push(`+${id}~${padName(this.padOf(id))}`);
    return parts.join('|');
  }

  /**
   * How the current pattern is ruled off. A bar is `BEATS_PER_BAR / stepBeats`
   * steps, which is the only span that makes the cells' "bar N" labels mean
   * anything; the ruler counts whole bars to the mark, widening the span when a
   * single bar is too narrow to label.
   */
  private get marks(): Marks {
    const perBar = stepsPerBar(this.pattern.stepBeats);
    const barsPerMark = Math.max(1, Math.ceil(MIN_MARK_STEPS / perBar));
    return { perBar, markSteps: perBar * barsPerMark };
  }

  private render(): void {
    this.syncLength();
    const shape = this.shapeOf();
    if (shape !== this.shape) {
      this.shape = shape;
      this.rebuild();
    }
    this.syncCells();
    this.updateHandle();
  }

  /**
   * The LENGTH ladder, plus the current length when it is not on it.
   *
   * Saved boards and share links may hold any integer from 1 to 16, so 7- and
   * 13-step patterns exist. With that value missing
   * from the list the select would show the first option instead, and the next
   * thing the player touched would silently re-cut their pattern. So the
   * document's own length is always offered, and drops back out again as soon
   * as it lands on the ladder.
   */
  private syncLength(): void {
    const current = this.pattern.stepCount;
    const ladder: number[] = [...STEP_COUNT_VALUES];
    const values = ladder.includes(current) ? ladder : [...ladder, current].sort((a, b) => a - b);
    const signature = values.join(',');
    if (signature !== this.lengthOptions) {
      this.lengthOptions = signature;
      this.lengthSelect.replaceChildren(
        ...values.map((v) => {
          const opt = document.createElement('option');
          opt.value = String(v);
          opt.textContent = String(v);
          return opt;
        }),
      );
    }
    this.lengthSelect.value = String(current);
  }

  private rebuild(): void {
    const open = this.store.state.session.seqDrawerOpen;
    // Shut around the focus by Alt+S, the drawer itself takes it. The handle would answer Space,
    // meant for the sequencer, by opening the drawer again.
    if (!open && this.body.contains(this.root.ownerDocument.activeElement)) this.root.focus();
    this.root.classList.toggle('seq--open', open);
    this.body.hidden = !open;
    this.handle.setAttribute('aria-expanded', String(open));

    this.lanes = [];
    this.laneRows.clear();
    // The cells are all new, so nothing carries the mark or the tab stop yet.
    this.painted = -1;
    this.rovingCell = null;
    if (!open) {
      this.laneList.replaceChildren();
      this.rebaseScroll();
      return;
    }

    this.fillAddLane();

    const padIds = Object.keys(this.pattern.rows);
    if (padIds.length === 0) {
      const empty = document.createElement('p');
      empty.className = 'seq__empty';
      empty.textContent = 'NO LANES — PICK A PAD FROM ADD LANE';
      this.laneList.replaceChildren(empty);
      this.rebaseScroll();
      return;
    }

    this.laneList.replaceChildren(
      this.buildRuler(),
      ...padIds.map((padId) => this.buildLane(padId)),
    );
    // Before `followHead`, and on every exit above (see `rebaseScroll`).
    this.rebaseScroll();
    this.paintHead();
    this.followHead();
    this.applyRoving();
  }

  /**
   * Re-read where the lane list is actually scrolled to, after replacing its
   * contents.
   *
   * Shorter content means the browser clamps `scrollLeft` and reports that as a
   * scroll event, which, measured against a baseline from before the rebuild,
   * is indistinguishable from the player dragging the matrix and stops the
   * playhead following for four seconds. Collapsing and reopening the drawer
   * does this, and so does dropping LENGTH from 256 to 16 mid-play; the latter
   * also skips `followHead`'s own refresh, because by then the content fits and
   * it returns before writing anything.
   */
  private rebaseScroll(): void {
    this.autoScrollLeft = this.laneList.scrollLeft;
  }

  /**
   * The bar ruler: a numbered strip above the lanes, inside the same scroller
   * so it travels with the columns. At sixteen steps you could count the beat
   * groups; at 256 the only way to know where you are is to be told.
   *
   * `aria-hidden` because it repeats what every cell's own label already says:
   * a screen reader walking the matrix hears "bar 18" on the step itself, and a
   * parallel strip of bare numbers would only be noise between it and the
   * lanes.
   */
  private buildRuler(): HTMLElement {
    const { perBar, markSteps } = this.marks;
    const total = this.pattern.stepCount;

    const ruler = document.createElement('div');
    ruler.className = 'seq__ruler';
    ruler.setAttribute('aria-hidden', 'true');

    // Holds the ruler clear of the pinned lane names, which sit over the left
    // edge of the scroll port at every offset.
    const gutter = document.createElement('div');
    gutter.className = 'seq__ruler-gutter';

    const track = document.createElement('div');
    track.className = 'seq__ruler-track';
    for (let i = 0; i < total; i += markSteps) {
      const mark = document.createElement('span');
      mark.className = 'seq__ruler-mark';
      // The span in cells, which the stylesheet turns into a width off the same
      // two tokens the cells are sized from, so the ruler cannot drift from the
      // columns when the phone widens them. The last mark is short whenever the
      // length is not a whole number of marks.
      mark.style.setProperty('--seq-mark-span', String(Math.min(markSteps, total - i)));
      mark.textContent = String(Math.floor(i / perBar) + 1);
      track.appendChild(mark);
    }

    ruler.append(gutter, track);
    return ruler;
  }

  /**
   * Focus the name of the lane now at `at`, or the nearest there is. A name and
   * not a control: the next × would empty the pattern under a held Enter, and
   * ADD LANE would answer the pad keys by adding a lane.
   */
  private focusLaneName(at: number): void {
    const names = this.laneList.querySelectorAll<HTMLElement>('.seq__lane-code, .seq__empty');
    const name = names[Math.min(at, names.length - 1)];
    if (!name) return;
    name.tabIndex = -1;
    name.focus();
  }

  private buildLane(padId: PadId): HTMLElement {
    const pad = this.padOf(padId);
    const code = padLabel(padId);
    const lane = document.createElement('div');
    lane.className = 'seq__lane';
    lane.classList.toggle('seq__lane--dead', !pad?.text.trim());

    const head = document.createElement('div');
    head.className = 'seq__lane-head';

    const codeEl = document.createElement('span');
    codeEl.className = 'seq__lane-code';
    codeEl.textContent = code;

    const nameEl = document.createElement('span');
    nameEl.className = 'seq__lane-name';
    nameEl.textContent = padName(pad);

    const remove = document.createElement('button');
    remove.type = 'button';
    remove.className = 'seq__lane-remove';
    remove.textContent = '×';
    remove.title = `Remove lane ${code}`;
    remove.setAttribute('aria-label', `Remove lane ${code}`);
    remove.addEventListener('click', (e) => {
      const at = [...this.laneList.querySelectorAll('.seq__lane-remove')].indexOf(remove);
      this.actions.removeLane(padId);
      // The button went with its lane. Only a keyboard player (`detail` counts a mouse's presses)
      // needs a place to carry on from.
      if (e.detail === 0 && !remove.isConnected) this.focusLaneName(at);
    });

    head.append(codeEl, nameEl, remove);

    const steps = document.createElement('div');
    steps.className = 'seq__steps';
    steps.setAttribute('role', 'group');
    steps.setAttribute('aria-label', `Steps for ${code}`);

    const row = this.pattern.rows[padId];
    const cells: HTMLButtonElement[] = [];
    const on: boolean[] = [];
    for (let i = 0; i < this.pattern.stepCount; i++) {
      const lit = row?.[i] === true;
      // Painted from the row as it is built rather than left for `syncCells`:
      // at 256 steps that is one pass over the matrix instead of two.
      const cell = this.buildCell(i, code, lit);
      cells.push(cell);
      on.push(lit);
      steps.appendChild(cell);
    }

    lane.append(head, steps);
    this.laneRows.set(lane, this.lanes.length);
    this.lanes.push({ padId, cells, on });
    return lane;
  }

  private buildCell(i: number, code: string, on: boolean): HTMLButtonElement {
    const { perBar, markSteps } = this.marks;
    const total = this.pattern.stepCount;

    const cell = document.createElement('button');
    cell.type = 'button';
    // Two strengths of rule: the four-step mark is the beat group; the bar line
    // is the real bar, and at 256 steps it is what the eye counts along.
    const classes = ['seq__cell'];
    if (i % 4 === 0) classes.push('seq__cell--bar');
    if (i % markSteps === 0) classes.push('seq__cell--barline');
    if (on) classes.push('seq__cell--on');
    cell.className = classes.join(' ');
    cell.dataset.step = String(i);
    // Out of the tab order from birth; `applyRoving` promotes exactly one back
    // into it. Set here so that pass is two writes rather than 2048.
    cell.tabIndex = -1;
    cell.setAttribute('aria-pressed', String(on));
    // "Step 137" alone says nothing about where in a 256-step pattern you are,
    // so the position and the bar are named with it.
    cell.setAttribute(
      'aria-label',
      `${code} step ${i + 1} of ${total}, bar ${Math.floor(i / perBar) + 1}`,
    );
    return cell;
  }

  /*
   * Click and the drag-paint gesture are delegated to the lane list, like the
   * keyboard: three listeners per cell across a 256-step matrix on eight lanes
   * is six thousand registrations, torn down and rebuilt every time the length
   * changes.
   *
   * `pointerover` rather than `pointerenter`, because only the former bubbles.
   * Cells have no children, so the two mean the same thing here.
   */

  private onLaneClick = (e: MouseEvent): void => {
    const at = this.cellAt(e.target);
    if (!at) return;
    // Keyboard-driven clicks report detail 0 and always count; a pointer
    // gesture has already applied its own toggle on pointerdown.
    if (this.suppressClick && e.detail !== 0) return;
    this.actions.toggleStep(this.lanes[at[0]].padId, at[1]);
  };

  private onLanePointerDown = (e: Event): void => {
    const at = this.cellAt(e.target);
    if (!at) return;
    const padId = this.lanes[at[0]].padId;
    this.painting = true;
    this.suppressClick = true;
    this.paintBoard = this.store.state.board;
    this.paintValue = !this.isOn(padId, at[1]);
    this.apply(padId, at[1], this.paintValue);
  };

  private onLanePointerOver = (e: Event): void => {
    if (!this.painting) return;
    const at = this.cellAt(e.target);
    if (!at) return;
    // The board went out from under the stroke (a load, an import, a share
    // link). Whatever the finger is over now is not what it set out to paint.
    if (this.store.state.board !== this.paintBoard) {
      this.endPaint();
      return;
    }
    this.apply(this.lanes[at[0]].padId, at[1], this.paintValue);
  };

  private endPaint(): void {
    this.painting = false;
    this.paintBoard = null;
  }

  /**
   * Arrows walk the matrix: left/right along a lane, up/down between lanes,
   * Home/End to the ends of the row. Same shape as the pad grid's, so the two
   * playing surfaces answer the same keys.
   *
   * PageUp/PageDown are the coarse jump a 256-step row needs: one ruler mark,
   * so the key lands on a column the ruler numbers and the jump is a span you
   * can see rather than an arbitrary stride. Neither collides with anything in
   * the global map, which claims the arrows and the bank keys only.
   *
   * They clamp where the arrows refuse: holding PageDown should walk you to the
   * end of a long row rather than stopping a fraction of a mark short of it,
   * while a held arrow must not creep past the edge it is meant to sit on.
   */
  private onLaneKeyDown = (e: KeyboardEvent): void => {
    const at = this.cellAt(e.target);
    if (!at) return;
    const [row, col] = at;
    const lastCol = this.lanes[row].cells.length - 1;
    const jump = this.marks.markSteps;

    let next: [number, number];
    switch (e.key) {
      case 'ArrowRight':
        next = [row, col + 1];
        break;
      case 'ArrowLeft':
        next = [row, col - 1];
        break;
      case 'ArrowDown':
        next = [row + 1, col];
        break;
      case 'ArrowUp':
        next = [row - 1, col];
        break;
      case 'Home':
        next = [row, 0];
        break;
      case 'End':
        next = [row, lastCol];
        break;
      case 'PageDown':
        next = [row, Math.min(lastCol, col + jump)];
        break;
      case 'PageUp':
        next = [row, Math.max(0, col - jump)];
        break;
      default:
        return;
    }
    // Claimed either way: the global map reads arrows as pad-grid navigation,
    // and an edge press must not fall through to it and move the selection.
    e.preventDefault();

    const [r, c] = next;
    const lane = this.lanes[r];
    if (!lane || c < 0 || c >= lane.cells.length) return;
    this.roving = [r, c];
    this.applyRoving();
    lane.cells[c].focus();
  };

  /** Tabbing or clicking into a cell moves the tab stop to it. */
  private onLaneFocusIn = (e: FocusEvent): void => {
    const at = this.cellAt(e.target);
    if (!at) return;
    this.roving = at;
    this.applyRoving();
  };

  /**
   * `[lane, step]` for an event target inside a cell, or null.
   *
   * Resolved from the element's own `data-step` and a lane-to-row map rather
   * than by searching the matrix: this is on the drag-paint path, and a scan
   * costs `lanes x steps` comparisons per pointer move (2048 at the 256-step
   * maximum) for every cell a finger crosses. The identity check at the end
   * makes the shortcut safe: a stale element from a torn-down build resolves to
   * a row and column that no longer hold it, and is refused.
   */
  private cellAt(target: EventTarget | null): [number, number] | null {
    if (!(target instanceof Element)) return null;
    const cell = target.closest<HTMLButtonElement>('button.seq__cell');
    if (!cell) return null;
    const col = Number(cell.dataset.step);
    const laneEl = cell.closest('.seq__lane');
    if (!laneEl || !Number.isInteger(col)) return null;
    const row = this.laneRows.get(laneEl);
    if (row === undefined) return null;
    return this.lanes[row]?.cells[col] === cell ? [row, col] : null;
  }

  /**
   * One tab stop for the whole matrix. Sixteen steps across eight lanes is 128
   * cells, and without this Tab has to cross every one of them to leave.
   *
   * Moving it is two writes, on the same change-gate principle as `paintHead`:
   * a pass over the matrix would be 2048 `tabindex` writes per call at the
   * 256-step maximum, and this runs twice per keypress (once for the key and
   * once for the `focusin` its own `focus()` fires), so a held PageDown would
   * be a huge amount of attribute churn. The cells are built at -1, so the
   * initial state costs nothing beyond the build itself.
   */
  private applyRoving(): void {
    if (this.lanes.length === 0) return;
    const row = Math.min(this.roving[0], this.lanes.length - 1);
    const col = Math.min(this.roving[1], Math.max(0, this.lanes[row].cells.length - 1));
    this.roving = [row, col];
    const next = this.lanes[row].cells[col] ?? null;
    if (next === this.rovingCell) return;
    if (this.rovingCell) this.rovingCell.tabIndex = -1;
    if (next) next.tabIndex = 0;
    this.rovingCell = next;
  }

  /** Drive a cell to `value` through the toggle-only action. */
  private apply(padId: PadId, i: number, value: boolean): void {
    if (this.isOn(padId, i) !== value) this.actions.toggleStep(padId, i);
  }

  private isOn(padId: PadId, i: number): boolean {
    return this.pattern.rows[padId]?.[i] === true;
  }

  /**
   * Re-sync the lit cells, writing only the ones that actually changed.
   *
   * Every emit on this store lands here (a tempo nudge, an autosave, a knob in
   * the effects rack), and at 256 steps across eight lanes a blind pass is 4096
   * attribute writes for, almost always, nothing at all.
   */
  private syncCells(): void {
    for (const lane of this.lanes) {
      const row = this.pattern.rows[lane.padId];
      for (let i = 0; i < lane.cells.length; i++) {
        const on = row?.[i] === true;
        if (lane.on[i] === on) continue;
        lane.on[i] = on;
        lane.cells[i].classList.toggle('seq__cell--on', on);
        lane.cells[i].setAttribute('aria-pressed', String(on));
      }
    }
  }

  /**
   * Move the playhead mark: two cells per lane, not a pass over the matrix.
   *
   * At a sixteenth and 300 BPM this runs twenty times a second, and a sweep
   * that touched every cell would be 2048 class writes each time at 256 steps.
   * Out-of-range columns index to `undefined` and are skipped, which is also how
   * "not running" (-1) paints nothing.
   */
  private paintHead(): void {
    if (this.painted === this.head) return;
    for (const lane of this.lanes) {
      lane.cells[this.painted]?.classList.remove('seq__cell--head');
      lane.cells[this.head]?.classList.add('seq__cell--head');
    }
    this.painted = this.head;
  }

  /** A scroll we did not make is the player's, and it stands following down. */
  private onLanesScroll = (): void => {
    const at = this.laneList.scrollLeft;
    if (Math.abs(at - this.autoScrollLeft) <= 1) return;
    this.autoScrollLeft = at;
    this.userScrollAt = Date.now();
  };

  /**
   * Keep the playhead in view, unless the player has scrolled the matrix
   * themselves recently, in which case the view is theirs (see
   * `FOLLOW_PAUSE_MS`).
   *
   * Geometry comes off four measured numbers rather than a per-cell layout
   * read: the scroll port's width, the content width, where it is scrolled to,
   * and the width of the lane names pinned over the port's left edge. A cell's
   * position is then arithmetic, so this costs nothing per step and asks the
   * browser for no layout it was not going to do anyway. Every guard below is a
   * "there is nothing to scroll" case, an unlaid-out or shut drawer included,
   * which keeps this inert until the matrix genuinely outruns its port.
   */
  private followHead(): void {
    if (this.head < 0 || this.lanes.length === 0) return;
    if (Date.now() - this.userScrollAt < FOLLOW_PAUSE_MS) return;

    const port = this.laneList.clientWidth;
    const content = this.laneList.scrollWidth;
    if (!(port > 0) || content <= port) return;

    const total = this.pattern.stepCount;
    if (total < 1) return;
    const gutter = this.laneList.querySelector<HTMLElement>('.seq__lane-head')?.offsetWidth ?? 0;
    const pitch = (content - gutter) / total;
    if (!(pitch > 0)) return;

    // The lane names sit over the left `gutter` px of the port at every offset,
    // so a step hiding behind them is not in view however far it is scrolled.
    const x = gutter + this.head * pitch;
    const visibleFrom = this.laneList.scrollLeft + gutter;
    const visibleTo = this.laneList.scrollLeft + port;
    if (x >= visibleFrom && x + pitch <= visibleTo) return;

    const target = x - gutter - (port - gutter) * FOLLOW_LEAD;
    this.laneList.scrollLeft = Math.max(0, Math.min(content - port, target));
    // Read back rather than trusting the write: the browser clamps it, and a
    // remembered value that disagrees would read as the player scrolling.
    this.autoScrollLeft = this.laneList.scrollLeft;
  }

  /** Pads holding text are lane candidates, in pad order across all banks. */
  private candidates(): PadId[] {
    return this.store.state.board.pads.filter((p) => p.text.trim()).map((p) => p.id);
  }

  private fillAddLane(): void {
    const placeholder = document.createElement('option');
    placeholder.value = '';
    placeholder.textContent = '—';
    const options = this.candidates().map((padId) => {
      const opt = document.createElement('option');
      opt.value = padId;
      opt.textContent = `${padLabel(padId)} ${padName(this.padOf(padId))}`;
      opt.disabled = padId in this.pattern.rows;
      return opt;
    });
    this.addSelect.replaceChildren(placeholder, ...options);
    this.addSelect.value = '';
    this.addSelect.disabled = options.length === 0;
  }

  private updateHandle(): void {
    const p = this.pattern;
    const beats = STEP_BEATS_LABELS[STEP_BEATS_VALUES.indexOf(p.stepBeats)] ?? String(p.stepBeats);
    const lanes = Object.keys(p.rows).length;
    this.handleSummary.textContent = `${p.stepCount} × ${beats} · ${lanes} LANE${lanes === 1 ? '' : 'S'}`;
    this.updateHandleStep();
  }

  private updateHandleStep(): void {
    const total = this.pattern.stepCount;
    const live = this.head >= 0 && this.head < total;
    this.handleStep.textContent = `${live ? String(this.head + 1).padStart(2, '0') : '--'}/${total}`;
  }
}
