/**
 * How long a Kokoro download may take. A slow connection gets as long as it
 * needs, and one that has stopped is given up on.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { KokoroEngine } from '../src/tts/KokoroEngine';

const model = vi.hoisted(() => ({
  progress: (_info: unknown): void => {},
  finish: (_tts: unknown): void => {},
}));

vi.mock('kokoro-js', () => ({
  env: {},
  KokoroTTS: {
    from_pretrained: (_id: string, opts: { progress_callback(info: unknown): void }) => {
      model.progress = opts.progress_callback;
      return new Promise((resolve) => (model.finish = resolve));
    },
  },
}));

const piece = (progress: number) =>
  model.progress({ status: 'progress', file: 'model.onnx', progress });

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => vi.useRealTimers());

describe('the Kokoro download', () => {
  it('may take minutes while pieces keep arriving', async () => {
    const engine = new KokoroEngine({} as AudioContext);
    const loaded = engine.load();
    await vi.dynamicImportSettled();
    for (let percent = 0; percent <= 100; percent += 10) {
      piece(percent);
      await vi.advanceTimersByTimeAsync(45_000);
    }
    model.finish({ generate: () => {} });
    await loaded;
    expect(engine.ready).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('is given up on once nothing has arrived for a minute', async () => {
    const engine = new KokoroEngine({} as AudioContext);
    const failed = expect(engine.load()).rejects.toThrow('stopped');
    await vi.dynamicImportSettled();
    piece(10);
    await vi.advanceTimersByTimeAsync(59_000);
    piece(20);
    await vi.advanceTimersByTimeAsync(61_000);
    await failed;
    expect(engine.ready).toBe(false);
  });

  it('allows for the runtime that loads after the model, which reports nothing', async () => {
    const engine = new KokoroEngine({} as AudioContext);
    const loaded = engine.load();
    await vi.dynamicImportSettled();
    model.progress({ status: 'done', file: 'onnx/model_quantized.onnx' });
    // Something small that finishes later must not shorten the wait again.
    model.progress({ status: 'done', file: 'tokenizer.json' });
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    model.finish({ generate: () => {} });
    await loaded;
    expect(engine.ready).toBe(true);
  });

  it('leaves no timer behind when a piece arrives after giving up', async () => {
    const engine = new KokoroEngine({} as AudioContext);
    const failed = expect(engine.load()).rejects.toThrow();
    await vi.dynamicImportSettled();
    await vi.advanceTimersByTimeAsync(61_000);
    await failed;
    piece(30);
    expect(vi.getTimerCount()).toBe(0);
  });
});
