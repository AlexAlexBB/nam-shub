// Bitcrusher AudioWorkletProcessor. Plain browser JS, served as-is from /public.
//   - `bits`      : amplitude is quantized to 2^bits levels (1..16).
//   - `reduction` : sample-rate reduction, sample-and-hold every `reduction` samples (1..16).
//
// Both params are k-rate (one value per render quantum) to keep the DSP cheap.
// The per-channel hold state persists across quanta and grows to any channel count.

registerProcessor(
  'bitcrusher',
  class BitcrusherProcessor extends AudioWorkletProcessor {
    static get parameterDescriptors() {
      return [
        { name: 'bits', defaultValue: 6, minValue: 1, maxValue: 16, automationRate: 'k-rate' },
        { name: 'reduction', defaultValue: 4, minValue: 1, maxValue: 16, automationRate: 'k-rate' },
      ];
    }

    constructor() {
      super();
      this._hold = []; // last emitted sample value per channel
      this._phase = 0; // shared counter; resets when it reaches `reduction`
    }

    process(inputs, outputs, parameters) {
      const input = inputs[0];
      const output = outputs[0];
      // No connected input (or disconnected): keep the node alive, emit silence.
      if (!input || input.length === 0) return true;

      const bits = parameters.bits;
      const reduction = parameters.reduction;
      // k-rate: index 0 holds the value for the whole quantum.
      const bitVal = Math.max(1, Math.min(16, Math.round(bits[0])));
      const redVal = Math.max(1, Math.min(16, Math.round(reduction[0])));

      // Quantization step: spread [-1,1] across 2^bits levels.
      const levels = Math.pow(2, bitVal);
      const step = 2 / (levels - 1 || 1);

      const channelCount = output.length;
      const frames = output[0] ? output[0].length : 0;

      for (let frame = 0; frame < frames; frame++) {
        const refresh = this._phase === 0;
        for (let ch = 0; ch < channelCount; ch++) {
          const outCh = output[ch];
          const inCh = input[ch] || input[0]; // duplicate mono into extra outs
          if (refresh) {
            const sample = inCh ? inCh[frame] : 0;
            this._hold[ch] = Math.round(sample / step) * step;
          }
          outCh[frame] = this._hold[ch] !== undefined ? this._hold[ch] : 0;
        }
        this._phase++;
        if (this._phase >= redVal) this._phase = 0;
      }

      return true;
    }
  },
);
