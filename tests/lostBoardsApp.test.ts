/** Boards that used to be lost, in the whole app: a link opened over your own, and words still being typed. */
import { beforeEach, expect, it, vi } from 'vitest';
import { control, openApp, press, type, until, wordsOn } from './acceptance/app';

const MINE = '{"version":1,"name":"MINE","tempo":93,"pads":{"p0":{"text":"MY WORDS"}}}';
const page = () => document.body.textContent ?? '';
const link = async () => {
  const { toHash, defaultBoard } = await import('../src/board/codec');
  const board = defaultBoard();
  board.name = 'FROM A FRIEND';
  board.pads[0].text = 'THEIR WORDS';
  return toHash(board);
};

beforeEach(() => {
  vi.restoreAllMocks();
  localStorage.clear();
});

it('opens the shared board, says where yours went, and gives it back on LOAD', async () => {
  localStorage.setItem('rb.board', MINE);
  await openApp(await link());
  expect(wordsOn(1)).toBe('THEIR WORDS');
  await until(() => page().includes('YOUR OWN IS KEPT AS "MINE (BEFORE LINK)"'), 'the message');
  expect(location.hash).toBe('');

  type(control('Saved board to load'), 'MINE (BEFORE LINK)');
  press(control('LOAD'));
  await until(() => wordsOn(1) === 'MY WORDS', 'your own board');
});

it('leaves your board in place when there is no room to keep a copy of it', async () => {
  localStorage.setItem('rb.board', MINE);
  const real = Storage.prototype.setItem;
  vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (
    this: Storage,
    key: string,
    value: string,
  ) {
    if (key === 'rb.boards') throw new Error('QuotaExceededError');
    real.call(this, key, value);
  });
  await openApp(await link());
  expect(wordsOn(1)).toBe('THEIR WORDS');
  await until(
    () => page().includes('NOTHING WILL BE AUTOSAVED UNTIL YOU RELOAD WITHOUT THE LINK'),
    'the message',
  );
  press(document.querySelectorAll('#grid button.pad')[0]);
  type(control('TEXT'), 'EDITED THEIRS');
  await new Promise((resolve) => setTimeout(resolve, 600));
  expect(localStorage.getItem('rb.board')).toBe(MINE);
  expect(location.hash).toContain('#rb1:');
});

it.each(['pagehide', 'visibilitychange'])('keeps words still being typed on %s', async (event) => {
  localStorage.setItem('rb.board', MINE);
  await openApp();
  press(document.querySelectorAll('#grid button.pad')[0]);
  const field = control('TEXT') as HTMLInputElement;
  field.focus();
  field.value = 'STILL TYPING';
  field.dispatchEvent(new Event('input', { bubbles: true }));
  if (event === 'visibilitychange') {
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    document.dispatchEvent(new Event(event, { bubbles: true }));
  } else window.dispatchEvent(new Event(event));
  expect(localStorage.getItem('rb.board')).toContain('STILL TYPING');
});

it('does not commit a field nobody typed in', async () => {
  localStorage.setItem('rb.board', MINE);
  await openApp();
  press(document.querySelectorAll('#grid button.pad')[0]);
  const field = control('TEXT');
  field.focus();
  const changed = vi.fn();
  field.addEventListener('change', changed);
  window.dispatchEvent(new Event('pagehide'));
  expect(changed).not.toHaveBeenCalled();
});

it('keeps a shared board that another tab takes the place of', async () => {
  await openApp(await link());
  expect(wordsOn(1)).toBe('THEIR WORDS');
  localStorage.setItem('rb.board', MINE);
  window.dispatchEvent(new StorageEvent('storage', { key: 'rb.board', newValue: MINE }));
  expect(localStorage.getItem('rb.boards')).toContain('THEIR WORDS');
  expect(localStorage.getItem('rb.board')).toBe(MINE);
});

it('says that saved boards cannot be read, even when a link has just put them aside', async () => {
  localStorage.setItem('rb.board', MINE);
  localStorage.setItem('rb.boards', '{"OLD":"damaged');
  await openApp(await link());
  await until(() => page().includes('SOME SAVED BOARDS CANNOT BE READ'), 'the message');
  expect(localStorage.getItem('rb.boards.damaged')).toBe('{"OLD":"damaged');
});

it('leaves a half-typed tempo alone when the page is hidden, and keeps it on closing', async () => {
  localStorage.setItem('rb.board', MINE);
  await openApp();
  const field = control('Tempo, beats per minute') as HTMLInputElement;
  field.focus();
  field.value = '140';
  field.dispatchEvent(new Event('input', { bubbles: true }));
  const changed = vi.fn();
  field.addEventListener('change', changed);
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
  document.dispatchEvent(new Event('visibilitychange', { bubbles: true }));
  expect(changed).not.toHaveBeenCalled();
  window.dispatchEvent(new Event('pagehide'));
  expect(localStorage.getItem('rb.board')).toContain('"tempo":140');
});

it('asks before SAVE replaces what another tab has stored since this board was loaded', async () => {
  const saved = (text: string) => `{"version":1,"name":"SET","pads":{"p0":{"text":"${text}"}}}`;
  const store = (text: string) =>
    localStorage.setItem('rb.boards', JSON.stringify({ SET: saved(text) }));
  store('FIRST');
  localStorage.setItem('rb.board', MINE);
  await openApp();
  type(control('Saved board to load'), 'SET');
  press(control('LOAD'));
  await until(() => wordsOn(1) === 'FIRST', 'the board');
  const edit = (text: string) => {
    press(document.querySelectorAll('#grid button.pad')[0]);
    type(control('TEXT'), text);
  };
  const save = () => document.querySelector<HTMLButtonElement>('.tb__save')!;
  const shelf = () => localStorage.getItem('rb.boards');

  edit('MINE NOW');
  press(save());
  expect(shelf()).toContain('MINE NOW');

  store('SAVED ELSEWHERE');
  edit('MINE AGAIN');
  press(save());
  expect(save().textContent).toBe('SURE?');
  expect(shelf()).toContain('SAVED ELSEWHERE');
  press(save());
  expect(shelf()).toContain('MINE AGAIN');
});

it('keeps the text of a last board it cannot read, and says so', async () => {
  localStorage.setItem('rb.board', '[broken');
  await openApp();
  await until(() => page().includes('YOUR LAST BOARD CANNOT BE READ'), 'the message');
  expect(localStorage.getItem('rb.board.damaged')).toBe('[broken');
});

it('writes nothing over a last board it cannot read when there is no room for a copy', async () => {
  localStorage.setItem('rb.board', '[broken');
  const real = Storage.prototype.setItem;
  vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (
    this: Storage,
    key: string,
    value: string,
  ) {
    if (key === 'rb.board.damaged') throw new Error('QuotaExceededError');
    real.call(this, key, value);
  });
  await openApp();
  await until(() => page().includes('NO ROOM TO KEEP A LAST BOARD'), 'the message');
  press(document.querySelectorAll('#grid button.pad')[0]);
  type(control('TEXT'), 'NEW WORK');
  await new Promise((resolve) => setTimeout(resolve, 600));
  window.dispatchEvent(new Event('pagehide'));
  expect(localStorage.getItem('rb.board')).toBe('[broken');
});
