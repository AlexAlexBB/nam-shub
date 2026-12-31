/**
 * The pad editor rail.
 *
 * Bound to `session.selectedPadId`: everything here edits exactly one pad, and
 * the panel is a "select a pad" placeholder until there is one.
 *
 * Two rules shape the update model:
 *
 * 1. The DOM is rebuilt only when the selection changes. Every other store emit
 *    refreshes values in place, because a rebuild would destroy focus, the
 *    caret and any half-typed text while the user is still editing — and pad
 *    edits emit on every keystroke elsewhere in the app.
 * 2. A control that currently holds focus is never refreshed. Writing back
 *    `pad.text` while someone is typing into the textarea would clobber the
 *    caret; the same guard keeps a slider steady mid-drag.
 *
 * Text fields therefore commit on `change` (blur / Enter), not on `input`: an
 * edit becomes a store write once, when the user is done with the field, which
 * is also what the render pipeline wants (one re-render per finished edit
 * rather than one per keystroke).
 */

import { MAX_LABEL, MAX_TEXT } from '../board/codec';
import {
  BANK_SIZE,
  DEFAULT_RHYTHM_BEATS,
  LOOP_BEAT_VALUES,
  LOOP_OFFSET_MAX,
  LOOP_OFFSET_STEP,
  DEFAULT_RHYTHM_PATTERN,
  RHYTHM_BEAT_VALUES,
  RHYTHM_PATTERNS,
  defaultGlitch,
  effectiveOffset,
  padIndex,
  rhythmOf,
  speaksInWords,
  type Board,
  type EngineId,
  type Pad,
  type PadId,
  type PadLoop,
  type PadRhythm,
  type RhythmPatternId,
  type Store,
} from '../state';
import { BEATS_PER_BAR } from '../transport/Transport';
import type { VoiceParams } from '../tts/types';
import { VOICE_PRESETS } from './voicePresets';
import {
  makeButton,
  makeSelect,
  makeSlider,
  makeToggle,
  section,
  wireConfirm,
  type Sync,
} from './factory';
import { padLabel } from './padLabel';
import '../styles/inspector.css';

export { padLabel };

/**
 * The slice of `BoardActions` the inspector needs. Declared structurally so
 * this module has no dependency on the action wiring.
 */
export interface InspectorActions {
  editPad(padId: PadId, patch: Partial<Pad>): void;
  applyVoicePreset(padId: PadId, presetId: string): void;
  triggerTest(padId: PadId): void;
  clearPad(padId: PadId): void;
  duplicatePad(from: PadId, to: PadId): void;
  toggleLoop(padId: PadId): void;
}

/** A control plus the element whose focus suppresses its refresh. */
interface Bound extends Sync {
  el: HTMLElement;
}

const BANK_COUNT = 4;

/** How long an armed CLEAR waits for its confirming press before standing down. */
const CLEAR_CONFIRM_MS = 3000;

/**
 * How recently a pointer must have gone down for a selection change to count as
 * "the user tapped a pad". Arrow-key navigation walks the selection with no
 * pointer near it, and both things a tap earns (focus in the text field, and
 * the phone sheet coming up) would strand a keyboard player mid-grid.
 */
const POINTER_SELECT_MS = 700;

const ENGINE_OPTIONS: [EngineId, string][] = [
  ['sam', 'SAM'],
  ['mespeak', 'MESPEAK'],
  ['kokoro', 'KOKORO [DL]'],
];

/** Engines with selectable voice variants; SAM has none. */
const VARIANT_ENGINES: EngineId[] = ['mespeak', 'kokoro'];

const PAD_COUNT_TOTAL = BANK_SIZE * BANK_COUNT;

/**
 * How a loop length is named in the menu. Past a bar it is counted in bars:
 * "32 BARS" is a length a player can picture, "128 BEATS" is arithmetic. Below
 * that the beat is the useful unit: a 4-beat loop is a bar, but it is heard
 * and edited as four beats against everything else on the board.
 */
function loopLengthLabel(beats: number): string {
  if (beats >= BEATS_PER_BAR * BEATS_PER_BAR) return `${beats / BEATS_PER_BAR} BARS`;
  return `${beats} BEAT${beats === 1 ? '' : 'S'}`;
}

