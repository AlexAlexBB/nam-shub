import {
  defaultGlitch,
  defaultGranular,
  type GlitchState,
  type GranularState,
  type Pad,
} from '../state';
import { seedFromString } from '../util/rng';
import type { RenderInput } from './RenderCache';

/**
 * Templates for pads that carry no glitch/granular of their own. Frozen and
 * never handed out (every caller gets a copy), so one pad can't reach through
 * a shared default and change how every other pad sounds.
 */
const DEFAULT_GLITCH: Readonly<GlitchState> = Object.freeze(defaultGlitch());
const DEFAULT_GRANULAR: Readonly<GranularState> = Object.freeze(defaultGranular());

/**
 * Everything that decides what a pad sounds like, with the optional pad fields
 * resolved to defaults. The seed comes from the text, so the same words always
 * glitch the same way and a cache hit is safe to reuse.
 *
 * Every field is copied, never aliased to the pad. The key is built when a job
 * is enqueued but the engine reads its input later, after awaiting; a store
 * write in between would otherwise produce audio that doesn't match the key it
 * gets cached under, and that key would stay poisoned for the whole session
 * because `cache.has` short-circuits and nothing re-renders it.
 */
export function renderInputFor(pad: Pad): RenderInput {
  return {
    engineId: pad.engineId,
    text: pad.text,
    params: { ...pad.params },
    glitch: { ...(pad.glitch ?? DEFAULT_GLITCH) },
    granular: { ...(pad.granular ?? DEFAULT_GRANULAR) },
    seed: seedFromString(pad.text),
  };
}

/**
 * One word of a word-rhythm pad, as its own render input. Everything but the
 * text comes from the pad, so a word is spoken in the pad's voice with the
 * pad's glitch; the seed follows the word, so the same word glitches the same
 * way wherever it appears and its cache entry is safe to reuse.
 */
export function wordRenderInputFor(pad: Pad, word: string): RenderInput {
  return { ...renderInputFor(pad), text: word, seed: seedFromString(word) };
}

/**
 * Compare two flat records without naming their fields, so a field added to
 * GlitchState or VoiceParams later is compared automatically instead of being
 * silently ignored by a hand-written list.
 */
function shallowEqual(a: object, b: object): boolean {
  const ra = a as Record<string, unknown>;
  const rb = b as Record<string, unknown>;
  const keys = Object.keys(ra);
  if (keys.length !== Object.keys(rb).length) return false;
  for (const k of keys) if (ra[k] !== rb[k]) return false;
  return true;
}

/** True when `prev` still describes `pad` exactly, so its key is still valid. */
export function describes(prev: RenderInput, pad: Pad): boolean {
  return (
    prev.engineId === pad.engineId &&
    prev.text === pad.text &&
    shallowEqual(prev.params, pad.params) &&
    shallowEqual(prev.glitch, pad.glitch ?? DEFAULT_GLITCH) &&
    shallowEqual(prev.granular, pad.granular ?? DEFAULT_GRANULAR)
  );
}
