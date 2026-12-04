/**
 * The one spelling of a pad's name. The grid, inspector and sequencer must
 * label a pad identically: a screen-reader announcement of "Pad A-03" has to
 * match the lane head and the inspector title.
 */

import { BANK_SIZE, bankOf, padIndex, type PadId } from '../state';

const BANK_LETTERS = ['A', 'B', 'C', 'D'];

/** `p21` → `B-06`: bank letter plus the one-based slot inside that bank. */
export function padLabel(id: PadId): string {
  const slot = String((padIndex(id) % BANK_SIZE) + 1).padStart(2, '0');
  return `${BANK_LETTERS[bankOf(id)] ?? '?'}-${slot}`;
}