/**
 * How a word interval is named: "½ BEAT / 1 BEAT / 2 BEATS / 1 BAR". The top
 * of this ladder is the bar, so it is named as one, unlike the loop ladder,
 * where bars only become the useful unit several entries up.
 */
function rhythmIntervalLabel(beats: number): string {
  if (beats === BEATS_PER_BAR) return '1 BAR';
  if (beats === 0.5) return '½ BEAT';
  return `${beats} BEAT${beats === 1 ? '' : 'S'}`;
}

/**
 * True while focus sits inside `el`, the signal to leave it alone. A checkbox does not count: nobody
 * types into one, and left alone LOOP would go on showing off after Shift+2 had turned it on.
 */
function holdsFocus(el: HTMLElement): boolean {
  const active = el.ownerDocument.activeElement;
  if (active instanceof HTMLInputElement && active.type === 'checkbox') return false;
  return !!active && active !== el.ownerDocument.body && el.contains(active);
}

/**
 * Move a loop length into the domain of the mode it is switching to, so the
 * beats `<select>` always has a matching option and seconds stay in range.
 */
function coerceLoopValue(mode: PadLoop['mode'], value: number): number {
  if (mode === 'seconds') return Math.min(60, Math.max(0.25, Math.round(value * 4) / 4));
  const beats = LOOP_BEAT_VALUES as readonly number[];
  return beats.reduce(
    (best, v) => (Math.abs(v - value) < Math.abs(best - value) ? v : best),
    beats[0],
  );
}

export class Inspector {
  private readonly unsubscribe: () => void;
  /** Controls refreshed on every emit (skipping whichever one has focus). */
  private bound: Bound[] = [];
  /** The pad the current DOM was built for; `undefined` = empty state. */
  private builtFor: PadId | undefined;
  /**
   * The board the current DOM was built over. Selection alone is not enough:
   * a load, an import or a share link swaps every pad out from under an
   * unchanged `selectedPadId`, and a control still holding focus would then
   * commit the OLD board's value onto the new one on its next blur.
   */
  private builtBoard: Board | undefined;
  private loopValueHost: HTMLElement | null = null;
  private loopValueMode: PadLoop['mode'] | null = null;
  private loopValue: Bound | null = null;
  /** OFFSET's row, hidden whole in seconds mode (see `refresh`). */
  private offsetRow: HTMLElement | null = null;
  /** The INTERVAL and PATTERN rows, hidden whole while the mode is off. */
  private rhythmRows: HTMLElement[] = [];
  private variantRow: HTMLElement | null = null;
  private textInput: HTMLTextAreaElement | HTMLInputElement | null = null;

  /** CLEAR's confirming-press window; non-zero means it is armed. */
  private clearTimer = 0;
  private clearBtn: HTMLButtonElement | null = null;

  /** The narrow-viewport bottom sheet this panel lives in, if it has one. */
  private readonly sheet: HTMLElement | null;
  private sheetOpen = false;
  /**
   * Whether the sheet has been up at all this session, by the discovery raise
   * in `build` or by the user's own ▴. Once it has, the sheet is theirs.
   * Deliberately not persisted: nothing about the sheet is, and a reload is
   * allowed to put a player back at the raise that shows them the editor.
   */
  private sheetIntroduced = false;
  private sheetBtn: HTMLButtonElement | null = null;

  /** The width at which shell.css turns the rail into the sheet. Null without `matchMedia`. */
  private readonly narrowQuery =
    typeof matchMedia === 'function' ? matchMedia('(max-width: 760px)') : null;
  /**
   * Narrowing the window around a field in use opens the sheet. Folded, the
   * stylesheet hides that field, the focus drops to the page, and the rest of
   * the word being typed plays pads.
   */
  private onNarrow = (): void => {
    if (!this.narrowQuery?.matches || this.sheetOpen) return;
    const active = this.el.ownerDocument.activeElement;
    if (!this.el.contains(active) || active?.closest('.insp__head')) return;
    this.sheetOpen = true;
    this.sheetIntroduced = true;
    this.applySheet();
  };

  /** When a pointer last went down anywhere (see `POINTER_SELECT_MS`). */
  private lastPointerAt = Number.NEGATIVE_INFINITY;
  private onPointerDown = (): void => {
    this.lastPointerAt = now();
  };

