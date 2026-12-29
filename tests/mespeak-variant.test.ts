// @vitest-environment node
/**
 * Pins the one behaviour that lets `DEFAULT_PARAMS` ship without a `variant`.
 *
 * The codec's round-trip exactness (and every SAM pad's render-cache key)
 * depends on the default voice params carrying no `variant` key. That is only
 * safe because MespeakEngine supplies its own default when the field is absent.
 * If someone ever deletes that fallback, meSpeak would be handed
 * `variant: undefined` and this test is what catches it.
 *
 * meSpeak itself is a heavyweight emscripten singleton, so we inject a stub in
 * place of the loaded module rather than loading the real thing.
 */

import { describe, it, expect, vi } from 'vitest';
import { MespeakEngine } from '../src/tts/MespeakEngine';
import { DEFAULT_PARAMS } from '../src/state';
import { encodeWavBuffer } from '../src/util/wav';

function mockCtx(): AudioContext {
  return {
    sampleRate: 22050,
    createBuffer: (channels: number, length: number, sampleRate: number) => ({
      numberOfChannels: channels,
      length,
      sampleRate,
      getChannelData: () => new Float32Array(length),
    }),
  } as unknown as AudioContext;
}

/** An engine that behaves as if `load()` had succeeded, with a stub meSpeak. */
function readyEngine() {
  const speak = vi.fn((_text: string, _opts: { variant?: string }) =>
    encodeWavBuffer(new Float32Array([0.1, -0.2, 0.3, 0.4]), 22050),
  );
  const engine = new MespeakEngine(mockCtx());
  Object.assign(engine as unknown as Record<string, unknown>, {
    meSpeak: { speak },
    ready: true,
  });
  return { engine, speak };
}

describe('MespeakEngine variant fallback', () => {
  it('substitutes klatt when the pad carries no variant', async () => {
    expect('variant' in DEFAULT_PARAMS).toBe(false); // the state contract this rests on

    const { engine, speak } = readyEngine();
    const result = await engine.synthesize({ text: 'hello', params: { ...DEFAULT_PARAMS } });

    expect(speak).toHaveBeenCalledTimes(1);
    const opts = speak.mock.calls[0][1];
    expect(opts.variant).toBe('klatt');
    expect(opts.variant).not.toBeUndefined();
    expect(result.buffer.length).toBe(4);
  });

  it('passes an explicitly chosen variant through untouched', async () => {
    const { engine, speak } = readyEngine();
    await engine.synthesize({ text: 'hello', params: { ...DEFAULT_PARAMS, variant: 'whisper' } });
    expect(speak.mock.calls[0][1].variant).toBe('whisper');
  });
});
