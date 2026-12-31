// @vitest-environment node
/**
 * eSpeak runs in a worker that is replaced before it wears out.
 *
 * meSpeak never gives memory back, and its 80th utterance finds none left: that
 * call takes half a minute and fails, and so does every one after it. These
 * cover the replacing, with a stand-in that wears out the same way.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { MespeakEngine, type Speaker } from '../src/tts/MespeakEngine';
import { DEFAULT_PARAMS } from '../src/state';
import { encodeWavBuffer } from '../src/util/wav';

const params = { ...DEFAULT_PARAMS };
const wav = () => encodeWavBuffer(new Float32Array([0.1, -0.2, 0.3, 0.4]), 22050);

function mockCtx(): AudioContext {
  return {
    createBuffer: (channels: number, length: number, sampleRate: number) => ({
      numberOfChannels: channels,
      length,
      sampleRate,
      getChannelData: () => new Float32Array(length),
    }),
  } as unknown as AudioContext;
}

/** Stand-ins for the worker. `wear` is how many utterances each one lasts. */
function speakers(wear = 79) {
  const made: { said: string[]; closed: boolean }[] = [];
  const connect = vi.fn(async (): Promise<Speaker> => {
    const one = { said: [] as string[], closed: false };
    made.push(one);
    return {
      speak: async (text) => {
        if (one.closed) throw new Error('closed');
        one.said.push(text);
        if (one.said.length > wear) throw new Error('out of memory');
        return wav();
      },
      close: () => {
        one.closed = true;
      },
    };
  });
  return { made, connect };
}

afterEach(() => vi.useRealTimers());

describe('MespeakEngine and its worker', () => {
  it('keeps speaking long after one worker would have worn out', async () => {
    const { made, connect } = speakers();
    const engine = new MespeakEngine(mockCtx(), connect);
    await engine.load();
    for (let i = 0; i < 300; i++) await engine.synthesize({ text: `WORD ${i}`, params });
    expect(made.length).toBeGreaterThan(3);
    expect(made.flatMap((one) => one.said)).toHaveLength(300);
    // One in use at a time: each holds 50 MB.
    expect(made.filter((one) => !one.closed)).toHaveLength(1);
  });

  it('starts the next worker before anything asks for it', async () => {
    const { made, connect } = speakers();
    const engine = new MespeakEngine(mockCtx(), connect);
    await engine.load();
    for (let i = 0; i < 300 && made.length < 2; i++) {
      await engine.synthesize({ text: 'WORD', params });
    }
    expect(made).toHaveLength(2);
    expect(made[1].said).toHaveLength(0);
  });

  it('counts utterances asked for all at once', async () => {
    const { made, connect } = speakers();
    const engine = new MespeakEngine(mockCtx(), connect);
    await engine.load();
    await Promise.all(
      Array.from({ length: 200 }, (_, i) => engine.synthesize({ text: `W${i}`, params })),
    );
    expect(made.flatMap((one) => one.said)).toHaveLength(200);
  });

  it('replaces a worker that failed, so one failure is not the end of the voice', async () => {
    const { made, connect } = speakers(3);
    const engine = new MespeakEngine(mockCtx(), connect);
    await engine.load();
    for (let i = 0; i < 3; i++) await engine.synthesize({ text: 'WORD', params });
    await expect(engine.synthesize({ text: 'WORD', params })).rejects.toThrow('out of memory');
    expect(made[0].closed).toBe(true);
    await engine.synthesize({ text: 'AGAIN', params });
    expect(made[1].said).toEqual(['again']);
  });

  it('gives up on a worker that never answers', async () => {
    vi.useFakeTimers();
    const close = vi.fn();
    const connect = vi
      .fn<() => Promise<Speaker>>()
      .mockResolvedValueOnce({ speak: () => new Promise(() => {}), close })
      .mockResolvedValue({ speak: async () => wav(), close: () => {} });
    const engine = new MespeakEngine(mockCtx(), connect);
    await engine.load();
    const stuck = expect(engine.synthesize({ text: 'WORD', params })).rejects.toThrow('no answer');
    const next = engine.synthesize({ text: 'WORD', params });
    await vi.advanceTimersByTimeAsync(120_000);
    await stuck;
    expect(close).toHaveBeenCalledTimes(1);
    expect((await next).buffer.length).toBe(4);
  });

  it('can load again after a failed start', async () => {
    const { connect } = speakers();
    connect.mockRejectedValueOnce(new Error('offline'));
    const engine = new MespeakEngine(mockCtx(), connect);
    await expect(engine.load()).rejects.toThrow('offline');
    expect(engine.ready).toBe(false);
    await engine.load();
    expect(engine.ready).toBe(true);
  });
});

describe('the worker itself', () => {
  it('says it is ready and answers with a WAV of the real voice', async () => {
    const posted: unknown[] = [];
    const scope = {
      onmessage: null as ((e: { data: unknown }) => void) | null,
      postMessage: (m: unknown) => posted.push(m),
    };
    vi.stubGlobal('self', scope);
    await import('../src/tts/mespeakWorker');
    expect(posted).toEqual([{ ready: true }]);
    scope.onmessage!({
      data: { text: 'hello', opts: { rawdata: true, variant: 'klatt', pitch: 50, speed: 175 } },
    });
    const { wav: sound } = posted[1] as { wav: ArrayBuffer };
    expect(new TextDecoder().decode(sound.slice(0, 4))).toBe('RIFF');
    expect(sound.byteLength).toBeGreaterThan(10_000);
    vi.unstubAllGlobals();
  });
});
