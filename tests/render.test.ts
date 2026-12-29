// @vitest-environment node
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { RenderCache, cacheKey } from '../src/playback/RenderCache';
import { RenderQueue } from '../src/playback/RenderQueue';
import { renderInputFor } from '../src/playback/renderInput';
import {
  MAX_RHYTHM_WORDS,
  defaultPad,
  defaultGlitch,
  defaultGranular,
  type EngineId,
} from '../src/state';

// Block bodies, not expression bodies: vi.useFakeTimers() returns VitestUtils,
// which the hook signature rejects under `strict`.
beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});
const buf = (n: number) => ({ length: n }) as unknown as AudioBuffer;
type Out = { buffer: AudioBuffer; engineId: EngineId };
/** A render that only resolves when the matching entry in `into` is called. */
const deferred =
  (into: Array<() => void>, engineId: EngineId = 'mespeak') =>
  (i: { text: string }) =>
    new Promise<Out>((res) => into.push(() => res({ buffer: buf(i.text.length), engineId })));

describe('cacheKey', () => {
  it('is order-insensitive and seed-sensitive', () => {
    const p = defaultPad('p0');
    p.text = 'hello';
    const a = cacheKey(renderInputFor(p));
    const b = cacheKey(renderInputFor({ ...p }));
    expect(a).toBe(b);
    p.text = 'hello!';
    expect(cacheKey(renderInputFor(p))).not.toBe(a);
  });
});

describe('RenderCache', () => {
  it('refuses to cache fallback renders', () => {
    const c = new RenderCache();
    c.set('k', buf(1), 'sam', 'kokoro'); // actual ≠ requested
    expect(c.get('k')).toBeUndefined();
    c.set('k', buf(1), 'kokoro', 'kokoro');
    expect(c.get('k')).toBeDefined();
  });
});

describe('RenderQueue', () => {
  it('debounces, renders once, and serves bufferFor', async () => {
    const calls: string[] = [];
    const cache = new RenderCache();
    const q = new RenderQueue({
      cache,
      onState: () => {},
      render: async (i) => {
        calls.push(i.text);
        return { buffer: buf(1), engineId: i.engineId };
      },
    });
    const p = defaultPad('p0');
    p.text = 'a';
    q.request(p);
    p.text = 'ab';
    q.request(p);
    p.text = 'abc';
    q.request(p);
    await vi.advanceTimersByTimeAsync(600);
    expect(calls).toEqual(['abc']); // only the last settles
    expect(q.bufferFor(p)).toBeDefined();
  });
  it('discards stale renders (renderId guard)', async () => {
    const resolvers: Array<(v: any) => void> = [];
    const cache = new RenderCache();
    const states: any[] = [];
    const q = new RenderQueue({
      cache,
      onState: (_id, s) => states.push({ ...s }),
      render: (i) =>
        new Promise((res) =>
          resolvers.push(() => res({ buffer: buf(i.text.length), engineId: i.engineId })),
        ),
    });
    const p = defaultPad('p0');
    p.text = 'one';
    q.request(p);
    await vi.advanceTimersByTimeAsync(600);
    p.text = 'two';
    q.request(p);
    await vi.advanceTimersByTimeAsync(600);
    resolvers[1]!(0);
    await vi.advanceTimersByTimeAsync(0); // newer resolves first
    resolvers[0]!(0);
    await vi.advanceTimersByTimeAsync(0); // stale resolves late
    expect(q.bufferFor(p)?.length).toBe(3); // 'two'.length — stale 'one' never overwrote
  });
  it('reports rendering state transitions', async () => {
    const seen: boolean[] = [];
    const q = new RenderQueue({
      cache: new RenderCache(),
      onState: (_id, s) => seen.push(s.rendering),
      render: async (i) => ({ buffer: buf(1), engineId: i.engineId }),
    });
    const p = defaultPad('p0');
    p.text = 'x';
    q.request(p);
    await vi.advanceTimersByTimeAsync(600);
    expect(seen[0]).toBe(true);
    expect(seen[seen.length - 1]).toBe(false);
  });
});

describe('RenderQueue staleness guard', () => {
  // The pinned test above passes even without the guard: 'one' and 'two' hash to
  // different keys and both buffers are length 3, so a late stale write is
  // invisible through bufferFor. The observable damage is to pad state — a
  // superseded render clearing `rendering` while a newer one is still running.
  it('a superseded render emits no state of its own', async () => {
    const resolvers: Array<() => void> = [];
    const seen: boolean[] = [];
    const q = new RenderQueue({
      cache: new RenderCache(),
      onState: (_id, s) => seen.push(s.rendering),
      render: (i) =>
        new Promise<{ buffer: AudioBuffer; engineId: typeof i.engineId }>((res) =>
          resolvers.push(() => res({ buffer: buf(i.text.length), engineId: i.engineId })),
        ),
    });
    const p = defaultPad('p0');
    p.text = 'one';
    q.request(p);
    await vi.advanceTimersByTimeAsync(600);
    p.text = 'two';
    q.request(p);
    await vi.advanceTimersByTimeAsync(600);
    expect(seen).toEqual([true, true]);
    resolvers[0]!();
    await vi.advanceTimersByTimeAsync(0); // the stale one lands late
    expect(seen).toEqual([true, true]); // still rendering — nothing emitted
    resolvers[1]!();
    await vi.advanceTimersByTimeAsync(0);
    expect(seen).toEqual([true, true, false]);
  });
});

describe('RenderCache LRU', () => {
  it('evicts the oldest entry past the 128 cap', () => {
    const c = new RenderCache();
    for (let i = 0; i < 128; i++) c.set(`k${i}`, buf(i), 'sam', 'sam');
    expect(c.has('k0')).toBe(true); // has() must not refresh recency
    c.set('k128', buf(128), 'sam', 'sam');
    expect(c.get('k0')).toBeUndefined();
    expect(c.get('k1')).toBeDefined();
  });
  it('get refreshes recency so the touched entry survives', () => {
    const c = new RenderCache();
    for (let i = 0; i < 128; i++) c.set(`k${i}`, buf(i), 'sam', 'sam');
    c.get('k0'); // k1 is now the oldest
    c.set('k128', buf(128), 'sam', 'sam');
    expect(c.get('k0')).toBeDefined();
    expect(c.get('k1')).toBeUndefined();
  });
});

describe('RenderQueue prerender', () => {
  it('renders immediately, skipping the debounce', async () => {
    const calls: string[] = [];
    const q = new RenderQueue({
      cache: new RenderCache(),
      onState: () => {},
      render: async (i) => {
        calls.push(i.text);
        return { buffer: buf(1), engineId: i.engineId };
      },
    });
    const a = defaultPad('p0');
    a.text = 'alpha';
    q.prerender([a]);
    await vi.advanceTimersByTimeAsync(0); // no debounce elapsed
    expect(calls).toEqual(['alpha']);
  });
  it('skips empty pads and pads already cached', async () => {
    const calls: string[] = [];
    const cache = new RenderCache();
    const q = new RenderQueue({
      cache,
      onState: () => {},
      render: async (i) => {
        calls.push(i.text);
        return { buffer: buf(1), engineId: i.engineId };
      },
    });
    const empty = defaultPad('p0');
    const done = defaultPad('p1');
    done.text = 'cached';
    cache.set(cacheKey(renderInputFor(done)), buf(1), done.engineId, done.engineId);
    q.prerender([empty, done]);
    await vi.advanceTimersByTimeAsync(600);
    expect(calls).toEqual([]);
  });
});

