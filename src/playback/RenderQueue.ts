/**
 * Per-pad debounced render scheduler.
 *
 * Typing into a pad emits an edit per keystroke, and each one would otherwise
 * kick off a full synth + glitch pass. Requests are debounced per pad, so only
 * the text the user settled on gets rendered.
 *
 * Renders also finish out of order: a Kokoro pass can outlast two later edits.
 * Every render carries a monotonically increasing id per pad, and a result is
 * discarded unless it is still the newest one requested for that pad. Without
 * that guard a slow render lands after a fast one and quietly replaces fresher
 * audio with stale audio.
 */

import { padWords, speaksInWords, type Pad, type PadId, type PadRuntime } from '../state';
import { describes, renderInputFor, wordRenderInputFor } from './renderInput';
import { cacheKey, type RenderCache, type RenderInput, type RenderOutput } from './RenderCache';

/** Long enough to swallow a burst of typing, short enough to feel immediate. */
const DEFAULT_DEBOUNCE_MS = 500;

/**
 * Render concurrency. Boot prerenders every non-empty pad, and a full board
 * would otherwise start 64 synths at once; meSpeak and SAM block the main
 * thread, so that would stall the UI right when the user first sees it.
 */
export const MAX_CONCURRENT_RENDERS = 2;

export type RenderFn = (input: RenderInput) => Promise<RenderOutput>;

/**
 * The slice of `PadRuntime` this queue owns. `queued` belongs to the loop
 * manager, so callers merge this into the pad's runtime rather than replacing
 * it wholesale.
 */
export type RenderState = Pick<PadRuntime, 'rendering' | 'stale'>;

export interface RenderQueueOptions {
  cache: RenderCache;
  /** Runtime flags for the pad, to be mirrored into `session.padRuntime`. */
  onState: (id: PadId, state: RenderState) => void;
  /** Injected so the queue never reaches for an engine itself. */
  render: RenderFn;
  debounceMs?: number;
  /** Notified when a render rejects; the pad is left marked stale either way. */
  onError?: (id: PadId, err: unknown) => void;
}

/**
 * One word of a word-rhythm pad's sentence, with whatever audio it has.
 *
 * The whole-text path deliberately keeps a pad audible through an edit by
 * serving `last` whatever the pad now says. A sentence cannot do that: half of
 * it would be the old line and half the new one. So a slot answers only for the
 * key it was rendered for, and a word whose text or voice has changed goes
 * quiet until its own render lands.
 */
interface WordSlot {
  /** The cache key this slot's audio was produced for. */
  key: string;
  /**
   * Retained render, as `Entry.last` is. The keyed cache holds 128 entries and
   * one 32-word sentence is a quarter of that, so eviction under a couple of
   * long pads is the normal case, and nothing would re-render an evicted word.
   *
   * Budget: retention is capped per pad (32 words) but not in aggregate, so the
   * ceiling is the number of pads the user puts in the mode. Eight such pads at
   * full length is about 256 buffers, and a board with all 64 would reach about
   * 2048. At roughly 44 KB for a one-word render that is about 11 MB and 90 MB
   * respectively. It is left uncapped on purpose: the figure is bounded by
   * deliberate authoring, an aggregate LRU would evict exactly the words a
   * running sentence is about to need, and every slot is released when the
   * pad's text or voice changes, the mode is switched off, or the board is
   * replaced.
   */
  last?: AudioBuffer;
  /** Audible substitution; never keyed, so the real engine is asked again. */
  fallback?: AudioBuffer;
}

