// @vitest-environment node
/** The clock's worker is built from a blob, whose address has to outlive the loading of it. */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { startClock, type RunningClock } from '../src/transport/clockWorker';

class FakeWorker {
  static last: FakeWorker;
  onmessage: ((e: unknown) => void) | null = null;
  onerror: ((e: unknown) => void) | null = null;
  postMessage = vi.fn();
  terminate = vi.fn();
  constructor(public url: string) {
    FakeWorker.last = this;
  }
}
const revoke = vi.fn();
let clock: RunningClock | undefined;

beforeEach(() => {
  revoke.mockClear();
  vi.useFakeTimers();
  vi.stubGlobal('Worker', FakeWorker);
  vi.stubGlobal('URL', { createObjectURL: () => 'blob:clock', revokeObjectURL: revoke });
});
afterEach(() => {
  clock?.stop();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it('keeps the address until the worker has ticked, because Safari loads it late', () => {
  const tick = vi.fn();
  clock = startClock(tick);
  expect(revoke).not.toHaveBeenCalled();
  FakeWorker.last.onmessage?.({});
  FakeWorker.last.onmessage?.({});
  expect(tick).toHaveBeenCalledTimes(2);
  expect(revoke).toHaveBeenCalledExactlyOnceWith('blob:clock');
});

it('lets the address go when the worker fails, and ticks without it', () => {
  const tick = vi.fn();
  clock = startClock(tick, 25);
  FakeWorker.last.onerror?.({});
  expect(revoke).toHaveBeenCalledOnce();
  expect(clock.usingWorker).toBe(false);
  vi.advanceTimersByTime(50);
  expect(tick).toHaveBeenCalledTimes(2);
});

it('lets the address go when stopped before the first tick', () => {
  clock = startClock(() => {});
  clock.stop();
  expect(revoke).toHaveBeenCalledOnce();
});
