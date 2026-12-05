/**
 * Installing the app to a home screen or desktop.
 *
 * The site has been an installable PWA since launch (manifest plus service
 * worker, both from vite-plugin-pwa), but the only way in was the browser's own
 * menu. This gives the overflow menu an INSTALL button where the browser hands
 * one over, and the Share-sheet instructions on iOS, where it never does.
 *
 * Chromium browsers announce that the app can be installed with a
 * `beforeinstallprompt` event, which can fire before the ENERGIZE GRID press
 * and is not repeated. So `watchInstall` runs from main.ts at load, and keeps
 * the event for whenever the menu exists. `preventDefault` is not called: the
 * browser's own install offer stays where it was, and this is a second door.
 */

/** Chromium's event; not in the DOM typings. */
interface BeforeInstallPromptEvent extends Event {
  prompt(): Promise<void>;
  readonly userChoice: Promise<{ outcome: 'accepted' | 'dismissed' }>;
}

/**
 * - `prompt`: the browser will show its install dialog on request.
 * - `ios`: Safari on an iPhone or iPad, where installing is Share, then Add to
 *   Home Screen, and no page can start it.
 * - `installed`: already running as the installed app.
 * - `unavailable`: nothing to offer (Firefox on a desktop, a browser that has
 *   not yet decided, or one that was just told no).
 */
export type InstallState = 'prompt' | 'ios' | 'installed' | 'unavailable';

export interface Installer {
  state(): InstallState;
  /** Show the browser's install dialog. Resolves with whether it was accepted. */
  install(): Promise<boolean>;
  /** Called whenever `state()` may have changed. Returns an unsubscribe. */
  subscribe(fn: () => void): () => void;
}

interface InstallEnv {
  addEventListener: Window['addEventListener'];
  matchMedia?: Window['matchMedia'];
  navigator: Pick<Navigator, 'userAgent' | 'maxTouchPoints'> & { standalone?: boolean };
}

function isStandalone(env: InstallEnv): boolean {
  if (env.navigator.standalone === true) return true;
  return (
    typeof env.matchMedia === 'function' && env.matchMedia('(display-mode: standalone)').matches
  );
}

function isIos(env: InstallEnv): boolean {
  const ua = env.navigator.userAgent;
  if (/iPad|iPhone|iPod/.test(ua)) return true;
  // iPadOS asks for the desktop site and reports itself as a Mac; the touch
  // screen is what gives it away.
  return /Macintosh/.test(ua) && env.navigator.maxTouchPoints > 1;
}

export function watchInstall(env: InstallEnv = window): Installer {
  let deferred: BeforeInstallPromptEvent | null = null;
  let installed = isStandalone(env);
  const listeners = new Set<() => void>();
  const changed = (): void => listeners.forEach((fn) => fn());

  env.addEventListener('beforeinstallprompt', (event) => {
    deferred = event as BeforeInstallPromptEvent;
    changed();
  });
  env.addEventListener('appinstalled', () => {
    deferred = null;
    installed = true;
    changed();
  });

  return {
    state() {
      if (installed) return 'installed';
      if (deferred) return 'prompt';
      if (isIos(env)) return 'ios';
      return 'unavailable';
    },
    async install() {
      const event = deferred;
      if (!event) return false;
      // An event can be prompted once. Drop it before awaiting, so a second
      // press while the dialog is up cannot reach it.
      deferred = null;
      changed();
      await event.prompt();
      const { outcome } = await event.userChoice;
      return outcome === 'accepted';
    },
    subscribe(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
  };
}
