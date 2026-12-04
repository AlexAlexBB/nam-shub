import { padIndex, speaksInWords, type PadId, type Store } from '../state';
import type { TriggerEvent } from '../transport/Scheduler';
import type { WordRhythmManager } from '../transport/words';
import type { RenderQueue } from '../playback/RenderQueue';
import type { VoiceManager } from '../playback/VoiceManager';

/**
 * What `fire` needs, narrowed so the funnel can be built and tested without an
 * AudioContext. This is where the loop launch contract, the word-sentence
 * restart and the cached-buffers-only rule all meet, and a composition bug here
 * is inaudible in any test that exercises one source at a time. See
 * tests/composition.test.ts.
 */
export interface TriggerDeps {
  store: Store;
  /** Cached buffers only. The trigger path never renders. */
  buffers: Pick<RenderQueue, 'bufferFor' | 'wordBufferFor'>;
  voices: Pick<VoiceManager, 'trigger'>;
  words: Pick<WordRhythmManager, 'start' | 'isCurrent'>;
  /** The audio clock's now, for the scheduling cushion. */
  now(): number;
  /** A hit that was actually scheduled; the flash queue's feed. */
  onFired(ev: TriggerEvent): void;
  onError(padId: PadId, err: unknown): void;
}

/**
 * Turn one scheduled event into sound. The single place a pad becomes audio:
 * the scheduler calls it for loops, sentences and sequencer steps, and the
 * actions call it for presses.
 */
export function createFire(deps: TriggerDeps): (ev: TriggerEvent) => void {
  const { store, buffers, voices, words, now, onFired, onError } = deps;

  /**
   * The guard lives inside fire, not just around the scheduler's call to it.
   * The scheduler wraps its own calls, but a press goes through here straight
   * from a click handler, so without this a fault on the press path escapes
   * into the UI event loop and reaches nobody who can report it.
   */
  const fire = (ev: TriggerEvent): void => {
    try {
      const pad = store.state.board.pads[padIndex(ev.padId)];
      if (pad?.id !== ev.padId) return;
      // A hit on a word-rhythm pad starts its sentence rather than speaking the
      // whole line, whatever made that hit: a press, a loop repeat, a
      // sequencer step. Putting it here rather than in the press path lets a
      // loop-enabled word pad repeat its sentence on the loop's grid without
      // the launch contract knowing this mode exists.
      if (ev.word === undefined && speaksInWords(pad)) {
        const launch = words.start(ev.padId, ev.time);
        // The grace window pulled the first onset behind the scheduler's
        // horizon, so nothing but this call can voice it, the same job
        // `settleLoop` does for a loop that started on the instant. Only one
        // level deep: `launch` names a word, so this branch cannot be re-taken.
        if (launch) fire(launch);
        return;
      }
      // A word left over from the run this window just replaced. The restart
      // above happens midway through firing a window that was collected whole,
      // so the outgoing cursor's words are already in the array behind this
      // one; speaking them would put two words on one instant.
      if (!words.isCurrent(ev)) return;
      const buffer =
        ev.word === undefined ? buffers.bufferFor(pad) : buffers.wordBufferFor(pad, ev.word);
      // Nothing rendered yet: silence beats a throw, and for a word it also
      // beats speaking the previous one. The sentence keeps its timing and this
      // slot goes by empty.
      if (!buffer) return;
      // Never hand the audio clock a time it has already passed.
      // `skip` retrigger refuses a hit while the pad is still sounding, and a
      // refused hit made no sound to announce, so it must not flash the pad.
      const sounded = voices.trigger(
        ev.padId,
        buffer,
        Math.max(ev.time, now() + 0.005),
        pad.loop.retrigger,
      );
      if (sounded) onFired(ev);
    } catch (err) {
      onError(ev.padId, err);
    }
  };

  return fire;
}