describe('RenderQueue request', () => {
  it('never renders empty text', async () => {
    const calls: string[] = [];
    const q = new RenderQueue({
      cache: new RenderCache(),
      onState: () => {},
      render: async (i) => {
        calls.push(i.text);
        return { buffer: buf(1), engineId: i.engineId };
      },
    });
    const p = defaultPad('p0');
    q.request(p);
    await vi.advanceTimersByTimeAsync(600);
    expect(calls).toEqual([]);
  });
  it('cancels a pending render when the text is cleared', async () => {
    const calls: string[] = [];
    const q = new RenderQueue({
      cache: new RenderCache(),
      onState: () => {},
      render: async (i) => {
        calls.push(i.text);
        return { buffer: buf(1), engineId: i.engineId };
      },
    });
    const p = defaultPad('p0');
    p.text = 'typo';
    q.request(p);
    await vi.advanceTimersByTimeAsync(100);
    p.text = '';
    q.request(p);
    await vi.advanceTimersByTimeAsync(600);
    expect(calls).toEqual([]);
  });
  it('honours a custom debounce window', async () => {
    const calls: string[] = [];
    const q = new RenderQueue({
      cache: new RenderCache(),
      onState: () => {},
      debounceMs: 50,
      render: async (i) => {
        calls.push(i.text);
        return { buffer: buf(1), engineId: i.engineId };
      },
    });
    const p = defaultPad('p0');
    p.text = 'quick';
    q.request(p);
    await vi.advanceTimersByTimeAsync(60);
    expect(calls).toEqual(['quick']);
  });
  it('debounces each pad independently', async () => {
    const calls: string[] = [];
    const q = new RenderQueue({
      cache: new RenderCache(),
      onState: () => {},
      render: async (i) => {
        calls.push(i.text);
        return { buffer: buf(1), engineId: i.engineId };
      },
    });
    const a = defaultPad('p0');
    a.text = 'aaa';
    const b = defaultPad('p1');
    b.text = 'bbb';
    q.request(a);
    q.request(b);
    await vi.advanceTimersByTimeAsync(600);
    expect(calls.sort()).toEqual(['aaa', 'bbb']);
  });
  it('keeps a fallback render out of the keyed cache and clears rendering state', async () => {
    const states: Array<{ rendering: boolean; stale: boolean }> = [];
    const cache = new RenderCache();
    const q = new RenderQueue({
      cache,
      onState: (_id, s) => states.push({ rendering: s.rendering, stale: s.stale }),
      render: async () => ({ buffer: buf(1), engineId: 'sam' as const }),
    });
    const p = defaultPad('p0');
    p.text = 'heavy'; // pad asks for mespeak
    q.request(p);
    await vi.advanceTimersByTimeAsync(600);
    expect(cache.size).toBe(0); // nothing keyed under the mespeak input
    expect(states[states.length - 1]!.rendering).toBe(false);
    expect(states[states.length - 1]!.stale).toBe(true); // no true audio for these settings
  });
});

// A per-utterance render failure must produce an audible SAM substitution
// with a warning badge, never a silent pad. The substitution is
// retained per pad and served by bufferFor, but is still never keyed into the
// RenderCache, so the pad re-renders for real once its engine finishes loading.
describe('RenderQueue fallback retention', () => {
  it('serves the retained fallback and flags it', async () => {
    const cache = new RenderCache();
    const q = new RenderQueue({
      cache,
      onState: () => {},
      render: async () => ({ buffer: buf(7), engineId: 'sam' as const }),
    });
    const p = defaultPad('p0');
    p.text = 'heavy'; // pad asks for mespeak
    q.request(p);
    await vi.advanceTimersByTimeAsync(600);
    expect(q.bufferFor(p)?.length).toBe(7); // audible, not silent
    expect(q.isFallback('p0')).toBe(true);
    expect(cache.size).toBe(0); // still refused by the keyed cache
  });

  it('a true render replaces the fallback and flips the flag', async () => {
    let actual: EngineId = 'sam'; // mespeak still loading
    const q = new RenderQueue({
      cache: new RenderCache(),
      onState: () => {},
      render: async () => ({ buffer: buf(actual === 'sam' ? 7 : 9), engineId: actual }),
    });
    const p = defaultPad('p0');
    p.text = 'heavy';
    q.request(p);
    await vi.advanceTimersByTimeAsync(600);
    expect(q.isFallback('p0')).toBe(true);

    actual = 'mespeak'; // engine finished loading
    q.request(p);
    await vi.advanceTimersByTimeAsync(600);
    expect(q.bufferFor(p)?.length).toBe(9);
    expect(q.isFallback('p0')).toBe(false);
  });

  it('keeps serving the old substitution while a new render is pending', async () => {
    const resolvers: Array<() => void> = [];
    const q = new RenderQueue({
      cache: new RenderCache(),
      onState: () => {},
      render: (i) =>
        new Promise<{ buffer: AudioBuffer; engineId: EngineId }>((res) =>
          resolvers.push(() => res({ buffer: buf(i.text.length), engineId: 'sam' })),
        ),
    });
    const p = defaultPad('p0');
    p.text = 'aaa';
    q.request(p);
    await vi.advanceTimersByTimeAsync(600);
    resolvers[0]!();
    await vi.advanceTimersByTimeAsync(0);
    expect(q.bufferFor(p)?.length).toBe(3);

    p.text = 'bbbb';
    q.request(p);
    await vi.advanceTimersByTimeAsync(600); // new render fired, still pending
    expect(q.bufferFor(p)?.length).toBe(3); // old substitution still audible
    expect(q.isFallback('p0')).toBe(true);
    resolvers[1]!();
    await vi.advanceTimersByTimeAsync(0);
    expect(q.bufferFor(p)?.length).toBe(4); // swap lands
  });

  it('does not retain a superseded fallback render', async () => {
    const resolvers: Array<() => void> = [];
    const q = new RenderQueue({
      cache: new RenderCache(),
      onState: () => {},
      render: (i) =>
        new Promise<{ buffer: AudioBuffer; engineId: EngineId }>((res) =>
          resolvers.push(() => res({ buffer: buf(i.text.length), engineId: 'sam' })),
        ),
    });
    const p = defaultPad('p0');
    p.text = 'aaa';
    q.request(p);
    await vi.advanceTimersByTimeAsync(600);
    p.text = 'bbbb';
    q.request(p);
    await vi.advanceTimersByTimeAsync(600);
    resolvers[1]!();
    await vi.advanceTimersByTimeAsync(0); // newer lands first
    resolvers[0]!();
    await vi.advanceTimersByTimeAsync(0); // stale lands late
    expect(q.bufferFor(p)?.length).toBe(4); // stale one never retained
  });

  it('prefers a keyed hit over a retained fallback', async () => {
    let actual: EngineId = 'mespeak';
    const q = new RenderQueue({
      cache: new RenderCache(),
      onState: () => {},
      render: async () => ({ buffer: buf(actual === 'sam' ? 7 : 9), engineId: actual }),
    });
    const p = defaultPad('p0');
    p.text = 'heavy';
    q.request(p);
    await vi.advanceTimersByTimeAsync(600); // real mespeak render, keyed

    p.engineId = 'kokoro';
    actual = 'sam'; // kokoro not loaded → substitution
    q.request(p);
    await vi.advanceTimersByTimeAsync(600);
    expect(q.isFallback('p0')).toBe(true);

    p.engineId = 'mespeak'; // back to the voice we have keyed
    expect(q.bufferFor(p)?.length).toBe(9);
    expect(q.isFallback('p0')).toBe(false);
  });

  // Once the real voice works, an old substitution must not come back to cover
  // for freshly typed text — the pad falls back to the last REAL render instead.
  // Buffer lengths distinguish the two: a substitution is 7, a real render is
  // the text length.
  it('drops a superseded substitution once a real render has landed', async () => {
    let actual: EngineId = 'sam';
    let hang = false;
    const q = new RenderQueue({
      cache: new RenderCache(),
      onState: () => {},
      render: (i) =>
        hang
          ? new Promise<Out>(() => {})
          : Promise.resolve({
              buffer: buf(actual === 'sam' ? 7 : i.text.length),
              engineId: actual,
            }),
    });
    const p = defaultPad('p0');
    p.text = 'aaa';
    q.request(p);
    await vi.advanceTimersByTimeAsync(600);
    expect(q.isFallback('p0')).toBe(true);
    expect(q.bufferFor(p)?.length).toBe(7); // the substitution

    actual = 'mespeak'; // engine finished loading
    q.request(p);
    await vi.advanceTimersByTimeAsync(600);
    expect(q.isFallback('p0')).toBe(false);
    expect(q.bufferFor(p)?.length).toBe(3); // the real render

    hang = true;
    p.text = 'bbbb';
    q.request(p);
    await vi.advanceTimersByTimeAsync(600); // new render never resolves
    expect(q.bufferFor(p)?.length).toBe(3); // keeps the real render, not the 7
    expect(q.isFallback('p0')).toBe(false); // and wears no substitution badge
  });

  it('reports no fallback for an unknown pad', () => {
    const q = new RenderQueue({
      cache: new RenderCache(),
      onState: () => {},
      render: async (i) => ({ buffer: buf(1), engineId: i.engineId }),
    });
    expect(q.isFallback('p9')).toBe(false);
  });
});

