/** Where the keyboard is once the start button has gone, in the whole app. */
import { beforeEach, expect, it } from 'vitest';
import { key, openApp, until } from './acceptance/app';

beforeEach(() => localStorage.clear());

it('hands focus to the app when the start screen goes, and leaves Space to the transport', async () => {
  await openApp();
  const at = document.activeElement as HTMLElement;
  expect(document.getElementById('app')!.contains(at)).toBe(true);
  expect(at.tagName).toBe('H1');

  const play = document.querySelector('[aria-label="Play or stop the sequencer"]')!;
  key({ key: ' ', code: 'Space' });
  await until(() => play.getAttribute('aria-pressed') === 'true', 'the sequencer to play');
});
