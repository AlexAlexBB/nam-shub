/**
 * Pure board (de)serialization and the compressed URL-hash codec.
 *
 * Two properties matter here:
 *
 *  1. `normalizeBoard` never throws. Anything can be handed to it (a number, a
 *     hand-edited payload, a hostile share link) and it returns a complete,
 *     well-typed `Board` by merging whatever it can validate over
 *     `defaultBoard()`. It is also idempotent: normalizing its own output is a
 *     no-op, which is what makes round-tripping exact.
 *  2. `serializeBoard` is sparse. A board is 64 pads, and a share link that
 *     spelled all of them out would be unusable, so only values that differ
 *     from the defaults are emitted, with pads collapsed to an id-keyed map. An
 *     untouched board serializes to `{}`.
 *
 * Sparseness is safe because normalize merges over defaults. The one thing the
 * diff cannot express is a key that is absent where the default has one. No
 * board shape does that (the optional pad fields are absent in the defaults),
 * so it never comes up.
 *
 * Framework-free and deterministic, so it unit-tests without audio or DOM.
 */

import {
  defaultBoardState,
  defaultPad,
  defaultGlitch,
  defaultGranular,
  defaultRhythm,
  EFFECT_ORDER,
  PAD_COUNT,
  STEP_BEATS_VALUES,
  LOOP_BEAT_VALUES,
  snapLoopOffset,
  snapRhythmInterval,
  snapRhythmPattern,
  snapStepCount,
  type Board,
  type EffectId,
  type EffectState,
  type EngineId,
  type GlitchState,
  type GranularState,
  type Pad,
  type PadId,
  type PadLoop,
  type PadRhythm,
  type SequencerPattern,
  type StepBeats,
} from '../state';
import type { VoiceParams } from '../tts/types';

const ENGINE_IDS: EngineId[] = ['sam', 'mespeak', 'kokoro'];
const LOOP_MODES: PadLoop['mode'][] = ['beats', 'seconds'];
const LOOP_RETRIGGERS: PadLoop['retrigger'][] = ['cut', 'overlap', 'skip'];
const LOOP_QUANTIZE: PadLoop['quantize'][] = ['beat', 'bar', 'off'];
const RHYTHM_MODES: PadRhythm['mode'][] = ['off', 'word'];

const TEMPO_MIN = 30;
const TEMPO_MAX = 300;
const SECONDS_MIN = 0.25;
const SECONDS_MAX = 60;
const PARAM_MAX = 255;
const MAX_NAME = 64;
export const MAX_LABEL = 64;
export const MAX_TEXT = 2000;

/** Fresh default board; the merge base for everything below. */
export function defaultBoard(): Board {
  return defaultBoardState();
}

function isObj(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function num(v: unknown, fallback: number): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : fallback;
}

function clampNum(n: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, n));
}

function bool(v: unknown, fallback: boolean): boolean {
  return typeof v === 'boolean' ? v : fallback;
}

function str(v: unknown, fallback: string, max: number): string {
  return typeof v === 'string' ? v.slice(0, max) : fallback;
}

