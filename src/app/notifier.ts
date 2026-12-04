/** How long one diagnostic message holds the strip before the next gets it. */
const SLOT_MS = 6000;

/**
 * The visible diagnostic line. `#live-region` is screen-reader-only and is
 * already spoken for by the playing-pad announcer, so anything the user has to
 * know about (a rejected import, a synthesis fault, a neural model downloading
 * for the next minute) gets its own strip. It is also the only visible surface
 * left once `#boot-status` goes away with the boot gate.
 *
 * `'info'` exists so a long-running download does not sit there in alert red
 * looking like a fault.
 */
export type Notify = (message: string, tone?: 'info' | 'alert') => void;

export function createNotifier(): Notify {
  const strip = document.createElement('p');
  strip.className = 'diag';
  strip.setAttribute('role', 'status');
  Object.assign(strip.style, {
    position: 'fixed',
    insetInline: '0',
    bottom: '0',
    margin: '0',
    padding: '6px 12px',
    zIndex: '45',
    fontSize: '0.72rem',
    letterSpacing: '0.08em',
    background: 'var(--panel)',
    opacity: '0',
    transition: 'opacity 180ms linear',
    pointerEvents: 'none',
  });
  document.body.appendChild(strip);

  interface Message {
    text: string;
    tone: 'info' | 'alert';
  }
  const queue: Message[] = [];
  let showing = false;

  const show = (m: Message): void => {
    strip.textContent = m.text;
    strip.style.color = m.tone === 'info' ? 'var(--phosphor-dim)' : 'var(--alert)';
    strip.style.borderTop = `1px solid ${m.tone === 'info' ? 'var(--grid-line)' : 'var(--alert-dim)'}`;
    strip.style.opacity = '1';
    showing = true;
    window.setTimeout(() => {
      strip.style.opacity = '0';
      // Emptied as well as faded: `role="status"` means a screen reader can
      // still reach text that is visually gone.
      strip.textContent = '';
      showing = false;
      drain();
    }, SLOT_MS);
  };

  const drain = (): void => {
    if (showing) return;
    const next = queue.shift();
    if (next) show(next);
  };

  return (message: string, tone: 'info' | 'alert' = 'alert'): void => {
    if (tone === 'info') {
      // Progress is "latest wins". A model download emits dozens of these, and
      // queuing them all would bury boot's real messages under minutes of
      // stale percentages, so an info message replaces the pending one.
      const pending = queue.findIndex((m) => m.tone === 'info');
      if (pending >= 0) {
        queue[pending] = { text: message, tone };
        return;
      }
    }
    queue.push({ text: message, tone });
    drain();
  };
}
