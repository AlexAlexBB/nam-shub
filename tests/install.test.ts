// @vitest-environment node
import { describe, it, expect, vi } from 'vitest';
import { watchInstall } from '../src/app/install';

const IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15';
const IPAD_AS_MAC = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15';
const CHROME =
  'Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 Chrome/131.0 Mobile Safari/537.36';

function env(
  opts: { ua?: string; touch?: number; standalone?: boolean; displayMode?: boolean } = {},
) {
  const target = new EventTarget();
  return {
    target,
    addEventListener: target.addEventListener.bind(target) as Window['addEventListener'],
    matchMedia: ((query: string) => ({
      matches: query.includes('standalone') && opts.displayMode === true,
    })) as unknown as Window['matchMedia'],
    navigator: {
      userAgent: opts.ua ?? CHROME,
      maxTouchPoints: opts.touch ?? 0,
      standalone: opts.standalone,
    },
  };
}

function promptEvent(outcome: 'accepted' | 'dismissed') {
  const event = new Event('beforeinstallprompt') as Event & {
    prompt: () => Promise<void>;
    userChoice: Promise<{ outcome: string }>;
  };
  event.prompt = vi.fn(async () => undefined);
  event.userChoice = Promise.resolve({ outcome });
  return event;
}

describe('watchInstall', () => {
  it('has nothing to offer until the browser says it can install', () => {
    const e = env();
    const installer = watchInstall(e);
    expect(installer.state()).toBe('unavailable');
    e.target.dispatchEvent(promptEvent('accepted'));
    expect(installer.state()).toBe('prompt');
  });

  it('tells subscribers when the offer arrives', () => {
    const e = env();
    const installer = watchInstall(e);
    const fn = vi.fn();
    installer.subscribe(fn);
    e.target.dispatchEvent(promptEvent('accepted'));
    expect(fn).toHaveBeenCalled();
  });

  it('prompts once, and reports what the user chose', async () => {
    const e = env();
    const installer = watchInstall(e);
    const event = promptEvent('dismissed');
    e.target.dispatchEvent(event);
    expect(await installer.install()).toBe(false);
    expect(event.prompt).toHaveBeenCalledTimes(1);
    expect(installer.state()).toBe('unavailable');
    expect(await installer.install()).toBe(false);
    expect(event.prompt).toHaveBeenCalledTimes(1);
  });

  it('knows it is installed once the browser says so', () => {
    const e = env();
    const installer = watchInstall(e);
    e.target.dispatchEvent(promptEvent('accepted'));
    e.target.dispatchEvent(new Event('appinstalled'));
    expect(installer.state()).toBe('installed');
  });

  it('knows it is running as the installed app', () => {
    expect(watchInstall(env({ displayMode: true })).state()).toBe('installed');
    expect(watchInstall(env({ ua: IPHONE, standalone: true })).state()).toBe('installed');
  });

  it('spots an iPhone, and an iPad asking for the desktop site', () => {
    expect(watchInstall(env({ ua: IPHONE })).state()).toBe('ios');
    expect(watchInstall(env({ ua: IPAD_AS_MAC, touch: 5 })).state()).toBe('ios');
    expect(watchInstall(env({ ua: IPAD_AS_MAC, touch: 0 })).state()).toBe('unavailable');
  });
});
