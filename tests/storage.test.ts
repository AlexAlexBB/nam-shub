import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Store, defaultState } from '../src/state';
import {
  startAutosave,
  loadAutosave,
  saveAutosave,
  clearAutosave,
  saveLocal,
  loadLocal,
  listLocal,
  deleteLocal,
  exportBoardFile,
  importBoardFile,
  boardFileName,
} from '../src/board/storage';
import { defaultBoard, normalizeBoard, serializeBoard } from '../src/board/codec';

beforeEach(() => {
  localStorage.clear();
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('storage', () => {
  it('autosaves the board (not the session) after a debounce', () => {
    const store = new Store(defaultState());
    const stop = startAutosave(store);
    store.set((s) => {
      s.board.tempo = 99;
      s.session.editLatch = true;
    });
    vi.advanceTimersByTime(300);
    const back = loadAutosave();
    expect(back?.tempo).toBe(99);
    expect(JSON.stringify(localStorage.getItem('rb.board'))).not.toContain('editLatch');
    stop();
  });
  it('named boards CRUD round-trips', () => {
    const store = new Store(defaultState());
    store.state.board.pads[0].text = 'saved!';
    expect(saveLocal('mine', store.state.board)).toBe(true);
    expect(listLocal()).toEqual(['mine']);
    expect(loadLocal('mine')?.pads[0].text).toBe('saved!');
    expect(deleteLocal('mine')).toBe(true);
    expect(listLocal()).toEqual([]);
  });
  it('survives quota errors', () => {
    const orig = Storage.prototype.setItem;
    Storage.prototype.setItem = () => {
      throw new Error('quota');
    };
    expect(saveLocal('x', defaultState().board)).toBe(false);
    Storage.prototype.setItem = orig;
  });
});

describe('startAutosave', () => {
  it('writes nothing before the debounce elapses', () => {
    const store = new Store(defaultState());
    const stop = startAutosave(store);
    store.set((s) => {
      s.board.tempo = 140;
    });
    vi.advanceTimersByTime(200);
    expect(localStorage.getItem('rb.board')).toBeNull();
    vi.advanceTimersByTime(100);
    expect(loadAutosave()?.tempo).toBe(140);
    stop();
  });

  it('coalesces a burst of edits into a single write', () => {
    const store = new Store(defaultState());
    const spy = vi.spyOn(Storage.prototype, 'setItem');
    const stop = startAutosave(store);
    for (let i = 0; i < 20; i++) {
      store.set((s) => {
        s.board.tempo = 100 + i;
      });
      vi.advanceTimersByTime(10);
    }
    vi.advanceTimersByTime(300);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(loadAutosave()?.tempo).toBe(119); // the last value, not the first
    stop();
  });

  it('does not rewrite the board when only session state changed', () => {
    const store = new Store(defaultState());
    const stop = startAutosave(store);
    store.set((s) => {
      s.board.tempo = 111;
    });
    vi.advanceTimersByTime(300);
    const spy = vi.spyOn(Storage.prototype, 'setItem');
    store.set((s) => {
      s.session.playing = true;
    }); // sequencer tick, drawer, latch…
    vi.advanceTimersByTime(300);
    expect(spy).not.toHaveBeenCalled();
    store.set((s) => {
      s.board.tempo = 112;
    }); // a real edit still writes
    vi.advanceTimersByTime(300);
    expect(spy).toHaveBeenCalledTimes(1);
    stop();
  });

  // The skip above is only safe if "what we last wrote" cannot drift from what
  // is actually in the slot. Anything else may write to rb.board between two
  // flushes, and the next flush has to notice.
  it('rewrites unchanged content after clearAutosave emptied the slot', () => {
    const store = new Store(defaultState());
    const stop = startAutosave(store);
    store.set((s) => {
      s.board.tempo = 99;
    });
    vi.advanceTimersByTime(300);
    expect(loadAutosave()?.tempo).toBe(99);

    expect(clearAutosave()).toBe(true);
    expect(localStorage.getItem('rb.board')).toBeNull();

    // Away and back inside one debounce window: the flush sees the same bytes
    // it last wrote, but the slot is empty, so it must still write.
    store.set((s) => {
      s.board.tempo = 120;
    });
    store.set((s) => {
      s.board.tempo = 99;
    });
    vi.advanceTimersByTime(300);

    expect(localStorage.getItem('rb.board')).not.toBeNull();
    expect(loadAutosave()?.tempo).toBe(99);
    stop();
  });

  it('rewrites unchanged content after saveAutosave replaced the slot', () => {
    const store = new Store(defaultState());
    const stop = startAutosave(store);
    store.set((s) => {
      s.board.tempo = 99;
    });
    vi.advanceTimersByTime(300);

    const other = defaultBoard();
    other.tempo = 200;
    expect(saveAutosave(other)).toBe(true); // someone else's board now in the slot

    store.set((s) => {
      s.board.tempo = 120;
    });
    store.set((s) => {
      s.board.tempo = 99;
    });
    vi.advanceTimersByTime(300);

    expect(loadAutosave()?.tempo).toBe(99); // the live store wins, not the 200
    stop();
  });

  it('rewrites unchanged content after another tab cleared the slot', () => {
    const store = new Store(defaultState());
    const stop = startAutosave(store);
    store.set((s) => {
      s.board.tempo = 99;
    });
    vi.advanceTimersByTime(300);

    localStorage.removeItem('rb.board'); // a writer that never called our API

    store.set((s) => {
      s.board.tempo = 120;
    });
    store.set((s) => {
      s.board.tempo = 99;
    });
    vi.advanceTimersByTime(300);

    expect(loadAutosave()?.tempo).toBe(99);
    stop();
  });

  it('stop() unsubscribes and cancels a pending write', () => {
    const store = new Store(defaultState());
    const stop = startAutosave(store);
    store.set((s) => {
      s.board.tempo = 77;
    });
    vi.advanceTimersByTime(100); // timer armed, not yet fired
    stop();
    vi.advanceTimersByTime(1000);
    expect(localStorage.getItem('rb.board')).toBeNull();
    store.set((s) => {
      s.board.tempo = 88;
    }); // later edits are ignored too
    vi.advanceTimersByTime(1000);
    expect(localStorage.getItem('rb.board')).toBeNull();
  });

  it('never persists session state', () => {
    const store = new Store(defaultState());
    const stop = startAutosave(store);
    store.set((s) => {
      s.board.name = 'DEPARTURES';
      s.session.editLatch = true;
      s.session.playing = true;
      s.session.selectedPadId = 'p3';
      s.session.padRuntime['p3'] = { rendering: true, stale: false, queued: false };
    });
    vi.advanceTimersByTime(300);
    const raw = localStorage.getItem('rb.board') ?? '';
    expect(raw).toContain('DEPARTURES');
    for (const leak of ['session', 'editLatch', 'playing', 'padRuntime', 'selectedPadId']) {
      expect(raw).not.toContain(leak);
    }
    stop();
  });

  it('keeps running when a write fails', () => {
    const store = new Store(defaultState());
    const stop = startAutosave(store);
    const orig = Storage.prototype.setItem;
    Storage.prototype.setItem = () => {
      throw new Error('quota');
    };
    store.set((s) => {
      s.board.tempo = 60;
    });
    expect(() => vi.advanceTimersByTime(300)).not.toThrow();
    Storage.prototype.setItem = orig;
    store.set((s) => {
      s.board.tempo = 150;
    }); // recovers once storage works again
    vi.advanceTimersByTime(300);
    expect(loadAutosave()?.tempo).toBe(150);
    stop();
  });
});

describe('loadAutosave', () => {
  it('is null when nothing was ever saved', () => {
    expect(loadAutosave()).toBeNull();
  });

  it('round-trips through saveAutosave and clears', () => {
    const b = defaultBoard();
    b.tempo = 88;
    b.pads[5].text = 'stand clear';
    expect(saveAutosave(b)).toBe(true);
    expect(loadAutosave()).toEqual(normalizeBoard(b));
    expect(clearAutosave()).toBe(true);
    expect(loadAutosave()).toBeNull();
  });

  it('falls back to a whole board on corrupt or hostile payloads', () => {
    for (const junk of ['{{{{', 'null', '[1,2,3]', '{"tempo":99999,"pads":"no"}']) {
      localStorage.setItem('rb.board', junk);
      const b = loadAutosave();
      expect(b).not.toBeNull();
      expect(b!.pads.length).toBe(64);
      expect(b!.tempo).toBeLessThanOrEqual(300);
    }
  });

  it('is null when localStorage itself is unavailable', () => {
    const orig = Storage.prototype.getItem;
    Storage.prototype.getItem = () => {
      throw new Error('disabled');
    };
    expect(loadAutosave()).toBeNull();
    Storage.prototype.getItem = orig;
  });
});

describe('named boards', () => {
  it('holds several boards under rb.boards and sorts the list', () => {
    const b = defaultBoard();
    b.tempo = 101;
    expect(saveLocal('zulu', b)).toBe(true);
    expect(saveLocal('alpha', b)).toBe(true);
    expect(saveLocal('mike', b)).toBe(true);
    expect(listLocal()).toEqual(['alpha', 'mike', 'zulu']);
    expect(localStorage.getItem('rb.boards')).not.toBeNull();
    expect(loadLocal('mike')?.tempo).toBe(101);
  });

  it('overwrites a board saved under the same name', () => {
    const first = defaultBoard();
    first.pads[0].text = 'one';
    const second = defaultBoard();
    second.pads[0].text = 'two';
    saveLocal('slot', first);
    saveLocal('slot', second);
    expect(listLocal()).toEqual(['slot']);
    expect(loadLocal('slot')?.pads[0].text).toBe('two');
  });

  it('trims names and rejects blank ones', () => {
    expect(saveLocal('  spaced  ', defaultBoard())).toBe(true);
    expect(listLocal()).toEqual(['spaced']);
    expect(loadLocal('  spaced  ')).not.toBeNull();
    expect(saveLocal('', defaultBoard())).toBe(false);
    expect(saveLocal('   ', defaultBoard())).toBe(false);
    expect(listLocal()).toEqual(['spaced']);
  });

  it('returns null for a board that is not there', () => {
    expect(loadLocal('ghost')).toBeNull();
    saveLocal('real', defaultBoard());
    expect(loadLocal('ghost')).toBeNull();
  });

  it('deleteLocal is false for an unknown name and leaves the rest alone', () => {
    saveLocal('keep', defaultBoard());
    expect(deleteLocal('ghost')).toBe(false);
    expect(listLocal()).toEqual(['keep']);
  });

  // The shelf used to be a plain object, so `__proto__` hit the prototype
  // setter (save reported success and stored nothing) and `constructor` was
  // "in" every map, inherited from Object.prototype.
  it('stores, lists, loads and deletes names that collide with Object.prototype', () => {
    const b = defaultBoard();
    b.pads[0].text = 'proto line';
    for (const name of ['__proto__', 'constructor', 'toString', 'hasOwnProperty']) {
      expect(saveLocal(name, b), name).toBe(true);
      expect(listLocal(), name).toContain(name);
      expect(loadLocal(name)?.pads[0].text, name).toBe('proto line');
    }
    expect(listLocal()).toHaveLength(4);
    expect(deleteLocal('__proto__')).toBe(true);
    expect(deleteLocal('constructor')).toBe(true);
    expect(listLocal()).toEqual(['hasOwnProperty', 'toString']);
  });

  it('does not report inherited names as saved boards', () => {
    saveLocal('keep', defaultBoard());
    for (const name of ['constructor', 'toString', '__proto__', 'valueOf']) {
      expect(loadLocal(name), name).toBeNull();
      expect(deleteLocal(name), name).toBe(false);
    }
    expect(listLocal()).toEqual(['keep']);
  });

  it('writes a __proto__ board as an ordinary key in the same JSON shape', () => {
    const b = defaultBoard();
    expect(saveLocal('__proto__', b)).toBe(true);
    expect(saveLocal('plain', b)).toBe(true);
    // Byte-compatible with what older builds wrote and read: one flat object.
    expect(localStorage.getItem('rb.boards')).toBe(
      `{"__proto__":${JSON.stringify(serializeBoard(b))},"plain":${JSON.stringify(serializeBoard(b))}}`,
    );
    // And a blob that already holds the key, written by hand or another build,
    // reads back as a board rather than as a prototype.
    localStorage.setItem('rb.boards', `{"__proto__":${JSON.stringify(serializeBoard(b))}}`);
    expect(listLocal()).toEqual(['__proto__']);
    expect(loadLocal('__proto__')).not.toBeNull();
  });

  it('survives a corrupt rb.boards blob', () => {
    for (const junk of ['not json at all', '[1,2,3]', 'null', '{"ok":42}']) {
      localStorage.setItem('rb.boards', junk);
      expect(() => listLocal()).not.toThrow();
      expect(loadLocal('anything')).toBeNull();
      expect(deleteLocal('anything')).toBe(false);
    }
    // A corrupt map is replaced, not appended to.
    localStorage.setItem('rb.boards', 'not json at all');
    expect(saveLocal('fresh', defaultBoard())).toBe(true);
    expect(listLocal()).toEqual(['fresh']);
  });

  it('reads back a board saved by a previous session', () => {
    const b = defaultBoard();
    b.name = 'PLATFORM 9';
    b.pads[2].text = 'mind the gap';
    localStorage.setItem('rb.boards', JSON.stringify({ prior: serializeBoard(b) }));
    expect(listLocal()).toEqual(['prior']);
    expect(loadLocal('prior')).toEqual(normalizeBoard(b));
  });

  it('is inert when localStorage is unavailable', () => {
    const get = Storage.prototype.getItem;
    const set = Storage.prototype.setItem;
    Storage.prototype.getItem = () => {
      throw new Error('disabled');
    };
    Storage.prototype.setItem = () => {
      throw new Error('disabled');
    };
    expect(listLocal()).toEqual([]);
    expect(loadLocal('x')).toBeNull();
    expect(saveLocal('x', defaultBoard())).toBe(false);
    expect(deleteLocal('x')).toBe(false);
    Storage.prototype.getItem = get;
    Storage.prototype.setItem = set;
  });
});

/** Capture what exportBoardFile hands to the browser without navigating jsdom. */
function captureExport(run: () => void): { blob: Blob | null; filename: string; clicks: number } {
  const anchor = document.createElement('a');
  let clicks = 0;
  anchor.click = () => {
    clicks++;
  };
  const realCreate = document.createElement.bind(document);
  vi.spyOn(document, 'createElement').mockImplementation(
    (tag: string) => (tag === 'a' ? anchor : realCreate(tag)) as HTMLElement,
  );
  const url = URL as unknown as Record<string, unknown>;
  const origCreate = url.createObjectURL;
  const origRevoke = url.revokeObjectURL;
  let blob: Blob | null = null;
  url.createObjectURL = (b: Blob) => {
    blob = b;
    return 'blob:rb-test';
  };
  url.revokeObjectURL = () => {};
  try {
    run();
  } finally {
    url.createObjectURL = origCreate;
    url.revokeObjectURL = origRevoke;
  }
  return { blob, filename: anchor.download, clicks };
}

/** jsdom's Blob implements neither text() nor arrayBuffer(); FileReader it is. */
const blobText = (blob: Blob): Promise<string> =>
  new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result ?? ''));
    reader.onerror = () => reject(reader.error);
    reader.readAsText(blob);
  });