  constructor(
    private readonly el: HTMLElement,
    private readonly store: Store,
    private readonly actions: InspectorActions,
  ) {
    // The shell wraps this panel in the aside that becomes a bottom sheet on a
    // phone; on a desktop rail there is nothing to open or dismiss.
    this.sheet = el.closest('.app__inspector');
    document.addEventListener('pointerdown', this.onPointerDown, true);
    this.narrowQuery?.addEventListener('change', this.onNarrow);
    this.build();
    this.unsubscribe = this.store.subscribe(() => this.sync());
  }

  destroy(): void {
    this.unsubscribe();
    document.removeEventListener('pointerdown', this.onPointerDown, true);
    this.narrowQuery?.removeEventListener('change', this.onNarrow);
    this.disarmClear();
  }

  /** The selected pad, read fresh and never captured, because boards get replaced. */
  private pad(): Pad | undefined {
    const id = this.store.state.session.selectedPadId;
    if (!id) return undefined;
    const pad = this.store.state.board.pads[padIndex(id)];
    return pad?.id === id ? pad : this.store.state.board.pads.find((p) => p.id === id);
  }

  private patch(build: (pad: Pad) => Partial<Pad>): void {
    const pad = this.pad();
    if (pad) this.actions.editPad(pad.id, build(pad));
  }

  private patchParams(apply: (params: VoiceParams) => void): void {
    this.patch((pad) => {
      const params = { ...pad.params };
      apply(params);
      return { params };
    });
  }

  private patchLoop(loop: Partial<PadLoop>): void {
    this.patch((pad) => ({ loop: { ...pad.loop, ...loop } }));
  }

  /**
   * Write the pad's word-rhythm block, built over the resolved one so a pad
   * that has never carried it gets a complete block from the first press.
   *
   * A block that ends up meaning exactly what its absence means — off, at the
   * default spacing, on the plain pulse — is dropped instead of stored, which
   * keeps a pad the user tried the mode on and turned off again out of the
   * share link entirely: the same bargain `offsetBeats` at 0 makes, and the
   * same `undefined` a cleared glitch block is written as. A spacing or a
   * groove the user chose survives being switched off, so turning the mode back
   * on returns the pad they set up.
   */
  private patchRhythm(patch: Partial<PadRhythm>): void {
    this.patch((pad) => {
      const rhythm = { ...rhythmOf(pad), ...patch };
      const inert =
        rhythm.mode === 'off' &&
        rhythm.intervalBeats === DEFAULT_RHYTHM_BEATS &&
        rhythm.pattern === DEFAULT_RHYTHM_PATTERN;
      return { rhythm: inert ? undefined : rhythm };
    });
  }

  private sync(): void {
    const { board, session } = this.store.state;
    if (session.selectedPadId !== this.builtFor || board !== this.builtBoard) {
      this.build();
      return;
    }
    this.refresh();
  }

  private refresh(): void {
    const pad = this.pad();
    if (!pad) return;
    if (this.loopValueHost && pad.loop.mode !== this.loopValueMode)
      this.buildLoopValue(pad.loop.mode);
    for (const b of this.bound) if (!holdsFocus(b.el)) b.refresh();
    if (this.loopValue && !holdsFocus(this.loopValue.el)) this.loopValue.refresh();
    if (this.variantRow) this.variantRow.hidden = !VARIANT_ENGINES.includes(pad.engineId);
    // A free-running loop has no grid to slide, so the control goes away rather
    // than sitting there taking an edit that would do nothing.
    if (this.offsetRow) this.offsetRow.hidden = pad.loop.mode !== 'beats';
    // Same reasoning: with the mode off there is no spacing to set.
    for (const row of this.rhythmRows) row.hidden = !speaksInWords(pad);
  }

