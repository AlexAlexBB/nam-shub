/**
 * Catches an ENERGIZE GRID press that arrives before the app is ready to hear it.
 *
 * `main.ts` can only attach its real click handler once the whole module graph
 * has evaluated: ES imports are hoisted, so every dependency (the audio stack,
 * the engines, the UI, their stylesheets) runs to completion before main's own
 * body does. On a cold load that window is long enough for a press to do
 * nothing at all.
 *
 * This module is main's first import and has no imports of its own, so its body
 * is the first thing in the graph to run. It enables the button (which ships
 * disabled) and remembers any press; `start()` asks, and boots immediately if
 * one happened.
 *
 * That covers the two windows separately. Before this module runs, the button
 * is visibly disabled, so a press is refused rather than swallowed. From this
 * module until `start()`, the button is live and the press is buffered. An
 * inline script in the document could have merged the two, but the production
 * CSP has no 'unsafe-inline' in `script-src`, so it would work in dev and be
 * blocked on deploy.
 */

let requested = false;

const button = document.getElementById('boot-btn');
if (button instanceof HTMLButtonElement) {
  // The button ships disabled (see index.html). Enabling it here rather than in
  // `start()` is the point: from this instant a press is remembered. The only
  // window left is the browser's own parse-to-first-script gap, which no script
  // can be inside of.
  button.disabled = false;
  button.addEventListener('click', () => {
    requested = true;
  });

  const status = document.getElementById('boot-status');
  // The button works now, but a press is acted on a moment later; `start()`
  // clears this once that stops being so.
  if (status) status.textContent = 'WARMING UP…';
}

/** True if the boot button was pressed before the app could listen properly. */
export function bootWasRequested(): boolean {
  return requested;
}