interface Entry {
  timer?: ReturnType<typeof setTimeout>;
  /** Id of the most recent render started for this pad. */
  lastId: number;
  /**
   * Word slots by index, for a pad whose rhythm mode is on; `undefined` when it
   * is off. Rebuilt whole whenever word work is (re)queued.
   */
  words?: Map<number, WordSlot>;
  /**
   * `lastId`'s counterpart for word work: one generation covers the whole
   * sentence, so a text edit supersedes every word still in flight for the
   * previous text in a single bump.
   */
  wordId: number;
  /**
   * The word generation whose failure has already been reported. A broken
   * engine fails every word of the sentence, and thirty-two identical
   * notifications would bury everything else the diagnostic strip has to say.
   */
  wordFaultId?: number;
  /**
   * Audio from a render that fell back to another engine. Held here rather than
   * in the keyed cache so the pad still makes a sound, while the real engine is
   * still asked for again on the next request.
   */
  fallback?: AudioBuffer;
  /**
   * The last audio this pad actually produced, kept as a strong reference.
   * Loops keep playing the old buffer until the swap: a key miss while an edit
   * re-renders must not silence a pad, and neither must an LRU eviction, which
   * the cache can do at any time and nothing would re-render.
   */
  last?: AudioBuffer;
  /**
   * Most recent pad seen for this id. `isFallback` is given only a PadId but has
   * to know whether the pad's *current* settings have a keyed render, so it needs
   * the pad back. Pads are mutated in place by the store, so this stays current.
   */
  pad?: Pad;
  /**
   * Last input/key pair computed for this pad, reused while it still `describes`
   * the pad. Building a key costs ~13µs, enough to matter when the grid asks
   * about every pad; validating this memo costs ~0.8µs and, unlike invalidating
   * on request(), cannot go stale when a pad is mutated without one.
   */
  memo?: { input: RenderInput; key: string };
}

/** One render waiting for, or holding, a slot. */
interface Job {
  padId: PadId;
  entry: Entry;
  input: RenderInput;
  key: string;
  /** `entry.lastId` for a whole-text job, `entry.wordId` for a word one. */
  renderId: number;
  /** Which word of the sentence this renders; absent for the whole text. */
  wordIndex?: number;
}

export class RenderQueue {
  private entries = new Map<PadId, Entry>();
  /** FIFO of work that has claimed a renderId but not yet a slot. */
  private pending: Job[] = [];
  private active = 0;
  private readonly debounceMs: number;

  constructor(private opts: RenderQueueOptions) {
    this.debounceMs = opts.debounceMs ?? DEFAULT_DEBOUNCE_MS;
  }

  /** Schedule a render for an edited pad, restarting its debounce window. */
  request(pad: Pad): void {
    const entry = this.entryFor(pad.id);
    entry.pad = pad;
    this.clearTimer(entry);
    // A retained fallback is deliberately kept: the pad keeps making its
    // substitute sound through the debounce and the render, and is only
    // replaced when the new render resolves.
    if (pad.text.trim() === '') {
      // Emptying a pad settles it. Take the renderId so a render already in
      // flight can't come back and install a substitution on a pad the user has
      // just cleared, drop the audio it was holding, and report it as done.
      ++entry.lastId;
      entry.fallback = undefined;
      entry.last = undefined;
      this.clearWords(entry);
      this.opts.onState(pad.id, { rendering: false, stale: false });
      return;
    }
    entry.timer = setTimeout(() => {
      entry.timer = undefined;
      this.fire(pad);
      // Read at fire time, not at request time: the closure holds the pad
      // object and the store mutates pads in place, so this is the mode the pad
      // settled on rather than the one it had at the first keystroke.
      if (speaksInWords(pad)) this.fireWords(pad);
      else this.clearWords(entry);
    }, this.debounceMs);
  }

  /**
   * Cancel any pending or in-flight work for a pad without rendering it, for a
   * caller that has just changed a pad and needs something else to happen
   * before it can be rendered (an engine whose model has not arrived).
   *
   * Skipping `request` is not enough. `request` is also the only thing that
   * clears the pad's debounce timer, so an earlier request's window survives
   * the skip and fires half a second later. The timer's closure holds the pad
   * object, and the store mutates pads in place, so it renders whatever the pad
   * says by then: the very engine the caller was avoiding.
   *
   * Taking the renderId is the same move `reset` and the emptied-pad branch
   * make: a job already queued, or already awaiting an engine, resolves into the
   * discard branch of `run` instead of installing audio nobody asked for. It
   * does not make the pad unrenderable: the next `request` or `prerender`
   * claims a fresh id and proceeds normally, which is how a deferred pad gets
   * picked up once its engine reports in.
   */
  defer(pad: Pad): void {
    const entry = this.entryFor(pad.id);
    entry.pad = pad;
    this.clearTimer(entry);
    ++entry.lastId;
    // The sentence goes with the utterance: a deferred pad's words describe the
    // contents the caller has just replaced, and its queued word jobs would
    // reach for the engine this call exists to hold back.
    this.clearWords(entry);
    this.opts.onState(pad.id, { rendering: false, stale: pad.text.trim() !== '' });
  }

