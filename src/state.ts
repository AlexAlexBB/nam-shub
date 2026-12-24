/**
 * Central app state: a single typed object with a tiny pub/sub store.
 *
 * The board is the persisted document (pads, pattern, effects, tempo); the
 * session is ephemeral UI/runtime state that is never saved. Modules read
 * `store.state` and `store.subscribe(fn)`; mutations go through
 * `store.set(producer)`.
 */

import { defaultGlitchConfig, type GlitchConfig } from './audio/fxGlitch';
import { BEATS_PER_BAR } from './transport/Transport';
import type { EngineId, VoiceParams } from './tts/types';

export interface GlitchState {
  /** Master macro 0..1 driving everything below. */
  intensity: number;
  /** Symbolic (phoneme-level) corruption probabilities 0..1. */
  stutter: number;
  drop: number;
  shuffle: number;
  substitute: number;
  /** Buffer-level. */
  bitcrushGlitch: number;
  granular: number;
  /** Re-seed each utterance from text (true) or keep a rolling seed (false). */
  reseed: boolean;
}

export interface EffectState {
  enabled: boolean;
  wet: number; // 0..1
  params: Record<string, number>;
}

export type EffectId = 'bitcrush' | 'ringmod' | 'formant' | 'filter' | 'delay' | 'reverb' | 'drive';

export interface GranularState {
  enabled: boolean;
  grainSize: number; // ms
  density: number; // grains/sec
  spray: number; // 0..1 position jitter
  pitchJitter: number; // semitones
  reverseProb: number; // 0..1
  freeze: boolean;
}

export const EFFECT_ORDER: EffectId[] = [
  'drive',
  'bitcrush',
  'ringmod',
  'formant',
  'filter',
  'delay',
  'reverb',
];

/**
 * Default voice, "CLEAN · STANDARD UNIT" (intelligible eSpeak/Klatt formant).
 *
 * Deliberately carries no `variant`. Only mespeak reads it, and it already
 * falls back to 'klatt' internally, so leaving it unset keeps the default pad
 * exactly round-trippable through the codec (a variant re-added on load would
 * also change every SAM pad's render-cache key on reload).
 */
export const DEFAULT_PARAMS: VoiceParams = { pitch: 64, speed: 74, mouth: 128, throat: 128 };

export function defaultGlitch(): GlitchState {
  return {
    intensity: 0,
    stutter: 0,
    drop: 0,
    shuffle: 0,
    substitute: 0,
    bitcrushGlitch: 0,
    granular: 0,
    reseed: true,
  };
}

export function defaultGranular(): GranularState {
  return {
    enabled: false,
    grainSize: 80,
    density: 24,
    spray: 0.2,
    pitchJitter: 0,
    reverseProb: 0,
    freeze: false,
  };
}

export function defaultEffects(): Record<EffectId, EffectState> {
  return {
    drive: { enabled: false, wet: 0.5, params: { amount: 0.4 } },
    bitcrush: { enabled: false, wet: 1, params: { bits: 6, reduction: 4 } },
    ringmod: { enabled: false, wet: 0.6, params: { frequency: 90 } },
    formant: { enabled: false, wet: 1, params: { shift: 0 } },
    filter: { enabled: false, wet: 1, params: { cutoff: 1800, resonance: 6, type: 0 } },
    delay: { enabled: false, wet: 0.35, params: { time: 0.28, feedback: 0.4 } },
    reverb: { enabled: false, wet: 0.3, params: { size: 0.6, decay: 2.2 } },
  };
}

export type PadId = string; // 'p0' to 'p63'
// Declared in tts/types, which imports nothing from this module.
export type { EngineId };
export const PAD_COUNT = 64;
export const BANK_SIZE = 16;
export const STEP_BEATS_VALUES = [0.25, 0.5, 1, 2, 4] as const;
export type StepBeats = (typeof STEP_BEATS_VALUES)[number];
/**
 * Loop lengths, in beats, from half a beat to 32 bars. The long end is the
 * point: these voices are flavour, and a phrase that comes round every four
 * bars wears out inside one section. A chorus comes round every 16 to 32 bars.
 */
export const LOOP_BEAT_VALUES = [0.5, 1, 2, 4, 8, 16, 32, 64, 128] as const;

/** Ceiling on a loop offset: one full 32-bar loop's worth, doubled. */
export const LOOP_OFFSET_MAX = 256;
/** Offsets land on half-beats; finer than that is not a groove, it is a slip. */
export const LOOP_OFFSET_STEP = 0.5;

