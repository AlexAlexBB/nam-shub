// @vitest-environment node
import { describe, it, expect } from 'vitest';
import { VOICE_PRESETS, presetById } from '../src/ui/voicePresets';
import { DEFAULT_PARAMS, defaultGlitch, defaultGranular } from '../src/state';

describe('voice presets', () => {
  it('has at least 15 presets with unique ids and valid engines', () => {
    expect(VOICE_PRESETS.length).toBeGreaterThanOrEqual(15);
    const ids = VOICE_PRESETS.map((p) => p.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const p of VOICE_PRESETS) expect(['sam', 'mespeak', 'kokoro']).toContain(p.engineId);
  });
  it('includes the clean default and a kokoro voice', () => {
    expect(presetById('clean-standard')).toBeDefined();
    expect(VOICE_PRESETS.some((p) => p.engineId === 'kokoro')).toBe(true);
  });

  it('names every expected preset', () => {
    const required = [
      'clean-standard',
      'clean-operator-f',
      'clean-technician-m',
      'clean-pa-announcer',
      'clean-neural-voice',
      'epoch-0-chaos',
      'epoch-1-babble',
      'epoch-2-proto-words',
      'epoch-3-nearly-human',
      'dial-tone-oracle',
      'deep-state',
      'helium-witness',
      'degraded-cassette',
      'the-swarm',
      'broken-record',
      'meltdown',
      'replicant',
      'perfect-paul',
    ];
    for (const id of required) expect(presetById(id), id).toBeDefined();
  });

  it('gives every preset a kebab-case id and a non-empty label', () => {
    for (const p of VOICE_PRESETS) {
      expect(p.id, p.id).toMatch(/^[a-z0-9]+(-[a-z0-9]+)*$/);
      expect(p.label.trim().length, p.id).toBeGreaterThan(0);
    }
  });

  it('returns undefined for an unknown id', () => {
    expect(presetById('no-such-preset')).toBeUndefined();
    expect(presetById('')).toBeUndefined();
  });

  it('carries the clean default voice verbatim', () => {
    const clean = presetById('clean-standard')!;
    expect(clean.engineId).toBe('mespeak');
    // DEFAULT_PARAMS carries no variant; the preset names its Klatt voice explicitly.
    expect(clean.params).toEqual({ ...DEFAULT_PARAMS, variant: 'klatt' });
    // Nothing to override: the clean unit is the default voice character.
    expect(clean.glitch).toBeUndefined();
    expect(clean.granular).toBeUndefined();
  });

  it('omits glitch and granular whenever they equal the defaults', () => {
    for (const p of VOICE_PRESETS) {
      if (p.glitch) expect(p.glitch, p.id).not.toEqual(defaultGlitch());
      if (p.granular) expect(p.granular, p.id).not.toEqual(defaultGranular());
    }
  });

  it('never leaves the glitch macro shut over live components', () => {
    // GlitchEngine gates every stage on intensity (hasSymbolicActivity, the k
    // multiplier, the buffer stage), so a preset with components dialed in but
    // intensity 0 renders perfectly clean — the settings are dead weight.
    for (const p of VOICE_PRESETS) {
      if (!p.glitch) continue;
      const { intensity, reseed: _reseed, ...components } = p.glitch;
      if (Object.values(components).some((v) => v !== 0)) {
        expect(intensity, p.id).toBeGreaterThan(0);
      }
    }
  });

  it('gives every preset complete, finite voice params', () => {
    for (const p of VOICE_PRESETS) {
      for (const k of ['pitch', 'speed', 'mouth', 'throat'] as const) {
        expect(Number.isFinite(p.params[k]), `${p.id}.${k}`).toBe(true);
      }
      // mespeak/kokoro voices are selected by variant; SAM has none.
      if (p.engineId === 'mespeak' || p.engineId === 'kokoro') {
        expect(typeof p.params.variant, p.id).toBe('string');
      }
    }
  });

  it('fills every field of an overridden glitch or granular block', () => {
    const glitchKeys = Object.keys(defaultGlitch()).sort();
    const granularKeys = Object.keys(defaultGranular()).sort();
    for (const p of VOICE_PRESETS) {
      if (p.glitch) expect(Object.keys(p.glitch).sort(), p.id).toEqual(glitchKeys);
      if (p.granular) expect(Object.keys(p.granular).sort(), p.id).toEqual(granularKeys);
    }
  });

  it('keeps the swarm grain cloud at its tuned values', () => {
    const swarm = presetById('the-swarm')!;
    expect(swarm.engineId).toBe('sam');
    expect(swarm.params).toEqual({ pitch: 64, speed: 189, mouth: 110, throat: 140 });
    expect(swarm.glitch).toEqual({
      intensity: 0.2,
      stutter: 0,
      drop: 0,
      shuffle: 0,
      substitute: 0,
      bitcrushGlitch: 0,
      granular: 0.6,
      reseed: true,
    });
    expect(swarm.granular).toEqual({
      enabled: true,
      grainSize: 60,
      density: 85,
      spray: 0.5,
      pitchJitter: 5,
      reverseProb: 0.4,
      freeze: false,
    });
  });

  it('keeps the broken record rolling its seed across utterances', () => {
    // reseed:false is the whole point of the preset — the skip must not re-randomize.
    expect(presetById('broken-record')!.glitch!.reseed).toBe(false);
  });

  it('spans the four training epochs in falling intensity', () => {
    const epochs = [
      'epoch-0-chaos',
      'epoch-1-babble',
      'epoch-2-proto-words',
      'epoch-3-nearly-human',
    ].map((id) => presetById(id)!.glitch!.intensity);
    for (let i = 1; i < epochs.length; i++)
      expect(epochs[i], `epoch ${i}`).toBeLessThan(epochs[i - 1]);
  });
});
