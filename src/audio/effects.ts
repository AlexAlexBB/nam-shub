/**
 * Node factories for the effects rack.
 *
 * Every factory takes an `AudioContext` and returns an {@link EffectNode}: a
 * self-contained wet/dry block with `input`, `output`, `setParam` and `setWet`.
 *
 * Wet/dry topology (shared by all effects):
 *
 *        input ──┬──────────────► dryGain ──┐
 *                │                           ├──► output
 *                └──► [effect] ──► wetGain ──┘
 *
 * `setWet(w)` crossfades: wetGain = w, dryGain = 1 - w, ramped to avoid clicks.
 * The rack disables an effect by setting wet → 0 (the dry path still passes the
 * signal through unchanged), which is click-free and avoids graph re-wiring.
 *
 * Param keys and ranges match the defaults in state.ts.
 */

import type { EffectId } from '../state';

export interface EffectNode {
  input: AudioNode;
  output: AudioNode;
  setParam(key: string, value: number): void;
  setWet(w: number): void;
  dispose?(): void;
  /**
   * True when this node is a reduced-capability fallback (currently only
   * bitcrush, when its AudioWorklet cannot load). The effect still works, but
   * with reduced capability; see `EffectsRack.degradedEffects()`.
   */
  degraded?: boolean;
}

/** Short ramp constant for click-free gain/param changes. */
const RAMP = 0.02;

/**
 * Clamp an incoming param into [lo,hi]. This is the last line of defence in
 * front of the audio nodes: the codec clamps to the UI ranges, but a non-finite
 * value reaching a biquad silences the entire graph permanently, so a value
 * that is not a real number falls back to `lo` instead of being passed on.
 */
function clampParam(value: number, lo: number, hi: number): number {
  return Number.isFinite(value) ? Math.max(lo, Math.min(hi, value)) : lo;
}

function rampGain(ctx: AudioContext, param: AudioParam, value: number): void {
  param.setTargetAtTime(value, ctx.currentTime, RAMP);
}

/**
 * Build the shared wet/dry scaffold. The caller wires its effect between
 * `wetIn` and `wetGain`.
 */
function makeWetDry(ctx: AudioContext) {
  const input = ctx.createGain();
  const output = ctx.createGain();
  const dryGain = ctx.createGain();
  const wetGain = ctx.createGain();
  const wetIn = ctx.createGain();

  input.connect(dryGain);
  dryGain.connect(output);
  input.connect(wetIn);
  wetGain.connect(output);

  // Fully dry until setWet is called, which avoids a startup pop.
  dryGain.gain.value = 1;
  wetGain.gain.value = 0;

  const setWet = (w: number) => {
    // clampParam, not a bare min/max: Math.min(1, NaN) is NaN, which would
    // reach both gains.
    const clamped = clampParam(w, 0, 1);
    rampGain(ctx, wetGain.gain, clamped);
    rampGain(ctx, dryGain.gain, 1 - clamped);
  };

  return { input, output, dryGain, wetGain, wetIn, setWet };
}

/** Build a tanh-ish waveshaper curve; `amount` 0..1 increases saturation. */
function driveCurve(amount: number): Float32Array {
  const n = 1024;
  const curve = new Float32Array(n);
  // Drive factor k: gentle at amount 0, hard at 1.
  const k = 1 + amount * 60;
  for (let i = 0; i < n; i++) {
    const x = (i / (n - 1)) * 2 - 1; // -1..1
    curve[i] = Math.tanh(k * x) / Math.tanh(k);
  }
  return curve;
}

function createDrive(ctx: AudioContext): EffectNode {
  const { input, output, wetIn, wetGain, setWet } = makeWetDry(ctx);
  const shaper = ctx.createWaveShaper();
  shaper.curve = driveCurve(0.4);
  shaper.oversample = '4x';

  wetIn.connect(shaper);
  shaper.connect(wetGain);

  return {
    input,
    output,
    setParam(key, value) {
      if (key === 'amount') shaper.curve = driveCurve(clampParam(value, 0, 1));
    },
    setWet,
  };
}

/** WaveShaper fallback: pure bit-depth quantization (no sample-rate reduction). */
function quantizeCurve(bits: number): Float32Array {
  const n = 2048;
  const curve = new Float32Array(n);
  const levels = Math.pow(2, Math.max(1, Math.min(16, Math.round(bits))));
  const step = 2 / (levels - 1 || 1);
  for (let i = 0; i < n; i++) {
    const x = (i / (n - 1)) * 2 - 1;
    curve[i] = Math.round(x / step) * step;
  }
  return curve;
}

/** Module-level so the worklet warning fires once per process, not per rack. */
let warnedWorkletFallback = false;

/**
 * Bitcrush is async because it loads an AudioWorklet module. It tries
 * `audioWorklet.addModule(...)` and, on success, uses the `bitcrusher`
 * AudioWorkletNode with `bits`/`reduction` AudioParams. If the module fails to
 * load or `audioWorklet` is unavailable (older browsers, the jsdom test mock),
 * it falls back to a WaveShaper bit-depth quantizer so the effect still colors
 * the sound; only sample-rate reduction is lost. A failure never blocks the
 * rack: it resolves to a working fallback node.
 */

