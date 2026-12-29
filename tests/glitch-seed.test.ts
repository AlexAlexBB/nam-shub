// @vitest-environment node
/**
 * `GlitchEngine.render(..., seed?)` accepts an explicit seed that replaces the
 * reseed-from-text / rolling-seed selection, so a pattern step can be
 * re-rendered bit-identically.
 *
 * jsdom has no Web Audio, so the suite installs a Float32Array-backed
 * AudioBuffer factory for the glitch path (SAM is pure JS, so the glitch test is
 * genuinely end-to-end).
 */

import { describe, it, expect } from 'vitest';
import { GlitchEngine, seedFromString } from '../src/glitch/GlitchEngine';
import { SamEngine } from '../src/tts/SamEngine';
import { DEFAULT_PARAMS, defaultGlitch, defaultGranular, type GlitchState } from '../src/state';

/** Float32Array-backed AudioBuffer — enough for SAM + the offline glitch stages. */
class FakeAudioBuffer {
  private channels: Float32Array[];
  constructor(
    readonly numberOfChannels: number,
    readonly length: number,
    readonly sampleRate: number,
  ) {
    this.channels = Array.from({ length: numberOfChannels }, () => new Float32Array(length));
  }
  get duration(): number {
    return this.length / this.sampleRate;
  }
  getChannelData(ch: number): Float32Array {
    return this.channels[ch];
  }
  copyToChannel(source: Float32Array, ch: number): void {
    this.channels[ch].set(source.subarray(0, this.length));
  }
}

function fakeCtx(): AudioContext {
  return {
    sampleRate: 22050,
    createBuffer: (ch: number, len: number, sr: number) =>
      new FakeAudioBuffer(ch, len, sr) as unknown as AudioBuffer,
  } as unknown as AudioContext;
}

/**
 * Compact exact-content fingerprint. Renders run to tens of thousands of
 * samples; comparing the raw arrays would make vitest build enormous diffs, so
 * hash every sample (FNV-1a over the raw float bits) and compare that instead.
 */
function samples(buf: AudioBuffer): string {
  let h = 2166136261 >>> 0;
  const bits = new Uint8Array(4);
  const view = new DataView(bits.buffer);
  for (let ch = 0; ch < buf.numberOfChannels; ch++) {
    const data = buf.getChannelData(ch);
    for (let i = 0; i < data.length; i++) {
      view.setFloat32(0, data[i]);
      for (let b = 0; b < 4; b++) {
        h ^= bits[b];
        h = Math.imul(h, 16777619);
      }
    }
  }
  return `${buf.numberOfChannels}x${buf.length}@${buf.sampleRate}:${(h >>> 0).toString(16)}`;
}

/** A glitch config that actually randomizes (symbolic + buffer stages both on). */
function noisyGlitch(over: Partial<GlitchState> = {}): GlitchState {
  return {
    ...defaultGlitch(),
    intensity: 0.8,
    stutter: 0.6,
    drop: 0.3,
    shuffle: 0.4,
    substitute: 0.5,
    ...over,
  };
}

describe('GlitchEngine explicit seed', () => {
  const TEXT = 'unit seven is failing';

  function render(seed: number | undefined, glitch: GlitchState, glitchEngine?: GlitchEngine) {
    const ctx = fakeCtx();
    const tts = new SamEngine(ctx);
    const ge = glitchEngine ?? new GlitchEngine(ctx);
    return ge.render(tts, TEXT, DEFAULT_PARAMS, glitch, defaultGranular(), seed);
  }

  it('renders identically for the same explicit seed', async () => {
    const a = await render(4242, noisyGlitch());
    const b = await render(4242, noisyGlitch());
    expect(samples(a.buffer)).toEqual(samples(b.buffer));
  });

  it('renders differently for a different explicit seed', async () => {
    const a = await render(4242, noisyGlitch());
    const c = await render(999, noisyGlitch());
    expect(samples(a.buffer)).not.toEqual(samples(c.buffer));
  });

  it('the explicit seed replaces the reseed-from-text seed', async () => {
    const glitch = noisyGlitch({ reseed: true });
    const derived = await render(seedFromString(TEXT), glitch);
    const explicit = await render(4242, glitch);
    const implicit = await render(undefined, glitch);

    // No seed + reseed=true => seedFromString(text): matches the derived render.
    expect(samples(implicit.buffer)).toEqual(samples(derived.buffer));
    // An explicit seed overrides it.
    expect(samples(explicit.buffer)).not.toEqual(samples(implicit.buffer));
  });

  it('the explicit seed bypasses the rolling seed (reseed=false)', async () => {
    const glitch = noisyGlitch({ reseed: false });
    const shared = new GlitchEngine(fakeCtx());
    // Same instance twice: without the seed param the rolling counter would
    // advance and the second render would differ.
    const a = await render(777, glitch, shared);
    const b = await render(777, glitch, shared);
    expect(samples(a.buffer)).toEqual(samples(b.buffer));
  });

  it('still rolls the seed per utterance when none is given (reseed=false)', async () => {
    const glitch = noisyGlitch({ reseed: false });
    const shared = new GlitchEngine(fakeCtx());
    const a = await render(undefined, glitch, shared);
    const b = await render(undefined, glitch, shared);
    expect(samples(a.buffer)).not.toEqual(samples(b.buffer));
  });
});

describe('seedFromString re-export', () => {
  it('is importable from GlitchEngine and matches util/rng', async () => {
    const { seedFromString: fromRng } = await import('../src/util/rng');
    expect(seedFromString).toBe(fromRng);
    expect(seedFromString('robot')).toBe(fromRng('robot'));
  });
});
