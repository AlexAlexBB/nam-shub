import { describe, it, expect } from 'vitest';
import {
  makeSlider,
  makeToggle,
  makeSelect,
  makeButton,
  section,
  SyncGroup,
} from '../src/ui/factory';
import { Store, defaultState } from '../src/state';

describe('factory', () => {
  it('slider writes through set() and refreshes from get()', () => {
    let value = 50;
    const s = makeSlider({
      label: 'RATE',
      min: 0,
      max: 255,
      step: 1,
      get: () => value,
      set: (v) => {
        value = v;
      },
    });
    const input = s.el.querySelector('input[type=range]') as HTMLInputElement;
    input.value = '99';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    expect(value).toBe(99);
    value = 200;
    s.refresh();
    expect(input.value).toBe('200');
    expect(input.getAttribute('aria-label')).toBe('RATE');
  });
  it('SyncGroup replays on store change without feedback loops', () => {
    const store = new Store(defaultState());
    let refreshes = 0;
    const g = new SyncGroup();
    g.add({
      refresh: () => {
        refreshes++;
      },
    });
    g.bind(store);
    store.set((s) => {
      s.board.tempo = 100;
    });
    expect(refreshes).toBeGreaterThanOrEqual(1);
  });

  it('slider honours a custom format and mirrors it into aria-valuetext', () => {
    let value = 0.5;
    const s = makeSlider({
      label: 'WET',
      min: 0,
      max: 1,
      step: 0.01,
      get: () => value,
      set: (v) => {
        value = v;
      },
      format: (v) => `${Math.round(v * 100)}%`,
    });
    expect(s.el.querySelector('.ctl-slider__val')!.textContent).toBe('50%');
    const input = s.el.querySelector('input[type=range]') as HTMLInputElement;
    input.value = '0.25';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    expect(value).toBeCloseTo(0.25);
    expect(input.getAttribute('aria-valuetext')).toBe('25%');
  });

  it('toggle writes through set() and tracks the is-on class', () => {
    let on = false;
    const t = makeToggle({
      label: 'LATCH',
      get: () => on,
      set: (v) => {
        on = v;
      },
    });
    const input = t.el.querySelector('input[type=checkbox]') as HTMLInputElement;
    expect(input.getAttribute('aria-label')).toBe('LATCH');
    expect(t.el.classList.contains('is-on')).toBe(false);
    input.checked = true;
    input.dispatchEvent(new Event('change', { bubbles: true }));
    expect(on).toBe(true);
    expect(t.el.classList.contains('is-on')).toBe(true);
    on = false;
    t.refresh();
    expect(input.checked).toBe(false);
    expect(t.el.classList.contains('is-on')).toBe(false);
  });

  it('select renders option pairs and round-trips the value', () => {
    let mode: 'cut' | 'overlap' = 'cut';
    const sel = makeSelect<'cut' | 'overlap'>({
      label: 'RETRIGGER',
      options: [
        ['cut', 'CUT'],
        ['overlap', 'OVERLAP'],
      ],
      get: () => mode,
      set: (v) => {
        mode = v;
      },
    });
    const el = sel.el.querySelector('select') as HTMLSelectElement;
    expect([...el.options].map((o) => [o.value, o.textContent])).toEqual([
      ['cut', 'CUT'],
      ['overlap', 'OVERLAP'],
    ]);
    expect(el.value).toBe('cut');
    el.value = 'overlap';
    el.dispatchEvent(new Event('change', { bubbles: true }));
    expect(mode).toBe('overlap');
    mode = 'cut';
    sel.refresh();
    expect(el.value).toBe('cut');
  });

  it('button fires onClick and carries the alert variant class', () => {
    let clicks = 0;
    const b = makeButton({
      label: 'PANIC',
      onClick: () => {
        clicks++;
      },
      variant: 'alert',
    });
    expect(b.el.className).toBe('ctl-btn ctl-btn--alert');
    expect((b.el as HTMLButtonElement).type).toBe('button');
    b.el.dispatchEvent(new Event('click', { bubbles: true }));
    expect(clicks).toBe(1);
    expect(makeButton({ label: 'GO', onClick: () => {} }).el.className).toBe('ctl-btn');
  });

  it('section titles a block and appends its children in order', () => {
    const a = document.createElement('div');
    const b = document.createElement('div');
    const sec = section('VOICE MODULE', [a, b]);
    expect(sec.className).toBe('ctl-section');
    expect(sec.querySelector('.ctl-section__title')!.textContent).toBe('VOICE MODULE');
    expect([...sec.children].slice(1)).toEqual([a, b]);
  });

  it('bind replays once up front and the returned unbind stops further replays', () => {
    const store = new Store(defaultState());
    let replays = 0;
    const g = new SyncGroup();
    g.add({
      refresh: () => {
        replays++;
      },
    });
    const unbind = g.bind(store);
    expect(replays).toBe(1);

    store.set((s) => {
      s.board.tempo = 90;
    });
    expect(replays).toBe(2);

    unbind();
    store.set((s) => {
      s.board.tempo = 60;
    });
    expect(replays).toBe(2);
  });

  it('suppresses only the originating control — siblings and other groups still refresh', () => {
    const store = new Store(defaultState());
    // Two panels, each with its own group, both live at once.
    const panelA = new SyncGroup();
    const panelB = new SyncGroup();
    let siblingRefreshes = 0;
    let otherPanelRefreshes = 0;

    // Setter quantizes, so a mid-write refresh of the dragged control would be
    // visible: the thumb would snap from 143 to 140 under the user's finger.
    const dragged = makeSlider({
      label: 'TEMPO',
      min: 20,
      max: 300,
      step: 1,
      get: () => store.state.board.tempo,
      set: (v) =>
        store.set((s) => {
          s.board.tempo = Math.round(v / 10) * 10;
        }),
    });
    panelA.add(dragged);
    panelA.add({
      refresh: () => {
        siblingRefreshes++;
      },
    });
    panelB.add({
      refresh: () => {
        otherPanelRefreshes++;
      },
    });
    panelA.bind(store);
    panelB.bind(store);
    const a0 = siblingRefreshes;
    const b0 = otherPanelRefreshes;

    const input = dragged.el.querySelector('input[type=range]') as HTMLInputElement;
    input.value = '143';
    input.dispatchEvent(new Event('input', { bubbles: true }));

    expect(store.state.board.tempo).toBe(140);
    expect(input.value).toBe('143'); // originating control NOT clobbered mid-drag
    expect(siblingRefreshes).toBe(a0 + 1); // sibling in the same group still syncs
    expect(otherPanelRefreshes).toBe(b0 + 1); // the other panel still syncs

    // Suppression lasts only for the write window: a later external emission
    // pulls the dragged control back into line.
    store.set((s) => {
      s.board.tempo = 90;
    });
    expect(input.value).toBe('90');
  });

  it('a throwing set() releases the guard, so the control still syncs afterwards', () => {
    const store = new Store(defaultState());
    let value = 0;
    const g = new SyncGroup();
    // The throwing control must be IN the group: if `finally` failed to release
    // it, it would stay suppressed forever and never refresh again.
    const boom = makeSlider({
      label: 'BAD',
      min: 0,
      max: 10,
      step: 1,
      get: () => value,
      set: () => {
        throw new Error('nope');
      },
    });
    g.add(boom);
    g.bind(store);

    const input = boom.el.querySelector('input[type=range]') as HTMLInputElement;
    input.value = '5';
    // jsdom reports a listener exception as a window `error` event rather than
    // rethrowing; swallow it so it doesn't fail the run.
    let seen = '';
    const onError = (e: ErrorEvent): void => {
      seen = e.message;
      e.preventDefault();
    };
    window.addEventListener('error', onError);
    input.dispatchEvent(new Event('input', { bubbles: true }));
    window.removeEventListener('error', onError);
    expect(seen).toContain('nope');

    value = 7;
    store.set((s) => {
      s.board.tempo = 111;
    });
    expect(input.value).toBe('7');
  });
});