  /**
   * Warm the cache now, skipping the debounce. Used at boot and on bank
   * switches so the first press of a pad is not the thing that renders it.
   * Pads that are blank or already rendered cost nothing.
   */
  prerender(pads: readonly Pad[]): void {
    for (const pad of pads) {
      if (pad.text.trim() === '') continue;
      const words = speaksInWords(pad);
      // Nothing left to warm: the whole line and, for a word pad, every word.
      // This check is required, not an optimisation: going on would clear a
      // debounce the user is still typing into and render the half-finished text
      // immediately, which a bank switch would do on every pad it sweeps.
      if (this.opts.cache.has(cacheKey(renderInputFor(pad))) && (!words || this.wordsCached(pad))) {
        continue;
      }
      const entry = this.entryFor(pad.id);
      entry.pad = pad;
      this.clearTimer(entry);
      this.fire(pad);
      if (words) this.fireWords(pad);
    }
  }

  /**
   * Audio to play for a pad, in order of preference: the render for exactly
   * these settings; a substitution for them; whatever the pad last produced.
   * The last two keep a looping pad audible across an edit or an eviction;
   * returning nothing would silence it mid-performance.
   */
  bufferFor(pad: Pad): AudioBuffer | undefined {
    if (pad.text.trim() === '') return undefined; // an emptied pad is silent, whatever it holds
    const entry = this.entryFor(pad.id);
    entry.pad = pad;
    return this.opts.cache.get(this.keyFor(entry, pad)) ?? entry.fallback ?? entry.last;
  }

  /**
   * Audio for one word of a word-rhythm pad, in the same order of preference
   * `bufferFor` uses and under the same rule: cached buffers only, never a
   * render. `undefined` means this word has nothing to say yet, and the caller
   * skips the slot in silence rather than blocking or substituting.
   */
  wordBufferFor(pad: Pad, index: number): AudioBuffer | undefined {
    const word = padWords(pad.text)[index];
    if (word === undefined) return undefined;
    const entry = this.entryFor(pad.id);
    entry.pad = pad;
    const key = cacheKey(wordRenderInputFor(pad, word));
    const hit = this.opts.cache.get(key);
    if (hit) return hit;
    // Retention answers only for the key it was produced for; see `WordSlot`.
    const slot = entry.words?.get(index);
    return slot?.key === key ? (slot.fallback ?? slot.last) : undefined;
  }

  /**
   * True when the pad is currently making do with a substitute voice, so the UI
   * can badge it. Flips back on its own once a real render lands.
   */
  isFallback(padId: PadId): boolean {
    const entry = this.entries.get(padId);
    if (!entry?.fallback || !entry.pad) return false;
    if (entry.pad.text.trim() === '') return false; // silent pads wear no badge
    return !this.opts.cache.has(this.keyFor(entry, entry.pad));
  }

  /**
   * The pad's input snapshot and cache key, rebuilt only when the pad no longer
   * matches the memo. The returned input is a copy that no one else mutates, so
   * it is safe to hand to a render that will read it much later.
   */
  private inputFor(entry: Entry, pad: Pad): { input: RenderInput; key: string } {
    const memo = entry.memo;
    if (memo && describes(memo.input, pad)) return memo;
    const input = renderInputFor(pad);
    entry.memo = { input, key: cacheKey(input) };
    return entry.memo;
  }

  private keyFor(entry: Entry, pad: Pad): string {
    return this.inputFor(entry, pad).key;
  }

