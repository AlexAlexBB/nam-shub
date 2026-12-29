/**
 * The whole app, booted from the real index.html and used the way a player
 * uses it: by pressing what is on the page. Only the sound hardware is fake.
 * It counts the sounds that reach it, which is as close to hearing them as a
 * test gets.
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import { readFileSync } from 'node:fs';
import { vi } from 'vitest';

/** Every sound sent to the speakers since the page opened. */
let sounds: { ends: number; over: () => void }[] = [];
let clock = 0;

/** A stand-in for any browser object: every property exists, can be called, and does nothing. */
function node(own: Record<string | symbol, unknown> = {}): unknown {
  return new Proxy((() => undefined) as unknown as Record<string | symbol, unknown>, {
    apply: () => node(),
    get(_target, name) {
      if (name === 'then') return undefined;
      if (name === Symbol.toPrimitive) return () => 0;
      return name in own ? own[name] : (own[name] = node({ value: 0 }));
    },
    set(_target, name, value) {
      own[name] = value;
      return true;
    },
  });
}

class FakeBuffer {
  private data: Float32Array[];
  constructor(
    public numberOfChannels: number,
    public length: number,
    public sampleRate: number,
  ) {
    this.data = Array.from({ length: numberOfChannels }, () => new Float32Array(length));
  }
  get duration() {
    return this.length / this.sampleRate;
  }
  getChannelData(channel: number) {
    return this.data[channel];
  }
  copyToChannel(from: Float32Array, channel: number) {
    this.data[channel].set(from);
  }
}

class FakeContext {
  state = 'running';
  sampleRate = 44100;
  baseLatency = 0;
  outputLatency = 0;
  destination = node();
  private mine = sounds;
  audioWorklet = { addModule: () => Promise.reject(new Error('no worklet in a test')) };
  get currentTime() {
    return clock;
  }
  addEventListener() {}
  removeEventListener() {}
  resume = () => Promise.resolve();
  close = () => Promise.resolve();
  createBuffer = (channels: number, length: number, rate: number) =>
    new FakeBuffer(channels, length, rate);
  createBufferSource = () => {
    const source = node({ buffer: null, onended: null }) as {
      buffer: FakeBuffer | null;
      onended: (() => void) | null;
      start: (at?: number) => void;
      stop: (at?: number) => void;
    };
    source.start = (at = clock) => {
      // The one-sample silence that unlocks audio on a phone is not a sound.
      if (!source.buffer || source.buffer.length <= 1) return;
      const sound = { ends: at + source.buffer.duration, over: () => source.onended?.() };
      this.mine.push(sound);
      source.stop = (when = clock) => {
        sound.ends = when;
      };
    };
    return source;
  };
}
for (const name of [
  'Gain',
  'Analyser',
  'BiquadFilter',
  'Convolver',
  'Delay',
  'DynamicsCompressor',
  'MediaStreamDestination',
  'Oscillator',
  'StereoPanner',
  'WaveShaper',
  'ChannelSplitter',
  'ChannelMerger',
  'ConstantSource',
]) {
  (FakeContext.prototype as unknown as Record<string, unknown>)[`create${name}`] = () => node();
}

const PAGE = readFileSync('index.html', 'utf8').replace(/<script[\s\S]*?<\/script>/g, '');

/**
 * A reload ends everything the last page was doing. Here that has to be done by
 * hand: its listeners and timers are stopped, and any timer it asks for later,
 * from work still in flight, is never set. Without that a closed page goes on
 * saving its board over the next one's.
 */