/**
 * The legal offset nearest `v`, which is what may be stored. Half of the
 * definition of what an offset means; `effectiveOffset` below is the other
 * half, and every offset in the app goes through one or both, so a share link,
 * a typed field and a running cursor cannot disagree. Junk (a NaN out of a
 * hand-edited payload) becomes 0 rather than reaching the scheduler, where a
 * NaN beat is a cursor that never advances again.
 */
export function snapLoopOffset(v: number): number {
  if (!Number.isFinite(v)) return 0;
  return Math.min(LOOP_OFFSET_MAX, Math.max(0, snapHalfBeat(v)));
}

/** The half-beat grid an offset lives on, before any range is imposed on it. */
function snapHalfBeat(v: number): number {
  return Math.round(v / LOOP_OFFSET_STEP) * LOOP_OFFSET_STEP;
}

/**
 * The offset a loop of `valueBeats` will actually be played on: the stored one
 * counted around the loop. The repeat grid is `n·value + offset`, so an offset
 * of a whole length, or several, lands back on exactly the same slots, and the
 * scheduler's arithmetic is identical either way. Every surface that shows an
 * offset shows this, so none of them can name a shift the pad cannot make.
 *
 * `valueBeats` of 0 means "no grid to fold onto" (a free-running loop) and
 * leaves the offset at its stored value, so a pad switched to seconds and back
 * keeps its offset.
 */
export function effectiveOffset(offsetBeats: number, valueBeats: number): number {
  if (!Number.isFinite(offsetBeats)) return 0;
  // Snapped to the half-beat grid before the fold, and held to the storage
  // ceiling only after it. The ceiling is a limit on what a board may carry,
  // not a musical fact: clamping first drops every offset past 256 onto 256
  // and folds that instead, which is a different slot from the one the number
  // named (900 beats on a 32-beat loop is slot 4, not slot 0). Snapping first
  // leaves both operands half-beat multiples, so the modulo is exact, and
  // stops 3.9 rounding up to a stranded whole length on a 4-beat loop.
  const snapped = Math.max(0, snapHalfBeat(offsetBeats));
  if (!(valueBeats > 0)) return Math.min(LOOP_OFFSET_MAX, snapped);
  // A finite input can still overflow the snap (v / 0.5 is Infinity above
  // ~9e307), and Infinity % valueBeats is NaN, which this function must never
  // return. That far past any real offset, it folds to 0. The gridless branch
  // above needs no guard because its Math.min already caps it, and keeping that
  // branch expression-identical to snapLoopOffset matters for the seconds-mode
  // commit path.
  if (!Number.isFinite(snapped)) return 0;
  return snapped % valueBeats;
}

/**
 * How far apart a word-rhythm pad's words are, in beats: every beat, every
 * second beat, or every bar. The half-beat is below them because a stack of
 * short words on the off-beats is the other thing this mode is for.
 */
export const RHYTHM_BEAT_VALUES = [0.5, 1, 2, 4] as const;

/** Where an unset, or unsettable, interval lands: one beat, the plain grid. */
export const DEFAULT_RHYTHM_BEATS = 1;

/**
 * Words past this are not spoken. A sentence is a sequence of scheduled events
 * and a render apiece, so an accidental paste of a paragraph would otherwise
 * commit hundreds of both; the sequence truncates instead.
 */
export const MAX_RHYTHM_WORDS = 32;

export type RhythmPatternId =
  'straight' | 'offbeat' | 'tresillo' | 'cinquillo' | 'gallop' | 'swung' | 'clave';

export interface RhythmPattern {
  id: RhythmPatternId;
  /** How the menu names it. */
  label: string;
  /** Three letters for the pad chip. Empty for straight, which needs no mark. */
  tag: string;
  /**
   * Where the words land, in interval units from the top of the cycle:
   * ascending, distinct, and every one inside `[0, cycle)`. The unit is the
   * pad's own interval, so one table is a different groove at every spacing.
   * TRESILLO on half-beats is the bar-long Latin figure, and on whole beats it
   * is the same shape at half speed.
   */
  onsets: readonly number[];
  /** Length of one repeat, in interval units. */
  cycle: number;
}

/**
 * The grooves a word-rhythm pad can walk. Words take these onsets in order and
 * the table repeats until the sentence runs out, so the figure carries the
 * feel and the interval only decides how fast it goes past.
 *
 * Nothing here is random. Every onset is an exact multiple of the interval (or,
 * for SWUNG, an exact third of one), so two pads on the same pattern and
 * spacing land on the same absolute beats however far apart they were started.
 */