  /** Claim the pad's renderId and put the work in line for a render slot. */
  private fire(pad: Pad): void {
    const entry = this.entryFor(pad.id);
    entry.pad = pad;
    // Snapshot at fire time: the pad may have been edited during the debounce.
    const { input, key } = this.inputFor(entry, pad);

    // Already rendered this exact input. The seed is fixed by the text, so a
    // re-render would be sample-for-sample identical.
    const hit = this.opts.cache.get(key);
    if (hit) {
      // A hit settles the pad just as a render does, so it takes the renderId
      // with it. Otherwise a slower render for text the user has already left
      // behind is still "newest" when it lands, and gets to repaint the pad and
      // install a substitution for the abandoned text.
      ++entry.lastId;
      entry.last = hit; // hold it against eviction, same as a fresh render
      // The real voice for these settings is on hand, so a substitution made
      // for some other setting is retired, as it is when a render lands.
      // `bufferFor` ranks it above `last`: left in place it would come back the
      // moment the LRU evicted this entry, in a voice the pad no longer asks for.
      entry.fallback = undefined;
      this.opts.onState(pad.id, { rendering: false, stale: false });
      return;
    }

    const renderId = ++entry.lastId;
    // Report rendering from here, not from when a slot opens, so the badge
    // doesn't blink off while the work waits in line.
    this.opts.onState(pad.id, { rendering: true, stale: true });
    this.pending.push({ padId: pad.id, entry, input, key, renderId });
    this.pump();
  }

  /**
   * Queue a render per word of a word-rhythm pad's sentence, retiring whatever
   * word work was in flight for the text it used to say.
   *
   * Words already rendered are adopted rather than re-rendered: a hit in the
   * keyed cache, or a slot from the previous generation carrying this exact
   * key. That last case makes an edit cheap: retyping one word of a sentence
   * re-renders one word, and the other thirty-one keep the audio they already
   * had even if the cache has evicted it since.
   */
  private fireWords(pad: Pad): void {
    const entry = this.entryFor(pad.id);
    entry.pad = pad;
    // One bump for the whole sentence: everything queued for the old text is
    // superseded here, and resolves into the discard branch of `run`.
    const wordId = ++entry.wordId;

    // Carried by key, not by index: inserting a word at the front shifts every
    // index after it while changing none of their audio.
    const retained = new Map<string, WordSlot>();
    for (const slot of entry.words?.values() ?? []) retained.set(slot.key, slot);

    const slots = new Map<number, WordSlot>();
    entry.words = slots;
    // A word said twice is the same audio twice: "MAYDAY MAYDAY MAYDAY" is one
    // render, not three. Every occurrence of a key points at one slot and only
    // the first of them queues a job. Shared slots already work: the retention
    // path hands the same object to several indices whenever a word survives an
    // edit.
    const bySlot = new Map<string, WordSlot>();
    for (const [index, word] of padWords(pad.text).entries()) {
      const input = wordRenderInputFor(pad, word);
      const key = cacheKey(input);
      const shared = bySlot.get(key);
      if (shared) {
        slots.set(index, shared);
        continue;
      }
      const kept = retained.get(key);
      const hit = this.opts.cache.get(key);
      let slot: WordSlot;
      if (hit) {
        slot = { key, last: hit }; // held against eviction from here
      } else if (kept?.last) {
        slot = kept; // evicted, but we still have it
      } else {
        // A kept slot with only a fallback stays audible while the real engine
        // is asked for again, as on the whole-text path.
        slot = kept ?? { key };
        this.pending.push({ padId: pad.id, entry, input, key, renderId: wordId, wordIndex: index });
      }
      slots.set(index, slot);
      bySlot.set(key, slot);
    }
    this.pump();
  }

  /**
   * Every word of this pad's sentence is already in the keyed cache. Uses `has`
   * rather than `get` so the probe does not reorder the LRU.
   */
  private wordsCached(pad: Pad): boolean {
    return padWords(pad.text).every((word) =>
      this.opts.cache.has(cacheKey(wordRenderInputFor(pad, word))),
    );
  }

  /** Forget a pad's sentence and retire any word work still in flight for it. */
  private clearWords(entry: Entry): void {
    if (entry.words === undefined) return;
    ++entry.wordId;
    entry.words = undefined;
  }

  /** Has this job been overtaken since it was queued? */
  private superseded(job: Job): boolean {
    return job.wordIndex === undefined
      ? job.entry.lastId !== job.renderId
      : job.entry.wordId !== job.renderId;
  }

