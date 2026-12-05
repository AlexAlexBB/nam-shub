/**
 * Entry point: waits for the ENERGIZE GRID click and hands over to `boot`.
 * Everything else is in src/app, wired together by app/boot.ts.
 */

// First, deliberately: this module has no imports of its own, so its body runs
// before the rest of the graph and the boot button gets a listener as early as
// a module can give it one. See bootGate.ts.
import { bootWasRequested } from './bootGate';

import './styles/base.css';
import './styles/shell.css';
// Every other component imports its own stylesheet; scope.ts deliberately does not.
import './ui/scope.css';

import { AudioEngine } from './audio/AudioEngine';
import { boot } from './app/boot';
import { hydrate } from './app/hydrate';
import { createNotifier } from './app/notifier';
import { watchInstall, type Installer } from './app/install';

function start(bootBtn: HTMLButtonElement, installer: Installer): void {
  // Read the hash before anything can navigate, but do the decoding off the
  // critical path: the user may click ENERGIZE while it is still inflating.
  const hydration = hydrate();
  // Built here rather than inside `boot` so a boot that fails on its very first
  // line still has somewhere visible to say so.
  const notify = createNotifier();

  /** A boot is underway or has succeeded; either way, don't start a second. */
  let claimed = false;
  /** The UI is up. Past this point a retry would build a second of everything. */
  let mounted = false;

  // Not `{ once: true }`: a boot that fails re-enables the button, and a button
  // whose only listener has already been spent does nothing when pressed.
  const onBootClick = (): void => {
    if (claimed) return;
    claimed = true;

    // Everything up to the first `await` runs inside the gesture, which is what
    // the autoplay policy and iOS actually require.
    const audio = new AudioEngine();
    const unlocking = audio.unlock();
    bootBtn.disabled = true;

    void boot(
      audio,
      unlocking,
      hydration,
      notify,
      () => {
        mounted = true;
      },
      installer,
    ).catch((err) => {
      const reason = (err as Error)?.message ?? 'UNKNOWN FAULT';
      console.error('[nam-shub] boot failed', err);
      notify(`BOOT FAILED: ${reason}`);
      const el = document.getElementById('boot-status');

      if (mounted) {
        // The grid is already on screen; retrying would build a second copy of
        // every component on top of it. A reload is the honest way back.
        if (el) el.textContent = `BOOT FAILED: ${reason}`;
        notify(`BOOT FAILED: ${reason} — RELOAD TO RETRY`);
        return;
      }
      // Nothing was mounted, so the gate is still up and a retry is clean.
      // The dead context is closed rather than leaked: browsers allow only a
      // handful, and each retry would otherwise burn one.
      void audio.ctx.close().catch(() => undefined);
      if (el) el.textContent = `BOOT FAILED: ${reason} — PRESS AGAIN TO RETRY`;
      bootBtn.disabled = false;
      claimed = false;
    });
  };

  bootBtn.addEventListener('click', onBootClick);

  // The gap is over: whatever bootGate.ts put here belongs to boot now.
  const status = document.getElementById('boot-status');
  if (status) status.textContent = '';

  // The button was pressed during the window before any of this existed.
  // Honour that press rather than leaving the user wondering why it is dead.
  if (bootWasRequested()) onBootClick();
}

const bootButton = document.getElementById('boot-btn');
// Absent when this module is imported without the page shell.
if (bootButton instanceof HTMLButtonElement) {
  // Before the ENERGIZE press, not after: the browser's install offer can
  // arrive while the gate is still up, and it is not sent twice.
  start(bootButton, watchInstall());
}
