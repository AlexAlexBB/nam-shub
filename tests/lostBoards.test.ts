/**
 * The ways a board used to vanish without a word: opening someone's link,
 * saving over a damaged shelf, closing right after an edit, and a second tab.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Store as StoreType } from '../src/state';

/** One browser tab: its own copy of the module, sharing localStorage with the others. */
async function openTab(delay = 250) {
  vi.resetModules();
  const storage = await import('../src/board/storage');
  const { Store, defaultState } = await import('../src/state');
  const board = storage.loadAutosave() ?? defaultState().board;
  const store: StoreType = new Store({ ...defaultState(), board });
  const said: string[] = [];
  const failed = vi.fn();
  const stop = storage.startAutosave(store, delay, failed, (name) => said.push(name));
  return {
    storage,
    store,
    said,
    failed,
    stop,
    write(text: string) {
      store.set((s) => {
        s.board.pads[0].text = text;
      });
    },
  };
}
const slot = () => localStorage.getItem('rb.board') ?? '';
const shelf = () => JSON.parse(localStorage.getItem('rb.boards') ?? '{}') as Record<string, string>;
/** What the browser tells the other tabs after one of them writes the slot. */
const tellOtherTabs = () =>
  window.dispatchEvent(new StorageEvent('storage', { key: 'rb.board', newValue: slot() }));
/** A different board in the slot, as another tab would leave it. */
const serializedAs = (other: { store: StoreType }) =>
  JSON.stringify({ version: 1, name: `NOT ${other.store.state.board.name}` });
const tabs: { stop: () => void }[] = [];
const tab = async () => {
  const opened = await openTab();
  tabs.push(opened);
  return opened;
};
const refuseWritesTo = (refused: (key: string) => boolean) => {
  const real = Storage.prototype.setItem;
  vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (
    this: Storage,
    key: string,
    value: string,
  ) {
    if (refused(key)) throw new Error('QuotaExceededError');
    real.call(this, key, value);
  });
};

