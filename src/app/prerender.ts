import { bankOf, type Pad, type Store } from '../state';
import type { RenderQueue } from '../playback/RenderQueue';
import type { EngineRegistry } from '../tts/registry';
import type { Notify } from './notifier';

export interface PrerenderDeps {
  store: Store;
  registry: Pick<EngineRegistry, 'get'>;
  renderQueue: Pick<RenderQueue, 'prerender'>;
  notify: Notify;
}

/**
 * Cache warming and the kokoro readiness gate it shares with single pad
 * presses. The two are one unit because the model's arrival has to re-sweep the
 * board, and `engineReadyFor` is what starts the model downloading.
 */
export function createPrerenderer(deps: PrerenderDeps): {
  engineReadyFor(pad: Pad): boolean;
  prerenderBoard(): void;
} {
  const { store, registry, renderQueue, notify } = deps;

  /**
   * "Stop holding kokoro pads back", not "the model arrived". The two differ
   * when the registry falls back to SAM, and that is the case that matters: a
   * fallback never becomes ready, so gating on the real engine would defer
   * those pads forever and leave them silent instead of audibly substituted.
   */
  let kokoroReady = false;
  let kokoroRequested = false;

  /**
   * Start the neural model downloading, once, if any pad actually wants it.
   * Re-checked on every prerender rather than only at boot, because a board
   * loaded later can introduce the first kokoro pad this session has seen.
   */
  const warmKokoro = (): void => {
    if (kokoroRequested || kokoroReady) return;
    if (!store.state.board.pads.some((pad) => pad.engineId === 'kokoro' && pad.text.trim())) return;
    kokoroRequested = true;
    // `get` never rejects: it falls back to SAM and says so.
    void registry.get('kokoro').then((engine) => {
      kokoroReady = true;
      if (engine.id !== 'kokoro') notify('NEURAL VOICE OFFLINE — THOSE PADS WILL SPEAK IN SAM');
      prerenderBoard();
    });
  };

  /** Shared by the boot sweep and by a single pad press; see `ActionDeps`. */
  const engineReadyFor = (pad: Pad): boolean => {
    warmKokoro();
    return pad.engineId !== 'kokoro' || kokoroReady;
  };

  /**
   * Warm the cache: the bank on screen first, then everything else. Kokoro pads
   * are held back until the model reports in; two of them would otherwise
   * occupy both render slots for up to a minute while the visible bank waits.
   */
  const prerenderBoard = (): void => {
    const pads = store.state.board.pads;
    const active = store.state.session.activeBank;
    const eligible = pads.filter(engineReadyFor);
    renderQueue.prerender(eligible.filter((pad) => bankOf(pad.id) === active));
    renderQueue.prerender(eligible.filter((pad) => bankOf(pad.id) !== active));
  };

  return { engineReadyFor, prerenderBoard };
}