  private build(): void {
    this.bound = [];
    this.loopValueHost = null;
    this.loopValueMode = null;
    this.loopValue = null;
    this.offsetRow = null;
    this.rhythmRows = [];
    this.variantRow = null;
    this.textInput = null;
    this.disarmClear();
    this.clearBtn = null;
    this.sheetBtn = null;

    const selectionMoved = this.store.state.session.selectedPadId !== this.builtFor;
    // Track the selection, not the resolved pad: an id with no pad behind it
    // must not re-enter build() on every emit.
    this.builtFor = this.store.state.session.selectedPadId;
    this.builtBoard = this.store.state.board;
    const pad = this.pad();
    // Read before the old controls go: removing them drops the focus to the page.
    const hadFocus = this.el.contains(this.el.ownerDocument.activeElement);
    this.el.replaceChildren(pad ? this.buildEditor(pad) : buildEmpty());
    if (pad) this.refresh();

    // Both of the things below want a pointer behind the selection. Arrow keys
    // walk the grid with nothing near it, and a keyboard player wants neither
    // the caret leaving the grid nor a 56dvh sheet landing on it.
    const tapped = now() - this.lastPointerAt < POINTER_SELECT_MS;
    // Tapping an empty pad selects it and puts the caret where the words go.
    const typeHere = selectionMoved && !!pad && !pad.text.trim() && tapped;

    // The phone sheet is the user's to open and close: once they collapse it
    // with ✕, moving the selection follows along in the strip and leaves the
    // sheet down until they press ▴ again. Two taps raise it anyway: the first
    // of the session, so a player who has never seen the editor finds out it
    // exists, and an empty pad, whose caret a collapsed sheet would put
    // somewhere nobody can see. A board swap under an unchanged selection is
    // not a selection move, and leaves the sheet as the user left it.
    if (selectionMoved && pad && tapped && (!this.sheetIntroduced || typeHere)) {
      this.sheetOpen = true;
      this.sheetIntroduced = true;
    }
    this.applySheet();

    if (typeHere) this.focusText();
    // The pad's name, never the same button again: a button would keep Space,
    // which the player means for the sequencer, and Space twice on CLEAR erases.
    else if (hadFocus && selectionMoved)
      this.el.querySelector<HTMLElement>('.insp__id')?.focus({ preventScroll: true });
  }

  /** Its own method so the `= null` above does not narrow the field away. */
  private focusText(): void {
    this.textInput?.focus();
  }

  /**
   * Publish the sheet state for the stylesheet. Inert on a desktop rail, where
   * the media query these classes drive never matches.
   */
  private applySheet(): void {
    const selected = !!this.pad();
    // What the sheet is doing, which is what the button has to say: a latch
    // left open by a pad that has since been deselected shows nothing.
    const open = selected && this.sheetOpen;
    this.sheet?.classList.toggle('is-selected', selected);
    this.sheet?.classList.toggle('is-open', open);
    if (!this.sheetBtn) return;
    this.sheetBtn.setAttribute('aria-expanded', String(open));
    this.sheetBtn.textContent = open ? '✕' : '▴';
    this.sheetBtn.setAttribute('aria-label', open ? 'Hide the pad editor' : 'Show the pad editor');
  }

  private buildEditor(pad: Pad): HTMLElement {
    const root = document.createElement('div');
    root.className = 'insp';
    root.append(
      this.buildHeader(pad),
      this.buildText(),
      // Below the words it destroys, and two presses away; in the header it sat
      // a slip of the thumb from the pad title.
      this.buildClear(),
      this.buildVoice(),
      this.buildLoop(pad),
      this.buildRhythm(),
      this.buildOutput(),
    );
    return root;
  }

  private buildHeader(pad: Pad): HTMLElement {
    const head = document.createElement('header');
    head.className = 'insp__head';

    const id = document.createElement('h2');
    id.className = 'insp__id';
    // Out of the tab order, but able to take the focus (see `build`).
    id.tabIndex = -1;
    id.textContent = `PAD ${padLabel(pad.id)}`;

    // Only ever visible in the phone layout, where this panel is a sheet over
    // the grid; `display: none` on the rail keeps it out of the tab order.
    const sheetBtn = document.createElement('button');
    sheetBtn.type = 'button';
    sheetBtn.className = 'insp__sheet-toggle';
    sheetBtn.addEventListener('click', () => {
      this.sheetOpen = !this.sheetOpen;
      // The user has spoken. From here nothing raises the sheet behind them
      // except the empty-pad caret (see `build`).
      this.sheetIntroduced = true;
      this.applySheet();
    });
    this.sheetBtn = sheetBtn;

    const targets = Array.from({ length: PAD_COUNT_TOTAL }, (_, i): PadId => `p${i}`)
      .filter((id2) => id2 !== pad.id)
      .map((id2): [string, string] => [id2, padLabel(id2)]);
    const dupe = this.actionSelect('DUPLICATE TO', 'DUPLICATE TO…', 'insp__dupe', targets, (to) => {
      const cur = this.pad();
      if (cur) this.actions.duplicatePad(cur.id, to as PadId);
    });

    head.append(id, sheetBtn);
    const wrap = document.createElement('div');
    wrap.className = 'insp__headblock';
    wrap.append(head, dupe);
    return wrap;
  }