function oneOf<T extends string>(v: unknown, allowed: T[], fallback: T): T {
  return typeof v === 'string' && (allowed as string[]).includes(v) ? (v as T) : fallback;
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

/**
 * 'p0' to 'p63' only, returned in canonical form: an alias like 'p07' resolves
 * to 'p7' rather than surviving as a second identity for the same pad.
 */
function padIdOf(v: unknown): PadId | null {
  if (typeof v !== 'string' || !/^p\d{1,2}$/.test(v)) return null;
  const i = Number(v.slice(1));
  return i >= 0 && i < PAD_COUNT ? `p${i}` : null;
}

/**
 * Per-effect parameter ranges, mirroring the FxPanel sliders in
 * `src/ui/FxPanel.ts` (plus `filter.type`, an index into the biquad types).
 *
 * These are a safety boundary, not a UI nicety: an unclamped `reverb.decay`
 * makes `buildImpulse` allocate a multi-hundred-megabyte impulse response and
 * run a tens-of-millions-iteration loop on the main thread, and an unclamped
 * `filter.resonance` puts a non-finite Q into a biquad, which silences the
 * whole graph permanently. Both are reachable from a share link.
 */
const EFFECT_PARAM_RANGES: Record<EffectId, Record<string, [number, number]>> = {
  drive: { amount: [0, 1] },
  bitcrush: { bits: [1, 16], reduction: [1, 16] },
  ringmod: { frequency: [10, 1200] },
  formant: { shift: [-12, 12] },
  filter: { cutoff: [60, 12000], resonance: [0, 24], type: [0, 2] },
  delay: { time: [0, 1], feedback: [0, 0.95] },
  reverb: { size: [0, 1], decay: [0.1, 8] },
};

/**
 * Merge one effect's params: only keys the default entry defines survive, each
 * coerced to a finite number and clamped to its range. Unknown keys are dropped
 * because nothing reads them and keeping them let a payload carry unbounded
 * junk into the board.
 */
function mergeEffectParams(
  id: EffectId,
  base: Record<string, number>,
  src: unknown,
): Record<string, number> {
  const ranges = EFFECT_PARAM_RANGES[id];
  const out: Record<string, number> = {};
  for (const k of Object.keys(base)) {
    const value = num(isObj(src) ? src[k] : undefined, base[k]);
    const range = ranges?.[k];
    out[k] = range ? clampNum(value, range[0], range[1]) : value;
  }
  return out;
}

function mergeVoice(base: VoiceParams, src: unknown): VoiceParams {
  if (!isObj(src)) return { ...base };
  const out: VoiceParams = {
    pitch: clampNum(num(src.pitch, base.pitch), 0, PARAM_MAX),
    speed: clampNum(num(src.speed, base.speed), 0, PARAM_MAX),
    mouth: clampNum(num(src.mouth, base.mouth), 0, PARAM_MAX),
    throat: clampNum(num(src.throat, base.throat), 0, PARAM_MAX),
  };
  if (typeof src.variant === 'string') out.variant = src.variant.slice(0, 32);
  else if (base.variant !== undefined) out.variant = base.variant;
  return out;
}

function mergeGlitch(base: GlitchState, src: unknown): GlitchState {
  if (!isObj(src)) return { ...base };
  const unit = (v: unknown, b: number) => clampNum(num(v, b), 0, 1);
  return {
    intensity: unit(src.intensity, base.intensity),
    stutter: unit(src.stutter, base.stutter),
    drop: unit(src.drop, base.drop),
    shuffle: unit(src.shuffle, base.shuffle),
    substitute: unit(src.substitute, base.substitute),
    bitcrushGlitch: unit(src.bitcrushGlitch, base.bitcrushGlitch),
    granular: unit(src.granular, base.granular),
    reseed: bool(src.reseed, base.reseed),
  };
}

function mergeGranular(base: GranularState, src: unknown): GranularState {
  if (!isObj(src)) return { ...base };
  return {
    enabled: bool(src.enabled, base.enabled),
    grainSize: clampNum(num(src.grainSize, base.grainSize), 1, 2000),
    density: clampNum(num(src.density, base.density), 0.1, 500),
    spray: clampNum(num(src.spray, base.spray), 0, 1),
    pitchJitter: clampNum(num(src.pitchJitter, base.pitchJitter), 0, 48),
    reverseProb: clampNum(num(src.reverseProb, base.reverseProb), 0, 1),
    freeze: bool(src.freeze, base.freeze),
  };
}

function mergeLoop(base: PadLoop, src: unknown): PadLoop {
  if (!isObj(src)) return { ...base };
  const mode = oneOf(src.mode, LOOP_MODES, base.mode);
  const raw = num(src.value, base.value);
  return {
    enabled: bool(src.enabled, base.enabled),
    mode,
    value:
      mode === 'beats' ? nearest(LOOP_BEAT_VALUES, raw) : clampNum(raw, SECONDS_MIN, SECONDS_MAX),
    // Snapped in both modes so a pad switched to seconds and back keeps its
    // offset.
    offsetBeats: snapLoopOffset(num(src.offsetBeats, base.offsetBeats)),
    retrigger: oneOf(src.retrigger, LOOP_RETRIGGERS, base.retrigger),
    quantize: oneOf(src.quantize, LOOP_QUANTIZE, base.quantize),
  };
}

/**
 * The interval goes through `snapRhythmInterval`, the same function the
 * scheduler's floor and the inspector's menu are built from, so a payload
 * cannot name a spacing the app cannot play.
 */
function mergeRhythm(base: PadRhythm, src: unknown): PadRhythm {
  if (!isObj(src)) return { ...base };
  return {
    mode: oneOf(src.mode, RHYTHM_MODES, base.mode),
    intervalBeats: snapRhythmInterval(num(src.intervalBeats, base.intervalBeats)),
    // An absent pattern is straight, which is what a board saved before grooves
    // existed already sounded like, so those boards keep their meaning.
    pattern: snapRhythmPattern(src.pattern === undefined ? base.pattern : src.pattern),
  };
}

function mergePad(base: Pad, src: unknown): Pad {
  if (!isObj(src)) return base;
  const out: Pad = {
    id: base.id,
    text: str(src.text, base.text, MAX_TEXT),
    engineId: oneOf(src.engineId, ENGINE_IDS, base.engineId),
    params: mergeVoice(base.params, src.params),
    loop: mergeLoop(base.loop, src.loop),
  };
  if (typeof src.label === 'string') out.label = src.label.slice(0, MAX_LABEL);
  else if (base.label !== undefined) out.label = base.label;
  if (isObj(src.glitch)) out.glitch = mergeGlitch(base.glitch ?? defaultGlitch(), src.glitch);
  else if (base.glitch) out.glitch = { ...base.glitch };
  if (isObj(src.granular))
    out.granular = mergeGranular(base.granular ?? defaultGranular(), src.granular);
  else if (base.granular) out.granular = { ...base.granular };
  if (isObj(src.rhythm)) out.rhythm = mergeRhythm(base.rhythm ?? defaultRhythm(), src.rhythm);
  else if (base.rhythm) out.rhythm = { ...base.rhythm };
  if (typeof src.gain === 'number' && Number.isFinite(src.gain))
    out.gain = clampNum(src.gain, 0, 1);
  else if (base.gain !== undefined) out.gain = base.gain;
  return out;
}

/** Pads arrive either as a dense array or as the sparse id-keyed share map. */
function padSources(src: unknown): Map<PadId, unknown> {
  const out = new Map<PadId, unknown>();
  if (Array.isArray(src)) {
    src.forEach((entry, i) => {
      if (!isObj(entry)) return;
      // Position is a fallback for an id-less entry, never a rescue for a bad
      // id: 'p999' is dropped here exactly as the map form drops it.
      const id = entry.id === undefined ? padIdOf(`p${i}`) : padIdOf(entry.id);
      if (id) out.set(id, entry);
    });
  } else if (isObj(src)) {
    for (const [key, entry] of Object.entries(src)) {
      const id = padIdOf(key);
      if (id && isObj(entry)) out.set(id, entry);
    }
  }
  return out;
}

function mergePattern(base: SequencerPattern, src: unknown): SequencerPattern {
  const s = isObj(src) ? src : {};
  // Through `snapStepCount`, the same gate the drawer's setter uses, so a share
  // link cannot name a length the app cannot play. It is a range, not a ladder,
  // on purpose: every integer length is valid, and rounding a real 7-step board
  // onto a ladder would re-cut its pattern.
  const stepCount = snapStepCount(num(s.stepCount, base.stepCount));
  const stepBeats = nearest(STEP_BEATS_VALUES, num(s.stepBeats, base.stepBeats)) as StepBeats;
  const rows: Record<PadId, boolean[]> = {};
  if (isObj(s.rows)) {
    for (const [key, row] of Object.entries(s.rows)) {
      const id = padIdOf(key);
      if (!id || !Array.isArray(row)) continue;
      rows[id] = Array.from({ length: stepCount }, (_, i) => row[i] === true);
    }
  }
  return { stepCount, stepBeats, rows };
}

function mergeEffects(
  base: Record<EffectId, EffectState>,
  src: unknown,
): Record<EffectId, EffectState> {
  const s = isObj(src) ? src : {};
  const out = {} as Record<EffectId, EffectState>;
  for (const id of EFFECT_ORDER) {
    const b = base[id];
    const e = s[id];
    out[id] = isObj(e)
      ? {
          enabled: bool(e.enabled, b.enabled),
          wet: clampNum(num(e.wet, b.wet), 0, 1),
          params: mergeEffectParams(id, b.params, e.params),
        }
      : { enabled: b.enabled, wet: b.wet, params: { ...b.params } };
  }
  return out;
}

/**
 * Merge arbitrary (partial / older / untrusted) input over a default board.
 * Total: any input at all yields a complete Board, and this never throws.
 */
export function normalizeBoard(input: unknown): Board {
  const base = defaultBoard();
  try {
    const src = isObj(input) ? input : {};
    const pads = padSources(src.pads);
    return {
      version: 1,
      name: str(src.name, base.name, MAX_NAME),
      tempo: clampNum(num(src.tempo, base.tempo), TEMPO_MIN, TEMPO_MAX),
      pads: base.pads.map((pad) => mergePad(pad, pads.get(pad.id))),
      pattern: mergePattern(base.pattern, src.pattern),
      effects: mergeEffects(base.effects, src.effects),
      masterGain: clampNum(num(src.masterGain, base.masterGain), 0, 1),
    };
  } catch {
    return base;
  }
}

/** Sentinel meaning "identical to the default, leave it out". */
const OMIT = Symbol('omit');

function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    return a.every((v, i) => deepEqual(v, b[i]));
  }
  if (!isObj(a) || !isObj(b)) return false;
  const ka = Object.keys(a);
  const kb = Object.keys(b);
  return ka.length === kb.length && ka.every((k) => k in b && deepEqual(a[k], b[k]));
}