async function createBitcrush(ctx: AudioContext): Promise<EffectNode> {
  const { input, output, wetIn, wetGain, setWet } = makeWetDry(ctx);

  const moduleUrl = (import.meta.env.BASE_URL || '/') + 'worklets/bitcrusher.js';

  let worklet: AudioWorkletNode | null = null;
  // Needs worklet support and a real addModule.
  const hasWorklet =
    typeof ctx.audioWorklet !== 'undefined' &&
    typeof ctx.audioWorklet?.addModule === 'function' &&
    typeof AudioWorkletNode !== 'undefined';

  if (hasWorklet) {
    try {
      await ctx.audioWorklet.addModule(moduleUrl);
      worklet = new AudioWorkletNode(ctx, 'bitcrusher', {
        numberOfInputs: 1,
        numberOfOutputs: 1,
        channelCount: 2,
      });
    } catch (err) {
      // Warn once per process so the degradation is not silent; a per-rack
      // warning would spam on re-init.
      if (!warnedWorkletFallback) {
        warnedWorkletFallback = true;
        console.warn(
          '[nam-shub] bitcrusher worklet failed to load; falling back to a WaveShaper quantizer (sample-rate reduction is unavailable).',
          err,
        );
      }
      worklet = null;
    }
  }

  if (worklet) {
    const bitsParam = worklet.parameters.get('bits');
    const redParam = worklet.parameters.get('reduction');
    bitsParam?.setValueAtTime(6, ctx.currentTime);
    redParam?.setValueAtTime(4, ctx.currentTime);
    wetIn.connect(worklet);
    worklet.connect(wetGain);

    return {
      input,
      output,
      setParam(key, value) {
        if (key === 'bits')
          bitsParam?.setTargetAtTime(clampParam(value, 1, 16), ctx.currentTime, RAMP);
        else if (key === 'reduction')
          redParam?.setTargetAtTime(clampParam(value, 1, 16), ctx.currentTime, RAMP);
      },
      setWet,
      dispose() {
        try {
          worklet?.disconnect();
        } catch {
          /* already disconnected */
        }
      },
    };
  }

  // Fallback: WaveShaper bit-depth quantizer
  const shaper = ctx.createWaveShaper();
  shaper.curve = quantizeCurve(6);
  wetIn.connect(shaper);
  shaper.connect(wetGain);

  return {
    input,
    output,
    setParam(key, value) {
      // `reduction` (sample-rate reduction) cannot be done by a static curve;
      // ignore it in the fallback.
      if (key === 'bits') shaper.curve = quantizeCurve(clampParam(value, 1, 16));
    },
    setWet,
    degraded: true,
  };
}

function createRingMod(ctx: AudioContext): EffectNode {
  const { input, output, wetIn, wetGain, setWet } = makeWetDry(ctx);

  // Ring modulation multiplies the signal by a carrier oscillator. The
  // multiplier is a GainNode whose gain AudioParam is driven by the oscillator;
  // the signal flows through that gain's audio input.
  const osc = ctx.createOscillator();
  osc.type = 'sine';
  osc.frequency.value = 90;

  const ring = ctx.createGain();
  ring.gain.value = 0; // baseline; the oscillator swings it +/-

  wetIn.connect(ring);
  osc.connect(ring.gain);
  ring.connect(wetGain);
  osc.start();

  return {
    input,
    output,
    setParam(key, value) {
      if (key === 'frequency')
        osc.frequency.setTargetAtTime(clampParam(value, 0, 20000), ctx.currentTime, RAMP);
    },
    setWet,
    dispose() {
      try {
        osc.stop();
        osc.disconnect();
      } catch {
        /* already stopped */
      }
    },
  };
}

/** Base vowel formant centers (Hz): a neutral blend between "ee" and "ah". */
const FORMANT_BASE = [700, 1220, 2600];

function createFormant(ctx: AudioContext): EffectNode {
  const { input, output, wetIn, wetGain, setWet } = makeWetDry(ctx);

  // Parallel bank of bandpass filters summed into wetGain.
  const filters = FORMANT_BASE.map((f) => {
    const bp = ctx.createBiquadFilter();
    bp.type = 'bandpass';
    bp.frequency.value = f;
    bp.Q.value = 8;
    wetIn.connect(bp);
    bp.connect(wetGain);
    return bp;
  });

  // `shift` is in semitones (the slider runs -12..12), so +/-12 gives the 2x and
  // 0.5x extremes and every step moves the formant centers by one semitone.
  const shiftToMul = (shift: number) => Math.pow(2, clampParam(shift, -12, 12) / 12);

  return {
    input,
    output,
    setParam(key, value) {
      if (key === 'shift') {
        const mul = shiftToMul(value);
        filters.forEach((bp, i) =>
          bp.frequency.setTargetAtTime(FORMANT_BASE[i] * mul, ctx.currentTime, RAMP),
        );
      }
    },
    setWet,
  };
}

