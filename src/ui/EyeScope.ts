/**
 * The analysis scope: a breathing iris "eye" at the center that dilates with
 * audio RMS, an oscilloscope ring tracing the live waveform, and an optional
 * scrolling spectrogram backdrop. As the destabilization input rises the eye
 * jitters, splits chromatically and tears.
 *
 * Palette: amber/red phosphor on near-black. All state comes in through
 * `EyeScopeOptions` callbacks (destabilization intensity, reduced motion,
 * reduced flashing) so the class stays store-free; `scope.ts` binds those to
 * board activity. The spectrogram is skipped and detail lowered on small
 * canvases.
 */

export interface AudioTap {
  getWaveform(out: Float32Array): void;
  getSpectrum(out: Uint8Array): void;
  analyser: AnalyserNode;
}

export interface EyeScopeOptions {
  /** Destabilization 0..1 — jitter, iris tearing, chromatic split. */
  getIntensity(): number;
  /** Calmer breathing, no jitter/sweep/tearing. */
  getReduceMotion(): boolean;
  /** Damped flashes, glow and tear amplitude. */
  getReduceFlashing(): boolean;
  /** Draw the scrolling spectrogram band. Default false (needs room). */
  spectrogram?: boolean;
}

const TWO_PI = Math.PI * 2;

export class EyeScope {
  private canvas: HTMLCanvasElement;
  private ctx: CanvasRenderingContext2D;
  private audio: AudioTap;
  private opts: EyeScopeOptions;
  private spectrogram: boolean;

  private raf = 0;
  private running = false;

  private dpr = 1;
  private w = 0;
  private h = 0;
  /** The canvas has no layout box at all (see `resize` and `frame`). */
  private hidden = false;

  private wave: Float32Array;
  private spec: Uint8Array;

  // Smoothed iris radius and breathing phase.
  private iris = 0.18;
  private breathe = 0;
  // Offscreen spectrogram strip we scroll horizontally.
  private specCanvas: HTMLCanvasElement;
  private specCtx: CanvasRenderingContext2D;

  private ro: ResizeObserver | null = null;

  constructor(canvas: HTMLCanvasElement, audio: AudioTap, opts: EyeScopeOptions) {
    this.canvas = canvas;
    this.audio = audio;
    this.opts = opts;
    this.spectrogram = opts.spectrogram ?? false;

    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('EyeScope: 2D context unavailable');
    this.ctx = ctx;

    this.wave = new Float32Array(audio.analyser.fftSize);
    this.spec = new Uint8Array(audio.analyser.frequencyBinCount);

    this.specCanvas = document.createElement('canvas');
    const sctx = this.specCanvas.getContext('2d');
    if (!sctx) throw new Error('EyeScope: offscreen 2D context unavailable');
    this.specCtx = sctx;

    this.resize();
    if (typeof ResizeObserver !== 'undefined') {
      this.ro = new ResizeObserver(() => this.resize());
      this.ro.observe(canvas);
    } else if (typeof window !== 'undefined') {
      window.addEventListener('resize', this.resize);
    }
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    const loop = (): void => {
      if (!this.running) return;
      this.frame();
      this.raf = requestAnimationFrame(loop);
    };
    this.raf = requestAnimationFrame(loop);
  }

  stop(): void {
    this.running = false;
    if (this.raf) cancelAnimationFrame(this.raf);
    this.raf = 0;
  }

  destroy(): void {
    this.stop();
    this.ro?.disconnect();
    if (typeof window !== 'undefined') window.removeEventListener('resize', this.resize);
  }

  private resize = (): void => {
    const rect = this.canvas.getBoundingClientRect();
    // A `display: none` canvas reports a zero box and no client size; a laid-out
    // one that simply has not been measured yet (jsdom) reports zero for the
    // rect only. The `||` fallbacks below cannot tell those apart, so it is
    // decided here, before them.
    this.hidden =
      rect.width === 0 &&
      rect.height === 0 &&
      this.canvas.clientWidth === 0 &&
      this.canvas.offsetParent === null;
    this.dpr = Math.min(typeof devicePixelRatio === 'number' ? devicePixelRatio : 1, 2);
    const cw = Math.max(1, Math.floor(rect.width || this.canvas.clientWidth || 300));
    const ch = Math.max(1, Math.floor(rect.height || this.canvas.clientHeight || 300));
    this.w = cw;
    this.h = ch;
    this.canvas.width = Math.floor(cw * this.dpr);
    this.canvas.height = Math.floor(ch * this.dpr);
    this.ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);