/** Recursive diff against a default: equal values vanish, arrays pass whole. */
function diff(value: unknown, def: unknown): unknown {
  if (deepEqual(value, def)) return OMIT;
  if (!isObj(value) || !isObj(def)) return value;
  const out: Record<string, unknown> = {};
  for (const k of Object.keys(value)) {
    const d = diff(value[k], def[k]);
    if (d !== OMIT) out[k] = d;
  }
  return Object.keys(out).length > 0 ? out : OMIT;
}

/** Touched pads only, keyed by id, each holding just its non-default fields. */
function sparsePads(pads: Pad[]): Record<string, unknown> | null {
  const out: Record<string, unknown> = {};
  for (const pad of pads) {
    const id = padIdOf(pad?.id);
    if (!id) continue;
    const d = diff(pad, defaultPad(id));
    if (d !== OMIT) out[id] = d;
  }
  return Object.keys(out).length > 0 ? out : null;
}

/** Rows pass through untouched; they are already sparse (absent = silent). */
function sparsePattern(
  p: SequencerPattern,
  base: SequencerPattern,
): Record<string, unknown> | null {
  const out: Record<string, unknown> = {};
  if (p.stepCount !== base.stepCount) out.stepCount = p.stepCount;
  if (p.stepBeats !== base.stepBeats) out.stepBeats = p.stepBeats;
  if (isObj(p.rows) && Object.keys(p.rows).length > 0) out.rows = p.rows;
  return Object.keys(out).length > 0 ? out : null;
}