const FILTER_TYPES: BiquadFilterType[] = ['lowpass', 'highpass', 'bandpass'];

function createFilter(ctx: AudioContext): EffectNode {
  const { input, output, wetIn, wetGain, setWet } = makeWetDry(ctx);

  const biquad = ctx.createBiquadFilter();
  biquad.type = 'lowpass';
  biquad.frequency.value = 1800;
  biquad.Q.value = 6;

  wetIn.connect(biquad);
  biquad.connect(wetGain);

  return {
    input,
    output,
    setParam(key, value) {
      if (key === 'cutoff')
        biquad.frequency.setTargetAtTime(clampParam(value, 20, 20000), ctx.currentTime, RAMP);
      else if (key === 'resonance')
        biquad.Q.setTargetAtTime(clampParam(value, 0.0001, 100), ctx.currentTime, RAMP);
      else if (key === 'type') {
        const idx = Math.round(clampParam(value, 0, 2));
        biquad.type = FILTER_TYPES[idx];
      }
    },
    setWet,
  };
}

function createDelay(ctx: AudioContext): EffectNode {
  const { input, output, wetIn, wetGain, setWet } = makeWetDry(ctx);

  const delay = ctx.createDelay(1.0); // max 1s
  delay.delayTime.value = 0.28;
  const feedback = ctx.createGain();
  feedback.gain.value = 0.4;

  // wetIn -> delay -> wetGain, with a feedback loop delay -> feedback -> delay.
  wetIn.connect(delay);
  delay.connect(wetGain);
  delay.connect(feedback);
  feedback.connect(delay);

  return {
    input,
    output,
    setParam(key, value) {
      if (key === 'time')
        delay.delayTime.setTargetAtTime(clampParam(value, 0, 1), ctx.currentTime, RAMP);
      else if (key === 'feedback')
        feedback.gain.setTargetAtTime(clampParam(value, 0, 0.95), ctx.currentTime, RAMP);
    },
    setWet,
    dispose() {
      try {
        feedback.disconnect();
        delay.disconnect();
      } catch {
        /* already disconnected */
      }
    },
  };
}

/**
 * Generate an exponentially-decaying noise impulse response.
 * `size` 0..1 scales length within `decay` seconds; `decay` sets the tail time.
 */
function buildImpulse(ctx: AudioContext, size: number, decay: number): AudioBuffer {
  const sr = ctx.sampleRate || 44100;
  const seconds = Math.max(0.05, decay) * (0.2 + Math.max(0, Math.min(1, size)) * 0.8);
  const length = Math.max(1, Math.floor(sr * seconds));
  const ir = ctx.createBuffer(2, length, sr);
  for (let ch = 0; ch < 2; ch++) {
    const data = ir.getChannelData(ch);
    for (let i = 0; i < length; i++) {
      const t = i / length;
      data[i] = (Math.random() * 2 - 1) * Math.pow(1 - t, Math.max(0.1, decay));
    }
  }
  return ir;
}

function createReverb(ctx: AudioContext): EffectNode {
  const { input, output, wetIn, wetGain, setWet } = makeWetDry(ctx);

  const convolver = ctx.createConvolver();
  let size = 0.6;
  let decay = 2.2;
  convolver.buffer = buildImpulse(ctx, size, decay);

  wetIn.connect(convolver);
  convolver.connect(wetGain);

  // Debounce IR regeneration so dragging a slider doesn't rebuild every frame.
  let pending: ReturnType<typeof setTimeout> | null = null;
  const regen = () => {
    if (pending !== null) clearTimeout(pending);
    pending = setTimeout(() => {
      convolver.buffer = buildImpulse(ctx, size, decay);
      pending = null;
    }, 60);
  };

  return {
    input,
    output,
    setParam(key, value) {
      if (key === 'size') {
        size = clampParam(value, 0, 1);
        regen();
      } else if (key === 'decay') {
        // Upper bound matters: buildImpulse allocates sampleRate * decay frames
        // across two channels and fills them in a JS loop on the main thread.
        decay = clampParam(value, 0.05, 30);
        regen();
      }
    },
    setWet,
    dispose() {
      if (pending !== null) clearTimeout(pending);
      try {
        convolver.disconnect();
      } catch {
        /* already disconnected */
      }
    },
  };
}

/**
 * Dispatcher: returns an EffectNode (or a Promise of one for async effects).
 * Only bitcrush is async (worklet load); the rest are synchronous.
 */
export function createEffect(ctx: AudioContext, id: EffectId): EffectNode | Promise<EffectNode> {
  switch (id) {
    case 'drive':
      return createDrive(ctx);
    case 'bitcrush':
      return createBitcrush(ctx);
    case 'ringmod':
      return createRingMod(ctx);
    case 'formant':
      return createFormant(ctx);
    case 'filter':
      return createFilter(ctx);
    case 'delay':
      return createDelay(ctx);
    case 'reverb':
      return createReverb(ctx);
  }
}
