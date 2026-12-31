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
 * thing in the app. A drag costs one write, and a page that is closed or hidden
 * inside that quiet period is saved on its way out.
 */

import { serializeBoard, deserializeBoard, defaultBoard } from './codec';
import type { Board, Store } from '../state';

/** Autosave slot: the board restored on a plain reload. */
const AUTOSAVE_KEY = 'rb.board';
/** Named boards, stored as one JSON object of name → serialized board. */
const BOARDS_KEY = 'rb.boards';
/** Which tab made each automatic copy on the shelf, as one JSON object of name → tab. */
const KEPT_KEY = 'rb.kept';
/** Added to a key to put its unreadable contents aside. */
const DAMAGED = '.damaged';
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

/**
 * What the autosave slot held when this tab last read or wrote it. Finding
 * anything else there means another tab has written it since.
 */
let lastSeen: string | null = null;

function writeSlot(json: string): boolean {
  if (!writeKey(AUTOSAVE_KEY, json)) return false;
  lastSeen = json;
  return true;
}

/** Write the board to the autosave slot. False if storage refused it. */
export function saveAutosave(board: Board): boolean {
  return writeSlot(serializeBoard(board));
}

/** The autosaved board, or null when there is nothing (usable) to restore. */
export function loadAutosave(): Board | null {
  const raw = readKey(AUTOSAVE_KEY);
  lastSeen = raw;
  if (!raw) return null;
  return deserializeBoard(raw);
}

/**
 * If the autosave slot holds text that is not a board, put a copy of it aside:
 * it opens as a blank board, which the next edit saves over it. `no room` means
 * storage would not take the copy, and then the slot must not be written.
 */
export function putDamagedSlotAside(): 'nothing' | 'kept' | 'no room' {
  const raw = readKey(AUTOSAVE_KEY);
  if (!raw) return 'nothing';
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) return 'nothing';
  } catch {
    // Not even JSON.
  }
  return putAside(AUTOSAVE_KEY) ? 'kept' : 'no room';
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
 * Before a shared board takes the autosave slot, put the board already there on
 * the shelf under a name of its own. It may be work nobody has saved, and the
 * slot is its only copy.
 *
 * `name` is where it went, or null when there was nothing to lose: an empty
 * slot, a blank board, or the shared board itself. `safe` is false when storage
 * would not take the copy, and then the slot must not be written.
 */
export function keepOwnBoard(shared: Board): { safe: boolean; name: string | null } {
  const raw = readKey(AUTOSAVE_KEY);
  lastSeen = raw;
  if (!raw) return { safe: true, name: null };
  if (raw === serializeBoard(shared) || isBlank(raw)) return { safe: true, name: null };
  const copy = shelve(raw, nameFor(deserializeBoard(raw), 'BEFORE LINK'));
  return { safe: copy !== null, name: copy?.name ?? null };
}

/**
 * Persist the board on every change, debounced, and at once when the page is
 * hidden or closed.
 *
 * The write reads the board when it happens rather than closing over a copy of
 * it from when it was armed, so a coalesced burst saves the final value.
 * Returns an unsubscribe that also cancels the pending write; otherwise a
 * stopped autosave could still land one last save after teardown.
 *
 * The store emits for session changes as well as board changes, so an unchanged
 * board is not rewritten. "Unchanged" is decided against the slot itself, not a
 * remembered copy of the last write: a remembered baseline goes stale the
 * moment anything else touches `rb.board`, and a stale baseline skips a write
 * the slot needs. A write lost to quota leaves the slot unchanged, so the next
 * flush retries.
 *
 * There is one slot and there can be several tabs. A tab that finds another's
 * board in the slot leaves it alone and never writes there again. It keeps its
 * own board on the shelf instead, edited or not, because the slot may have been
 * its only copy. `onMoved` is told the name.
 *
 * An entry this tab made for the board on screen follows that board's edits.
 * Any other entry is not this tab's to write: one that was there already, one
 * someone has since saved to, changed or deleted, or the one made for a board
 * that has been replaced. The next edit then gets an entry of its own.
 */