  /**
   * CLEAR, as a two-state button: the first press arms it (CLEAR → SURE?), the
   * second inside `CLEAR_CONFIRM_MS` does the deed. There is no undo behind
   * this, and the pad's text is often the only copy of it.
   */
  private buildClear(): HTMLElement {
    const row = document.createElement('div');
    row.className = 'insp__clearrow';

    const clear = makeButton({
      label: 'CLEAR',
      variant: 'alert',
      onClick: () => this.pressClear(),
    });
    const btn = clear.el as HTMLButtonElement;
    btn.classList.add('insp__clear');
    wireConfirm(btn, () => this.disarmClear());
    this.clearBtn = btn;

    row.appendChild(btn);
    return row;
  }

  private pressClear(): void {
    const btn = this.clearBtn;
    if (!btn) return;
    if (this.clearTimer) {
      this.disarmClear();
      const cur = this.pad();
      if (cur) this.actions.clearPad(cur.id);
      return;
    }
    btn.textContent = 'SURE?';
    btn.classList.add('insp__clear--armed');
    this.clearTimer = window.setTimeout(() => this.disarmClear(), CLEAR_CONFIRM_MS);
  }

  private disarmClear(): void {
    if (this.clearTimer) {
      clearTimeout(this.clearTimer);
      this.clearTimer = 0;
    }
    const btn = this.clearBtn;
    if (!btn) return;
    btn.textContent = 'CLEAR';
    btn.classList.remove('insp__clear--armed');
  }

  private buildText(): HTMLElement {
    const text = this.textField({
      label: 'TEXT',
      className: 'insp__text',
      maxLength: MAX_TEXT,
      multiline: true,
      placeholder: 'WHAT THE UNIT SAYS',
      get: () => this.pad()?.text ?? '',
      set: (v) => this.patch(() => ({ text: v })),
    });
    const label = this.textField({
      label: 'LABEL',
      className: 'insp__label',
      maxLength: MAX_LABEL,
      multiline: false,
      placeholder: 'PAD CAPTION (OPTIONAL)',
      get: () => this.pad()?.label ?? '',
      set: (v) => this.patch(() => ({ label: v })),
    });
    this.textInput = text.field;
    return section('TEXT', [text.el, label.el]);
  }

  private buildVoice(): HTMLElement {
    const preset = this.actionSelect(
      'PRESET',
      'VOICE PRESET…',
      'insp__preset',
      VOICE_PRESETS.map((p): [string, string] => [p.id, p.label]),
      (id) => {
        const cur = this.pad();
        if (cur) this.actions.applyVoicePreset(cur.id, id);
      },
      // The applied preset stays showing until the selection moves. It is not
      // stored on the pad (a later slider nudge would make it a lie), but
      // snapping straight back to the placeholder makes a pick look ignored.
      { retain: true },
    );

    const engine = this.track(
      makeSelect<EngineId>({
        label: 'ENGINE',
        options: ENGINE_OPTIONS,
        get: () => this.pad()?.engineId ?? 'mespeak',
        set: (v) => this.patch(() => ({ engineId: v })),
      }),
      'insp__engine',
    );

    const variant = this.textField({
      label: 'VARIANT',
      className: 'insp__variant',
      multiline: false,
      placeholder: 'klatt · f1–f5 · m1–m7',
      get: () => this.pad()?.params.variant ?? '',
      set: (v) =>
        this.patchParams((params) => {
          if (v) params.variant = v;
          else delete params.variant;
        }),
    });
    this.variantRow = variant.el;

    const pitch = this.track(
      makeSlider({
        label: 'PITCH',
        min: 0,
        max: 255,
        step: 1,
        get: () => this.pad()?.params.pitch ?? 0,
        set: (v) =>
          this.patchParams((params) => {
            params.pitch = v;
          }),
      }),
      'insp__pitch',
    );
    const rate = this.track(
      makeSlider({
        label: 'RATE',
        min: 0,
        max: 255,
        step: 1,
        get: () => this.pad()?.params.speed ?? 0,
        set: (v) =>
          this.patchParams((params) => {
            params.speed = v;
          }),
      }),
      'insp__rate',
    );
    // The macro only; the component probabilities live in the preset vocabulary.
    const glitch = this.track(
      makeSlider({
        label: 'GLITCH',
        min: 0,
        max: 1,
        step: 0.01,
        get: () => this.pad()?.glitch?.intensity ?? 0,
        set: (v) =>
          this.patch((pad) => ({ glitch: { ...(pad.glitch ?? defaultGlitch()), intensity: v } })),
      }),
      'insp__glitch',
    );

    return section('VOICE', [preset, engine, variant.el, pitch, rate, glitch]);
  }

