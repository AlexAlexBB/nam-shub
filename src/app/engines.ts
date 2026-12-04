import type { GlitchEngine } from '../glitch/GlitchEngine';
import type { RenderFn } from '../playback/RenderQueue';
import { EngineRegistry } from '../tts/registry';
import type { Notify } from './notifier';

/**
 * The speech engines the app knows about, registered lazily. `status` is the
 * boot line, which the neural model's progress is mirrored onto.
 */
export function createEngineRegistry(
  ctx: AudioContext,
  status: (message: string) => void,
  notify: Notify,
): EngineRegistry {
  const registry = new EngineRegistry(ctx, (message, level) => {
    if (level === 'warn' || level === 'error') notify(message);
    else console.info('[nam-shub]', message);
  });
  // Both adapters are dynamic imports: mespeak brings its own voice data and
  // Kokoro pulls in the whole neural stack, which vite splits into a lazy chunk
  // the service worker deliberately does not precache.
  registry.register(
    'mespeak',
    async (ctx) => new (await import('../tts/MespeakEngine')).MespeakEngine(ctx),
  );
  registry.register(
    'kokoro',
    async (ctx) =>
      new (await import('../tts/KokoroEngine')).KokoroEngine(ctx, (message) => {
        // Through the strip as well as the boot line: the model can take a minute
        // to arrive, and by then `#boot-status` has gone away with the boot gate,
        // leaving the user watching a pad that looks broken rather than busy.
        status(message);
        notify(message, 'info');
        console.info('[nam-shub]', message);
      }),
  );

  return registry;
}

/**
 * The injected render: resolve the engine, run the glitch pipeline, and
 * report the engine that actually spoke. Returning the requested id instead
 * would key a substituted voice in the cache and freeze the fallback in
 * place, because nothing would ever ask for the real engine again.
 */
export function createRender(
  registry: Pick<EngineRegistry, 'get'>,
  glitch: Pick<GlitchEngine, 'render'>,
): RenderFn {
  return async (input) => {
    const engine = await registry.get(input.engineId);
    try {
      const out = await glitch.render(
        engine,
        input.text,
        input.params,
        input.glitch,
        input.granular,
        input.seed,
      );
      return { buffer: out.buffer, engineId: engine.id };
    } catch (err) {
      // The engine loaded but choked on this utterance. A bare reject would
      // leave a silent pad; an audible substitution is better.
      const sam = await registry.get('sam');
      if (sam === engine) throw err; // the baseline itself failed, nothing left
      const out = await glitch.render(
        sam,
        input.text,
        input.params,
        input.glitch,
        input.granular,
        input.seed,
      );
      return { buffer: out.buffer, engineId: sam.id };
    }
  };
}
