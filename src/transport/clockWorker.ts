/**
 * The heartbeat behind the lookahead scheduler.
 *
 * Browsers throttle `setInterval` in background tabs to once a second or
 * worse, which would starve the scheduler and drop every event in the gap. A
 * Worker's timers keep running at full rate, so the tick lives there and the
 * main thread only does the (cheap) scheduling work. The worker is built from
 * a blob URL rather than a separate file so there is nothing extra to ship or
 * to get wrong in the build.
 *
 * Environments without `Worker`/`Blob` — jsdom under test, mostly — fall back
 * to a plain interval, which is fine because nothing there is audible.
 */

export interface RunningClock {
  stop: () => void;
  /**
   * False when we fell back to `setInterval`, which a hidden tab throttles.
   * The caller's cue to widen its lookahead while the page is not visible.
   *
   * This is a getter, not a snapshot: a worker can die after it starts (a CSP
   * that only bites on execution, an out-of-memory kill), and the fallback that
   * takes over has to be visible to a caller that read this at start time.
   */
  readonly usingWorker: boolean;
}

export function startClock(onTick: () => void, tickMs = 25): RunningClock {
  let stopped = false;
  let intervalId: ReturnType<typeof setInterval> | null = null;

  const startInterval = (): void => {
    if (stopped || intervalId !== null) return;
    intervalId = setInterval(onTick, tickMs);
  };

  try {
    const src =
      `let id=setInterval(()=>postMessage(0),${tickMs});` +
      `onmessage=e=>{if(e.data==='stop'){clearInterval(id);close();}};`;
    const url = URL.createObjectURL(new Blob([src], { type: 'application/javascript' }));
    const w = new Worker(url);
    // The worker holds its own copy of the script from here; keeping the URL
    // alive for the life of the page just leaks the blob.
    URL.revokeObjectURL(url);
    w.onmessage = onTick;

    let worker: Worker | null = w;
    // A worker that fails after construction would otherwise stop the clock
    // silently: no ticks, no error, every loop and step gone.
    w.onerror = () => {
      if (worker) {
        worker.terminate();
        worker = null;
      }
      startInterval();
    };

    return {
      stop: () => {
        stopped = true;
        if (worker) {
          worker.postMessage('stop');
          worker.terminate();
          worker = null;
        }
        if (intervalId !== null) {
          clearInterval(intervalId);
          intervalId = null;
        }
      },
      get usingWorker(): boolean {
        return worker !== null;
      },
    };
  } catch {
    startInterval();
    return {
      stop: () => {
        stopped = true;
        if (intervalId !== null) {
          clearInterval(intervalId);
          intervalId = null;
        }
      },
      get usingWorker(): boolean {
        return false;
      },
    };
  }
}