describe('boardFileName', () => {
  it('slugifies the board name and keeps the extension', () => {
    const b = defaultBoard();
    expect(boardFileName(b)).toBe('untitled.namshub.json');
    b.name = 'PLATFORM 4 / NORTH';
    expect(boardFileName(b)).toBe('platform-4-north.namshub.json');
    b.name = '   ';
    expect(boardFileName(b)).toBe('untitled.namshub.json');
    b.name = '???';
    expect(boardFileName(b)).toBe('untitled.namshub.json');
  });
});

describe('exportBoardFile', () => {
  it('downloads the serialized board under <board-name>.namshub.json', async () => {
    vi.useRealTimers();
    const b = defaultBoard();
    b.name = 'NIGHT SHIFT';
    b.pads[1].text = 'doors closing';
    const { blob, filename, clicks } = captureExport(() => exportBoardFile(b));
    expect(clicks).toBe(1);
    expect(filename).toBe('night-shift.namshub.json');
    expect(blob).not.toBeNull();
    expect(blob!.type).toContain('json');
    expect(await blobText(blob!)).toBe(serializeBoard(b));
  });

  it('does not throw when object URLs are unavailable', () => {
    const url = URL as unknown as Record<string, unknown>;
    const orig = url.createObjectURL;
    url.createObjectURL = undefined;
    expect(() => exportBoardFile(defaultBoard())).not.toThrow();
    url.createObjectURL = orig;
  });
});