beforeEach(() => {
  localStorage.clear();
  vi.useFakeTimers();
});
afterEach(() => {
  for (const open of tabs.splice(0)) open.stop();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('a damaged shelf of named boards', () => {
  it('is put aside, untouched, before a save writes a new one', async () => {
    const { storage, store } = await tab();
    const damaged = '{"MY SET":"{\\"version\\":1,\\"tempo\\":93';
    localStorage.setItem('rb.boards', damaged);
    expect(storage.shelfDamaged()).toBe(true);
    expect(storage.saveLocal('NEW', store.state.board)).toBe(true);
    expect(storage.listLocal()).toEqual(['NEW']);
    expect(localStorage.getItem('rb.boards.damaged')).toBe(damaged);
    expect(storage.shelfDamaged()).toBe(false);
  });

  it('is put aside when only one entry on it is unreadable', async () => {
    const { storage, store } = await tab();
    const damaged = JSON.stringify({ GOOD: '{"version":1}', BAD: { version: 1 } });
    localStorage.setItem('rb.boards', damaged);
    expect(storage.saveLocal('NEW', store.state.board)).toBe(true);
    expect(storage.listLocal()).toEqual(['GOOD', 'NEW']);
    expect(localStorage.getItem('rb.boards.damaged')).toBe(damaged);
  });

  it('does not lose an earlier damaged one to a later one', async () => {
    const { storage, store } = await tab();
    for (const damaged of ['first {', 'second {', 'second {']) {
      localStorage.setItem('rb.boards', damaged);
      expect(storage.saveLocal('NEW', store.state.board)).toBe(true);
    }
    expect(localStorage.getItem('rb.boards.damaged')).toBe('first {');
    expect(localStorage.getItem('rb.boards.damaged.2')).toBe('second {');
    expect(localStorage.getItem('rb.boards.damaged.3')).toBeNull();
  });

  it('is left alone, and the save refused, when there is no room to put it aside', async () => {
    const { storage, store } = await tab();
    localStorage.setItem('rb.boards', 'damaged {');
    refuseWritesTo((key) => key.includes('damaged'));
    expect(storage.saveLocal('NEW', store.state.board)).toBe(false);
    expect(localStorage.getItem('rb.boards')).toBe('damaged {');
  });
});

describe('closing the page right after an edit', () => {
  it.each(['pagehide', 'visibilitychange'])('saves at once on %s', async (event) => {
    const { write } = await tab();
    write('LAST WORDS');
    expect(slot()).not.toContain('LAST WORDS');
    if (event === 'visibilitychange') {
      vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
      document.dispatchEvent(new Event(event));
    } else window.dispatchEvent(new Event(event));
    expect(slot()).toContain('LAST WORDS');
  });

  it('writes nothing when nothing was waiting', async () => {
    await tab();
    window.dispatchEvent(new Event('pagehide'));
    expect(slot()).toBe('');
  });
});

describe('two tabs', () => {
  it('keeps both boards: the last to edit has the slot, the other gets a name', async () => {
    const one = await tab();
    one.write('FROM TAB ONE');
    vi.advanceTimersByTime(300);
    const two = await tab();
    two.write('FROM TAB TWO');
    vi.advanceTimersByTime(300);
    tellOtherTabs();
    expect(slot()).toContain('FROM TAB TWO');
    expect(one.said).toHaveLength(1);
    expect(shelf()[one.said[0]]).toContain('FROM TAB ONE');

    one.write('MORE FROM TAB ONE');
    vi.advanceTimersByTime(300);
    expect(slot()).toContain('FROM TAB TWO');
    expect(shelf()[one.said[0]]).toContain('MORE FROM TAB ONE');
    expect(Object.keys(shelf())).toHaveLength(1);
    expect(one.said).toHaveLength(1);
    expect(two.said).toEqual([]);
  });

  it('notices the other tab even when the browser never says so', async () => {
    const one = await tab();
    const two = await tab();
    two.write('FROM TAB TWO');
    vi.advanceTimersByTime(300);
    one.write('FROM TAB ONE');
    vi.advanceTimersByTime(300);
    expect(slot()).toContain('FROM TAB TWO');
    expect(shelf()[one.said[0]]).toContain('FROM TAB ONE');
  });

  it('keeps the board of a tab that was only looked at: the slot may have been its only copy', async () => {
    localStorage.setItem('rb.board', '{"version":1,"pads":{"p0":{"text":"MY WORDS"}}}');
    const one = await tab();
    const two = await tab();
    const { defaultBoard } = await import('../src/board/codec');
    two.store.replace({ ...two.store.state, board: defaultBoard() });
    vi.advanceTimersByTime(300);
    expect(slot()).not.toContain('MY WORDS');
    tellOtherTabs();
    expect(shelf()[one.said[0]]).toContain('MY WORDS');
    one.write('EDITED');
    vi.advanceTimersByTime(300);
    expect(Object.values(shelf()).join()).toContain('EDITED');
  });

  it('adds nothing for a blank board', async () => {
    const blank = await tab();
    const two = await tab();
    two.write('TWO');
    vi.advanceTimersByTime(300);
    tellOtherTabs();
    expect(blank.said).toEqual([]);
    expect(shelf()).toEqual({});
  });

  it('adds nothing for a board already on the shelf, until that entry changes', async () => {
    // As an older release wrote it, so not letter for letter what this one would write.
    const saved = '{"version":1,"name":"MINE","tempo":120,"pads":{"p0":{"text":"SAVED"}}}';
    localStorage.setItem('rb.boards', JSON.stringify({ MINE: saved }));
    localStorage.setItem('rb.board', saved);
    const three = await tab();
    localStorage.setItem('rb.board', '{"version":1,"name":"OTHER"}');
    tellOtherTabs();
    expect(three.said).toEqual(['MINE']);
    expect(shelf()).toEqual({ MINE: saved });
    three.write('EDITED');
    vi.advanceTimersByTime(300);
    expect(shelf().MINE).toBe(saved);
    expect(shelf()[three.said[1]]).toContain('EDITED');
  });

  it('makes its own copy when the entry it relied on is saved over', async () => {
    const saved = '{"version":1,"name":"MINE","pads":{"p0":{"text":"SAVED"}}}';
    localStorage.setItem('rb.boards', JSON.stringify({ MINE: saved }));
    localStorage.setItem('rb.board', saved);
    const one = await tab();
    localStorage.setItem('rb.board', '{"version":1,"name":"OTHER"}');
    tellOtherTabs();
    expect(one.said).toEqual(['MINE']);
    localStorage.setItem('rb.boards', '{"MINE":"{\\"version\\":1}"}');
    window.dispatchEvent(new StorageEvent('storage', { key: 'rb.boards', newValue: 'x' }));
    expect(shelf().MINE).toBe('{"version":1}');
    expect(shelf()[one.said[1]]).toContain('SAVED');
  });

  it('keeps one copy, however often the app updates itself', async () => {
    localStorage.setItem('rb.board', '{"version":1,"name":"MINE"}');
    const one = await tab();
    const two = await tab();
    two.write('EDITED');
    vi.advanceTimersByTime(300);
    tellOtherTabs();
    for (const bank of [1, 2, 3] as const) {
      one.store.set((s) => {
        s.session.activeBank = bank;
      });
      vi.advanceTimersByTime(300);
    }
    expect(Object.keys(shelf())).toEqual(['MINE (OTHER TAB)']);
    expect(one.said).toHaveLength(1);
    expect(slot()).toContain('EDITED');
  });

  it('says so when the copy cannot be kept either', async () => {
    const one = await tab();
    one.write('FROM TAB ONE');
    vi.advanceTimersByTime(300);
    const two = await tab();
    two.write('FROM TAB TWO');
    vi.advanceTimersByTime(300);
    refuseWritesTo(() => true);
    tellOtherTabs();
    expect(one.failed).toHaveBeenCalled();
    expect(one.said).toEqual([]);
  });
});

describe('the copy a moved tab keeps', () => {
  /** Two tabs, the first of which has lost the slot and keeps its board by name. */
  const moved = async () => {
    const one = await tab();
    one.write('ONE');
    vi.advanceTimersByTime(300);
    const two = await tab();
    two.write('TWO');
    vi.advanceTimersByTime(300);
    tellOtherTabs();
    const update = () => {
      one.store.set((s) => {
        s.session.activeBank = 1;
      });
      vi.advanceTimersByTime(300);
    };
    const replace = async (text: string) => {
      const { defaultBoard } = await import('../src/board/codec');
      const board = defaultBoard();
      board.pads[0].text = text;
      one.store.replace({ ...one.store.state, board });
      vi.advanceTimersByTime(300);
    };
    return { one, two, name: one.said[0], update, replace };
  };

  it('is never written over once someone has saved something else there', async () => {
    const { one, two, name, update } = await moved();
    two.write('IMPROVED');
    two.storage.saveLocal(name, two.store.state.board);
    update();
    expect(shelf()[name]).toContain('IMPROVED');
    one.write('ONE AGAIN');
    vi.advanceTimersByTime(300);
    expect(shelf()[name]).toContain('IMPROVED');
    expect(one.said).toHaveLength(2);
    expect(shelf()[one.said[1]]).toContain('ONE AGAIN');
  });

  it('stays deleted until the board is edited again', async () => {
    const { one, two, name, update } = await moved();
    expect(two.storage.deleteLocal(name)).toBe(true);
    update();
    expect(shelf()).toEqual({});
    one.write('ONE AGAIN');
    vi.advanceTimersByTime(300);
    expect(Object.values(shelf()).join()).toContain('ONE AGAIN');
  });

  it('is left as it was once it has been saved on purpose in the same tab', async () => {
    const { one, name } = await moved();
    one.write('GOOD VERSION');
    vi.advanceTimersByTime(300);
    one.storage.saveLocal(name, one.store.state.board);
    one.write('MESSING ABOUT');
    vi.advanceTimersByTime(300);
    expect(shelf()[name]).toContain('GOOD VERSION');
    expect(shelf()[one.said[1]]).toContain('MESSING ABOUT');
  });

  it('is left as it was once another tab has saved it on purpose, unchanged', async () => {
    const { one, two, name } = await moved();
    two.storage.saveLocal(name, two.storage.loadLocal(name)!);
    one.write('MESSING ABOUT');
    vi.advanceTimersByTime(300);
    expect(shelf()[name]).toContain('"ONE"');
    expect(shelf()[one.said[1]]).toContain('MESSING ABOUT');
  });

  it('is not taken for this tab’s own when another tab has since made one like it', async () => {
    const { one, two, name } = await moved();
    two.storage.deleteLocal(name);
    const three = await tab();
    three.write('ONE');
    localStorage.setItem('rb.board', '{"version":1,"name":"OTHER"}');
    vi.advanceTimersByTime(300);
    expect(three.said[0]).toBe(name);
    one.write('ONE LATER');
    vi.advanceTimersByTime(300);
    expect(shelf()[name]).toContain('"ONE"');
    expect(shelf()[one.said[1]]).toContain('ONE LATER');
  });

  it('is made again under a new name as soon as another tab saves over it', async () => {
    const { one, two, name } = await moved();
    two.write('IMPROVED');
    two.storage.saveLocal(name, two.store.state.board);
    window.dispatchEvent(new StorageEvent('storage', { key: 'rb.boards', newValue: 'x' }));
    expect(shelf()[name]).toContain('IMPROVED');
    expect(shelf()[one.said[1]]).toContain('"ONE"');
    window.dispatchEvent(new StorageEvent('storage', { key: 'rb.boards', newValue: 'x' }));
    expect(Object.keys(shelf())).toHaveLength(2);
  });

  it('survives a load, a new board or an import in that tab', async () => {
    const { one, name, replace } = await moved();
    await replace('LOADED');
    expect(shelf()[name]).toContain('"ONE"');
    one.write('LOADED AND EDITED');
    vi.advanceTimersByTime(300);
    expect(shelf()[name]).toContain('"ONE"');
    expect(shelf()[one.said[1]]).toContain('LOADED AND EDITED');
  });

  it('has the edit made a moment before the board was replaced', async () => {
    const { one, name, replace } = await moved();
    one.write('ONE, LAST EDIT');
    await replace('LOADED');
    expect(shelf()[name]).toContain('ONE, LAST EDIT');
  });

  it('is left as it was once another tab has loaded it', async () => {
    const { one, two, name } = await moved();
    two.store.replace({ ...two.store.state, board: two.storage.loadLocal(name)! });
    one.write('A NEWER WORK');
    vi.advanceTimersByTime(300);
    one.stop();
    expect(shelf()[name]).toContain('"ONE"');
    expect(shelf()[one.said[1]]).toContain('A NEWER WORK');
  });

  it('is left as it was once a link has been opened over the same board', async () => {
    const { one, two, name } = await moved();
    localStorage.setItem('rb.board', shelf()[name]);
    const { defaultBoard } = await import('../src/board/codec');
    const theirs = { ...defaultBoard(), name: 'THEIRS' };
    expect(two.storage.keepOwnBoard(theirs)).toEqual({ safe: true, name });
    one.write('ONE LATER');
    vi.advanceTimersByTime(300);
    expect(shelf()[name]).toContain('"ONE"');
    expect(shelf()[one.said[1]]).toContain('ONE LATER');
  });

  it('is left as it was once a tab that relied on it has closed', async () => {
    const { one, name } = await moved();
    localStorage.setItem('rb.board', shelf()[name]);
    const three = await tab();
    localStorage.setItem('rb.board', '{"version":1,"name":"OTHER"}');
    three.write('ONE');
    vi.advanceTimersByTime(300);
    expect(three.said).toEqual([name]);
    three.stop();
    one.write('ONE LATER');
    vi.advanceTimersByTime(300);
    expect(shelf()[name]).toContain('"ONE"');
  });

  it('is not shared by two tabs that held the same board', async () => {
    const { one, two, name } = await moved();
    const three = await tab();
    three.write('ONE');
    localStorage.setItem('rb.board', serializedAs(two));
    vi.advanceTimersByTime(300);
    one.write('ONE LATER');
    three.write('THREE LATER');
    vi.advanceTimersByTime(300);
    expect(shelf()[name]).toContain('"ONE"');
    expect(shelf()[one.said.at(-1)!]).toContain('ONE LATER');
    expect(three.said.at(-1)).not.toBe(name);
    expect(shelf()[three.said.at(-1)!]).toContain('THREE LATER');
  });

  it('is not made for a tab whose board the other one only rewrote', async () => {
    localStorage.setItem('rb.board', '{"version":1,"name":"MINE","tempo":120}');
    const one = await tab();
    const two = await tab();
    two.write('');
    vi.advanceTimersByTime(300);
    expect(slot()).not.toContain('tempo');
    tellOtherTabs();
    one.write('EDITED HERE');
    vi.advanceTimersByTime(300);
    expect(one.said).toEqual([]);
    expect(slot()).toContain('EDITED HERE');
  });
});

describe('a shared board arriving over your own', () => {
  const MINE = '{"version":1,"name":"MINE","tempo":93,"pads":{"p0":{"text":"MY WORDS"}}}';
  const shared = async (name = 'FROM A FRIEND') => {
    const { defaultBoard } = await import('../src/board/codec');
    return { ...defaultBoard(), name };
  };

  it('keeps your own under a name of its own', async () => {
    localStorage.setItem('rb.board', MINE);
    const { storage } = await openTab();
    const kept = storage.keepOwnBoard(await shared());
    expect(kept).toEqual({ safe: true, name: 'MINE (BEFORE LINK)' });
    expect(storage.loadLocal('MINE (BEFORE LINK)')?.pads[0].text).toBe('MY WORDS');
  });

  it('never writes over a board already on the shelf, and keeps one copy, not many', async () => {
    localStorage.setItem('rb.board', MINE);
    localStorage.setItem('rb.boards', JSON.stringify({ 'MINE (BEFORE LINK)': '{"version":1}' }));
    const { storage } = await openTab();
    expect(storage.keepOwnBoard(await shared()).name).toBe('MINE (BEFORE LINK) 2');
    expect(storage.keepOwnBoard(await shared()).name).toBe('MINE (BEFORE LINK) 2');
    expect(storage.listLocal()).toHaveLength(2);
  });

  it.each([
    ['', 'UNTITLED (BEFORE LINK)'],
    [' MINE', 'MINE (BEFORE LINK)'],
    ['   ', 'UNTITLED (BEFORE LINK)'],
  ])('gives a board called "%s" a name that can be loaded and deleted', async (name, kept) => {
    localStorage.setItem('rb.board', JSON.stringify({ version: 1, name, tempo: 93 }));
    const { storage } = await openTab();
    expect(storage.keepOwnBoard(await shared()).name).toBe(kept);
    expect(storage.loadLocal(kept)?.tempo).toBe(93);
    expect(storage.deleteLocal(kept)).toBe(true);
  });

  it('does not take damaged text in the slot for a blank board on the shelf', async () => {
    const damaged = '{"version":1,"name":"MINE","pads":{"p0":{"te';
    localStorage.setItem('rb.board', damaged);
    localStorage.setItem('rb.boards', JSON.stringify({ EMPTY: '{"version":1}' }));
    const { storage } = await openTab();
    const { safe, name } = storage.keepOwnBoard(await shared());
    expect(safe).toBe(true);
    expect(name).not.toBe('EMPTY');
    expect(shelf()[name!]).toBe(damaged);
  });

  it('keeps nothing when there is nothing of yours to lose', async () => {
    const { storage } = await openTab();
    const { serializeBoard, defaultBoard } = await import('../src/board/codec');
    expect(storage.keepOwnBoard(await shared())).toEqual({ safe: true, name: null });
    for (const board of [await shared(), defaultBoard()]) {
      localStorage.setItem('rb.board', serializeBoard(board));
      expect(storage.keepOwnBoard(await shared())).toEqual({ safe: true, name: null });
    }
    expect(storage.listLocal()).toEqual([]);
  });

  it('says when it could not be kept', async () => {
    localStorage.setItem('rb.board', MINE);
    const { storage } = await openTab();
    refuseWritesTo(() => true);
    expect(storage.keepOwnBoard(await shared())).toEqual({ safe: false, name: null });
  });
});

describe('a damaged autosave slot', () => {
  it('is put aside before anything is written over it', async () => {
    localStorage.setItem('rb.board', '{"version":1,"name":"MI');
    const { storage, write } = await tab();
    expect(storage.putDamagedSlotAside()).toBe('kept');
    write('NEW WORK');
    vi.advanceTimersByTime(300);
    expect(slot()).toContain('NEW WORK');
    expect(localStorage.getItem('rb.board.damaged')).toBe('{"version":1,"name":"MI');
  });

  it.each(['', '{"version":1}'])('is not seen in %j', async (text) => {
    if (text) localStorage.setItem('rb.board', text);
    const { storage } = await tab();
    expect(storage.putDamagedSlotAside()).toBe('nothing');
    expect(localStorage.getItem('rb.board.damaged')).toBeNull();
  });
});