  private buildLoop(pad: Pad): HTMLElement {
    const toggle = this.track(
      makeToggle({
        label: 'LOOP',
        get: () => this.pad()?.loop.enabled ?? false,
        set: () => {
          const cur = this.pad();
          if (cur) this.actions.toggleLoop(cur.id);
        },
      }),
      'insp__loop',
    );

    const mode = this.track(
      makeSelect<PadLoop['mode']>({
        label: 'MODE',
        options: [
          ['beats', 'BEATS'],
          ['seconds', 'SECONDS'],
        ],
        get: () => this.pad()?.loop.mode ?? 'beats',
        set: (v) =>
          this.patchLoop({ mode: v, value: coerceLoopValue(v, this.pad()?.loop.value ?? 4) }),
      }),
      'insp__mode',
    );

    const host = document.createElement('div');
    host.className = 'insp__loopvalue';
    this.loopValueHost = host;
    this.buildLoopValue(pad.loop.mode);

    const quantize = this.track(
      makeSelect<PadLoop['quantize']>({
        label: 'QUANTIZE',
        options: [
          ['beat', 'BEAT'],
          ['bar', 'BAR'],
          ['off', 'OFF'],
        ],
        get: () => this.pad()?.loop.quantize ?? 'beat',
        set: (v) => this.patchLoop({ quantize: v }),
      }),
      'insp__quantize',
    );
    const retrigger = this.track(
      makeSelect<PadLoop['retrigger']>({
        label: 'RETRIGGER',
        options: [
          ['cut', 'CUT'],
          ['overlap', 'OVERLAP'],
          ['skip', 'SKIP'],
        ],
        get: () => this.pad()?.loop.retrigger ?? 'cut',
        set: (v) => this.patchLoop({ retrigger: v }),
      }),
      'insp__retrigger',
    );

    return section('LOOP', [toggle, mode, host, this.buildOffset(), quantize, retrigger]);
  }

  /**
   * WORD RHYTHM: speak the pad's text a word at a time, one word per interval,
   * instead of all at once. A word on every half beat is a stutter, a word a
   * bar is an incantation.
   */
  private buildRhythm(): HTMLElement {
    const toggle = this.track(
      makeToggle({
        label: 'WORD RHYTHM',
        get: () => {
          const pad = this.pad();
          return pad ? speaksInWords(pad) : false;
        },
        set: (on) => this.patchRhythm({ mode: on ? 'word' : 'off' }),
      }),
      'insp__rhythm',
    );

    const interval = this.track(
      makeSelect<string>({
        label: 'INTERVAL',
        options: (RHYTHM_BEAT_VALUES as readonly number[]).map((v): [string, string] => [
          String(v),
          rhythmIntervalLabel(v),
        ]),
        get: () => {
          const pad = this.pad();
          return String(pad ? rhythmOf(pad).intervalBeats : DEFAULT_RHYTHM_BEATS);
        },
        set: (v) => this.patchRhythm({ intervalBeats: Number(v) }),
      }),
      'insp__interval',
    );

    // The groove the words land on. The interval says how fast the figure goes
    // past; this says what the figure is.
    const pattern = this.track(
      makeSelect<RhythmPatternId>({
        label: 'PATTERN',
        options: RHYTHM_PATTERNS.map((p): [RhythmPatternId, string] => [p.id, p.label]),
        get: () => {
          const pad = this.pad();
          return pad ? rhythmOf(pad).pattern : DEFAULT_RHYTHM_PATTERN;
        },
        set: (v) => this.patchRhythm({ pattern: v }),
      }),
      'insp__pattern',
    );

    this.rhythmRows = [interval, pattern];

    return section('WORD RHYTHM', [toggle, interval, pattern]);
  }

