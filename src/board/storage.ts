/**
/**
 * Where a board lives between visits: the autosave slot, the named-board
 * shelf, and the .namshub.json file on disk.
 *
 * Three rules hold throughout:
 *
 *  1. Only the board is ever written. `AppState.session` (playing, latches,
 *     per-pad runtime flags, open drawers) is ephemeral, and persisting it
 *     would resurrect a stale "rendering" spinner or a stuck latch on the next
 *     load. Everything that leaves this module goes through `serializeBoard`,
 *     which sees the board alone.
 *  2. localStorage can fail. It is absent in workers, throws in some privacy
 *     modes, and hits quota when full, so every access is wrapped and the
 *     write paths return a boolean instead of throwing. A failed save must not
 *     take the app down; the next autosave tick tries again.
 *  3. Anything read back is untrusted. Files, hand-edited payloads and blobs
 *     left by older versions all go through the codec's `deserializeBoard`,
 *     which merges over defaults and never throws.
 *
 * `startAutosave` debounces because the store emits on every keystroke and
 * slider drag, and serializing 64 pads on each would be the most expensive
 * thing in the app. 250 ms is short enough that a tab closed right after an
 * edit keeps it, long enough that a drag costs one write.
 */

import { serializeBoard, deserializeBoard } from './codec';
import type { Board, Store } from '../state';

/** Autosave slot: the board restored on a plain reload. */
const AUTOSAVE_KEY = 'rb.board';
/** Named boards, stored as one JSON object of name → serialized board. */
const BOARDS_KEY = 'rb.boards';
/** Quiet period after the last edit before the autosave write. */
const AUTOSAVE_DEBOUNCE_MS = 250;
/** Double extension so the format is obvious and the JSON still opens anywhere. */
const FILE_EXT = '.namshub.json';

/** localStorage, or null when it is missing or access itself throws. */
function storage(): Storage | null {
  try {
    if (typeof localStorage === 'undefined') return null;
    return localStorage;
  } catch {
    return null;
  }
}

function readKey(key: string): string | null {
  const ls = storage();
  if (!ls) return null;
  try {
    return ls.getItem(key);
  } catch {
    return null;
  }
}

function writeKey(key: string, value: string): boolean {
  const ls = storage();
  if (!ls) return false;
  try {
    ls.setItem(key, value);
    return true;
  } catch {
    return false; // quota exceeded / storage disabled
  }
}

function removeKey(key: string): boolean {
  const ls = storage();
  if (!ls) return false;
  try {
    ls.removeItem(key);
    return true;
  } catch {
    return false;
  }
}

/** Write the board to the autosave slot. False if storage refused it. */
export function saveAutosave(board: Board): boolean {
  return writeKey(AUTOSAVE_KEY, serializeBoard(board));
}

/** The autosaved board, or null when there is nothing (usable) to restore. */
export function loadAutosave(): Board | null {
  const raw = readKey(AUTOSAVE_KEY);
  if (!raw) return null;
  return deserializeBoard(raw);
}

/**
 * Forget the autosaved board, so the next load is treated as a first visit.
 * NEW BOARD does not call this: it replaces the board and lets the autosave
 * overwrite the slot, because an empty slot reloads as a filled first-visit
 * board, not a blank one. See `newBoard` in app/actions.ts.
 */
export function clearAutosave(): boolean {
  return removeKey(AUTOSAVE_KEY);
}

/**
 * Persist the board on every change, debounced.
 *
 * The timer reads `store.state.board` when it fires rather than closing over
 * the board it was armed with, so a coalesced burst saves the final value.
 * Returns an unsubscribe that also cancels the pending write; otherwise a
 * stopped autosave could still land one last save after teardown.
 *
 * The store emits for session changes as well as board changes (the sequencer
 * alone emits on every step while playing), so an unchanged board is not
 * rewritten. "Unchanged" is decided against the slot itself, not a remembered
 * copy of the last write: a remembered baseline goes stale the moment anything
 * else touches `rb.board` (a `clearAutosave`, a `saveAutosave`
 * from elsewhere, another tab, the user clearing site data), and a stale
 * baseline skips a write the slot needs. Re-reading costs one `getItem` per
 * flush, far less than the `serializeBoard` above it, and cannot drift. A
 * write lost to quota leaves the slot unchanged, so the next flush retries.
 */
export function startAutosave(
  store: Store,
  delayMs: number = AUTOSAVE_DEBOUNCE_MS,
  onFail?: () => void,
): () => void {
  let timer: ReturnType<typeof setTimeout> | null = null;
  const unsubscribe = store.subscribe(() => {
    if (timer !== null) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      const json = serializeBoard(store.state.board);
      // A refused write means the work is gone on reload, so tell the caller.
      // Quota and privacy modes both land here.
      if (json !== readKey(AUTOSAVE_KEY) && !writeKey(AUTOSAVE_KEY, json)) onFail?.();
    }, delayMs);
  });
  return () => {
    unsubscribe();
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  };
}