/** Compact JSON holding only what differs from a default board. */
export function serializeBoard(board: Board): string {
  const base = defaultBoard();
  const out: Record<string, unknown> = {};
  const put = (key: string, value: unknown) => {
    if (value !== OMIT) out[key] = value;
  };
  // Always emitted rather than diffed away: 13 bytes buys a payload that says
  // what format it is.
  out.version = board.version ?? base.version;
  put('name', diff(board.name, base.name));
  put('tempo', diff(board.tempo, base.tempo));
  const pads = sparsePads(board.pads ?? []);
  if (pads) out.pads = pads;
  const pattern = sparsePattern(board.pattern ?? base.pattern, base.pattern);
  if (pattern) out.pattern = pattern;
  put('effects', diff(board.effects, base.effects));
  put('masterGain', diff(board.masterGain, base.masterGain));
  return JSON.stringify(out);
}

/** Parse + validate + merge over defaults. Never throws on bad input. */
export function deserializeBoard(json: string): Board {
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    parsed = {};
  }
  return normalizeBoard(parsed);
}

export const HASH_PREFIX = 'rb1:';

/**
 * Ceiling on inflated share-link JSON. A maximal 64-pad board (every pad at
 * the full text and label caps with glitch, granular and gain set, and every
 * sequencer row filled) measures about 153KB (pinned by a test), so this leaves
 * roughly 25x headroom while keeping a decompression bomb from being
 * materialized.
 */
