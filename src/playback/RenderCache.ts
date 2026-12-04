/**
 * Content-addressed cache for rendered pad audio, plus the canonical key every
 * lookup goes through.
 *
 * The key covers everything that can change the waveform (engine, text, voice
 * params, glitch/granular settings, seed), so a hit is identical to what a
 * fresh render would produce. Keys are stringified with recursively sorted
 * object keys: two structurally equal inputs built in different property order
 * must not split the cache into two entries.
 *
 * Renders that silently fell back to another engine are never stored. Caching
 * SAM audio under a Kokoro key would freeze the fallback in place: the pad
 * would keep serving the wrong voice long after the real engine finished
 * downloading, because nothing would ever ask for a re-render.
 */

import type { EngineId, GlitchState, GranularState } from '../state';
import type { VoiceParams } from '../tts/types';

/** The complete, defaults-resolved description of one pad's audio. */
export interface RenderInput {
  engineId: EngineId;
  text: string;
  params: VoiceParams;
  glitch: GlitchState;
  granular: GranularState;
  seed: number;
}

export interface RenderOutput {
  buffer: AudioBuffer;
  /** Engine that actually produced the audio — differs from the request after a fallback. */
  engineId: EngineId;
}

/** Most recently rendered pads to keep. Roughly two full banks of variations. */
const RENDER_CACHE_CAP = 128;

/** JSON.stringify with object keys sorted at every level. */
function stableStringify(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map((v) => (v === undefined ? 'null' : stableStringify(v))).join(',')}]`;
  }
  if (value !== null && typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    const parts: string[] = [];
    for (const k of Object.keys(obj).sort()) {
      const v = obj[k];
      if (v === undefined) continue; // JSON.stringify drops these too
      parts.push(`${JSON.stringify(k)}:${stableStringify(v)}`);
    }
    return `{${parts.join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

export function cacheKey(i: RenderInput): string {
  return stableStringify({
    engineId: i.engineId,
    text: i.text,
    params: i.params,
    glitch: i.glitch,
    granular: i.granular,
    seed: i.seed,
  });
}

/** LRU map of rendered buffers, capped so a long session can't grow unbounded. */
export class RenderCache {
  private map = new Map<string, AudioBuffer>();

  constructor(private cap: number = RENDER_CACHE_CAP) {}

  /** Read and mark as most recently used. */
  get(key: string): AudioBuffer | undefined {
    const hit = this.map.get(key);
    if (hit === undefined) return undefined;
    this.map.delete(key);
    this.map.set(key, hit); // re-inserting moves it to the newest position
    return hit;
  }

  /** Membership test that leaves recency alone (prerender's "already done?" check). */
  has(key: string): boolean {
    return this.map.has(key);
  }

  /** Store a render, unless the engine fell back to something the pad didn't ask for. */
  set(
    key: string,
    buffer: AudioBuffer,
    actualEngineId: EngineId,
    requestedEngineId: EngineId,
  ): void {
    if (actualEngineId !== requestedEngineId) return;
    this.map.delete(key);
    this.map.set(key, buffer);
    while (this.map.size > this.cap) {
      const oldest = this.map.keys().next().value as string | undefined;
      if (oldest === undefined) break;
      this.map.delete(oldest);
    }
  }

  get size(): number {
    return this.map.size;
  }

  clear(): void {
    this.map.clear();
  }
}