export function startAutosave(
  store: Store,
  delayMs: number = AUTOSAVE_DEBOUNCE_MS,
  onFail?: () => void,
  onMoved?: (name: string) => void,
): () => void {
  let timer: ReturnType<typeof setTimeout> | null = null;
  let current = store.state.board;
  /** Another tab has the slot now. */
  let displaced = false;
  /**
   * Where the board on screen is kept once this tab is displaced, and the text
   * it was kept with. `mark` is what KEPT_KEY says for as long as the entry is
   * this tab's to write, or null when the entry was there already.
   */
  let kept: { name: string; json: string; mark: string | null } | null = null;
  let told = false;

  const keepOnShelf = (json: string): void => {
    if (kept !== null) {
      const map = readMap();
      const held = Object.hasOwn(map, kept.name) ? map[kept.name] : null;
      if (json === kept.json) {
        // Deleted by someone who did not want it: leave it so until an edit.
        if (held === json || held === null) return;
      } else if (kept.mark !== null && held === kept.json && readKept()[kept.name] === kept.mark) {
        if (putOnShelf(kept.name, json)) kept.json = json;
        else onFail?.();
        return;
      }
    }
    if (isBlank(json)) return;
    const copy = shelve(json, nameFor(current, 'OTHER TAB'));
    if (copy === null) {
      onFail?.();
      return;
    }
    const mark = copy.made ? newMark() : null;
    if (mark !== null) setKept(copy.name, mark);
    kept = { name: copy.name, json, mark };
    if (copy.made || !told) onMoved?.(copy.name);
    told = true;
  };

  const flush = (): void => {
    if (timer !== null) clearTimeout(timer);
    timer = null;
    const json = serializeBoard(current);
    const inSlot = readKey(AUTOSAVE_KEY);
    if (json === inSlot && !displaced) {
      lastSeen = inSlot;
      return;
    }
    if (inSlot !== null && inSlot !== lastSeen) displaced = true;
    if (displaced) {
      keepOnShelf(json);
      return;
    }
    // A refused write means the work is gone on reload, so tell the caller.
    // Quota and privacy modes both land here.
    if (!writeSlot(json)) onFail?.();
  };

  const unsubscribe = store.subscribe(() => {
    if (store.state.board !== current) {
      // A load, an import or NEW BOARD. The old board's last edit goes with its
      // copy, and the new one starts without a copy.
      if (displaced && timer !== null) flush();
      current = store.state.board;
      kept = null;
    }
    if (timer !== null) clearTimeout(timer);
    timer = setTimeout(flush, delayMs);
  });
  const onLeave = (): void => {
    if (timer !== null) flush();
  };
  const onHidden = (): void => {
    if (document.visibilityState === 'hidden') onLeave();
  };
  // The browser sends this to every tab but the one that wrote.
  const onOtherTab = (event: StorageEvent): void => {
    // Someone may have saved another board over this tab's copy.
    if (event.key === BOARDS_KEY && displaced) flush();
    if (event.key !== AUTOSAVE_KEY || event.newValue === null || displaced) return;
    const json = serializeBoard(store.state.board);
    if (event.newValue === json) {
      lastSeen = json;
      return;
    }
    displaced = true;
    // The slot was the only copy of this tab's work, and it has just gone.
    flush();
  };
  const page = typeof window === 'undefined' ? null : window;
  page?.addEventListener('pagehide', onLeave);
  page?.addEventListener('storage', onOtherTab);
  page?.document.addEventListener('visibilitychange', onHidden);
  return () => {
    unsubscribe();
    page?.removeEventListener('pagehide', onLeave);
    page?.removeEventListener('storage', onOtherTab);
    page?.document.removeEventListener('visibilitychange', onHidden);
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

/** The name → serialized-board map, and whether everything in the blob could be read. */
function readShelf(): { map: BoardMap; whole: boolean } {
  const map = emptyMap();
  const raw = readKey(BOARDS_KEY);
  if (!raw) return { map, whole: true };
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      return { map, whole: false };
    }
    let whole = true;
    // `JSON.parse` defines `"__proto__"` as an own key, so it arrives here like
    // any other name, and the prototype-less `map` keeps it that way.
    for (const [name, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof value === 'string') map[name] = value;
      else whole = false;
    }
    return { map, whole };
  } catch {
    return { map, whole: false };
  }
}

function readMap(): BoardMap {
  return readShelf().map;
}

/** Something on the shelf cannot be read. The next save puts all of it aside. */
export function shelfDamaged(): boolean {
  return !readShelf().whole;
}

/**
 * Copy what a key holds to a key of its own, so that writing over it does not
 * destroy boards that could still be rescued from it by hand. False when
 * storage will not take the copy.
 */
