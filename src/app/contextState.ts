import type { AudioEngine } from '../audio/AudioEngine';
import type { Scheduler } from '../transport/Scheduler';
import type { Notify } from './notifier';

export interface ContextStateDeps {
  audio: Pick<AudioEngine, 'ctx'>;
  /** Where the suspended state is shown. */
  transportBarEl: HTMLElement;
  scheduler: Pick<Scheduler, 'usingWorker' | 'setLookahead'>;
  notify: Notify;
}

/**
 * Keep the AudioContext's state visible and recoverable: reflect it on the
 * transport bar, resume it on the next gesture, and widen the scheduler's
 * lookahead for a hidden tab when the clock cannot keep ticking there. Returns
 * the reflector so the caller can paint the state once at startup.
 */
export function watchAudioContext(deps: ContextStateDeps): () => void {
  const { audio, transportBarEl, scheduler, notify } = deps;

  /**
   * Suspended, and iOS's "interrupted", both read as "not running". Shown three
   * ways: a title for the pointer, a `data-audio-state` for anyone inspecting,
   * and a class the transport stylesheet styles (this only toggles it).
   */
  let wasRunning = true;
  const reflectContextState = (): void => {
    const running = audio.ctx.state === 'running';
    transportBarEl.classList.toggle('tb--audio-suspended', !running);
    transportBarEl.dataset.audioState = audio.ctx.state;
    transportBarEl.title = running
      ? ''
      : `AUDIO ${audio.ctx.state.toUpperCase()} — TAP OR PRESS A KEY TO RESUME`;
    // Announce the recovery too: the message that said it was asleep is long
    // gone, and silence is not an answer to "did that work?".
    if (running && !wasRunning) notify('AUDIO ONLINE', 'info');
    wasRunning = running;
  };
  audio.ctx.addEventListener('statechange', reflectContextState);

  const resumeContext = (): void => {
    if (audio.ctx.state === 'running') return;
    void audio.ctx
      .resume()
      .then(reflectContextState)
      .catch(() => {
        notify('AUDIO HARDWARE STILL SUSPENDED — TAP THE GRID AGAIN');
      });
  };
  // Browsers suspend a context on tab switch, and iOS "interrupts" it outright.
  // Both come back on the next gesture, so every gesture is treated as consent.
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) resumeContext();
  });
  document.addEventListener('pointerdown', resumeContext);
  document.addEventListener('keydown', resumeContext);

  // A worker clock keeps ticking in a hidden tab; the setInterval fallback does
  // not, so the window has to grow to cover the gap it will be throttled to.
  if (!scheduler.usingWorker) {
    document.addEventListener('visibilitychange', () => {
      scheduler.setLookahead(document.hidden ? 1.5 : 0.12);
    });
  }

  return reflectContextState;
}