describe('RenderQueue cache-hit supersession', () => {
  // A cache hit finishes a pad's work as surely as a render does, so it has to
  // take the renderId with it. Otherwise a slow render for text the user has
  // already moved on from is still "newest" when it lands, and gets to repaint
  // the pad and install a substitution for abandoned text.
  it('a cache hit discards an in-flight render for superseded text', async () => {
    const cache = new RenderCache();
    const states: Array<{ rendering: boolean; stale: boolean }> = [];
    const resolvers: Array<() => void> = [];
    const q = new RenderQueue({
      cache,
      onState: (_id, s) => states.push({ ...s }),
      render: deferred(resolvers, 'sam'), // pad wants mespeak → substitution
    });
    const p = defaultPad('p0');
    p.text = 'slow';
    q.request(p);
    await vi.advanceTimersByTimeAsync(600); // in flight for 'slow'

    p.text = 'done'; // user moves on to text already rendered
    cache.set(cacheKey(renderInputFor(p)), buf(99), p.engineId, p.engineId);
    q.request(p);
    await vi.advanceTimersByTimeAsync(600); // cache hit → {rendering:false, stale:false}
    const settled = states.length;

    resolvers[0]!();
    await vi.advanceTimersByTimeAsync(0); // 'slow' lands late
    expect(states.length).toBe(settled); // no late repaint of a settled pad

    p.text = 'other'; // nothing cached for this
    // Falls back to the buffer the cache hit retained (99), never to audio from
    // the abandoned 'slow' render — that would arrive as a length-4 substitution.
    expect(q.bufferFor(p)?.length).toBe(99);
    expect(q.isFallback('p0')).toBe(false);
  });
});

// A cache hit means the real voice for these settings is on hand, exactly as a
// landed render does, so it retires the pad's substitution the same way. The
// substitution outranks `last` in `bufferFor`, so one left behind resurfaces the
// moment the LRU evicts the real render: a looping pad then repeats in a voice
// the user switched away from.
describe('RenderQueue cache hit retires a substitution', () => {
  const named = (name: string) => ({ name }) as unknown as AudioBuffer;
  const nameOf = (b: AudioBuffer | undefined) =>
    (b as unknown as { name: string } | undefined)?.name;

  it('plays the real render, not an old substitute, after eviction', async () => {
    const cache = new RenderCache(2);
    const q = new RenderQueue({
      cache,
      onState: () => {},
      // Kokoro's model never arrives, so SAM stands in for it.
      render: async (i) =>
        i.engineId === 'kokoro'
          ? { buffer: named(`sam-for:${i.text}`), engineId: 'sam' }
          : { buffer: named(`${i.engineId}:${i.text}`), engineId: i.engineId },
    });
    const p = defaultPad('p0');
    p.text = 'HELLO';
    q.prerender([p]);
    await vi.advanceTimersByTimeAsync(0);
    expect(nameOf(q.bufferFor(p))).toBe('mespeak:HELLO');

    p.engineId = 'kokoro';
    q.prerender([p]);
    await vi.advanceTimersByTimeAsync(0);
    expect(nameOf(q.bufferFor(p))).toBe('sam-for:HELLO');
    expect(q.isFallback('p0')).toBe(true);

    p.engineId = 'mespeak'; // back to the voice already keyed
    q.request(p);
    await vi.advanceTimersByTimeAsync(600); // settles on the cache hit
    expect(nameOf(q.bufferFor(p))).toBe('mespeak:HELLO');
    expect(q.isFallback('p0')).toBe(false);

    // Two other pads render and push p0's entry out of the two-entry cache.
    const o1 = defaultPad('p1');
    o1.text = 'OTHER1';
    const o2 = defaultPad('p2');
    o2.text = 'OTHER2';
    q.prerender([o1, o2]);
    await vi.advanceTimersByTimeAsync(0);
    expect(cache.has(cacheKey(renderInputFor(p)))).toBe(false); // evicted

    expect(nameOf(q.bufferFor(p))).toBe('mespeak:HELLO');
    expect(q.isFallback('p0')).toBe(false);
  });
});