const MAX_INFLATED_BYTES = 4 * 1024 * 1024;

const B64URL = /^[A-Za-z0-9_-]+$/;

function bytesToB64url(bytes: Uint8Array): string {
  let binary = '';
  // Chunked so a large board cannot blow the argument stack.
  for (let i = 0; i < bytes.length; i += 0x2000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x2000));
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function b64urlToBytes(s: string): Uint8Array | null {
  if (!B64URL.test(s) || s.length % 4 === 1) return null;
  const pad = s.length % 4 === 0 ? '' : '='.repeat(4 - (s.length % 4));
  const binary = atob(s.replace(/-/g, '+').replace(/_/g, '/') + pad);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

/**
 * Push bytes through a (De)CompressionStream and collect the result, refusing
 * to accumulate more than `maxBytes`.
 *
 * The cap is what makes `fromHash` safe on a hostile link: raw deflate reaches
 * roughly 1032:1, so an unbounded reader would let a ~1MB hash expand toward a
 * gigabyte of memory before anything downstream could reject it. Reading stops
 * mid-stream instead, and `fromHash`'s catch turns that into `null`.
 *
 * The write is deliberately not awaited before reading starts: awaiting it
 * would deadlock on backpressure for anything bigger than one chunk.
 */
async function pump(
  bytes: Uint8Array,
  stream: { readable: ReadableStream<Uint8Array>; writable: WritableStream<Uint8Array> },
  maxBytes = Number.POSITIVE_INFINITY,
): Promise<Uint8Array> {
  const writer = stream.writable.getWriter();
  // A malformed payload errors both ends of the transform. The read side
  // reports it, so the write side is swallowed rather than left unhandled.
  const written = writer
    .write(bytes)
    .then(() => writer.close())
    .catch(() => undefined);
  const reader = stream.readable.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > maxBytes) {
      await reader.cancel().catch(() => undefined);
      throw new Error('payload exceeds size limit');
    }
    chunks.push(value);
  }
  await written;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}

type StreamCtor = new (format: string) => {
  readable: ReadableStream<Uint8Array>;
  writable: WritableStream<Uint8Array>;
};

function streamCtor(name: 'CompressionStream' | 'DecompressionStream'): StreamCtor {
  const ctor = (globalThis as Record<string, unknown>)[name] as StreamCtor | undefined;
  if (typeof ctor !== 'function') throw new Error(`${name} unavailable`);
  return ctor;
}

/** `#rb1:<base64url(deflate-raw(utf8 json))>`, short enough to paste. */
export async function toHash(board: Board): Promise<string> {
  const json = new TextEncoder().encode(serializeBoard(board));
  const deflated = await pump(json, new (streamCtor('CompressionStream'))('deflate-raw'));
  return `#${HASH_PREFIX}${bytesToB64url(deflated)}`;
}

/** Decode a hash (with or without the leading '#'); null if unusable. */
export async function fromHash(hash: string): Promise<Board | null> {
  if (typeof hash !== 'string' || !hash) return null;
  const body = hash.startsWith('#') ? hash.slice(1) : hash;
  if (!body.startsWith(HASH_PREFIX)) return null;
  const payload = body.slice(HASH_PREFIX.length);
  if (!payload) return null;
  try {
    const bytes = b64urlToBytes(payload);
    if (!bytes || bytes.length === 0) return null;
    const inflated = await pump(
      bytes,
      new (streamCtor('DecompressionStream'))('deflate-raw'),
      MAX_INFLATED_BYTES,
    );
    const parsed: unknown = JSON.parse(new TextDecoder().decode(inflated));
    if (!isObj(parsed)) return null;
    return normalizeBoard(parsed);
  } catch {
    return null;
  }
}
