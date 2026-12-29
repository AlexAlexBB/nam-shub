import { beforeEach, describe, expect, it } from 'vitest';
import { control, heard, key, openApp, pads, press, stillSounding, untilHeard, wait } from './app';

/** A saved board with words on two pads, so nothing else is waiting to be spoken. */
const openTwoPads = async (): Promise<void> => {
  const words = { p0: { text: 'ONE' }, p4: { text: 'FIVE' } };
  localStorage.setItem('rb.board', JSON.stringify({ version: 1, pads: words }));
  await openApp();
};

beforeEach(() => {
  localStorage.clear();
});

describe('playing the board', () => {
  it('plays pads from the keyboard, but not while words are being typed', async () => {
    await openTwoPads();
    await untilHeard(() => key({ key: 'q', code: 'KeyQ' }));
    expect(pads()[4].classList.contains('pad--selected')).toBe(true);
    await untilHeard(() => key({ key: '1', code: 'Digit1' }));
    await wait(3);

    const before = heard();
    control('TEXT').focus();
    key({ key: '1', code: 'Digit1' });
    await wait(0.5);
    expect(heard()).toBe(before);
  });

  it('repeats a looped pad until Esc silences everything', async () => {
    await openTwoPads();
    await untilHeard(() => press(pads()[0]));
    await wait(3);

    const before = heard();
    (control('LOOP') as HTMLInputElement).click(); // arming a loop also starts it
    for (let i = 0; i < 40 && heard() < before + 3; i++) await wait(0.5);
    expect(heard()).toBeGreaterThanOrEqual(before + 3);

    key({ key: 'Escape', code: 'Escape' });
    await wait(0.2); // the fade that keeps a stop from clicking
    expect(stillSounding()).toBe(0);
    const after = heard();
    await wait(3);
    expect(heard()).toBe(after);
  });

  // Last, because the 64 pads it fills go on being rendered after it is done.
  it('opens a first visit with every pad filled, and speaks when one is pressed', async () => {
    await openApp();
    expect(pads()).toHaveLength(16);
    for (const pad of pads()) expect(pad.querySelector('.pad__text')!.textContent).not.toBe('');
    expect(heard()).toBe(0);
    await untilHeard(() => press(pads()[0]));
  });
});
