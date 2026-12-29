// @vitest-environment node
/**
 * Cover for all-caps tokens being read as initialisms ("IT" as "I" "T").
 *
 * Every string in this app is ALL CAPS by design, and the eSpeak-lineage engines
 * (meSpeak directly, kokoro-js via its eSpeak NG phonemizer) read some all-caps
 * tokens as initialisms: "IT" comes out /ˌaɪtˈiː/ ("eye-tee") instead of /ˈɪt/.
 * The adapters therefore lowercase what they hand the synth while the pad text
 * stays upper-case on screen.
 *
 * The real synths are a heavyweight emscripten singleton (meSpeak) and an ~80MB
 * network download (Kokoro), so these pin the ADAPTER's transformation with
 * stubs: what matters is the exact string that reaches the engine. SAM is
 * checked against the real reciter, which is pure JS and cheap.
 */

import { describe, it, expect, vi } from 'vitest';
import SamJs from 'sam-js';
import { MespeakEngine } from '../src/tts/MespeakEngine';
import { KokoroEngine } from '../src/tts/KokoroEngine';
import { SamEngine } from '../src/tts/SamEngine';
import { normalizeForEspeak } from '../src/tts/normalize';
import { DEFAULT_PARAMS } from '../src/state';
import { encodeWavBuffer } from '../src/util/wav';
import { tokenizeSam, serializeSam } from '../src/glitch/phonemes';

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