const page = new AsyncLocalStorage<number>();
let openPage = 0;
let leftBehind: (() => void)[] = [];
for (const target of [window, document]) {
  const add = target.addEventListener.bind(target);
  target.addEventListener = (
    name: string,
    listener: EventListenerOrEventListenerObject,
    options?: boolean | AddEventListenerOptions,
  ) => {
    leftBehind.push(() => target.removeEventListener(name, listener, options));
    add(name, listener, options);
  };
}
const realTimeout = globalThis.setTimeout;
for (const [name, cancel] of [
  ['setTimeout', 'clearTimeout'],
  ['setInterval', 'clearInterval'],
  ['requestAnimationFrame', 'cancelAnimationFrame'],
] as const) {
  const real = globalThis[name] as (...args: unknown[]) => number;
  (globalThis as Record<string, unknown>)[name] = (...args: unknown[]) => {
    if ((page.getStore() ?? openPage) !== openPage) return 0;
    const id = real(...args);
    leftBehind.push(() => globalThis[cancel](id));
    return id;
  };
}
const pause = (ms: number) => new Promise((resolve) => realTimeout(resolve, ms));

/** Open the page as a browser would (again, for a reload), then press ENERGIZE GRID and wait for the pads. */
export async function openApp(hash = ''): Promise<void> {
  vi.resetModules();
  for (const stop of leftBehind) stop();
  leftBehind = [];
  openPage++;
  sounds = [];
  history.replaceState(null, '', `/${hash}`);
  document.documentElement.innerHTML = PAGE.replace(/^[\s\S]*?<html[^>]*>|<\/html>\s*$/g, '');
  vi.stubGlobal('AudioContext', FakeContext);
  // The scope draws on a canvas, which a test has no screen for.
  HTMLCanvasElement.prototype.getContext = (() => node()) as never;
  await page.run(openPage, async () => {
    await import('../../src/main');
    press(document.getElementById('boot-btn')!);
  });
  await until(() => !document.getElementById('app')!.hidden && pads().length > 0, 'the pads');
}

export const press = (el: Element): void => {
  el.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, button: 0 }));
  el.dispatchEvent(new MouseEvent('pointerup', { bubbles: true, button: 0 }));
  (el as HTMLElement).click();
};
export const key = (init: KeyboardEventInit): void => {
  (document.activeElement ?? document.body).dispatchEvent(
    new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init }),
  );
};
/** Type into a field, replacing what it held. */
export const type = (el: Element, value: string): void => {
  (el as HTMLInputElement).value = value;
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
};
/** A control by the name a screen reader gives it, or by the words on it. */
export const control = (name: string): HTMLElement => {
  const all = [...document.querySelectorAll<HTMLElement>('button, input, select, textarea')];
  const found = all.find((el) => (el.getAttribute('aria-label') ?? el.textContent) === name);
  if (!found) throw new Error(`no control called "${name}" on the page`);
  return found;
};
export const pads = (): HTMLButtonElement[] => [
  ...document.querySelectorAll<HTMLButtonElement>('#grid button.pad'),
];
/** The words on a pad, counted from 1 as the page does. */
export const wordsOn = (pad: number): string =>
  pads()[pad - 1].querySelector('.pad__text')?.textContent ?? '';
export const heard = (): number => sounds.length;
export const stillSounding = (): number => sounds.filter((s) => s.ends > clock).length;

/** Let time pass, in the small steps a real clock takes. */
export async function wait(seconds: number): Promise<void> {
  for (let passed = 0; passed < seconds; passed += 0.05) {
    clock += 0.05;
    for (const sound of sounds.filter((s) => s.ends <= clock)) {
      sound.over();
      sound.over = () => undefined;
    }
    await pause(30);
  }
}

export async function until(done: () => boolean, what: string): Promise<void> {
  for (let i = 0; i < 1000; i++) {
    if (done()) return;
    await pause(10);
  }
  throw new Error(`waited ten seconds for ${what}`);
}

/** Try something until a sound comes out: a pad is silent until its speech has been made. */
export async function untilHeard(attempt: () => void): Promise<void> {
  const before = heard();
  for (let i = 0; i < 100; i++) {
    attempt();
    if (heard() > before) return;
    await pause(100);
  }
  throw new Error('ten seconds of trying and nothing was heard');
}