describe('RenderQueue emptied pads', () => {
  it('goes silent when the text is cleared, even holding a fallback', async () => {
    const q = new RenderQueue({
      cache: new RenderCache(),
      onState: () => {},
      render: async () => ({ buffer: buf(7), engineId: 'sam' as const }),
    });
    const p = defaultPad('p0');
    p.text = 'abc';
    q.request(p);
    await vi.advanceTimersByTimeAsync(600);
    expect(q.bufferFor(p)?.length).toBe(7);
    expect(q.isFallback('p0')).toBe(true);

    p.text = '';
    q.request(p);
    expect(q.bufferFor(p)).toBeUndefined(); // an emptied pad makes no sound
    expect(q.isFallback('p0')).toBe(false); // and wears no warning badge
  });

  it('an in-flight render cannot install a fallback on a pad just emptied', async () => {
    const resolvers: Array<() => void> = [];
    const q = new RenderQueue({
      cache: new RenderCache(),
      onState: () => {},
      render: deferred(resolvers, 'sam'),
    });
    const p = defaultPad('p0');
    p.text = 'abc';
    q.request(p);
    await vi.advanceTimersByTimeAsync(600); // in flight

    p.text = '';
    q.request(p); // user empties the pad
    resolvers[0]!();
    await vi.advanceTimersByTimeAsync(0); // the abandoned render lands

    p.text = 'xyz'; // and types something new
    expect(q.bufferFor(p)).toBeUndefined(); // no substitution resurrected
  });
});

// The queue runs one or two renders at once. Boot prerenders every non-empty
// pad, so without a gate a full board starts 64 synths at once.
describe('RenderQueue concurrency gate', () => {
  const padsWith = (texts: string[]) =>
    texts.map((t, n) => {
      const p = defaultPad(`p${n}`);
      p.text = t;
      return p;
    });

  it('runs at most two renders at once and starts the next as slots free', async () => {
    const calls: string[] = [];
    const resolvers: Array<() => void> = [];
    const q = new RenderQueue({
      cache: new RenderCache(),
      onState: () => {},
      render: (i) => {
        calls.push(i.text);
        return deferred(resolvers)(i);
      },
    });
    for (const p of padsWith(['aa', 'bb', 'cc', 'dd', 'ee'])) q.request(p);
    await vi.advanceTimersByTimeAsync(600);
    expect(calls).toEqual(['aa', 'bb']);
    resolvers[0]!();
    await vi.advanceTimersByTimeAsync(0);
    expect(calls).toEqual(['aa', 'bb', 'cc']);
    resolvers[1]!();
    await vi.advanceTimersByTimeAsync(0);
    expect(calls).toEqual(['aa', 'bb', 'cc', 'dd']);
  });

  it('prerender goes through the same gate', () => {
    const calls: string[] = [];
    const resolvers: Array<() => void> = [];
    const q = new RenderQueue({
      cache: new RenderCache(),
      onState: () => {},
      render: (i) => {
        calls.push(i.text);
        return deferred(resolvers)(i);
      },
    });
    q.prerender(padsWith(['aa', 'bb', 'cc', 'dd', 'ee']));
    expect(calls).toEqual(['aa', 'bb']);
  });

  // A skipped job emits nothing of its own, so whatever superseded it has to
  // settle the pad — otherwise the spinner is stuck on forever.
  it('leaves no pad spinning when its queued render is skipped', async () => {
    const calls: string[] = [];
    const resolvers: Array<() => void> = [];
    const seen: boolean[] = [];
    const q = new RenderQueue({
      cache: new RenderCache(),
      onState: (id, s) => {
        if (id === 'p9') seen.push(s.rendering);
      },
      render: (i) => {
        calls.push(i.text);
        return deferred(resolvers)(i);
      },
    });
    const [h1, h2] = padsWith(['h1', 'h2']);
    const p = defaultPad('p9');
    p.text = 'x';
    q.request(h1!);
    q.request(h2!);
    q.request(p);
    await vi.advanceTimersByTimeAsync(600);
    expect(seen).toEqual([true]); // queued, reported as working

    p.text = '';
    q.request(p); // user empties it while queued
    resolvers[0]!();
    await vi.advanceTimersByTimeAsync(0);
    expect(calls).toEqual(['h1', 'h2']); // 'x' never rendered
    expect(seen[seen.length - 1]).toBe(false); // and the pad is not left spinning
  });

  it('skips a queued render that was superseded before it ever started', async () => {
    const calls: string[] = [];
    const resolvers: Array<() => void> = [];
    const q = new RenderQueue({
      cache: new RenderCache(),
      onState: () => {},
      render: (i) => {
        calls.push(i.text);
        return deferred(resolvers)(i);
      },
    });
    const [h1, h2] = padsWith(['h1', 'h2']); // these two occupy both slots
    const p = defaultPad('p9');
    p.text = 'first';
    q.request(h1!);
    q.request(h2!);
    q.request(p);
    await vi.advanceTimersByTimeAsync(600);
    expect(calls).toEqual(['h1', 'h2']); // 'first' is queued, not running

    p.text = 'second';
    q.request(p); // supersedes it while still queued
    await vi.advanceTimersByTimeAsync(600);
    resolvers[0]!();
    await vi.advanceTimersByTimeAsync(0); // one slot frees
    expect(calls).toEqual(['h1', 'h2', 'second']); // 'first' never rendered at all
  });
});

// renderInputFor must not hand out live references to pad.params/glitch/granular.
// The key is computed when the job is enqueued, but a real engine reads its input
// later, after awaiting, so a store write in between would produce audio that
// does not match the key it was cached under, poisoning that key for the rest of
// the session (cache.has short-circuits, so it never re-renders).
describe('renderInputFor snapshots', () => {
  it('copies params, glitch and granular instead of aliasing the pad', () => {
    const p = defaultPad('p0');
    p.text = 'hello';
    p.glitch = { ...defaultGlitch(), stutter: 0.5 };
    p.granular = { ...defaultGranular(), density: 40 };
    const i = renderInputFor(p);

    expect(i.params).not.toBe(p.params);
    expect(i.glitch).not.toBe(p.glitch);
    expect(i.granular).not.toBe(p.granular);

    p.params.speed = 250;
    p.glitch.stutter = 0.9;
    p.granular.density = 5;
    expect(i.params.speed).toBe(74); // DEFAULT_PARAMS.speed
    expect(i.glitch.stutter).toBe(0.5);
    expect(i.granular.density).toBe(40);
  });

  it('fills defaults for pads that carry no glitch/granular of their own', () => {
    const p = defaultPad('p0');
    p.text = 'x';
    const i = renderInputFor(p);
    expect(i.glitch).toEqual(defaultGlitch());
    expect(i.granular).toEqual(defaultGranular());
    i.glitch.stutter = 1; // must not be handing out a shared template
    expect(renderInputFor(p).glitch.stutter).toBe(0);
  });

  it('never caches audio under a key built from different values', async () => {
    const cache = new RenderCache();
    const resolvers: Array<() => void> = [];
    const q = new RenderQueue({
      cache,
      onState: () => {},
      // Like a real engine: reads its input when it actually synthesises, after
      // the await. Encodes the speed it saw into the buffer length.
      render: (i) =>
        new Promise<Out>((res) =>
          resolvers.push(() => res({ buffer: buf(i.params.speed), engineId: i.engineId })),
        ),
    });
    const p = defaultPad('p0');
    p.text = 'hello';
    q.request(p);
    await vi.advanceTimersByTimeAsync(600); // key built from speed 74

    p.params.speed = 250; // slider drag, no request yet
    resolvers[0]!();
    await vi.advanceTimersByTimeAsync(0);

    p.params.speed = 74; // back to the settings the key describes
    expect(q.bufferFor(p)?.length).toBe(74); // not speed-250 audio under the 74 key
  });
});