export const RHYTHM_PATTERNS: readonly RhythmPattern[] = [
  // The plain pulse: one word per interval, which is the mode without a groove
  // on it at all. Cycle 1, so its cycle boundary is every slot and a sequence
  // can start anywhere.
  { id: 'straight', label: 'STRAIGHT', tag: '', onsets: [0], cycle: 1 },
  // Nothing on the count, everything on the "and". A cycle of two units with
  // its single onset on the second is the whole trick.
  { id: 'offbeat', label: 'OFFBEAT', tag: 'off', onsets: [1], cycle: 2 },
  // 3+3+2 across eight units: two long steps and a short one to land back on
  // the top.
  { id: 'tresillo', label: 'TRESILLO', tag: 'tre', onsets: [0, 3, 6], cycle: 8 },
  // The tresillo with its gaps filled: 2+1+2+1+2, five strokes to the cycle,
  // and it still contains 0, 3 and 6.
  { id: 'cinquillo', label: 'CINQUILLO', tag: 'cin', onsets: [0, 2, 3, 5, 6], cycle: 8 },
  // Long-short-short, once per four units. An interval of a sixteenth makes it
  // the familiar eighth-plus-two-sixteenths.
  { id: 'gallop', label: 'GALLOP', tag: 'gal', onsets: [0, 2, 3], cycle: 4 },
  // Every slot, but in 2:1 long-short pairs. This is a timing transform of
  // straight rather than a subset of it, which is why the second onset is an
  // exact two-thirds of the way through the pair instead of half.
  { id: 'swung', label: 'SWUNG', tag: 'swu', onsets: [0, 4 / 3], cycle: 2 },
  // Son clave, 3-2. Its three-side is the tresillo, and the two-side answers on
  // the second and third counts of the next bar, so the figure only closes
  // after sixteen units.
  { id: 'clave', label: 'CLAVE 3-2', tag: 'cla', onsets: [0, 3, 6, 10, 12], cycle: 16 },
];

/** Where an unset, or unsettable, pattern lands: the plain pulse. */
export const DEFAULT_RHYTHM_PATTERN: RhythmPatternId = 'straight';

/**
 * The pattern `v` names, or straight. The single gate every surface goes
 * through, so a hand-edited payload naming a groove the app does not have plays
 * the plain pulse rather than reaching the scheduler with an empty onset table.
 */
export function snapRhythmPattern(v: unknown): RhythmPatternId {
  return RHYTHM_PATTERNS.some((p) => p.id === v) ? (v as RhythmPatternId) : DEFAULT_RHYTHM_PATTERN;
}

/** The resolved table for an id; never undefined, whatever it is handed. */
export function rhythmPatternOf(id: unknown): RhythmPattern {
  const wanted = snapRhythmPattern(id);
  return RHYTHM_PATTERNS.find((p) => p.id === wanted) ?? RHYTHM_PATTERNS[0];
}

export interface PadRhythm {
  /** `'off'`: the pad speaks its whole text in one utterance. */
  mode: 'off' | 'word';
  /** Beats between words. One of `RHYTHM_BEAT_VALUES`. */
  intervalBeats: number;
  /**
   * Which groove the words land on. Absent in anything saved before patterns
   * existed, and straight is what that decodes to, which is the behavior those
   * boards had.
   */
  pattern: RhythmPatternId;
}

export function defaultRhythm(): PadRhythm {
  return { mode: 'off', intervalBeats: DEFAULT_RHYTHM_BEATS, pattern: DEFAULT_RHYTHM_PATTERN };
}

/**
 * The legal interval nearest `v`: the only thing that may be stored, and the
 * only thing the scheduler is ever handed. Junk out of a hand-edited payload
 * becomes the default rather than reaching a word cursor, where a NaN beat is a
 * sequence that never advances and a pad that has gone silent for good.
 */
export function snapRhythmInterval(v: number): number {
  if (!Number.isFinite(v)) return DEFAULT_RHYTHM_BEATS;
  return (RHYTHM_BEAT_VALUES as readonly number[]).reduce(
    (best, candidate) => (Math.abs(candidate - v) < Math.abs(best - v) ? candidate : best),
    RHYTHM_BEAT_VALUES[0],
  );
}