function putAside(from: string): boolean {
  const raw = readKey(from);
  if (raw === null) return true;
  for (let n = 1; ; n++) {
    const key = `${from}${DAMAGED}${n > 1 ? `.${n}` : ''}`;
    const held = readKey(key);
    if (held === raw) return true;
    if (held === null) return writeKey(key, raw);
  }
}

function writeMap(map: BoardMap): boolean {
  if (shelfDamaged() && !putAside(BOARDS_KEY)) return false;
  return writeKey(BOARDS_KEY, JSON.stringify(map));
}

function putOnShelf(name: string, json: string): boolean {
  const map = readMap();
  map[name] = json;
  return writeMap(map);
}

/**
 * The automatic copies that still belong to the tab that made them. A LOAD, SAVE
 * or DELETE by hand takes a name off, in whichever tab it happens, and so does a
 * second board that is kept there. From then on no tab writes there by itself.
 * This has to be in storage: a SAVE that changes nothing leaves no other trace
 * for the first tab to see. Unreadable counts as empty, which costs an extra
 * copy and never a board.
 */
function readKept(): Record<string, unknown> {
  const kept = Object.create(null) as Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(readKey(KEPT_KEY) ?? '{}');
    return typeof parsed === 'object' && parsed !== null ? Object.assign(kept, parsed) : kept;
  } catch {
    return kept;
  }
}

/** Give `name` to a tab, or with null to nobody. Names no longer on the shelf are dropped. */
function setKept(name: string, mark: string | null): void {
  const kept = readKept();
  if (mark === null && !Object.hasOwn(kept, name)) return;
  const map = readMap();
  for (const key of Object.keys(kept)) if (!Object.hasOwn(map, key)) delete kept[key];
  if (mark === null) delete kept[name];
  else kept[name] = mark;
  const left = Object.keys(kept).length > 0;
  // With no list at all, nothing is any tab's to write over.
  if (!left || !writeKey(KEPT_KEY, JSON.stringify(kept))) removeKey(KEPT_KEY);
}

/** Different for every copy, so that one made later under the same name is not mistaken for it. */
function newMark(): string {
  return Math.random().toString(36).slice(2);
}

/** Nothing in it to lose. */
function isBlank(json: string): boolean {
  return json === serializeBoard(defaultBoard());
}

/** What to call a copy the app makes. Trimmed, because LOAD and DELETE trim what they look for. */
function nameFor(board: Board, why: string): string {
  return `${board.name.trim() || 'UNTITLED'} (${why})`;
}

/**
 * See that a serialized board is on the shelf. An entry that already holds this
 * very board will do, whatever it is called; it is compared as this release
 * would write it, because an older one may have written it differently.
 * Otherwise one is made under `wanted`, or `wanted 2` and so on when that name
 * is taken. Null if storage refused.
 */
function shelve(json: string, wanted: string): { name: string; made: boolean } | null {
  const map = readMap();
  const text = serializeBoard(deserializeBoard(json));
  // Text that cannot be read comes out blank, and a blank board is no copy of it.
  const unreadable = isBlank(text) && !isBlank(json);
  for (const [name, held] of Object.entries(map)) {
    if (held === json || (!unreadable && serializeBoard(deserializeBoard(held)) === text)) {
      // Two boards rely on it now, so the tab that made it may not write there again.
      setKept(name, null);
      return { name, made: false };
    }
  }
  let name = wanted;
  for (let n = 2; Object.hasOwn(map, name); n++) name = `${wanted} ${n}`;
  if (!putOnShelf(name, json)) return null;
  return { name, made: true };
}

/** Save under `name` (trimmed), replacing any board already there. */
export function saveLocal(name: string, board: Board): boolean {
  const key = typeof name === 'string' ? name.trim() : '';
  if (!key) return false;
  setKept(key, null);
  return putOnShelf(key, serializeBoard(board));
}

/** The named board, or null when the name is unknown. */
export function loadLocal(name: string): Board | null {
  const key = typeof name === 'string' ? name.trim() : '';
  if (!key) return null;
  const map = readMap();
  if (!Object.hasOwn(map, key)) return null;
  // Whoever opened it now relies on it too.
  setKept(key, null);
  return deserializeBoard(map[key]);
}

/** The text a name holds, or null. For telling whether it has changed since. */
export function storedLocal(name: string): string | null {
  const map = readMap();
  return Object.hasOwn(map, name) ? map[name] : null;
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
  setKept(key, null);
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