  /**
   * OFFSET: how far along the loop's own grid this pad sits. Two pads on a
   * 32-bar length with 0 and 16 bars of offset answer each other through a
   * track instead of always speaking together.
   */
  private buildOffset(): HTMLElement {
    const wrap = document.createElement('label');
    wrap.className = 'ctl ctl-select insp__offset';

    const name = document.createElement('span');
    name.className = 'ctl-select__label';
    name.textContent = 'OFFSET · BEATS';

    const input = document.createElement('input');
    input.type = 'number';
    input.className = 'ctl-text insp__offsetvalue';
    input.min = '0';
    input.max = String(LOOP_OFFSET_MAX);
    input.step = String(LOOP_OFFSET_STEP);
    input.setAttribute('aria-label', 'LOOP OFFSET IN BEATS');

    /**
     * What this field shows and commits: beats folded onto the loop's own
     * length, which is the only thing the scheduler can play. Repeats land on
     * `n*length + offset`, so 32 beats of offset on a 4-beat loop is the plain
     * grid and 6 is 2. A free-running loop has no grid to fold onto.
     */
    const fold = (v: number, loop: PadLoop): number =>
      effectiveOffset(v, loop.mode === 'beats' ? loop.value : 0);

    // Through the fold, not straight off the store: the length can move out
    // from under a stored offset (a LENGTH edit, or a share link that arrived
    // stranded), and a field still reading 64 while the chip reads `~32b` and
    // the pad plays the plain grid would tell a different story. The store keeps
    // the offset it was given, so returning to a length that can carry it brings
    // it back.
    const refresh = (): void => {
      const loop = this.pad()?.loop;
      input.value = String(loop ? fold(loop.offsetBeats, loop) : 0);
    };
    // `change`, not `input`: half a typed number is not an offset, and anything
    // off the half-beat grid or past the loop snaps on commit.
    input.addEventListener('change', () => {
      const v = parseFloat(input.value);
      const loop = this.pad()?.loop;
      if (!Number.isFinite(v) || !loop) {
        refresh();
        return;
      }
      const snapped = fold(v, loop);
      input.value = String(snapped);
      this.patchLoop({ offsetBeats: snapped });
    });

    refresh();
    wrap.append(name, input);
    this.bound.push({ el: wrap, refresh });
    this.offsetRow = wrap;
    return wrap;
  }

  /** (Re)build the length control for `mode`: a beat menu or a seconds field. */
  private buildLoopValue(mode: PadLoop['mode']): void {
    const host = this.loopValueHost;
    if (!host) return;
    this.loopValueMode = mode;
    this.loopValue = mode === 'beats' ? this.beatsControl() : this.secondsControl();
    host.replaceChildren(this.loopValue.el);
  }

  private beatsControl(): Bound {
    const control = makeSelect<string>({
      label: 'LENGTH',
      options: (LOOP_BEAT_VALUES as readonly number[]).map((v): [string, string] => [
        String(v),
        loopLengthLabel(v),
      ]),
      get: () => String(this.pad()?.loop.value ?? 4),
      set: (v) => this.patchLoop({ value: Number(v) }),
    });
    return { el: control.el, refresh: control.refresh };
  }

  private secondsControl(): Bound {
    const wrap = document.createElement('label');
    wrap.className = 'ctl ctl-select';
    const name = document.createElement('span');
    name.className = 'ctl-select__label';
    name.textContent = 'LENGTH · SEC';

    const input = document.createElement('input');
    input.type = 'number';
    input.className = 'ctl-text insp__seconds';
    input.min = '0.25';
    input.max = '60';
    input.step = '0.25';
    input.setAttribute('aria-label', 'LOOP LENGTH IN SECONDS');

    const refresh = (): void => {
      input.value = String(this.pad()?.loop.value ?? 1);
    };
    // `change`, not `input`: a half-typed "0" or "." is not a length worth
    // committing, and out-of-range entries snap back on commit.
    input.addEventListener('change', () => {
      const v = parseFloat(input.value);
      if (!Number.isFinite(v)) {
        refresh();
        return;
      }
      const clamped = Math.min(60, Math.max(0.25, v));
      input.value = String(clamped);
      this.patchLoop({ value: clamped });
    });

    refresh();
    wrap.append(name, input);
    return { el: wrap, refresh };
  }