/** A pad's rhythm block, resolved; an absent one means off at the default. */
export function rhythmOf(pad: Pad): PadRhythm {
  const rhythm = pad.rhythm;
  if (!rhythm) return defaultRhythm();
  return {
    mode: rhythm.mode,
    intervalBeats: snapRhythmInterval(rhythm.intervalBeats),
    pattern: snapRhythmPattern(rhythm.pattern),
  };
}

/** True when this pad speaks one word per interval instead of its whole text. */
export function speaksInWords(pad: Pad): boolean {
  return pad.rhythm?.mode === 'word';
}

/**
 * The words a pad speaks, in order: whitespace-separated, capped at
 * `MAX_RHYTHM_WORDS`, and with anything carrying no letter or digit dropped. A
 * lone dash between two clauses is punctuation, and giving it a whole beat of
 * the grid would be a silence the player did not ask for.
 */
export function padWords(text: string): string[] {
  const words = text.split(/\s+/).filter((w) => /[\p{L}\p{N}]/u.test(w));
  return words.length > MAX_RHYTHM_WORDS ? words.slice(0, MAX_RHYTHM_WORDS) : words;
}

export interface PadLoop {
  enabled: boolean;
  mode: 'beats' | 'seconds';
  value: number; // beats: one of LOOP_BEAT_VALUES; seconds: 0.25 to 60
  /**
   * Beats to slide this pad's absolute repeat grid by: slots land on
   * `n·value + offsetBeats` instead of `n·value`. Two pads on the same length
   * with different offsets alternate through a track instead of always
   * speaking together. Beats mode only: a free-running loop has no grid.
   */
  offsetBeats: number; // 0 to LOOP_OFFSET_MAX, half-beat steps
  retrigger: 'cut' | 'overlap' | 'skip';
  quantize: 'beat' | 'bar' | 'off';
}
export interface Pad {
  id: PadId;
  label?: string;
  text: string;
  engineId: EngineId;
  params: VoiceParams;
  glitch?: GlitchState;
  granular?: GranularState;
  gain?: number;
  loop: PadLoop;
  /**
   * Word-rhythm config. Absent (the default) means off, so an untouched pad
   * serializes to nothing and boards saved without it decode and re-save
   * unchanged.
   */
  rhythm?: PadRhythm;
}
/**
 * How long a pattern may be, in steps. At the default eighth-note spacing 256
 * steps is thirty-two bars: the same chorus-length horizon the loop ladder
 * reaches for, and long enough to write a section rather than a cell.
 */
export const MAX_STEP_COUNT = 256;

/**
 * What an untouched board's pattern length is. The codec omits a value equal to
 * the default, so changing this would change the serialized bytes of every
 * stored board and share link.
 */
export const DEFAULT_STEP_COUNT = 16;

/**
 * The lengths the LENGTH menu offers: powers of two from a beat of sixteenths
 * up to the ceiling.
 *
 * Not the set of legal lengths. Every integer from 1 to 16 was once offered, so
 * patterns of 7 and 13 steps exist in real autosaves and links; `snapStepCount`
 * keeps them, and the drawer adds the current length to this list when it is
 * not already on it. A ladder that governed the document instead of the menu
 * would re-cut those patterns on load.
 */
export const STEP_COUNT_VALUES = [4, 8, 16, 32, 64, 128, 256] as const;

/**
 * The legal length nearest `v`, which is what may be stored. It is the single
 * gate the codec (`mergePattern` in board/codec.ts) and the drawer's setter
 * (`setPattern` in app/actions.ts) both go through, so a share link, a menu and a
 * hand-edited payload cannot disagree about how long a pattern is. It rounds
 * and clamps to 1..MAX_STEP_COUNT (pinned in tests/foundation.test.ts); any
 * change to the ceiling belongs here, not inlined at a call site.
 *
 * Junk becomes the default rather than reaching the row-resize loop, where a
 * NaN length is `Array.from({ length: NaN })`: an empty row, and a lane that
 * has silently lost every step in it.
 */
export function snapStepCount(v: number): number {
  if (Number.isNaN(v)) return DEFAULT_STEP_COUNT;
  return Math.min(MAX_STEP_COUNT, Math.max(1, Math.round(v)));
}

/**
 * How many steps of `stepBeats` make one bar, which turns a step index into the
 * bar number the drawer rules off and names. Floored at one whole step: at the
 * bar spacing a single step already is the bar, and a fractional or infinite
 * answer would put a NaN into a bar label and a scroll target.
 */