    // Spectrogram strip: a band along the bottom.
    const sh = Math.max(24, Math.floor(ch * 0.22));
    this.specCanvas.width = Math.max(1, cw);
    this.specCanvas.height = sh;
    this.specCtx.clearRect(0, 0, this.specCanvas.width, this.specCanvas.height);
  };

  private get smallScreen(): boolean {
    return this.w < 360 || this.h < 280;
  }

  private frame(): void {
    // The phone layout drops the scope entirely (`display: none`), which leaves
    // the canvas with no box but does not stop the rAF. Painting an eye nobody
    // can see is the most expensive thing this app does on a battery.
    if (this.hidden) return;

    const { ctx, w, h } = this;
    const intensity = clamp01(this.opts.getIntensity());
    const reduceMotion = this.opts.getReduceMotion();
    const reduceFlash = this.opts.getReduceFlashing();

    this.audio.getWaveform(this.wave);

    // RMS amplitude drives iris dilation.
    let sum = 0;
    for (let i = 0; i < this.wave.length; i++) sum += this.wave[i] * this.wave[i];
    const rms = Math.sqrt(sum / this.wave.length);
    const level = clamp01(rms * 3.2);

    ctx.fillStyle = '#070509';
    ctx.fillRect(0, 0, w, h);

    // Spectrogram backdrop (skipped on small screens / when toggled off).
    const showSpec = this.spectrogram && !this.smallScreen;
    if (showSpec) this.drawSpectrogram();

    const cx = w / 2;
    const cy = showSpec ? h * 0.44 : h / 2;
    const baseR = Math.min(w, h) * (showSpec ? 0.26 : 0.3);

    // Breathing: slow sinusoid, calmer when reduceMotion.
    this.breathe += reduceMotion ? 0.012 : 0.03;
    const breath = (Math.sin(this.breathe) + 1) / 2; // 0..1

    // Target iris radius from breathing + audio level.
    const targetIris = 0.16 + breath * 0.06 + level * 0.4;
    this.iris += (targetIris - this.iris) * (reduceMotion ? 0.08 : 0.22);

    // Destabilization offset grows with intensity (jitter the whole eye).
    const flashScale = reduceFlash ? 0.4 : 1;
    const jitter = reduceMotion ? 0 : intensity * 6 * flashScale;
    const jx = jitter ? (Math.random() - 0.5) * jitter : 0;
    const jy = jitter ? (Math.random() - 0.5) * jitter : 0;

    ctx.save();
    ctx.translate(cx + jx, cy + jy);

    this.drawIris(baseR, level, intensity, reduceMotion, reduceFlash);
    this.drawScopeRing(baseR, intensity, reduceMotion);
    this.drawWaveformRing(baseR, intensity, reduceMotion, reduceFlash);

    ctx.restore();

    // Chromatic split overlay when very destabilized.
    if (!reduceMotion && intensity > 0.45) {
      this.drawChromaticTear(cx + jx, cy + jy, baseR, intensity, flashScale);
    }

    // Reticle crosshair + frame ticks.
    this.drawReticle();
  }

  private drawIris(
    baseR: number,
    level: number,
    intensity: number,
    reduceMotion: boolean,
    reduceFlash: boolean,
  ): void {
    const { ctx } = this;
    const outerR = baseR;
    const pupilR = baseR * this.iris;

    // Sclera glow.
    const glow = ctx.createRadialGradient(0, 0, pupilR * 0.5, 0, 0, outerR * 1.15);
    glow.addColorStop(0, 'rgba(255,176,0,0.10)');
    glow.addColorStop(0.6, 'rgba(255,120,0,0.06)');
    glow.addColorStop(1, 'rgba(0,0,0,0)');
    ctx.fillStyle = glow;
    ctx.beginPath();
    ctx.arc(0, 0, outerR * 1.15, 0, TWO_PI);
    ctx.fill();

    // Iris ring fibres: radial strokes, torn apart by intensity.
    const fibres = this.smallScreen ? 48 : 96;
    const tear = reduceMotion ? 0 : intensity;
    ctx.lineWidth = 1;
    for (let i = 0; i < fibres; i++) {
      const a = (i / fibres) * TWO_PI;
      const wobble = tear ? (Math.random() - 0.5) * tear * 0.4 : 0;
      const r0 = pupilR * (1 + wobble);
      const r1 = outerR * (0.92 - Math.random() * 0.12 * (1 + tear));
      const hue = 38 - intensity * 38; // amber -> red as it destabilizes
      ctx.strokeStyle = `hsla(${hue}, 100%, ${48 + level * 20}%, ${0.5 - tear * 0.2})`;
      ctx.beginPath();
      ctx.moveTo(Math.cos(a) * r0, Math.sin(a) * r0);
      ctx.lineTo(Math.cos(a + wobble) * r1, Math.sin(a + wobble) * r1);
      ctx.stroke();
    }

    // Iris limbus (outer rim).
    ctx.lineWidth = 2;
    ctx.strokeStyle = `hsla(${36 - intensity * 30}, 100%, 55%, 0.85)`;
    ctx.beginPath();
    ctx.arc(0, 0, outerR * 0.92, 0, TWO_PI);
    ctx.stroke();

    // Pupil: dark void with a hot rim that brightens with level.
    const pupilGrad = ctx.createRadialGradient(0, 0, 0, 0, 0, pupilR);
    pupilGrad.addColorStop(0, '#000');
    pupilGrad.addColorStop(0.82, '#0a0500');
    const rimAlpha = reduceFlash ? 0.5 + level * 0.3 : 0.6 + level * 0.4;
    pupilGrad.addColorStop(1, `rgba(255,${90 - intensity * 90},0,${rimAlpha})`);
    ctx.fillStyle = pupilGrad;
    ctx.beginPath();
    ctx.arc(0, 0, pupilR, 0, TWO_PI);
    ctx.fill();

    // Specular catch-light.
    if (!reduceMotion || level > 0.05) {
      ctx.fillStyle = `rgba(255,220,150,${0.25 + level * 0.4})`;
      ctx.beginPath();
      ctx.arc(-pupilR * 0.3, -pupilR * 0.3, pupilR * 0.18, 0, TWO_PI);
      ctx.fill();
    }
  }

  private drawScopeRing(baseR: number, intensity: number, reduceMotion: boolean): void {
    const { ctx } = this;
    // Tick marks around the eye like an instrument bezel.
    const ticks = 60;
    ctx.strokeStyle = `hsla(${38 - intensity * 20}, 90%, 50%, 0.35)`;
    ctx.lineWidth = 1;
    for (let i = 0; i < ticks; i++) {
      const a = (i / ticks) * TWO_PI;
      const major = i % 5 === 0;
      const r0 = baseR * 1.02;
      const r1 = baseR * (major ? 1.12 : 1.07);
      ctx.beginPath();
      ctx.moveTo(Math.cos(a) * r0, Math.sin(a) * r0);
      ctx.lineTo(Math.cos(a) * r1, Math.sin(a) * r1);
      ctx.stroke();
    }
    // Slow sweep hand (suppressed under reduceMotion).
    if (!reduceMotion) {
      const sweep = (performance.now() / 4000) % 1;
      const a = sweep * TWO_PI;
      ctx.strokeStyle = 'rgba(255,176,0,0.25)';
      ctx.beginPath();
      ctx.moveTo(0, 0);
      ctx.lineTo(Math.cos(a) * baseR * 1.12, Math.sin(a) * baseR * 1.12);
      ctx.stroke();
    }
  }

  /** The live waveform wrapped into a ring just outside the iris. */
  private drawWaveformRing(
    baseR: number,
    intensity: number,
    _reduceMotion: boolean,
    reduceFlash: boolean,
  ): void {
    const { ctx, wave } = this;
    const ringR = baseR * 1.0;
    const amp = baseR * 0.5 * (reduceFlash ? 0.7 : 1);
    const n = wave.length;
    const stride = this.smallScreen ? 4 : 2;

    ctx.lineWidth = 1.6;
    ctx.strokeStyle = `hsla(${40 - intensity * 30}, 100%, 60%, 0.9)`;
    ctx.shadowColor = 'rgba(255,150,0,0.8)';
    ctx.shadowBlur = reduceFlash ? 4 : 8;
    ctx.beginPath();
    for (let i = 0; i < n; i += stride) {
      const t = i / n;
      const a = t * TWO_PI;
      const r = ringR + wave[i] * amp;
      const x = Math.cos(a) * r;
      const y = Math.sin(a) * r;
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
    ctx.closePath();
    ctx.stroke();
    ctx.shadowBlur = 0;
  }

  private drawSpectrogram(): void {
    this.audio.getSpectrum(this.spec);
    const sc = this.specCanvas;
    const sctx = this.specCtx;
    const reduceFlash = this.opts.getReduceFlashing();

    // Shift the strip left by one column, draw the newest column at the right.
    sctx.drawImage(sc, -1, 0);
    const x = sc.width - 1;
    const bins = this.spec.length;
    const colH = sc.height;
    for (let y = 0; y < colH; y++) {
      // Map y (bottom = low freq) to a spectrum bin (log-ish).
      const f = 1 - y / colH;
      const bin = Math.min(bins - 1, Math.floor(f * f * bins));
      const mag = this.spec[bin] / 255;
      const damp = reduceFlash ? 0.7 : 1;
      const lum = Math.min(60, mag * 60 * damp);
      const hue = 40 - mag * 40; // amber -> red with energy
      sctx.fillStyle = `hsl(${hue}, 100%, ${lum}%)`;
      sctx.fillRect(x, y, 1, 1);
    }

    // Composite onto the main canvas at the bottom.
    const destY = this.h - sc.height;
    this.ctx.globalAlpha = 0.85;
    this.ctx.drawImage(sc, 0, destY, this.w, sc.height);
    this.ctx.globalAlpha = 1;

    this.ctx.fillStyle = 'rgba(255,176,0,0.5)';
    this.ctx.font = '9px monospace';
    this.ctx.fillText('SPECTRAL ANALYSIS', 6, destY + 11);
  }

  private drawChromaticTear(
    cx: number,
    cy: number,
    baseR: number,
    intensity: number,
    flashScale: number,
  ): void {
    const { ctx } = this;
    const off = intensity * 5 * flashScale;
    ctx.globalCompositeOperation = 'screen';
    ctx.lineWidth = 1.5;
    ctx.strokeStyle = `rgba(255,40,30,${0.25 * flashScale})`;
    ctx.beginPath();
    ctx.arc(cx - off, cy, baseR * 0.92, 0, TWO_PI);
    ctx.stroke();
    ctx.strokeStyle = `rgba(255,200,0,${0.2 * flashScale})`;
    ctx.beginPath();
    ctx.arc(cx + off, cy + off * 0.4, baseR * 0.92, 0, TWO_PI);
    ctx.stroke();
    ctx.globalCompositeOperation = 'source-over';

    const lines = Math.floor(intensity * 4);
    for (let i = 0; i < lines; i++) {
      const ty = cy + (Math.random() - 0.5) * baseR * 2;
      ctx.fillStyle = `rgba(255,150,0,${0.06 * flashScale})`;
      ctx.fillRect(0, ty, this.w, 1 + Math.random() * 2);
    }
  }

  private drawReticle(): void {
    const { ctx, w, h } = this;
    ctx.strokeStyle = 'rgba(255,176,0,0.12)';
    ctx.lineWidth = 1;
    const m = 10;
    const len = 16;
    const corners: [number, number, number, number][] = [
      [m, m, 1, 1],
      [w - m, m, -1, 1],
      [m, h - m, 1, -1],
      [w - m, h - m, -1, -1],
    ];
    for (const [x, y, sx, sy] of corners) {
      ctx.beginPath();
      ctx.moveTo(x, y + sy * len);
      ctx.lineTo(x, y);
      ctx.lineTo(x + sx * len, y);
      ctx.stroke();
    }
  }
}

function clamp01(v: number): number {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}