/**
 * The shelf in memory: a prototype-less object, so a board's name is only ever
 * an own key. A plain `{}` routes `map['__proto__'] = ...` through the
 * prototype setter (the save reports success and stores nothing) and answers
 * `'constructor' in map` from Object.prototype. Still an object rather than a
 * Map, so `JSON.stringify` writes exactly the flat `rb.boards` shape older
 * builds wrote and read.
 */
type BoardMap = Record<string, string>;

function emptyMap(): BoardMap {
  return Object.create(null) as BoardMap;
}

/** The name → serialized-board map; empty for absent, corrupt or hostile blobs. */
function readMap(): BoardMap {
  const raw = readKey(BOARDS_KEY);
  if (!raw) return emptyMap();
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return emptyMap();
    const out = emptyMap();
    // `JSON.parse` defines `"__proto__"` as an own key, so it arrives here like
    // any other name, and the prototype-less `out` keeps it that way.
    for (const [name, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof value === 'string') out[name] = value;
    }
    return out;
  } catch {
    return emptyMap();
  }
}

function writeMap(map: BoardMap): boolean {
  return writeKey(BOARDS_KEY, JSON.stringify(map));
}

/** Save under `name` (trimmed), replacing any board already there. */
export function saveLocal(name: string, board: Board): boolean {
  const key = typeof name === 'string' ? name.trim() : '';
  if (!key) return false;
  const map = readMap();
  map[key] = serializeBoard(board);
  return writeMap(map);
}

/** The named board, or null when the name is unknown. */
export function loadLocal(name: string): Board | null {
  const key = typeof name === 'string' ? name.trim() : '';
  if (!key) return null;
  const map = readMap();
  return Object.hasOwn(map, key) ? deserializeBoard(map[key]) : null;
}

/** Saved names, alphabetical, which is the order the picker shows them in. */
export function listLocal(): string[] {
  return Object.keys(readMap()).sort((a, b) => a.localeCompare(b));
}

/** Remove a named board. False when the name was not there (or the write failed). */
export function deleteLocal(name: string): boolean {
  const key = typeof name === 'string' ? name.trim() : '';
  if (!key) return false;
  const map = readMap();
  if (!Object.hasOwn(map, key)) return false;
  delete map[key];
  return writeMap(map);
}

/** `<slugified board name>.namshub.json`, safe on every filesystem. */
export function boardFileName(board: Board): string {
  const slug = String(board?.name ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return `${slug || 'untitled'}${FILE_EXT}`;
}

/**
 * Hand the serialized board to the browser as a download.
 *
 * The object URL is revoked on a timer rather than immediately: Safari and
 * Firefox read it asynchronously after the click, and revoking too early
 * produces an empty file. Wrapped because a headless or download-blocked
 * context has no `createObjectURL`, and exporting is not worth throwing over.
 * False means nothing was handed over, so the caller can say so instead of
 * leaving the user hunting for a file that never arrived.
 */
export function exportBoardFile(board: Board): boolean {
  try {
    const blob = new Blob([serializeBoard(board)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = boardFileName(board);
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 4000);
    return true;
  } catch {
    // No object URLs, no DOM, or the download was blocked. Reported rather than
    // swallowed: a skipped export looks the same as a download the user has not
    // found yet.
    return false;
  }
}

/**
 * `Blob.text()` where it exists, `FileReader` where it does not (older Safari,
 * and jsdom, whose File implements neither text() nor arrayBuffer()).
 */
function readText(file: File): Promise<string> {
  if (typeof file?.text === 'function') return file.text();
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result ?? ''));
    reader.onerror = () => reject(reader.error ?? new Error('unreadable'));
    reader.onabort = () => reject(reader.error ?? new Error('aborted'));
    reader.readAsText(file);
  });
}

/**
 * Read a `.namshub.json` file back into a board.
 *
 * Null means "this was not a board file": unreadable, empty, unparseable, or
 * JSON that is not an object. Anything that is an object goes to the codec,
 * which clamps and fills it, so a partial or hand-edited file still loads.
 */
export async function importBoardFile(file: File): Promise<Board | null> {
  try {
    const text = await readText(file);
    if (typeof text !== 'string' || !text.trim()) return null;
    const parsed: unknown = JSON.parse(text);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null;
    return deserializeBoard(text);
  } catch {
    return null;
  }
}