export function stepsPerBar(stepBeats: number): number {
  const steps = Math.round(BEATS_PER_BAR / stepBeats);
  return Number.isFinite(steps) ? Math.max(1, steps) : 1;
}

export interface SequencerPattern {
  /** 1 to `MAX_STEP_COUNT`. Not necessarily on `STEP_COUNT_VALUES`; see it. */
  stepCount: number;
  stepBeats: StepBeats;
  rows: Record<PadId, boolean[]>;
}
export interface Board {
  version: 1;
  name: string;
  tempo: number;
  pads: Pad[];
  pattern: SequencerPattern;
  effects: Record<EffectId, EffectState>;
  masterGain: number;
}
export interface PadRuntime {
  rendering: boolean;
  stale: boolean;
  queued: boolean;
}
export const EMPTY_RUNTIME: PadRuntime = { rendering: false, stale: false, queued: false };
export interface SessionState {
  playing: boolean;
  activeBank: 0 | 1 | 2 | 3;
  selectedPadId?: PadId;
  editLatch: boolean;
  seqDrawerOpen: boolean;
  fxOpen: boolean;
  padRuntime: Record<PadId, PadRuntime>;
  reduceMotion: boolean;
  reduceFlashing: boolean;
  /** Take tapped tempos literally instead of snapping steady taps to whole BPM. */
  freeTempo: boolean;
  /**
   * The FX glitch mode's arming and rate. Session, not board: the mutations it
   * makes to `board.effects` persist like any hand-turned knob, but the thing
   * doing the turning is not part of the document, so a share link cannot arrive
   * already moving and the serialized format gains no field.
   */
  glitch: GlitchConfig;
}
export interface AppState {
  board: Board;
  session: SessionState;
}

export function padIndex(id: PadId): number {
  return Number(id.slice(1));
}
export function bankOf(id: PadId): number {
  return Math.floor(padIndex(id) / BANK_SIZE);
}

export function defaultPad(id: PadId): Pad {
  return {
    id,
    text: '',
    engineId: 'mespeak',
    params: { ...DEFAULT_PARAMS },
    loop: {
      enabled: false,
      mode: 'beats',
      value: 4,
      offsetBeats: 0,
      retrigger: 'cut',
      quantize: 'beat',
    },
  };
}
export function defaultBoardState(): Board {
  return {
    version: 1,
    name: 'UNTITLED',
    tempo: 120,
    pads: Array.from({ length: PAD_COUNT }, (_, i) => defaultPad(`p${i}`)),
    pattern: { stepCount: DEFAULT_STEP_COUNT, stepBeats: 0.5, rows: {} },
    effects: defaultEffects(),
    masterGain: 0.9,
  };
}
export function defaultSession(): SessionState {
  return {
    // The drawer opens with the app: the sequencer is a second playing surface,
    // not a feature you have to find. Session state is never persisted, so this
    // default is what "on load" means, except on a phone, where boot collapses
    // it to give the pads the screen.
    playing: false,
    activeBank: 0,
    editLatch: false,
    seqDrawerOpen: true,
    fxOpen: false,
    padRuntime: {},
    reduceMotion: false,
    reduceFlashing: false,
    freeTempo: false,
    glitch: defaultGlitchConfig(),
  };
}
export function defaultState(): AppState {
  return { board: defaultBoardState(), session: defaultSession() };
}

type Listener = (state: AppState) => void;

export class Store {
  state: AppState;
  /**
   * Told about a subscriber that threw. Replaceable (the tests swap it); the
   * default logs a warning.
   */
  onListenerError: (error: unknown) => void = (error) => {
    console.warn('[nam-shub] store listener failed', error);
  };
  private listeners = new Set<Listener>();

  constructor(initial: AppState = defaultState()) {
    this.state = initial;
  }

  subscribe(fn: Listener): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  /** Mutate state in-place via `producer`, then notify. */
  set(producer: (s: AppState) => void): void {
    producer(this.state);
    this.emit();
  }

  /** Replace whole state (used by preset load). */
  replace(next: AppState): void {
    this.state = next;
    this.emit();
  }

  /**
   * Notify every subscriber, isolating each one. Much of the app is subscribed
   * to the store (the grid, the autosave, the effects rack, the inspector), and
   * without the guard a single throwing listener silently cancels every
   * subscriber registered after it for the rest of the session.
   */
  emit(): void {
    for (const fn of this.listeners) {
      try {
        fn(this.state);
      } catch (error) {
        this.onListenerError(error);
      }
    }
  }
}
