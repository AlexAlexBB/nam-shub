import { HASH_PREFIX, fromHash } from '../board/codec';
import { populatedBoard } from '../board/populate';
import { loadAutosave } from '../board/storage';
import type { Board } from '../state';
import { makeRng, type Rng } from '../util/rng';

export interface Hydration {
  board: Board;
  /** Where it came from, for the boot status line. */
  source: 'share' | 'autosave' | 'default';
  /** A hash was present and would not decode; the user is owed an explanation. */
  shareFailed: boolean;
}

/**
 * Where the board comes from, in precedence order: a share link in the hash,
 * then the autosave slot, then a fresh board with every bank filled.
 *
 * Nothing is cleared from the address bar here. This runs at page load, which
 * can be a long way before the user presses ENERGIZE GRID, and clearing the
 * hash up front would mean a reload during that gap threw the shared board
 * away with nothing to restore it from. `boot` clears it once the board is
 * adopted.
 *
 * A hash that is present but will not decode is left alone too. It is the only
 * copy of whatever the sender meant, and deleting it on the way to someone
 * else's board is the one outcome with no way back.
 */
export async function hydrate(
  rng: Rng = makeRng((Math.random() * 0x1_0000_0000) >>> 0),
): Promise<Hydration> {
  // Only `#rb1:` is ours. Any other fragment belongs to the page (a deep link,
  // a scroll anchor, something a router left behind) and is ignored rather than
  // reported as a share link that would not open.
  const hash = location.hash;
  const isShare = hash.startsWith(`#${HASH_PREFIX}`);
  const shared = isShare ? await fromHash(hash) : null;
  if (shared) return { board: shared, source: 'share', shareFailed: false };

  const shareFailed = isShare;
  const saved = loadAutosave();
  if (saved) return { board: saved, source: 'autosave', shareFailed };
  return { board: populatedBoard(rng), source: 'default', shareFailed };
}