// Loops keep playing the old buffer until the swap. A key miss must not
// silence a pad that already has audio, whether the new text is still
// rendering or the LRU evicted its entry.
describe('RenderQueue last-render retention', () => {
  it('keeps playing the old buffer while an edit re-renders', async () => {
    const resolvers: Array<() => void> = [];
    const q = new RenderQueue({
      cache: new RenderCache(),
      onState: () => {},
      render: deferred(resolvers),
    });
    const p = defaultPad('p0');
    p.text = 'aaa';
    q.request(p);
    await vi.advanceTimersByTimeAsync(600);
    resolvers[0]!();
    await vi.advanceTimersByTimeAsync(0);
    expect(q.bufferFor(p)?.length).toBe(3);

    p.text = 'bbbb';
    q.request(p);
    await vi.advanceTimersByTimeAsync(100); // mid-debounce
    expect(q.bufferFor(p)?.length).toBe(3); // still audible
    await vi.advanceTimersByTimeAsync(600); // render running
    expect(q.bufferFor(p)?.length).toBe(3); // still the old buffer
    resolvers[1]!();
    await vi.advanceTimersByTimeAsync(0);
    expect(q.bufferFor(p)?.length).toBe(4); // swap lands
  });

  it('survives LRU eviction of its cache entry', async () => {
    const cache = new RenderCache();
    const q = new RenderQueue({
      cache,
      onState: () => {},
      render: async (i) => ({ buffer: buf(i.text.length), engineId: i.engineId }),
    });
    const p = defaultPad('p0');
    p.text = 'keepme';
    q.request(p);
    await vi.advanceTimersByTimeAsync(600);
    expect(q.bufferFor(p)?.length).toBe(6);

    for (let i = 0; i < 128; i++) cache.set(`filler${i}`, buf(0), 'sam', 'sam');
    expect(cache.has(cacheKey(renderInputFor(p)))).toBe(false); // evicted
    expect(q.bufferFor(p)?.length).toBe(6); // a looping pad does not fall silent
  });

  it('retains on the cache-hit path as well as after a render', async () => {
    const cache = new RenderCache();
    const q = new RenderQueue({
      cache,
      onState: () => {},
      render: async (i) => ({ buffer: buf(99), engineId: i.engineId }),
    });
    const p = defaultPad('p0');
    p.text = 'cached';
    cache.set(cacheKey(renderInputFor(p)), buf(42), p.engineId, p.engineId);
    q.request(p);
    await vi.advanceTimersByTimeAsync(600); // hits the cache, no render

    p.text = 'fresh'; // nothing cached for this yet
    expect(q.bufferFor(p)?.length).toBe(42); // keeps playing what it last had
  });

  it('prefers a substitution for the current text over an older real render', async () => {
    let actual: EngineId = 'mespeak';
    const q = new RenderQueue({
      cache: new RenderCache(),
      onState: () => {},
      render: async (i) => ({ buffer: buf(i.text.length), engineId: actual }),
    });
    const p = defaultPad('p0');
    p.text = 'aaa';
    q.request(p);
    await vi.advanceTimersByTimeAsync(600); // real render, length 3

    actual = 'sam'; // engine gone; next render substitutes
    p.text = 'bbbb';
    q.request(p);
    await vi.advanceTimersByTimeAsync(600);
    expect(q.bufferFor(p)?.length).toBe(4); // right words in the wrong voice wins
    expect(q.isFallback('p0')).toBe(true);
  });

  it('drops the retained buffer when the pad is emptied', async () => {
    const q = new RenderQueue({
      cache: new RenderCache(),
      onState: () => {},
      render: async (i) => ({ buffer: buf(i.text.length), engineId: i.engineId }),
    });
    const p = defaultPad('p0');
    p.text = 'abc';
    q.request(p);
    await vi.advanceTimersByTimeAsync(600);
    expect(q.bufferFor(p)?.length).toBe(3);

    p.text = '';
    q.request(p);
    expect(q.bufferFor(p)).toBeUndefined();
    p.text = 'xyz'; // types something new
    expect(q.bufferFor(p)).toBeUndefined(); // nothing resurrected
  });
});

describe('RenderQueue key memoisation', () => {
  // The memo is validated against the pad's live values rather than invalidated
  // by request(). Pads are mutated in place without a request all the time — a
  // slider drag writes to the store and only re-renders on release — so a memo
  // that trusted request() would answer with a stale key.
  it('notices a pad mutated without a request', async () => {
    const cache = new RenderCache();
    const q = new RenderQueue({
      cache,
      onState: () => {},
      render: async () => ({ buffer: buf(7), engineId: 'sam' as const }),
    });
    const p = defaultPad('p0');
    p.text = 'heavy';
    q.request(p);
    await vi.advanceTimersByTimeAsync(600);
    expect(q.isFallback('p0')).toBe(true); // substitution for the speed-74 settings

    p.params.speed = 250; // mutated with NO request
    cache.set(cacheKey(renderInputFor(p)), buf(5), p.engineId, p.engineId);
    expect(q.isFallback('p0')).toBe(false); // the new settings have real audio
    expect(q.bufferFor(p)?.length).toBe(5);
  });

  it('follows a pad through glitch and engine changes', async () => {
    const cache = new RenderCache();
    const q = new RenderQueue({
      cache,
      onState: () => {},
      render: async (i) => ({ buffer: buf(i.text.length), engineId: i.engineId }),
    });
    const p = defaultPad('p0');
    p.text = 'abcd';
    q.request(p);
    await vi.advanceTimersByTimeAsync(600);
    expect(q.bufferFor(p)?.length).toBe(4); // keyed hit

    p.glitch = { ...defaultGlitch(), stutter: 0.7 }; // different audio entirely
    cache.set(cacheKey(renderInputFor(p)), buf(11), p.engineId, p.engineId);
    expect(q.bufferFor(p)?.length).toBe(11);

    p.engineId = 'kokoro';
    cache.set(cacheKey(renderInputFor(p)), buf(22), p.engineId, p.engineId);
    expect(q.bufferFor(p)?.length).toBe(22);
  });
});

/* reset(): dropping what is retained per pad when the whole board changes. */