describe('importBoardFile', () => {
  const asFile = (text: string, name = 'board.namshub.json') =>
    new File([text], name, { type: 'application/json' });

  it('round-trips a file written by exportBoardFile', async () => {
    vi.useRealTimers();
    const b = defaultBoard();
    b.name = 'DEPOT';
    b.tempo = 143;
    b.pads[9].text = 'unit nine reporting';
    b.pattern.rows['p9'] = Array(16).fill(false);
    b.pattern.rows['p9'][3] = true;
    const { blob } = captureExport(() => exportBoardFile(b));
    const back = await importBoardFile(new File([blob!], 'x.namshub.json'));
    expect(back).toEqual(normalizeBoard(b));
  });

  it('normalizes a hand-written partial file', async () => {
    vi.useRealTimers();
    const back = await importBoardFile(asFile('{"tempo":170,"pads":{"p0":{"text":"hi"}}}'));
    expect(back!.tempo).toBe(170);
    expect(back!.pads.length).toBe(64);
    expect(back!.pads[0].text).toBe('hi');
  });

  it('clamps hostile values instead of trusting them', async () => {
    vi.useRealTimers();
    const back = await importBoardFile(
      asFile('{"tempo":99999,"masterGain":50,"pattern":{"stepCount":900}}'),
    );
    expect(back!.tempo).toBe(300);
    expect(back!.masterGain).toBe(1);
    expect(back!.pattern.stepCount).toBe(256); // the ceiling, not the default
  });

  it('is null for junk, empty and non-object payloads', async () => {
    vi.useRealTimers();
    for (const junk of ['', '   ', '{{{{', 'null', '[1,2,3]', '"a string"', '42']) {
      expect(await importBoardFile(asFile(junk))).toBeNull();
    }
  });

  it('is null when the read is aborted rather than hanging', async () => {
    vi.useRealTimers();
    class AbortingReader {
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      onabort: (() => void) | null = null;
      error: unknown = null;
      result: unknown = null;
      readAsText(): void {
        setTimeout(() => this.onabort?.(), 0);
      }
    }
    vi.stubGlobal('FileReader', AbortingReader); // unstubbed in afterEach, even on timeout
    await expect(importBoardFile(asFile('{"tempo":90}'))).resolves.toBeNull();
  });

  it('is null when the file cannot be read', async () => {
    vi.useRealTimers();
    const broken = { text: () => Promise.reject(new Error('unreadable')) } as unknown as File;
    await expect(importBoardFile(broken)).resolves.toBeNull();
    await expect(importBoardFile(undefined as unknown as File)).resolves.toBeNull();
  });
});

