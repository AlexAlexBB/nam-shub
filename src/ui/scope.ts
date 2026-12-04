/**
 * Mounts the eye scope (EyeScope) into the inspector rail. A thin adapter: it
 * builds the ~180 px square canvas and feeds EyeScope's destabilization input
 * from the injected `getIntensity` callback, keeping the scope store-free.
 * Reduced motion defaults to the live `prefers-reduced-motion` media query;
 * pass `getReduceMotion` to drive it from `session.reduceMotion` instead.
 *
 * The spectrogram stays off: at 180 px the strip has no room to read.
 * Styles live in `scope.css`.
 */

import { EyeScope } from './EyeScope';
import type { AudioTap } from './EyeScope';

export type { AudioTap };

export interface ScopeOptions {
  /** Reduced motion. Defaults to the OS `prefers-reduced-motion` preference. */
  getReduceMotion?: () => boolean;
  /** Reduced flashing. Defaults to off. */
  getReduceFlashing?: () => boolean;
  /** Accessible name for the canvas. */
  label?: string;
}

export interface ScopeHandle {
  destroy(): void;
}

const DEFAULT_LABEL =
  'Live audio analysis scope — an iris that dilates with the output and destabilizes as more voices play. Decorative.';

export function mountScope(
  el: HTMLElement,
  tap: AudioTap,
  getIntensity: () => number,
  opts: ScopeOptions = {},
): ScopeHandle {
  const frame = document.createElement('div');
  frame.className = 'scope';

  const canvas = document.createElement('canvas');
  canvas.className = 'scope__canvas';
  canvas.setAttribute('role', 'img');
  canvas.setAttribute('aria-label', opts.label ?? DEFAULT_LABEL);
  frame.appendChild(canvas);
  el.appendChild(frame);

  // `matches` is live, so re-reading it each frame tracks the preference
  // changing mid-session without a listener to tear down.
  const motionQuery =
    typeof matchMedia === 'function' ? matchMedia('(prefers-reduced-motion: reduce)') : null;

  const scope = new EyeScope(canvas, tap, {
    getIntensity,
    getReduceMotion: opts.getReduceMotion ?? (() => motionQuery?.matches ?? false),
    getReduceFlashing: opts.getReduceFlashing ?? (() => false),
    spectrogram: false,
  });
  scope.start();

  return {
    destroy(): void {
      scope.destroy();
      frame.remove();
    },
  };
}