  /** Start queued work while there are free slots, dropping superseded jobs. */
  private pump(): void {
    while (this.active < MAX_CONCURRENT_RENDERS && this.pending.length > 0) {
      const job = this.pending.shift()!;
      // Superseded while it sat in the queue: never spend an engine on it.
      // Skipping costs no slot, so the loop keeps looking for real work.
      if (this.superseded(job)) continue;
      this.active++;
      void this.run(job).finally(() => {
        this.active--;
        this.pump();
      });
    }
  }

  private async run(job: Job): Promise<void> {
    const { entry, input, key, padId, renderId } = job;
    let out: RenderOutput | undefined;
    let failure: unknown;
    let failed = false;
    try {
      out = await this.opts.render(input);
    } catch (err) {
      failure = err;
      failed = true;
    }

    // Superseded: drop it, newer audio already landed. Checked before the error
    // is reported, because the pad has moved on (or the whole board has, via
    // `reset`) and a fault on text nobody is waiting for is not worth reporting.
    if (this.superseded(job)) return;

    if (job.wordIndex !== undefined) {
      // One fault per sentence: the render only rejects when the SAM baseline
      // itself failed, which fails every word identically.
      if (failed && entry.wordFaultId !== renderId) {
        entry.wordFaultId = renderId;
        this.opts.onError?.(padId, failure);
      }
      if (out) {
        // The cache is still the one place the fallback rule is enforced.
        this.opts.cache.set(key, out.buffer, out.engineId, input.engineId);
        const slot = entry.words?.get(job.wordIndex);
        if (slot?.key === key) {
          if (out.engineId === input.engineId) {
            slot.fallback = undefined;
            slot.last = out.buffer;
          } else {
            slot.fallback = out.buffer;
          }
        }
      }
      // No `onState`: the pad's rendering/stale badge belongs to its whole-text
      // render, and thirty-two words flipping it would make it strobe.
      return;
    }

    if (failed) this.opts.onError?.(padId, failure);
    if (out) {
      // The cache stays the one place the fallback rule is enforced: this no-ops
      // when the engine substituted, so a wrong voice is never keyed.
      this.opts.cache.set(key, out.buffer, out.engineId, input.engineId);
      if (out.engineId === input.engineId) {
        entry.fallback = undefined; // the real voice landed
        entry.last = out.buffer; // outlives its cache entry
      } else {
        entry.fallback = out.buffer; // audible substitution, never keyed
      }
    }
    // A throw leaves any existing fallback in place — better a stale substitute
    // than a pad that has gone silent.
    // Still stale if nothing was stored: the render threw, or fell back to an
    // engine the pad didn't ask for, and there is no audio for these settings.
    this.opts.onState(padId, { rendering: false, stale: !this.opts.cache.has(key) });
  }

  /**
   * Forget everything held per pad: retained audio, substitutions, memoized
   * keys, debounce timers and queued work. For when the whole board is
   * replaced by a load, an import, or a share link.
   *
   * The keyed cache is deliberately left intact. It is content-addressed, so it
   * stays true across a board swap and a returning pad gets its render for
   * free. The retained buffers are the opposite: they are keyed by pad id and
   * exist only to keep a pad audible across an edit, so after a load they would
   * let `p0` speak the previous board's line.
   *
   * Renders already in flight have their id bumped out from under them, so they
   * resolve into the discard branch of `run` instead of repainting a pad that
   * belongs to a board nobody is looking at any more.
   */
  reset(): void {
    for (const entry of this.entries.values()) {
      this.clearTimer(entry);
      entry.lastId++;
      // The word generation gets the same treatment: a job in flight holds the
      // old entry object, so bumping the counter on it is the only thing that
      // can retire it. The slots need no clearing, since the entry they hang off
      // is dropped below.
      entry.wordId++;
    }
    this.entries.clear();
    this.pending.length = 0;
  }

  private entryFor(id: PadId): Entry {
    let entry = this.entries.get(id);
    if (!entry) {
      entry = { lastId: 0, wordId: 0 };
      this.entries.set(id, entry);
    }
    return entry;
  }

  private clearTimer(entry: Entry): void {
    if (entry.timer === undefined) return;
    clearTimeout(entry.timer);
    entry.timer = undefined;
  }
}