/* A refused write is reported, not swallowed. */

describe('startAutosave reports a refused write', () => {
  it('calls onFail when localStorage will not take the board', () => {
    const store = new Store(defaultState());
    const failures: number[] = [];
    // Quota exceeded / privacy mode: setItem throws rather than returning.
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('QuotaExceededError');
    });

    const stop = startAutosave(store, 250, () => failures.push(1));
    store.set((s) => {
      s.board.tempo = 133;
    });
    vi.advanceTimersByTime(300);

    expect(failures).toHaveLength(1);
    stop();
  });

  it('stays quiet when the write lands', () => {
    const store = new Store(defaultState());
    const failures: number[] = [];
    const stop = startAutosave(store, 250, () => failures.push(1));
    store.set((s) => {
      s.board.tempo = 134;
    });
    vi.advanceTimersByTime(300);
    expect(failures).toEqual([]);
    expect(loadAutosave()?.tempo).toBe(134);
    stop();
  });
});

describe('exportBoardFile reports whether it handed anything over', () => {
  it('returns true on a normal export', () => {
    // jsdom ships no object URLs, so the success path has to be stood up.
    let result = false;
    captureExport(() => {
      result = exportBoardFile(defaultBoard());
    });
    expect(result).toBe(true);
  });

  it('returns false when the browser refuses, instead of failing silently', () => {
    // No object URLs: a headless or download-blocked context. Swallowing this
    // would leave the user hunting for a file that never arrived.
    vi.stubGlobal('URL', {
      ...URL,
      createObjectURL: () => {
        throw new Error('blocked');
      },
    });
    expect(exportBoardFile(defaultBoard())).toBe(false);
  });
});