  private buildOutput(): HTMLElement {
    const level = this.track(
      makeSlider({
        label: 'LEVEL',
        min: 0,
        max: 1,
        step: 0.01,
        get: () => this.pad()?.gain ?? 1,
        set: (v) => this.patch(() => ({ gain: v })),
      }),
      'insp__level',
    );
    const test = makeButton({
      label: 'TRIGGER TEST',
      onClick: () => {
        const cur = this.pad();
        if (cur) this.actions.triggerTest(cur.id);
      },
    });
    test.el.classList.add('ctl-btn--wide', 'insp__test');
    return section('OUTPUT', [level, test.el]);
  }

  /** Register a factory control for refresh and tag it for styling and tests. */
  private track(control: { el: HTMLElement } & Sync, className: string): HTMLElement {
    control.el.classList.add(className);
    this.bound.push({ el: control.el, refresh: control.refresh });
    return control.el;
  }

  /**
   * A `<select>` that fires an action rather than holding a value (presets,
   * duplicate-to). It shows a placeholder and snaps back to it after each pick,
   * because the pad stores no "current preset" or "last duplicate target".
   */
  private actionSelect(
    labelText: string,
    placeholder: string,
    className: string,
    options: [string, string][],
    onPick: (value: string) => void,
    opts: { retain?: boolean } = {},
  ): HTMLElement {
    const wrap = document.createElement('label');
    wrap.className = 'ctl ctl-select';
    const name = document.createElement('span');
    name.className = 'ctl-select__label';
    name.textContent = labelText;

    const select = document.createElement('select');
    select.className = `ctl-select__el ${className}`;
    select.setAttribute('aria-label', labelText);
    const blank = document.createElement('option');
    blank.value = '';
    blank.textContent = placeholder;
    select.appendChild(blank);
    for (const [value, text] of options) {
      const opt = document.createElement('option');
      opt.value = value;
      opt.textContent = text;
      select.appendChild(opt);
    }

    select.addEventListener('change', () => {
      const picked = select.value;
      if (!opts.retain) select.value = '';
      if (picked) onPick(picked);
    });

    wrap.append(name, select);
    return wrap;
  }

  /** A labelled text control that commits on `change` (blur), never per key. */
  private textField(opts: {
    label: string;
    className: string;
    multiline: boolean;
    /** The codec's cap, so nothing typed here is cut short on reload. */
    maxLength?: number;
    placeholder?: string;
    get: () => string;
    set: (v: string) => void;
  }): { el: HTMLElement; field: HTMLTextAreaElement | HTMLInputElement } & Sync {
    const wrap = document.createElement('label');
    wrap.className = 'ctl ctl-field';

    const name = document.createElement('span');
    name.className = 'ctl-select__label';
    name.textContent = opts.label;

    const field: HTMLTextAreaElement | HTMLInputElement = opts.multiline
      ? document.createElement('textarea')
      : document.createElement('input');
    if (field instanceof HTMLInputElement) field.type = 'text';
    field.className = `ctl-text ${opts.className}`;
    if (opts.maxLength !== undefined) field.maxLength = opts.maxLength;
    if (opts.placeholder) field.placeholder = opts.placeholder;
    field.setAttribute('aria-label', opts.label);

    /**
     * Typed but not committed. These fields commit on blur, which is quiet
     * enough that people tab away believing an edit landed when it has not; the
     * tinted border marks a field that differs from the pad.
     */
    const markDirty = (): void => {
      wrap.classList.toggle('ctl-field--dirty', field.value !== opts.get());
    };

    const refresh = (): void => {
      field.value = opts.get();
      markDirty();
    };
    field.addEventListener('input', markDirty);
    field.addEventListener('change', () => {
      opts.set(field.value);
      markDirty();
    });

    refresh();
    wrap.append(name, field);
    this.bound.push({ el: wrap, refresh });
    return { el: wrap, field, refresh };
  }
}

/** Clock guarded for hosts without `performance`. */
function now(): number {
  return typeof performance === 'object' && typeof performance.now === 'function'
    ? performance.now()
    : Date.now();
}

function buildEmpty(): HTMLElement {
  const empty = document.createElement('p');
  empty.className = 'insp__empty';
  empty.textContent = 'SELECT A PAD TO EDIT';
  return empty;
}