describe('RenderQueue reset', () => {
  const queue = (over: Partial<ConstructorParameters<typeof RenderQueue>[0]> = {}) => {
    const cache = new RenderCache();
    const q = new RenderQueue({
      cache,
      onState: () => {},
      render: async (i) => ({ buffer: buf(i.text.length), engineId: i.engineId }),
      ...over,
    });
    return { cache, q };
  };

  it('drops retained audio so a loaded board cannot play the previous one', async () => {
    const { q } = queue();
    const before = defaultPad('p0');
    before.text = 'old board';
    q.prerender([before]);
    await vi.advanceTimersByTimeAsync(600);
    expect(q.bufferFor(before)).toBeDefined();

    // The board is replaced: same pad id, different words, nothing rendered for
    // them yet. The retained buffer is keyed by PAD, not by content, so without
    // a reset the new pad speaks the old board's line.
    const after = defaultPad('p0');
    after.text = 'new board';
    expect(q.bufferFor(after)).toBeDefined();

    q.reset();
    expect(q.bufferFor(after)).toBeUndefined();
  });

  it('drops a retained fallback and its badge', async () => {
    const { q } = queue({ render: async () => ({ buffer: buf(1), engineId: 'sam' as EngineId }) });
    const pad = defaultPad('p0');
    pad.text = 'hi';
    pad.engineId = 'kokoro';
    q.prerender([pad]);
    await vi.advanceTimersByTimeAsync(600);
    expect(q.isFallback('p0')).toBe(true);
    expect(q.bufferFor(pad)).toBeDefined();

    q.reset();
    expect(q.isFallback('p0')).toBe(false);
    expect(q.bufferFor(pad)).toBeUndefined();
  });

  it('leaves the keyed cache alone — it is content-addressed, so it stays true', async () => {
    const { cache, q } = queue();
    const pad = defaultPad('p0');
    pad.text = 'same words';
    q.prerender([pad]);
    await vi.advanceTimersByTimeAsync(600);
    const size = cache.size;
    expect(size).toBe(1);

    q.reset();
    expect(cache.size).toBe(size);
    // A board that happens to bring the same pad back gets its render for free.
    expect(q.bufferFor(pad)).toBeDefined();
  });

  it('cancels a debounced request that has not fired yet', async () => {
    const calls: string[] = [];
    const { q } = queue({
      render: async (i) => {
        calls.push(i.text);
        return { buffer: buf(1), engineId: i.engineId };
      },
    });
    const pad = defaultPad('p0');
    pad.text = 'half-typed';
    q.request(pad);
    q.reset();
    await vi.advanceTimersByTimeAsync(600);
    expect(calls).toEqual([]);
  });

  it('discards a render still in flight rather than letting it repaint a gone pad', async () => {
    const resolvers: Array<() => void> = [];
    const states: string[] = [];
    const { q } = queue({
      onState: (id, s) => states.push(`${id}:${s.rendering}`),
      render: deferred(resolvers),
    });
    const pad = defaultPad('p0');
    pad.text = 'hello';
    q.prerender([pad]);
    expect(states).toEqual(['p0:true']);

    q.reset();
    resolvers[0]();
    await vi.advanceTimersByTimeAsync(10);
    expect(states).toEqual(['p0:true']); // no completion write for the old board
  });
});

describe('RenderQueue error reporting is scoped to the render that matters', () => {
  it('stays quiet about a render the pad has already moved past', async () => {
    const resolvers: Array<() => void> = [];
    const rejecters: Array<() => void> = [];
    const errors: string[] = [];
    const q = new RenderQueue({
      cache: new RenderCache(),
      onState: () => {},
      onError: (id) => errors.push(id),
      render: (i: { text: string }) =>
        new Promise<Out>((res, rej) => {
          resolvers.push(() => res({ buffer: buf(i.text.length), engineId: 'mespeak' }));
          rejecters.push(() => rej(new Error('engine choked')));
        }),
    });

    const pad = defaultPad('p0');
    pad.text = 'first';
    q.prerender([pad]);
    pad.text = 'second'; // the user typed on
    q.request(pad);
    await vi.advanceTimersByTimeAsync(600);

    rejecters[0](); // the ABANDONED render fails
    await vi.advanceTimersByTimeAsync(10);
    // Nobody is waiting on that text any more, so it is not the user's problem.
    expect(errors).toEqual([]);

    rejecters[1](); // the current one fails
    await vi.advanceTimersByTimeAsync(10);
    expect(errors).toEqual(['p0']);
  });

  it('stays quiet about renders orphaned by a board load', async () => {
    const rejecters: Array<() => void> = [];
    const errors: string[] = [];
    const q = new RenderQueue({
      cache: new RenderCache(),
      onState: () => {},
      onError: (id) => errors.push(id),
      render: () =>
        new Promise<Out>((_res, rej) => {
          rejecters.push(() => rej(new Error('gone')));
        }),
    });
    const pad = defaultPad('p0');
    pad.text = 'old board';
    q.prerender([pad]);
    q.reset();
    rejecters[0]();
    await vi.advanceTimersByTimeAsync(10);
    expect(errors).toEqual([]);
  });
});

describe('RenderQueue defer', () => {
  const q = (
    render: (i: { text: string; engineId: EngineId }) => Promise<Out>,
    cache = new RenderCache(),
  ) => new RenderQueue({ cache, onState: () => {}, render: render as never });

  it('cancels a debounce an earlier request armed for the same pad', async () => {
    // Skipping `request` also skips the `clearTimer`
    // inside it, so the earlier window survives. Its closure holds the pad
    // OBJECT, which the store mutates in place, so when it fires it renders
    // whatever the pad says by then — the very engine the caller was avoiding.
    const calls: string[] = [];
    const queue = q(async (i) => {
      calls.push(`${i.engineId}:${i.text}`);
      return { buffer: buf(1), engineId: i.engineId };
    });
    const pad = defaultPad('p0');
    pad.text = 'first line';
    queue.request(pad);

    pad.text = 'second line';
    pad.engineId = 'kokoro';
    queue.defer(pad);

    await vi.advanceTimersByTimeAsync(2000);
    expect(calls).toEqual([]);
  });

  it('takes the renderId so work already in flight cannot land', async () => {
    const releases: Array<() => void> = [];
    const cache = new RenderCache();
    const queue = q(deferred(releases, 'mespeak') as never, cache);
    const pad = defaultPad('p0');
    pad.text = 'in flight';
    queue.request(pad);
    await vi.advanceTimersByTimeAsync(600);
    expect(releases).toHaveLength(1);

    queue.defer(pad);
    releases[0](); // the render resolves AFTER the defer
    await vi.advanceTimersByTimeAsync(0);
    // Nothing installed: the pad was deferred, so this result belongs to a
    // render nobody is waiting for.
    expect(cache.get(cacheKey(renderInputFor(pad)))).toBeUndefined();
  });

  it('leaves the pad renderable, so a later sweep still picks it up', async () => {
    // Cancelling must not make a pad invisible to `prerenderBoard`, which is
    // what renders it once the model finally lands.
    const calls: string[] = [];
    const queue = q(async (i) => {
      calls.push(i.text);
      return { buffer: buf(1), engineId: i.engineId };
    });
    const pad = defaultPad('p0');
    pad.text = 'deferred line';
    queue.request(pad);
    queue.defer(pad);
    await vi.advanceTimersByTimeAsync(2000);
    expect(calls).toEqual([]);

    queue.prerender([pad]);
    await vi.advanceTimersByTimeAsync(0);
    expect(calls).toEqual(['deferred line']);
  });

  it('reports a deferred pad as no longer rendering', async () => {
    const states: Array<{ rendering: boolean; stale: boolean }> = [];
    const queue = new RenderQueue({
      cache: new RenderCache(),
      onState: (_id, s) => states.push({ ...s }),
      render: async (i) => ({ buffer: buf(1), engineId: i.engineId }),
    });
    const pad = defaultPad('p0');
    pad.text = 'x';
    queue.request(pad);
    await vi.advanceTimersByTimeAsync(600);
    queue.defer(pad);
    // Has text but no audio for it: not rendering, and honestly still stale.
    expect(states.at(-1)).toEqual({ rendering: false, stale: true });
  });
});

