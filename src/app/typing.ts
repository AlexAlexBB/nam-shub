/** The fields that keep what is typed to themselves until they are left. */
const WORDS = 'textarea, input[type="text"]';
const TYPED = `${WORDS}, input[type="number"]`;

/**
 * Commit words still being typed when the page is closed or hidden.
 *
 * A text or number field reaches the board on `change`, which the browser sends
 * when the field is left. Closing the page sends none, so the last thing typed
 * was lost. Only a field someone has typed in is committed: some of them tidy
 * their value on commit, and that must not happen to one nobody touched.
 *
 * A number waits for the page to close. Hiding it may only be a look at another
 * tab, and the 1 of a 140 still being typed would drop the tempo to its lowest.
 *
 * Listens on the window in the capture phase, so it runs before the autosave's
 * own listeners and they find the edit waiting.
 */
export function commitTypingOnLeave(): void {
  let typing: Element | null = null;
  document.addEventListener(
    'input',
    (e) => {
      typing = e.target instanceof Element && e.target.matches(TYPED) ? e.target : null;
    },
    true,
  );
  document.addEventListener(
    'change',
    () => {
      typing = null;
    },
    true,
  );
  const commit = (): void => {
    if (typing?.isConnected) typing.dispatchEvent(new Event('change', { bubbles: true }));
    typing = null;
  };
  window.addEventListener('pagehide', commit, true);
  window.addEventListener(
    'visibilitychange',
    () => {
      if (document.visibilityState === 'hidden' && typing?.matches(WORDS)) commit();
    },
    true,
  );
}
