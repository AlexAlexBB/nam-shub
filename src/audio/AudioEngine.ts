/**
 * Owns the AudioContext and the master signal path:
 *
 *   [playback sources] -> input -> (effects rack insert) -> master -> analyser -> destination
 *
 * Create it inside a user gesture (autoplay policy, iOS Safari). Until the
 * effects rack is attached with `setInsert()`, input connects to master directly.
 */

export class AudioEngine {
  ctx: AudioContext;
  /** Sources connect here. */
  input: GainNode;
  /** Final stage before analyser/destination. */
  master: GainNode;
  analyser: AnalyserNode;

  constructor() {
    const Ctor: typeof AudioContext =
      window.AudioContext ||
      (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    this.ctx = new Ctor();

    this.input = this.ctx.createGain();
    this.master = this.ctx.createGain();
    this.master.gain.value = 0.85;
    this.analyser = this.ctx.createAnalyser();
    this.analyser.fftSize = 2048;
    this.analyser.smoothingTimeConstant = 0.78;

    // No rack yet: input goes straight to master.
    this.input.connect(this.master);

    this.master.connect(this.analyser);
    this.analyser.connect(this.ctx.destination);
  }

  /** Resume the context and unlock iOS audio; call from a user gesture. */
  async unlock(): Promise<void> {
    if (this.ctx.state === 'suspended') await this.ctx.resume();
    // iOS needs a silent buffer played to fully unlock the audio hardware.
    const buf = this.ctx.createBuffer(1, 1, 22050);
    const src = this.ctx.createBufferSource();
    src.buffer = buf;
    src.connect(this.ctx.destination);
    src.start(0);
  }

  /**
   * Insert an effects rack between `input` and `master`.
   * `rackIn`/`rackOut` are the rack's entry/exit nodes.
   */
  setInsert(rackIn: AudioNode | null, rackOut: AudioNode | null): void {
    try {
      this.input.disconnect();
    } catch {
      /* not connected */
    }
    if (rackIn && rackOut) {
      this.input.connect(rackIn);
      rackOut.connect(this.master);
    } else {
      this.input.connect(this.master);
    }
  }

  /** Set master output gain (click-free). */
  setMasterGain(value: number): void {
    this.master.gain.setTargetAtTime(value, this.ctx.currentTime, 0.02);
  }

  /** Time-domain waveform snapshot. */
  getWaveform(out: Float32Array): void {
    this.analyser.getFloatTimeDomainData(out);
  }

  /** Frequency magnitude snapshot (0..255). */
  getSpectrum(out: Uint8Array): void {
    this.analyser.getByteFrequencyData(out);
  }
}
