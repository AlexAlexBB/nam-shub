/**
 * The press that lands before the app can hear it.
 *
 * `main.ts` cannot attach its real handler until the whole module graph has
 * evaluated — imports are hoisted, so every dependency runs first. On a cold
 * load that window is long enough for an eager player to press ENERGIZE GRID
 * and have nothing whatsoever happen. These tests pin both halves: bootGate
 * remembers the press, and main honours it once it is finally listening.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

/** Mirrors index.html: the button ships DISABLED with a status saying why. */
const SHELL = `
  <div id="boot"><button id="boot-btn" type="button" disabled>ENERGIZE GRID</button>
    <p id="boot-status">INITIALIZING…</p></div>
  <div id="app" hidden>
    <header id="transport-bar"></header>
    <section id="grid"></section>
    <aside id="inspector"></aside>
    <section id="seq-drawer"></section>
    <div id="fx-panel" hidden></div>
    <div id="live-region"></div>
  </div>`;

beforeEach(() => {
  vi.resetModules();
  document.body.innerHTML = SHELL;
});
afterEach(() => {
  vi.resetModules();
});

const bootBtn = () => document.getElementById('boot-btn') as HTMLButtonElement;

describe('bootGate', () => {
  it('takes the button live as soon as a script can', async () => {
    expect(bootBtn().disabled).toBe(true); // as shipped
    await import('../src/bootGate');
    expect(bootBtn().disabled).toBe(false);
  });

  it('refuses a press before any script has run, rather than eating it', () => {
    // A disabled button fires no click at all, which is the point: the press is
    // visibly declined (dimmed, progress cursor) instead of vanishing into a
    // button that looks live and does nothing.
    let clicks = 0;
    bootBtn().addEventListener('click', () => {
      clicks++;
    });
    bootBtn().click();
    expect(clicks).toBe(0);
  });

  it('remembers a press that arrives before the app is listening', async () => {
    const gate = await import('../src/bootGate');
    expect(gate.bootWasRequested()).toBe(false);

    bootBtn().click();
    expect(gate.bootWasRequested()).toBe(true);
  });

  it('says the app is still warming up during the gap it describes', async () => {
    await import('../src/bootGate');
    expect(document.getElementById('boot-status')!.textContent).toBe('WARMING UP…');
  });

  it('does nothing at all when there is no boot gate to guard', async () => {
    document.body.innerHTML = '';
    await expect(import('../src/bootGate')).resolves.toBeDefined();
  });
});

describe('main honours a press it was too late to hear', () => {
  /**
   * jsdom has no Web Audio. The boot path only has to get as far as trying to
   * build the engine for this to prove the press was acted on, so the stub is
   * the smallest thing `new AudioEngine()` will accept.
   */
  const stubAudio = (): void => {
    const node = () => ({
      connect: () => {},
      disconnect: () => {},
      gain: { value: 1, setTargetAtTime: () => {} },
    });
    class FakeContext {
      state = 'running';
      currentTime = 0;
      destination = node();
      addEventListener = () => {};
      createGain = node;
      createAnalyser = () => ({ ...node(), fftSize: 0, smoothingTimeConstant: 0 });
      createBuffer = () => ({});
      createBufferSource = () => ({ ...node(), start: () => {}, buffer: null });
      createMediaStreamDestination = () => ({ ...node(), stream: {} });
      resume = () => Promise.resolve();
      close = () => Promise.resolve();
    }
    vi.stubGlobal('AudioContext', FakeContext);
  };

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('boots without waiting for a second press', async () => {
    stubAudio();
    // The exact ordering of a cold load: the gate is in place, the player
    // presses, and only afterwards does the rest of the graph finish.
    await import('../src/bootGate');
    bootBtn().click();
    await import('../src/main');
    await Promise.resolve();
    await new Promise((r) => setTimeout(r, 0));

    // jsdom cannot finish a real boot — there is no Web Audio behind the stub —
    // so the proof that the press was ACTED ON is that boot ran far enough to
    // report. Doing nothing at all is the bug this guards.
    const status = document.getElementById('boot-status')!.textContent ?? '';
    expect(status).not.toBe('');
    expect(status).toMatch(/SPINNING UP|BOOT FAILED/);
  });

  it('leaves the button alone when nobody pressed it', async () => {
    stubAudio();
    await import('../src/bootGate');
    await import('../src/main');
    expect(bootBtn().disabled).toBe(false);
    // And the warming-up notice is cleared once it stops being true.
    expect(document.getElementById('boot-status')!.textContent).toBe('');
  });
});

/* The share hash is spent only once the board has somewhere else to live */

describe('boot spends the share hash only when the slot took the board', () => {
  /** A real share link for a recognisably-named board. */
  const shareLink = async (): Promise<string> => {
    const { toHash, defaultBoard } = await import('../src/board/codec');
    const board = defaultBoard();
    board.name = 'FROM A FRIEND';
    return toHash(board);
  };

  const stubAudio = (): void => {
    class FakeContext {
      state = 'running';
      currentTime = 0;
      destination = {};
      addEventListener = () => {};
      createGain = () => ({
        connect: () => {},
        disconnect: () => {},
        gain: { value: 1, setTargetAtTime: () => {} },
      });
      createAnalyser = () => ({
        connect: () => {},
        disconnect: () => {},
        fftSize: 0,
        smoothingTimeConstant: 0,
      });
      createBuffer = () => ({});
      createBufferSource = () => ({
        connect: () => {},
        disconnect: () => {},
        start: () => {},
        buffer: null,
      });
      createMediaStreamDestination = () => ({
        connect: () => {},
        disconnect: () => {},
        stream: {},
      });
      resume = () => Promise.resolve();
      close = () => Promise.resolve();
    }
    vi.stubGlobal('AudioContext', FakeContext);
  };

  /** Boot far enough for the hash to be adopted (or not). */
  const bootWith = async (hash: string): Promise<void> => {
    vi.resetModules();
    document.body.innerHTML = SHELL;
    history.replaceState(null, '', `${location.pathname}${hash}`);
    stubAudio();
    await import('../src/bootGate');
    bootBtn().click();
    await import('../src/main');
    // hydrate() inflates the hash asynchronously; wait for it to be adopted.
    for (
      let i = 0;
      i < 40 && localStorage.getItem('rb.board') === null && location.hash !== '';
      i++
    ) {
      await new Promise((r) => setTimeout(r, 10));
    }
  };

  beforeEach(() => {
    localStorage.clear();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    history.replaceState(null, '', location.pathname);
  });

  it('clears the hash once the autosave slot has the board', async () => {
    await bootWith(await shareLink());
    expect(loadedName()).toBe('FROM A FRIEND');
    expect(location.hash).toBe('');
  });

  it('KEEPS the hash when the slot refuses the write', async () => {
    // Quota exceeded, or a privacy mode that throws on write. The hash is the
    // only copy of a shared board; clearing it here loses the board outright
    // on the next reload, with nothing anywhere to restore it from.
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('QuotaExceededError');
    });
    await bootWith(await shareLink());
    expect(location.hash.startsWith('#rb1:')).toBe(true);
  });
});

/** The board name currently sitting in the autosave slot, if any. */
function loadedName(): string | undefined {
  const raw = localStorage.getItem('rb.board');
  return raw ? (JSON.parse(raw).name as string | undefined) : undefined;
}
