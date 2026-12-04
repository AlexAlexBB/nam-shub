/** Give a factory control a distinct accessible name (labels repeat per control). */
export function relabel(el: HTMLElement, name: string): void {
  el.querySelector('input, select')?.setAttribute('aria-label', name);
}