describe('RenderQueue word renders', () => {
  /** A pad set up to speak one word per interval. */
  const wordPad = (text: string, id = 'p0') => {
    const pad = defaultPad(id);
    pad.text = text;
    pad.rhythm = { mode: 'word', intervalBeats: 1, pattern: 'straight' };
    return pad;
  };
  /** A queue whose buffers are as long as the text they were rendered from. */
  const byLength = (cache = new RenderCache()) => {
    const calls: string[] = [];
    return {
      calls,
      cache,
      queue: new RenderQueue({
        cache,
        onState: () => {},
        render: async (i) => {
          calls.push(i.text);
          return { buffer: buf(i.text.length), engineId: i.engineId };
        },
      }),
    };
  };

  it('renders every word of the sentence as well as the whole text', async () => {
    const { queue, calls } = byLength();
    const pad = wordPad('ALL DOORS SEALED');
    queue.request(pad);
    await vi.advanceTimersByTimeAsync(600);

    expect(calls).toContain('ALL DOORS SEALED'); // the whole line still renders...
    expect(calls).toContain('ALL'); // ...and so does each word
    expect(calls).toContain('DOORS');
    expect(calls).toContain('SEALED');
    expect(queue.wordBufferFor(pad, 0)?.length).toBe(3);
    expect(queue.wordBufferFor(pad, 1)?.length).toBe(5);
    expect(queue.wordBufferFor(pad, 2)?.length).toBe(6);
    // Past the end of the sentence there is nothing to say, and the whole-text
    // buffer must never be served in a word's place.
    expect(queue.wordBufferFor(pad, 3)).toBeUndefined();
    expect(queue.wordBufferFor(pad, -1)).toBeUndefined();
    // The whole-text render is untouched by all of this: turning the mode off
    // has to be instant, and a pad that is not in the mode still plays it.
    expect(queue.bufferFor(pad)?.length).toBe(16);
  });

  it('renders no words with the mode off, and stops rendering them when it is turned off', async () => {
    const { queue, calls } = byLength();
    const pad = defaultPad('p0');
    pad.text = 'ALL DOORS SEALED';
    queue.request(pad);
    await vi.advanceTimersByTimeAsync(600);
    expect(calls).toEqual(['ALL DOORS SEALED']);
    expect(queue.wordBufferFor(pad, 0)).toBeUndefined();

    pad.rhythm = { mode: 'word', intervalBeats: 1, pattern: 'straight' };
    queue.request(pad);
    await vi.advanceTimersByTimeAsync(600);
    expect(queue.wordBufferFor(pad, 0)?.length).toBe(3);

    // Turned off again: the pad stops spending renders on words entirely. What
    // is already in the keyed cache stays there, as it does for everything —
    // the cache is content-addressed and nothing is invalidated by a mode.
    pad.rhythm = { mode: 'off', intervalBeats: 1, pattern: 'straight' };
    pad.text = 'HULL BREACH IMMINENT';
    calls.length = 0;
    queue.request(pad);
    await vi.advanceTimersByTimeAsync(600);
    expect(calls).toEqual(['HULL BREACH IMMINENT']);
    expect(queue.bufferFor(pad)?.length).toBe(20); // the pad itself still speaks
  });

  it('re-renders only the word that changed, and never speaks a stale one', async () => {
    const { queue, calls } = byLength();
    const pad = wordPad('ALPHA BRAVO CHARLIE');
    queue.request(pad);
    await vi.advanceTimersByTimeAsync(600);
    calls.length = 0;

    pad.text = 'ALPHA DELTA CHARLIE';
    queue.request(pad);
    await vi.advanceTimersByTimeAsync(600);

    expect(calls).toContain('DELTA');
    expect(calls).not.toContain('ALPHA'); // unchanged words are adopted
    expect(calls).not.toContain('CHARLIE');
    expect(queue.wordBufferFor(pad, 0)?.length).toBe(5);
    expect(queue.wordBufferFor(pad, 1)?.length).toBe(5);
    expect(queue.wordBufferFor(pad, 2)?.length).toBe(7);
  });

  it('answers with nothing for a word whose render has not landed yet', async () => {
    // Never the word the pad used to say: half an old sentence is not a sentence.
    const resolvers: Array<() => void> = [];
    /** Let everything queued resolve, including work that only got a slot as
     *  earlier work finished — there are two slots and three jobs here. */
    const settle = async (): Promise<void> => {
      for (let pass = 0; pass < 10 && resolvers.length > 0; pass++) {
        for (const resolve of resolvers.splice(0)) resolve();
        await vi.advanceTimersByTimeAsync(0);
      }
    };
    const queue = new RenderQueue({
      cache: new RenderCache(),
      onState: () => {},
      render: (i) =>
        new Promise<Out>((res) =>
          resolvers.push(() => res({ buffer: buf(i.text.length), engineId: i.engineId })),
        ),
    });
    const pad = wordPad('ALPHA BRAVO');
    queue.request(pad);
    await vi.advanceTimersByTimeAsync(600);
    await settle();
    expect(queue.wordBufferFor(pad, 1)?.length).toBe(5);

    pad.text = 'ALPHA DELTAWORD';
    queue.request(pad);
    expect(queue.wordBufferFor(pad, 1)).toBeUndefined();
    expect(queue.wordBufferFor(pad, 0)?.length).toBe(5); // the untouched one still speaks
    await vi.advanceTimersByTimeAsync(600);
    await settle();
    expect(queue.wordBufferFor(pad, 1)?.length).toBe(9);
  });

  it('follows a word through an insertion rather than by its index', async () => {
    // Retention is carried by KEY: putting a word at the front shifts every
    // index behind it while changing none of their audio.
    const { queue, calls } = byLength();
    const pad = wordPad('BRAVO CHARLIE');
    queue.request(pad);
    await vi.advanceTimersByTimeAsync(600);
    calls.length = 0;

    pad.text = 'ALPHA BRAVO CHARLIE';
    queue.request(pad);
    await vi.advanceTimersByTimeAsync(600);
    expect(calls).toContain('ALPHA');
    expect(calls).not.toContain('BRAVO');
    expect(calls).not.toContain('CHARLIE');
    expect(queue.wordBufferFor(pad, 2)?.length).toBe(7);
  });

  it('keeps a word audible after the cache evicts it', async () => {
    // The keyed cache holds 128 entries and a 32-word sentence is a quarter of
    // that, so eviction under a couple of long pads is the ordinary case, and
    // nothing would ever re-render an evicted word.
    const cache = new RenderCache(2);
    const { queue } = byLength(cache);
    const pad = wordPad('ALPHA BRAVO CHARLIE DELTAS');
    queue.request(pad);
    await vi.advanceTimersByTimeAsync(600);
    expect(cache.size).toBe(2); // four words + the line, capped
    for (const [i, len] of [5, 5, 7, 6].entries()) {
      expect(queue.wordBufferFor(pad, i)?.length).toBe(len);
    }
  });

  it('serves a substituted word and keeps asking for the real engine', async () => {
    let actual: EngineId = 'sam'; // mespeak still loading
    const cache = new RenderCache();
    const queue = new RenderQueue({
      cache,
      onState: () => {},
      render: async (i) => ({
        buffer: buf(actual === 'sam' ? 70 : i.text.length),
        engineId: actual,
      }),
    });
    const pad = wordPad('ALPHA BRAVO');
    queue.request(pad);
    await vi.advanceTimersByTimeAsync(600);
    expect(queue.wordBufferFor(pad, 0)?.length).toBe(70); // audible, not silent
    expect(cache.size).toBe(0); // never keyed as mespeak

    actual = 'mespeak';
    queue.request(pad);
    await vi.advanceTimersByTimeAsync(600);
    expect(queue.wordBufferFor(pad, 0)?.length).toBe(5);
    expect(queue.wordBufferFor(pad, 1)?.length).toBe(5);
  });

  it('truncates the sequence at the word cap', async () => {
    const { queue } = byLength();
    const pad = wordPad(Array.from({ length: MAX_RHYTHM_WORDS + 5 }, (_, i) => `w${i}`).join(' '));
    queue.request(pad);
    await vi.advanceTimersByTimeAsync(2000);
    expect(queue.wordBufferFor(pad, MAX_RHYTHM_WORDS - 1)).toBeDefined();
    expect(queue.wordBufferFor(pad, MAX_RHYTHM_WORDS)).toBeUndefined();
  });

  it('reports one fault per sentence, not one per word', async () => {
    const errors: string[] = [];
    const queue = new RenderQueue({
      cache: new RenderCache(),
      onState: () => {},
      render: async () => {
        throw new Error('every engine is down');
      },
      onError: (id) => errors.push(id),
    });
    const pad = wordPad('ALPHA BRAVO CHARLIE DELTA');
    queue.request(pad);
    await vi.advanceTimersByTimeAsync(2000);
    // One for the whole line and one for the sentence — not five.
    expect(errors).toEqual(['p0', 'p0']);
  });

  it('drops word work when the pad is emptied or deferred', async () => {
    const { queue, calls } = byLength();
    const pad = wordPad('ALPHA BRAVO');
    queue.request(pad);
    await vi.advanceTimersByTimeAsync(600);
    expect(queue.wordBufferFor(pad, 0)).toBeDefined();

    pad.text = '';
    queue.request(pad);
    expect(queue.wordBufferFor(pad, 0)).toBeUndefined();

    pad.text = 'ECHO FOXTROT';
    calls.length = 0;
    queue.request(pad);
    queue.defer(pad); // engine not ready after all
    await vi.advanceTimersByTimeAsync(2000);
    expect(calls).toEqual([]);
    expect(queue.wordBufferFor(pad, 0)).toBeUndefined();

    queue.prerender([pad]); // the model landed
    await vi.advanceTimersByTimeAsync(600);
    expect(calls).toContain('ECHO');
    expect(queue.wordBufferFor(pad, 1)?.length).toBe(7);
  });

  it('lets no retained word survive the board being replaced', async () => {
    // A cache that keeps nothing, so retention is the only thing that can
    // answer — which is exactly what a load must take away. Retained audio is
    // keyed by PAD, so without this p0 would speak the previous board's words.
    const { queue } = byLength(new RenderCache(0));
    const pad = wordPad('ALPHA BRAVO');
    queue.request(pad);
    await vi.advanceTimersByTimeAsync(600);
    expect(queue.wordBufferFor(pad, 0)?.length).toBe(5);

    queue.reset(); // a load, an import, a link
    expect(queue.wordBufferFor(pad, 0)).toBeUndefined();
    expect(queue.wordBufferFor(pad, 1)).toBeUndefined();
  });

  it('renders a repeated word once, however many times the line says it', async () => {
    // "MAYDAY MAYDAY MAYDAY" is one render, not three. Repetition is the whole
    // idiom of the radio and numbers-station lines this board is full of, and
    // on kokoro each duplicate would be a model invocation for audio the cache
    // already holds under the identical key.
    const { queue, calls } = byLength();
    const pad = wordPad('MAYDAY MAYDAY MAYDAY GO GO GO GO');
    queue.request(pad);
    await vi.advanceTimersByTimeAsync(2000);

    const words = calls.filter((t) => t !== pad.text);
    expect([...words].sort()).toEqual(['GO', 'MAYDAY']); // two renders, not seven
    // ...and every occurrence still speaks, from the one shared slot.
    for (const [i, len] of [6, 6, 6, 2, 2, 2, 2].entries()) {
      expect(queue.wordBufferFor(pad, i)?.length).toBe(len);
    }
  });

  it('leaves a settled word pad alone on a bank sweep', async () => {
    // `prerender` clears the pad's debounce, so sweeping a pad that needs
    // nothing would render whatever half-finished text is in the field at that
    // moment — and a bank switch sweeps every pad on the board.
    const { queue, calls } = byLength();
    const pad = wordPad('ALPHA BRAVO');
    queue.prerender([pad]);
    await vi.advanceTimersByTimeAsync(0);
    calls.length = 0;

    pad.text = 'ALPHA BRAVO CHAR'; // mid-typing, debounce armed
    queue.request(pad);
    queue.prerender([pad]); // the user switches bank
    await vi.advanceTimersByTimeAsync(600);
    // One settled render of the finished text, not a partial one on the sweep.
    expect(calls).toContain('ALPHA BRAVO CHAR');
    expect(calls).not.toContain('ALPHA BRAVO'); // the stale whole line
  });

  it('prerenders words on a sweep without re-rendering the ones it has', async () => {
    const { queue, calls } = byLength();
    const pad = wordPad('ALPHA BRAVO');
    queue.prerender([pad]);
    await vi.advanceTimersByTimeAsync(0);
    expect([...calls].sort()).toEqual(['ALPHA', 'ALPHA BRAVO', 'BRAVO']);

    calls.length = 0;
    queue.prerender([pad]); // the sweep runs again
    await vi.advanceTimersByTimeAsync(0);
    expect(calls).toEqual([]);
    expect(queue.wordBufferFor(pad, 1)?.length).toBe(5);
  });
});
