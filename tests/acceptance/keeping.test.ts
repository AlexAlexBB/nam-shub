import { beforeEach, describe, expect, it } from 'vitest';
import { control, openApp, pads, press, type, until, wordsOn } from './app';

/**
 * Written by the December 2026 release. Boards like these are in people's
 * browsers and in links they have sent, so they must open in every later one.
 * Never regenerate them to make a test pass.
 */
const OLD_LINK =
  '#rb1:TcyxDoIwFEbhV2n-uYPoYLwbSI0GUozlBWq4g0lpGyjEhPTdDZvLmb6cDStP8yd4UCHh7cggdG0tbq-H0jUkEo8xgC4niWiHGbQhHvYm_iYQ-rsSfVm1qhfmqcrGQMKFEHfC3r4dD6A0LSyxWrcw6JizRCzOfxOjrp2uRVXqBjnnHw';
const OLD_SLOT =
  '{"version":1,"name":"OLD FRIEND","tempo":93,"pads":{"p0":{"text":"THE TABLET SPEAKS","loop":{"enabled":true,"value":2}},"p17":{"text":"SECOND BANK"}}}';

/** The shelf of named boards, each kept as text inside the text. */
const OLD_SHELF = JSON.stringify({ 'OLD FRIEND': OLD_SLOT });

const tempo = () => (control('Tempo, beats per minute') as HTMLInputElement).value;
const page = () => document.body.textContent ?? '';

beforeEach(() => {
  localStorage.clear();
});

describe('keeping a board', () => {
  it('still has the words after the page is closed and opened again', async () => {
    localStorage.setItem('rb.board', OLD_SLOT);
    await openApp();
    press(pads()[2]);
    type(control('TEXT'), 'REMEMBER ME');
    await until(() => (localStorage.getItem('rb.board') ?? '').includes('REMEMBER ME'), 'a save');

    await openApp();
    expect(wordsOn(3)).toBe('REMEMBER ME');
  });

  it('sends a board to someone else as a link', async () => {
    localStorage.setItem('rb.board', OLD_SLOT);
    await openApp();
    press(pads()[0]);
    type(control('TEXT'), 'FOR YOUR EARS');
    press(control('SHARE LINK'));
    const out = control('Shareable board link') as HTMLInputElement;
    await until(() => out.value.includes('#rb1:'), 'the link');
    const link = out.value;

    localStorage.clear();
    await openApp(link.slice(link.indexOf('#')));
    expect(wordsOn(1)).toBe('FOR YOUR EARS');
  });

  it('opens a link sent from an older release', async () => {
    await openApp(OLD_LINK);
    expect(wordsOn(1)).toBe('THE TABLET SPEAKS');
    expect(tempo()).toBe('93');
    press(control('Bank B'));
    expect(wordsOn(2)).toBe('SECOND BANK');
  });

  it('opens a board an older release left in the browser', async () => {
    localStorage.setItem('rb.board', OLD_SLOT);
    await openApp();
    expect(wordsOn(1)).toBe('THE TABLET SPEAKS');
    expect(tempo()).toBe('93');
  });

  it('loads a named board an older release saved', async () => {
    localStorage.setItem('rb.boards', OLD_SHELF);
    await openApp();
    type(control('Saved board to load'), 'OLD FRIEND');
    press(control('LOAD'));
    await until(() => wordsOn(1) === 'THE TABLET SPEAKS', 'the old board');
  });

  it('imports a file an older release exported', async () => {
    await openApp();
    const picker = document.querySelector('input[type=file]')!;
    const file = new File([OLD_SLOT], 'old-friend.namshub.json', { type: 'application/json' });
    Object.defineProperty(picker, 'files', { value: [file] });
    picker.dispatchEvent(new Event('change', { bubbles: true }));
    await until(() => wordsOn(1) === 'THE TABLET SPEAKS', 'the imported board');
    expect(tempo()).toBe('93');
  });
});

describe('when what arrives is damaged', () => {
  it('keeps your own board when a link is cut short, and says so', async () => {
    localStorage.setItem('rb.board', OLD_SLOT);
    await openApp(OLD_LINK.slice(0, 60));
    expect(wordsOn(1)).toBe('THE TABLET SPEAKS');
    await until(() => page().includes('SHARE LINK UNREADABLE'), 'the message');
  });

  it('still opens, ready to play, when the saved board is unreadable', async () => {
    localStorage.setItem('rb.board', '{"version":1,"pads":{"p0":');
    await openApp();
    expect(pads()).toHaveLength(16);
  });
});
