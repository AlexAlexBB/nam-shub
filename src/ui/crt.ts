/**
 * The CRT overlay: scanlines, vignette, bloom and the occasional roll/glitch.
 * The heavy lifting is CSS (base.css: .crt, .crt__*); this class toggles
 * classes and custom properties and runs an ambient flicker loop. It honors
 * session.reduceMotion (no jitter/roll/flicker) and session.reduceFlashing
 * (damped strobe amplitude).
 */

import type { Store } from '../state';

export class CRT {
  private el: HTMLElement;
  private unsub: (() => void) | null = null;

  private raf = 0;
  private running = false;
  private pulseTimer = 0;

  private reduceMotion = false;
  private reduceFlashing = false;
  /** True while the flicker is parked, so it is written once and not per tick. */
  private parked = false;

  /**
   * The OS preference, read live. `matches` tracks the setting changing
   * mid-session, so there is no listener to tear down. Guarded for hosts
   * without `matchMedia` (jsdom, older embeds).
   */
  private readonly motionQuery: MediaQueryList | null =
    typeof matchMedia === 'function' ? matchMedia('(prefers-reduced-motion: reduce)') : null;

  constructor(el: HTMLElement, store: Store) {
    this.el = el;

    this.el.classList.add('crt--active');
    this.buildLayers();
    this.applyVisuals(store.state.session);

    this.unsub = store.subscribe((s) => this.applyVisuals(s.session));
  }

  /**
   * Motion is off, by the in-app switch or by the OS. The stylesheet already
   * honours `prefers-reduced-motion`; this covers the scripted half, which
   * would otherwise keep writing a new brightness about eleven times a second.
   */
  private get damped(): boolean {
    return this.reduceMotion || (this.motionQuery?.matches ?? false);
  }

  /** Begin the ambient brightness flicker. Parks at full brightness while motion is damped. */
  start(): void {
    if (this.running) return;
    this.running = true;
    let last = performance.now();
    const tick = (now: number): void => {
      if (!this.running) return;
      const dt = now - last;
      if (dt > 90) {
        last = now;
        if (this.damped) {
          // Park the brightness once. The loop stays armed so the preference
          // can be turned back off mid-session and the glass comes alive again.
          if (!this.parked) {
            this.parked = true;
            this.el.style.setProperty('--crt-flicker', '1');
          }
        } else {
          this.parked = false;
          const amp = this.reduceFlashing ? 0.012 : 0.04;
          const flick = 1 - Math.random() * amp;
          this.el.style.setProperty('--crt-flicker', flick.toFixed(3));
        }
      }
      this.raf = requestAnimationFrame(tick);
    };
    this.raf = requestAnimationFrame(tick);
  }

  stop(): void {
    this.running = false;
    if (this.raf) cancelAnimationFrame(this.raf);
    this.raf = 0;
    this.parked = false;
    this.el.style.setProperty('--crt-flicker', '1');
  }

  /**
   * Trigger a brief glitch/roll. Suppressed under reduceMotion; gentler under
   * reduceFlashing.
   */
  pulse(): void {
    if (this.damped) return;
    const cls = this.reduceFlashing ? 'crt--pulse-soft' : 'crt--pulse';
    this.el.classList.remove('crt--pulse', 'crt--pulse-soft');
    // Force reflow so re-adding the class restarts the animation.
    void this.el.offsetWidth;
    this.el.classList.add(cls);
    if (this.pulseTimer) clearTimeout(this.pulseTimer);
    this.pulseTimer = window.setTimeout(
      () => {
        this.el.classList.remove('crt--pulse', 'crt--pulse-soft');
      },
      this.reduceFlashing ? 220 : 360,
    );
  }

  destroy(): void {
    this.stop();
    this.unsub?.();
    this.unsub = null;
    if (this.pulseTimer) clearTimeout(this.pulseTimer);
  }

  private applyVisuals(v: { reduceMotion: boolean; reduceFlashing: boolean }): void {
    this.reduceMotion = v.reduceMotion;
    this.reduceFlashing = v.reduceFlashing;
    this.el.classList.toggle('crt--reduce-motion', v.reduceMotion);
    this.el.classList.toggle('crt--reduce-flash', v.reduceFlashing);
    if (this.damped) {
      this.parked = true;
      this.el.style.setProperty('--crt-flicker', '1');
    }
  }

  /** Build the stacked overlay layers once. */
  private buildLayers(): void {
    if (this.el.querySelector('.crt__scanlines')) return;
    for (const name of ['scanlines', 'vignette', 'bloom', 'glow', 'roll']) {
      const layer = document.createElement('div');
      layer.className = `crt__layer crt__${name}`;
      layer.setAttribute('aria-hidden', 'true');
      this.el.appendChild(layer);
    }
  }
}