/** A MespeakEngine that behaves as if `load()` had succeeded, with a stub meSpeak. */
function readyMespeak() {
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

/** A KokoroEngine that behaves as if the model had downloaded, with a stub tts. */
function readyKokoro() {
  const generate = vi.fn(async (_text: string, _opts: { voice: string }) => ({
    audio: new Float32Array([0.1, -0.2, 0.3, 0.4]),
    sampling_rate: 24000,
  }));
  const engine = new KokoroEngine(mockCtx());
  Object.assign(engine as unknown as Record<string, unknown>, {
    tts: { generate },
    ready: true,
  });
  return { engine, generate };
}

const params = { ...DEFAULT_PARAMS };

describe('normalizeForEspeak', () => {
  it('lowercases so eSpeak reads initialism-shaped words instead of spelling them', () => {
    expect(normalizeForEspeak('IT')).toBe('it');
    expect(normalizeForEspeak('US')).toBe('us');
    expect(normalizeForEspeak('THE CORE IS SINGING AGAIN, PLEASE IGNORE IT')).toBe(
      'the core is singing again, please ignore it',
    );
  });

  it('collapses case so "IT" and "it" are indistinguishable to the synth', () => {
    expect(normalizeForEspeak('IT')).toBe(normalizeForEspeak('it'));
    expect(normalizeForEspeak('PLEASE IGNORE IT')).toBe(normalizeForEspeak('please ignore it'));
  });

  it('preserves spaced letters, the deliberate way to ask for spelling', () => {
    // eSpeak phonemizes "N A S A" and "n a s a" identically (/ˈɛn ɐ ˈɛs ˈeɪ/),
    // so a user who genuinely wants letters can still space them.
    expect(normalizeForEspeak('N A S A')).toBe('n a s a');
    expect(normalizeForEspeak('N A S A').split(' ')).toHaveLength(4);
  });

  it('leaves punctuation and digits alone', () => {
    expect(normalizeForEspeak('STAND BY. 3 HOURS?')).toBe('stand by. 3 hours?');
  });
});

describe('MespeakEngine caps normalization', () => {
  it('hands meSpeak lowercase text', async () => {
    const { engine, speak } = readyMespeak();
    await engine.synthesize({ text: 'PLEASE IGNORE IT', params });
    expect(speak).toHaveBeenCalledTimes(1);
    expect(speak.mock.calls[0][0]).toBe('please ignore it');
  });

  it('never lets a bare "IT" reach the engine in the form that triggers spelling', async () => {
    const { engine, speak } = readyMespeak();
    await engine.synthesize({ text: 'IT', params });
    const sent = speak.mock.calls[0][0];
    expect(sent).toBe('it');
    expect(sent).not.toBe('IT');
    expect(sent).not.toMatch(/[A-Z]/);
  });

  it('produces identical synth input for "IT" and "it"', async () => {
    const upper = readyMespeak();
    const lower = readyMespeak();
    await upper.engine.synthesize({ text: 'THE MACHINE HEARS IT', params });
    await lower.engine.synthesize({ text: 'the machine hears it', params });
    expect(upper.speak.mock.calls[0][0]).toBe(lower.speak.mock.calls[0][0]);
  });

  it('normalizes without disturbing the voice options', async () => {
    const { engine, speak } = readyMespeak();
    await engine.synthesize({ text: 'IT', params: { ...params, variant: 'whisper' } });
    expect(speak.mock.calls[0][1].variant).toBe('whisper');
  });
});

describe('KokoroEngine caps normalization', () => {
  it('hands the model lowercase text', async () => {
    const { engine, generate } = readyKokoro();
    await engine.synthesize({ text: 'PLEASE IGNORE IT', params });
    expect(generate).toHaveBeenCalledTimes(1);
    expect(generate.mock.calls[0][0]).toBe('please ignore it');
  });

  it('never lets a bare "IT" reach the phonemizer as caps', async () => {
    const { engine, generate } = readyKokoro();
    await engine.synthesize({ text: 'IT', params });
    expect(generate.mock.calls[0][0]).toBe('it');
    expect(generate.mock.calls[0][0]).not.toMatch(/[A-Z]/);
  });

  it('produces identical synth input for "IT" and "it"', async () => {
    const upper = readyKokoro();
    const lower = readyKokoro();
    await upper.engine.synthesize({ text: 'IT IS COLDER THAN THE AIR', params });
    await lower.engine.synthesize({ text: 'it is colder than the air', params });
    expect(upper.generate.mock.calls[0][0]).toBe(lower.generate.mock.calls[0][0]);
  });

  it('still selects the requested voice', async () => {
    const { engine, generate } = readyKokoro();
    await engine.synthesize({ text: 'IT', params: { ...params, variant: 'bf_emma' } });
    expect(generate.mock.calls[0][1].voice).toBe('bf_emma');
  });
});

describe('SAM is deliberately left un-normalized', () => {
  it('is already case-insensitive, so it never had this bug', () => {
    const convert = (SamJs as unknown as { convert: (t: string) => string }).convert;
    // The reciter uppercases internally; all three converge on one phoneme string.
    expect(convert('IT')).toBe(convert('it'));
    expect(convert('It')).toBe(convert('it'));
    expect(convert('PLEASE IGNORE IT')).toBe(convert('please ignore it'));
  });

  it('receives pad text verbatim, caps included', async () => {
    const engine = new SamEngine(mockCtx());
    await engine.load();
    const result = await engine.synthesize({ text: 'PLEASE IGNORE IT', params });
    expect(result.buffer.length).toBeGreaterThan(0);
    // Phonemes come back from the un-lowercased text and match the reciter's own
    // output for it — nothing rewrote the input on the way in.
    const convert = (SamJs as unknown as { convert: (t: string) => string }).convert;
    expect(serializeSam(result.phonemes!)).toBe(convert('PLEASE IGNORE IT'));
  });

  it('keeps the phonetic round-trip intact', async () => {
    const convert = (SamJs as unknown as { convert: (t: string) => string }).convert;
    const phon = convert('PLEASE IGNORE IT');
    const tokens = tokenizeSam(phon);
    expect(tokens.length).toBeGreaterThan(0);
    // convert -> tokenize -> serialize is lossless, which the glitch pipeline
    // depends on; normalizing SAM's input would have put this at risk.
    expect(serializeSam(tokens)).toBe(phon);

    const engine = new SamEngine(mockCtx());
    await engine.load();
    const result = await engine.synthesizePhonemes(tokens, params);
    expect(result.buffer.length).toBeGreaterThan(0);
    expect(result.phonemes).toEqual(tokens);
  });
});
