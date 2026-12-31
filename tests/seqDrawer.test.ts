import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { FxPanel } from '../src/ui/FxPanel';
import { SeqDrawer } from '../src/ui/SeqDrawer';
import { Store, defaultSession, defaultState, defaultBoardState } from '../src/state';

let el: HTMLElement;
let store: Store;
let actions: any;
beforeEach(() => {
  document.body.innerHTML =
    '<section id="s"></section><div id="fx" hidden></div><button id="outside">O</button>';
  el = document.getElementById('s')!;
  store = new Store(defaultState());
  actions = { toggleStep: vi.fn(), addLane: vi.fn(), removeLane: vi.fn(), setPattern: vi.fn() };
});

/** One Escape, from wherever focus happens to be. */
function esc(): void {
  (document.activeElement ?? document.body).dispatchEvent(
    new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }),
  );
}

// The drawer answers Escape on `document`, so a leaked instance would keep
// closing itself — and swallowing the key — through every later test.
const drawers: SeqDrawer[] = [];
function mount(): SeqDrawer {
  const drawer = new SeqDrawer(el, store, actions);
  drawers.push(drawer);
  return drawer;
}
afterEach(() => {
  while (drawers.length) drawers.pop()!.destroy();
});

/** Open the drawer and give pad `p{n}` a lane of `len` empty steps. */
function openWithLane(n = 2, len = 16, text?: string): void {
  store.set((s) => {
    s.session.seqDrawerOpen = true;
    if (text !== undefined) s.board.pads[n].text = text;
    s.board.pattern.rows[`p${n}`] = Array(len).fill(false);
  });
}

/**
 * Shut the drawer. The session default is OPEN, so every collapsed-state test
 * has to say so rather than lean on the starting value.
 */
function shut(): void {
  store.set((s) => {
    s.session.seqDrawerOpen = false;
  });
}

const cells = (): HTMLElement[] => Array.from(el.querySelectorAll<HTMLElement>('.seq__cell'));
const sel = (q: string): HTMLSelectElement => el.querySelector<HTMLSelectElement>(q)!;

/** jsdom has no PointerEvent; the listener only cares about the type string. */
function pointer(target: EventTarget, type: string): void {
  target.dispatchEvent(new MouseEvent(type, { bubbles: true }));
}

describe('SeqDrawer', () => {
  it('renders a lane per pattern row with stepCount cells', () => {
    store.set((s) => {
      s.session.seqDrawerOpen = true;
      s.board.pads[2].text = 'hey';
      s.board.pattern.rows['p2'] = Array(16).fill(false);
    });
    mount();
    expect(el.querySelectorAll('.seq__lane').length).toBe(1);
    expect(el.querySelectorAll('.seq__cell').length).toBe(16);
  });

  it('cell click toggles the right step', () => {
    store.set((s) => {
      s.session.seqDrawerOpen = true;
      s.board.pattern.rows['p2'] = Array(16).fill(false);
    });
    mount();
    (el.querySelectorAll('.seq__cell')[5] as HTMLElement).click();
    expect(actions.toggleStep).toHaveBeenCalledWith('p2', 5);
  });

  it('setPlayhead marks exactly one column', () => {
    store.set((s) => {
      s.session.seqDrawerOpen = true;
      s.board.pattern.rows['p2'] = Array(16).fill(false);
    });
    const d = mount();
    d.setPlayhead(3);
    expect(el.querySelectorAll('.seq__cell--head').length).toBe(1);
    d.setPlayhead(4);
    expect(el.querySelectorAll('.seq__cell--head').length).toBe(1);
  });

  it('opens with the app — the sequencer is the instrument, not a hidden feature', () => {
    // The sequencer is part of the instrument, so it loads open. Session state
    // is never persisted, so this default is the whole of "on load".
    expect(defaultSession().seqDrawerOpen).toBe(true);
    store.set((s) => {
      s.board.pattern.rows['p2'] = Array(16).fill(false);
    });
    mount();
    expect(el.querySelector('.seq')!.classList.contains('seq--open')).toBe(true);
    expect(cells().length).toBe(16);
  });

  it('collapsed: shows only the handle, no lane matrix', () => {
    store.set((s) => {
      s.board.pattern.rows['p2'] = Array(16).fill(false);
    });
    shut();
    mount();
    expect(el.querySelector('.seq__handle')).toBeTruthy();
    expect(el.querySelectorAll('.seq__cell').length).toBe(0);
  });

  it('collapsed handle reports the pattern summary and the playhead step', () => {
    store.set((s) => {
      s.board.pattern.rows['p2'] = Array(16).fill(false);
    });
    shut();
    const d = mount();
    const handle = el.querySelector('.seq__handle')!;
    expect(handle.textContent).toContain('16');
    expect(handle.textContent).toContain('1/8'); // default stepBeats 0.5
    d.setPlayhead(3);
    expect(el.querySelector('.seq__handle-step')!.textContent).toBe('04/16');
    d.setPlayhead(-1);
    expect(el.querySelector('.seq__handle-step')!.textContent).toBe('--/16');
  });

  it('clicking the handle toggles session.seqDrawerOpen and rebuilds', () => {
    store.set((s) => {
      s.board.pattern.rows['p2'] = Array(16).fill(false);
    });
    shut();
    mount();
    (el.querySelector('.seq__handle') as HTMLElement).click();
    expect(store.state.session.seqDrawerOpen).toBe(true);
    expect(cells().length).toBe(16);
    (el.querySelector('.seq__handle') as HTMLElement).click();
    expect(store.state.session.seqDrawerOpen).toBe(false);
    expect(cells().length).toBe(0);
  });

  it('labels a lane by bank-slot plus label, and marks a textless pad dead', () => {
    openWithLane(2, 16); // p2 has no text
    store.set((s) => {
      s.board.pads[17].text = 'second bank';
      s.board.pattern.rows['p17'] = Array(16).fill(false);
    });
    mount();
    const lanes = Array.from(el.querySelectorAll('.seq__lane'));
    expect(lanes.length).toBe(2);
    expect(lanes[0].querySelector('.seq__lane-code')!.textContent).toBe('A-03');
    expect(lanes[0].classList.contains('seq__lane--dead')).toBe(true);
    expect(lanes[1].querySelector('.seq__lane-code')!.textContent).toBe('B-02');
    expect(lanes[1].querySelector('.seq__lane-name')!.textContent).toContain('second bank');
    expect(lanes[1].classList.contains('seq__lane--dead')).toBe(false);
  });

  it('prefers the pad label over the text excerpt', () => {
    openWithLane(2, 16, 'the whole utterance');
    store.set((s) => {
      s.board.pads[2].label = 'ALARM';
    });
    mount();
    expect(el.querySelector('.seq__lane-name')!.textContent).toBe('ALARM');
  });

  it('remove button removes that lane', () => {
    openWithLane(2, 16, 'hey');
    mount();
    (el.querySelector('.seq__lane-remove') as HTMLElement).click();
    expect(actions.removeLane).toHaveBeenCalledWith('p2');
  });

  it('reflects on-steps and re-syncs cells when the store changes', () => {
    openWithLane(2, 16, 'hey');
    mount();
    expect(el.querySelectorAll('.seq__cell--on').length).toBe(0);
    store.set((s) => {
      s.board.pattern.rows['p2'][4] = true;
    });
    expect(el.querySelectorAll('.seq__cell--on').length).toBe(1);
    expect(cells()[4].classList.contains('seq__cell--on')).toBe(true);
    expect(cells()[4].getAttribute('aria-pressed')).toBe('true');
  });

  it('renders a new lane when one is added to the store', () => {
    openWithLane(2, 16, 'hey');
    mount();
    store.set((s) => {
      s.board.pattern.rows['p5'] = Array(16).fill(false);
    });
    expect(el.querySelectorAll('.seq__lane').length).toBe(2);
    expect(cells().length).toBe(32);
  });

  it('renders stepCount cells, not the row length', () => {
    openWithLane(2, 16, 'hey');
    store.set((s) => {
      s.board.pattern.stepCount = 8;
    });
    mount();
    expect(cells().length).toBe(8);
  });

  it('marks every fourth cell as a bar boundary', () => {
    openWithLane(2, 16, 'hey');
    mount();
    const bars = cells().map((c) => c.classList.contains('seq__cell--bar'));
    expect(bars.filter(Boolean).length).toBe(4);
    expect([bars[0], bars[4], bars[8], bars[12]]).toEqual([true, true, true, true]);
  });

  it('builds the whole 256-step matrix, and the lane list is what scrolls it', () => {
    openWithLane(2, 256, 'hey');
    store.set((s) => {
      s.board.pattern.stepCount = 256;
    });
    mount();
    expect(cells().length).toBe(256);
    // The steps outrun any screen, so the width lives on the lane and the
    // scrolling on the list around it — the lane head stays pinned by CSS.
    expect(el.querySelector('.seq__lanes')).toBeTruthy();
    expect(cells()[255].getAttribute('aria-label')).toContain('step 256');
  });

  it('rules bars off at the true bar span and keeps the four-step beat groups', () => {
    // stepBeats 0.5 → eight steps to the bar. The existing every-fourth-cell
    // mark is a BEAT group and stays; the bar line is the new, stronger one.
    openWithLane(2, 64, 'hey');
    store.set((s) => {
      s.board.pattern.stepCount = 64;
      s.board.pattern.stepBeats = 0.5;
    });
    mount();
    const c = cells();
    const barlines = c
      .map((x, i) => (x.classList.contains('seq__cell--barline') ? i : -1))
      .filter((i) => i >= 0);
    expect(barlines).toEqual([0, 8, 16, 24, 32, 40, 48, 56]);
    const beats = c
      .map((x, i) => (x.classList.contains('seq__cell--bar') ? i : -1))
      .filter((i) => i >= 0);
    expect(beats.length).toBe(16);
    expect(beats.slice(0, 4)).toEqual([0, 4, 8, 12]);
  });

  it('numbers the bars on a ruler that scrolls with the steps', () => {
    openWithLane(2, 64, 'hey');
    store.set((s) => {
      s.board.pattern.stepCount = 64;
      s.board.pattern.stepBeats = 0.5;
    });
    mount();
    const marks = Array.from(el.querySelectorAll('.seq__ruler-mark'));
    expect(marks.map((m) => m.textContent)).toEqual(['1', '2', '3', '4', '5', '6', '7', '8']);
    // The ruler lives INSIDE the scroller so it travels with the columns; a
    // ruler outside it would come adrift the moment the matrix scrolled.
    expect(el.querySelector('.seq__lanes .seq__ruler')).toBeTruthy();
    // Each mark spans its own bar, so the CSS can size it off one number.
    expect(marks[0].getAttribute('style')).toContain('8');
  });

  it('widens the ruler span when a bar is too narrow to label', () => {
    // stepBeats 4 → one step IS a bar, so a mark per bar would be a number
    // every 22 px. Marks are never closer than four steps: at this spacing one
    // mark is four bars, and the bar lines follow the marks rather than
    // striping every single cell.
    openWithLane(2, 16, 'hey');
    store.set((s) => {
      s.board.pattern.stepCount = 16;
      s.board.pattern.stepBeats = 4;
    });
    mount();
    expect(Array.from(el.querySelectorAll('.seq__ruler-mark')).map((m) => m.textContent)).toEqual([
      '1',
      '5',
      '9',
      '13',
    ]);
    const barlines = cells()
      .map((x, i) => (x.classList.contains('seq__cell--barline') ? i : -1))
      .filter((i) => i >= 0);
    expect(barlines).toEqual([0, 4, 8, 12]);
  });

  it('names a step by its position and its bar for a screen reader', () => {
    openWithLane(2, 256, 'hey');
    store.set((s) => {
      s.board.pattern.stepCount = 256;
      s.board.pattern.stepBeats = 0.5;
    });
    mount();
    const c = cells();
    // "step 1 of 256" is the whole point: at this length the number alone says
    // nothing about where in the pattern you are.
    expect(c[0].getAttribute('aria-label')).toBe('A-03 step 1 of 256, bar 1');
    expect(c[8].getAttribute('aria-label')).toBe('A-03 step 9 of 256, bar 2');
    expect(c[136].getAttribute('aria-label')).toBe('A-03 step 137 of 256, bar 18');
    expect(c[255].getAttribute('aria-label')).toBe('A-03 step 256 of 256, bar 32');
  });

  it('shows an empty hint when the pattern has no lanes', () => {
    store.set((s) => {
      s.session.seqDrawerOpen = true;
    });
    mount();
    expect(el.querySelectorAll('.seq__lane').length).toBe(0);
    expect(el.querySelector('.seq__empty')).toBeTruthy();
  });

  it("drag-paint applies the first cell's new state to cells dragged over", () => {
    actions.toggleStep = vi.fn((padId: string, i: number) => {
      store.set((s) => {
        s.board.pattern.rows[padId][i] = !s.board.pattern.rows[padId][i];
      });
    });
    openWithLane(2, 16, 'hey');
    mount();
    const c = cells();

    pointer(c[2], 'pointerdown'); // off → paint mode ON
    pointer(c[3], 'pointerover');
    pointer(c[4], 'pointerover');
    pointer(window, 'pointerup');
    pointer(c[9], 'pointerover'); // released: ignored
    expect(store.state.board.pattern.rows['p2'].filter(Boolean).length).toBe(3);
    expect(actions.toggleStep.mock.calls).toEqual([
      ['p2', 2],
      ['p2', 3],
      ['p2', 4],
    ]);
  });

  it('drag-paint from an on cell erases, and skips cells already in that state', () => {
    actions.toggleStep = vi.fn((padId: string, i: number) => {
      store.set((s) => {
        s.board.pattern.rows[padId][i] = !s.board.pattern.rows[padId][i];
      });
    });
    openWithLane(2, 16, 'hey');
    store.set((s) => {
      s.board.pattern.rows['p2'][0] = true;
      s.board.pattern.rows['p2'][1] = true;
    });
    mount();
    const c = cells();

    pointer(c[0], 'pointerdown'); // on → paint mode OFF
    pointer(c[1], 'pointerover');
    pointer(c[2], 'pointerover'); // already off: no call
    pointer(window, 'pointerup');
    expect(actions.toggleStep.mock.calls).toEqual([
      ['p2', 0],
      ['p2', 1],
    ]);
    expect(store.state.board.pattern.rows['p2'].filter(Boolean).length).toBe(0);
  });

  it('does not double-apply the click that follows a paint gesture', () => {
    openWithLane(2, 16, 'hey');
    mount();
    const c = cells()[6];
    pointer(c, 'pointerdown');
    c.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 }));
    expect(actions.toggleStep).toHaveBeenCalledTimes(1);
  });

  it('length select offers the power-of-two ladder up to 256 and writes stepCount', () => {
    openWithLane(2, 16, 'hey');
    mount();
    const s = sel('.seq__ctl--length select');
    expect(Array.from(s.options).map((o) => o.value)).toEqual([
      '4',
      '8',
      '16',
      '32',
      '64',
      '128',
      '256',
    ]);
    expect(s.value).toBe('16'); // the default, still
    s.value = '256';
    s.dispatchEvent(new Event('change'));
    expect(actions.setPattern).toHaveBeenCalledWith({ stepCount: 256 });
  });

  it('length select keeps an off-ladder length selectable rather than stranding it', () => {
    // The menu this replaces offered every integer 1–16, so a 7-step pattern is
    // a real autosave. With 7 missing from the option list the select would
    // show the first option instead, and the next thing the user touched would
    // silently re-cut their pattern to 4.
    openWithLane(2, 7, 'hey');
    store.set((s) => {
      s.board.pattern.stepCount = 7;
    });
    mount();
    const s = sel('.seq__ctl--length select');
    expect(Array.from(s.options).map((o) => o.value)).toEqual([
      '4',
      '7',
      '8',
      '16',
      '32',
      '64',
      '128',
      '256',
    ]);
    expect(s.value).toBe('7');
    // ...and it drops back out of the list once the length is on the ladder.
    store.set((s) => {
      s.board.pattern.stepCount = 8;
    });
    expect(Array.from(sel('.seq__ctl--length select').options).map((o) => o.value)).toEqual([
      '4',
      '8',
      '16',
      '32',
      '64',
      '128',
      '256',
    ]);
  });

  it('stepBeats select is labelled 1/16 · 1/8 · 1/4 · 1/2 · BAR and writes numbers', () => {
    openWithLane(2, 16, 'hey');
    mount();
    const s = sel('.seq__ctl--step select');
    expect(Array.from(s.options).map((o) => o.value)).toEqual(['0.25', '0.5', '1', '2', '4']);
    expect(Array.from(s.options).map((o) => o.textContent)).toEqual([
      '1/16',
      '1/8',
      '1/4',
      '1/2',
      'BAR',
    ]);
    expect(s.value).toBe('0.5');
    s.value = '4';
    s.dispatchEvent(new Event('change'));
    expect(actions.setPattern).toHaveBeenCalledWith({ stepBeats: 4 });
  });

  it('ADD LANE lists pads with text from any bank and adds the picked one', () => {
    store.set((s) => {
      s.session.seqDrawerOpen = true;
      s.board.pads[0].text = 'first';
      s.board.pads[33].text = 'third bank';
    });
    mount();
    const s = sel('.seq__ctl--add select');
    const opts = Array.from(s.options).filter((o) => o.value !== '');
    expect(opts.map((o) => o.value)).toEqual(['p0', 'p33']);
    expect(opts.map((o) => o.textContent)).toEqual(['A-01 first', 'C-02 third bank']);
    s.value = 'p33';
    s.dispatchEvent(new Event('change'));
    expect(actions.addLane).toHaveBeenCalledWith('p33');
    expect(s.value).toBe(''); // resets to the placeholder
  });

  it('ADD LANE relabels an option when the pad it names is re-texted', () => {
    store.set((s) => {
      s.session.seqDrawerOpen = true;
      s.board.pads[0].text = 'first';
    });
    mount();
    const opt = (): HTMLOptionElement =>
      Array.from(sel('.seq__ctl--add select').options).find((o) => o.value === 'p0')!;
    expect(opt().textContent).toBe('A-01 first');
    store.set((s) => {
      s.board.pads[0].text = 'second';
    });
    expect(opt().textContent).toBe('A-01 second');
  });

  it('ADD LANE disables pads that already have a lane', () => {
    openWithLane(2, 16, 'hey');
    mount();
    const opt = Array.from(sel('.seq__ctl--add select').options).find((o) => o.value === 'p2')!;
    expect(opt.disabled).toBe(true);
  });

  it('setPlayhead marks the column across every lane and survives a re-render', () => {
    openWithLane(2, 16, 'hey');
    store.set((s) => {
      s.board.pattern.rows['p5'] = Array(16).fill(false);
    });
    const d = mount();
    d.setPlayhead(7);
    expect(el.querySelectorAll('.seq__cell--head').length).toBe(2);
    store.set((s) => {
      s.board.pattern.rows['p9'] = Array(16).fill(false);
    }); // structural rebuild
    expect(el.querySelectorAll('.seq__cell--head').length).toBe(3);
    expect(cells()[7].classList.contains('seq__cell--head')).toBe(true);
  });

  it('setPlayhead never writes to the store', () => {
    openWithLane(2, 16, 'hey');
    const d = mount();
    const seen = vi.fn();
    store.subscribe(seen);
    d.setPlayhead(2);
    d.setPlayhead(5);
    expect(seen).not.toHaveBeenCalled();
  });

  it('setPlayhead clears the column for an out-of-range step', () => {
    openWithLane(2, 16, 'hey');
    const d = mount();
    d.setPlayhead(3);
    d.setPlayhead(99);
    expect(el.querySelectorAll('.seq__cell--head').length).toBe(0);
  });

  it('Escape closes the drawer for someone working inside it', () => {
    openWithLane(2, 16, 'hey');
    mount();
    let reachedGlobal = 0;
    const global = (): void => {
      reachedGlobal++;
    };
    document.addEventListener('keydown', global);

    cells()[0].focus();
    esc();
    expect(store.state.session.seqDrawerOpen).toBe(false);
    expect(reachedGlobal).toBe(0);
    // Focus follows the drawer back to the handle rather than being orphaned.
    expect(document.activeElement).toBe(el.querySelector('.seq__handle'));

    // Closed, the key belongs to the global binding again.
    esc();
    expect(reachedGlobal).toBe(1);

    document.removeEventListener('keydown', global);
  });

  it('takes the focus itself when Alt+S closes it around a step', () => {
    // Not the handle, as Escape does: Space, meant for the sequencer, would
    // reopen the drawer.
    openWithLane(2, 16, 'hey');
    mount();
    cells()[0].focus();
    shut();
    const drawer = el.querySelector('.seq');
    expect(document.activeElement).toBe(drawer);

    // And Escape is still the panic key from there once it is open again.
    store.set((s) => {
      s.session.seqDrawerOpen = true;
    });
    expect(document.activeElement).toBe(drawer);
    esc();
    expect(store.state.session.seqDrawerOpen).toBe(true);
  });

  it('leaves the focus alone when the drawer closes with it elsewhere', () => {
    openWithLane(2, 16, 'hey');
    mount();
    const outside = document.getElementById('outside') as HTMLElement;
    outside.focus();
    shut();
    expect(document.activeElement).toBe(outside);
  });

  it('moves the focus to the next lane name when a lane is removed from the keyboard', () => {
    // Not to a control: the next × would empty the pattern under a held Enter,
    // and ADD LANE would answer the pad keys by adding a lane.
    for (const n of [2, 3, 4]) openWithLane(n, 16, 'hey');
    actions.removeLane = (id: string) =>
      store.set((s) => {
        delete s.board.pattern.rows[id];
      });
    mount();
    const removeAt = (i: number): void => {
      const remove = el.querySelectorAll<HTMLElement>('.seq__lane-remove')[i];
      remove.focus();
      remove.click();
    };
    const codes = (): HTMLElement[] => [...el.querySelectorAll<HTMLElement>('.seq__lane-code')];
    removeAt(0);
    expect(document.activeElement).toBe(codes()[0]);
    removeAt(1); // the last lane: back to the one before it
    expect(codes().length).toBe(1);
    expect(document.activeElement).toBe(codes()[0]);
    removeAt(0);
    expect(document.activeElement).toBe(el.querySelector('.seq__empty'));
  });

  it('leaves Escape as the panic key after a lane is removed from the keyboard', () => {
    // The focus only rests on the lane name, maybe for minutes of playing.
    for (const n of [2, 3]) openWithLane(n, 16, 'hey');
    actions.removeLane = (id: string) =>
      store.set((s) => {
        delete s.board.pattern.rows[id];
      });
    mount();
    const global = vi.fn();
    document.addEventListener('keydown', global);
    for (const [presses, resting] of [
      [1, '.seq__lane-code'],
      [2, '.seq__empty'],
    ] as const) {
      const remove = el.querySelector<HTMLElement>('.seq__lane-remove')!;
      remove.focus();
      remove.click();
      expect(document.activeElement).toBe(el.querySelector(resting));
      esc();
      expect(store.state.session.seqDrawerOpen).toBe(true);
      expect(global).toHaveBeenCalledTimes(presses);
    }
    document.removeEventListener('keydown', global);
  });

  it('leaves the keys to the instrument when a lane is removed with the mouse', () => {
    // A focused select would swallow Space and every pad key.
    openWithLane(2, 16, 'hey');
    actions.removeLane = (id: string) =>
      store.set((s) => {
        delete s.board.pattern.rows[id];
      });
    mount();
    const remove = el.querySelector<HTMLElement>('.seq__lane-remove')!;
    remove.focus();
    remove.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 }));
    expect(document.activeElement).toBe(document.body);
  });

  it('Escape from outside the drawer panics instead of closing it', () => {
    // The drawer opens with the app now, so a globally swallowed Escape would
    // leave a fresh session with no panic key at all. It answers
    // Escape only for someone who is actually in it.
    openWithLane(2, 16, 'hey');
    mount();
    let reachedGlobal = 0;
    const global = (): void => {
      reachedGlobal++;
    };
    document.addEventListener('keydown', global);

    (document.getElementById('outside') as HTMLElement).focus();
    esc();
    expect(store.state.session.seqDrawerOpen).toBe(true);
    expect(reachedGlobal).toBe(1);

    document.removeEventListener('keydown', global);
  });

  it('gives the lane matrix one tab stop and walks it with the arrow keys', () => {
    openWithLane(2, 16, 'hey');
    store.set((s) => {
      s.board.pattern.rows['p5'] = Array(16).fill(false);
    });
    mount();
    const c = cells();
    // 32 cells, one stop: without this Tab has to cross the whole matrix.
    expect(c.filter((x) => (x as HTMLButtonElement).tabIndex === 0).length).toBe(1);
    expect((c[0] as HTMLButtonElement).tabIndex).toBe(0);

    const arrow = (from: HTMLElement, key: string): KeyboardEvent => {
      const ev = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true });
      from.dispatchEvent(ev);
      return ev;
    };

    expect(arrow(c[0], 'ArrowRight').defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(c[1]);
    expect((c[1] as HTMLButtonElement).tabIndex).toBe(0);
    expect((c[0] as HTMLButtonElement).tabIndex).toBe(-1);

    // Down crosses into the next lane, holding the column.
    arrow(c[1], 'ArrowDown');
    expect(document.activeElement).toBe(c[17]);
    arrow(c[17], 'ArrowUp');
    expect(document.activeElement).toBe(c[1]);

    arrow(c[1], 'End');
    expect(document.activeElement).toBe(c[15]);
    arrow(c[15], 'Home');
    expect(document.activeElement).toBe(c[0]);
  });

  it('claims the arrow keys at the edges so they never fall through to the grid', () => {
    openWithLane(2, 16, 'hey');
    mount();
    const c = cells();
    const ev = new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true, cancelable: true });
    c[0].dispatchEvent(ev);
    // Nowhere to go, but still ours: unclaimed it would move the pad selection.
    expect(ev.defaultPrevented).toBe(true);
    expect(document.activeElement).not.toBe(c[1]);
  });

  it('PageUp and PageDown jump a whole ruler mark and clamp at the ends', () => {
    openWithLane(2, 256, 'hey');
    store.set((s) => {
      s.board.pattern.stepCount = 256;
      s.board.pattern.stepBeats = 0.5;
    });
    mount();
    const c = cells();
    const key = (from: HTMLElement, k: string): KeyboardEvent => {
      const ev = new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true });
      from.dispatchEvent(ev);
      return ev;
    };

    // One mark is one bar here — eight steps — so the coarse jump lands on the
    // same column the ruler numbers, which is what makes it legible.
    expect(key(c[0], 'PageDown').defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(c[8]);
    key(c[8], 'PageDown');
    expect(document.activeElement).toBe(c[16]);
    key(c[16], 'PageUp');
    expect(document.activeElement).toBe(c[8]);

    // CLAMPED, unlike the arrows: holding the key walks you to the end of a
    // 256-step row instead of stopping dead four steps short of it.
    key(c[8], 'PageUp');
    expect(document.activeElement).toBe(c[0]);
    expect(key(c[0], 'PageUp').defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(c[0]);
    key(c[0], 'End');
    expect(document.activeElement).toBe(c[255]);
    key(c[255], 'PageDown');
    expect(document.activeElement).toBe(c[255]);
  });

  it('leaves the arrow keys refusing at the edges', () => {
    // Page keys clamp; arrows do not. A held arrow must not creep along the
    // row, and the existing edge contract is what stops it falling through to
    // the pad grid.
    openWithLane(2, 32, 'hey');
    store.set((s) => {
      s.board.pattern.stepCount = 32;
    });
    mount();
    const c = cells();
    const ev = new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true, cancelable: true });
    c[0].dispatchEvent(ev);
    expect(ev.defaultPrevented).toBe(true);
    expect(document.activeElement).not.toBe(c[1]);
  });

  describe('DOM budget at 256 steps', () => {
    /** Class/attribute writes the drawer makes while `run` executes. */
    function countMutations(run: () => void): number {
      let n = 0;
      const obs = new MutationObserver((records) => {
        n += records.length;
      });
      // `tabindex` is in the filter because an arrow press rewrites thousands
      // of tabindex attributes, and a budget test that cannot see the attribute
      // being spent would certify the spend.
      obs.observe(el, {
        attributes: true,
        subtree: true,
        attributeFilter: ['class', 'aria-pressed', 'tabindex'],
      });
      run();
      n += obs.takeRecords().length;
      obs.disconnect();
      return n;
    }

    function eightLanes(): void {
      store.set((s) => {
        s.session.seqDrawerOpen = true;
        s.board.pattern.stepCount = 256;
        for (let i = 0; i < 8; i++) {
          s.board.pads[i].text = `lane ${i}`;
          s.board.pattern.rows[`p${i}`] = Array(256).fill(false);
        }
      });
    }

    it('builds 256 × 8 cells once per shape change, not per store emit', () => {
      eightLanes();
      const d = mount();
      expect(cells().length).toBe(2048);
      const first = cells()[0];
      // A store emit that changes no SHAPE must not detach a single cell —
      // rebuilding mid-drag would destroy the very elements the paint gesture is
      // meant to arrive on, and at 2048 cells it is 2048 elements of churn.
      store.set((s) => {
        s.board.tempo = 131;
      });
      expect(cells()[0]).toBe(first);
      expect(cells().length).toBe(2048);
      d.setPlayhead(0);
      expect(cells()[0]).toBe(first);
    });

    it('moves the playhead as a single-cell change per lane, not a full-row repaint', () => {
      eightLanes();
      const d = mount();
      d.setPlayhead(10);
      // Eight lanes: eight cells lose the mark and eight gain it. A sweep that
      // touched every cell of every lane would be 2048 writes a step, twenty
      // times a second at a sixteenth and 300 BPM.
      const moved = countMutations(() => d.setPlayhead(11));
      expect(moved).toBeLessThanOrEqual(16);
      expect(el.querySelectorAll('.seq__cell--head').length).toBe(8);
      // ...and re-asserting the same step is free.
      expect(countMutations(() => d.setPlayhead(11))).toBe(0);
    });

    it('writes nothing on a store emit that changed no step', () => {
      eightLanes();
      mount();
      // The rack, the transport and the autosave all emit on this store. At
      // 2048 cells a blind re-sync would be 4096 attribute writes each time.
      expect(
        countMutations(() =>
          store.set((s) => {
            s.board.tempo = 137;
          }),
        ),
      ).toBe(0);
      // A real change still lands, and costs only the cell that changed.
      expect(
        countMutations(() =>
          store.set((s) => {
            s.board.pattern.rows['p0'][99] = true;
          }),
        ),
      ).toBeLessThanOrEqual(2);
      expect(cells()[99].classList.contains('seq__cell--on')).toBe(true);
    });

    it('moves the tab stop with two writes, not a pass over the matrix', () => {
      eightLanes();
      mount();
      const c = cells();
      c[0].focus();

      const press = (from: HTMLElement, key: string): number =>
        countMutations(() => {
          from.dispatchEvent(
            new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }),
          );
        });

      // One cell leaves the tab order and one joins it. The handler runs
      // `applyRoving` TWICE per press — once for the key, once for the focusin
      // its own focus() fires — and the second call must be free.
      expect(press(c[0], 'ArrowRight')).toBe(2);
      expect(document.activeElement).toBe(c[1]);
      // The coarse jump is the surface this matters most on: a held PageDown
      // walking a 256-step row was six figures of attribute churn a second.
      expect(press(c[1], 'PageDown')).toBe(2);
      expect(press(c[9], 'ArrowDown')).toBe(2);
      // A press that cannot move writes nothing at all — row 7 is the last,
      // so ArrowDown out of it never reaches applyRoving.
      expect(press(c[7 * 256 + 9], 'ArrowDown')).toBe(0);

      // ...and the matrix still has exactly one tab stop after all of it.
      const stops = cells().filter((x) => (x as HTMLButtonElement).tabIndex === 0);
      expect(stops.length).toBe(1);
    });
  });

  describe('following the playhead', () => {
    /**
     * jsdom lays nothing out, so the drawer's follow reads its geometry off
     * four numbers we can state here: the scroll port's width, the full content
     * width, where it is scrolled to, and the pinned lane head's width. The
     * numbers below are a 600 px port over a 256-step matrix at the real 24 px
     * pitch behind a 176 px lane head.
     */
    const GUTTER = 176;
    const PITCH = 24;
    function measure(steps = 256, port = 600): HTMLElement {
      const lanes = el.querySelector<HTMLElement>('.seq__lanes')!;
      Object.defineProperty(lanes, 'clientWidth', { value: port, configurable: true });
      Object.defineProperty(lanes, 'scrollWidth', {
        value: GUTTER + steps * PITCH,
        configurable: true,
      });
      const head = el.querySelector<HTMLElement>('.seq__lane-head')!;
      Object.defineProperty(head, 'offsetWidth', { value: GUTTER, configurable: true });
      lanes.scrollLeft = 0;
      return lanes;
    }
    function longLane(): void {
      openWithLane(2, 256, 'hey');
      store.set((s) => {
        s.board.pattern.stepCount = 256;
        s.board.pattern.stepBeats = 0.5;
      });
    }

    it('brings a playhead that has run off the edge back into view', () => {
      longLane();
      const d = mount();
      const lanes = measure();
      d.setPlayhead(3);
      expect(lanes.scrollLeft).toBe(0); // still on screen: nothing moves
      d.setPlayhead(120);
      expect(lanes.scrollLeft).toBeGreaterThan(0);
      // The head lands inside the port rather than hard against its edge, so
      // the next few steps are visible before it has to move again.
      const x = GUTTER + 120 * PITCH;
      expect(x).toBeGreaterThanOrEqual(lanes.scrollLeft + GUTTER);
      expect(x + PITCH).toBeLessThanOrEqual(lanes.scrollLeft + 600);
    });

    it('stands down for four seconds after the user scrolls, then follows again', () => {
      vi.useFakeTimers();
      try {
        longLane();
        const d = mount();
        const lanes = measure();
        d.setPlayhead(120);
        const followed = lanes.scrollLeft;
        expect(followed).toBeGreaterThan(0);

        // The user drags the matrix somewhere else to look at it. Yanking the
        // view back on the next step is the thing that makes an auto-follow
        // unusable, so following stands down.
        lanes.scrollLeft = 0;
        lanes.dispatchEvent(new Event('scroll'));
        d.setPlayhead(121);
        expect(lanes.scrollLeft).toBe(0);

        // ...and a further scroll restarts the four seconds rather than letting
        // the original one lapse under a user who is still working.
        vi.advanceTimersByTime(3000);
        lanes.scrollLeft = 40;
        lanes.dispatchEvent(new Event('scroll'));
        vi.advanceTimersByTime(3000);
        d.setPlayhead(122);
        expect(lanes.scrollLeft).toBe(40);

        // Four quiet seconds and the playhead is the drawer's business again.
        vi.advanceTimersByTime(4001);
        d.setPlayhead(123);
        expect(lanes.scrollLeft).toBeGreaterThan(40);
      } finally {
        vi.useRealTimers();
      }
    });

    it('does not read its own scrolling as the user scrolling', () => {
      longLane();
      const d = mount();
      const lanes = measure();
      d.setPlayhead(120);
      // The scroll event the drawer's OWN write fires must not suspend it —
      // otherwise following would stop itself dead the first time it worked.
      lanes.dispatchEvent(new Event('scroll'));
      const before = lanes.scrollLeft;
      d.setPlayhead(200);
      expect(lanes.scrollLeft).toBeGreaterThan(before);
    });

    it('does not read the browser clamping a rebuilt list as the user scrolling', () => {
      // A rebuild replaces the lane list's contents, and shorter content makes
      // the browser clamp scrollLeft and report it as a scroll. Measured
      // against a baseline from BEFORE the rebuild that is indistinguishable
      // from a drag, and following would die for four seconds nobody asked for.
      longLane();
      const d = mount();
      const lanes = measure();
      d.setPlayhead(120);
      expect(lanes.scrollLeft).toBeGreaterThan(0);

      // Collapsing empties the list, so the browser clamps it back to 0 and
      // reports that as a scroll. The collapse path returns before followHead,
      // so the rebuild is the only place a fresh baseline can come from.
      lanes.scrollLeft = 0;
      shut();
      lanes.dispatchEvent(new Event('scroll'));

      store.set((s) => {
        s.session.seqDrawerOpen = true;
      });
      measure(); // the lane head is a new element

      // Following is still ours. Against a baseline from before the rebuild
      // that clamp reads as a drag, and this stands down for four seconds.
      d.setPlayhead(200);
      expect(lanes.scrollLeft).toBeGreaterThan(0);
    });

    it('keeps following after LENGTH is cut back mid-play', () => {
      // The shrink path skips followHead's own refresh — by then the content
      // fits and it returns before writing anything — so the rebuild is the
      // only place the baseline can come from.
      longLane();
      const d = mount();
      const lanes = measure();
      d.setPlayhead(120);
      expect(lanes.scrollLeft).toBeGreaterThan(0);

      // 16 steps fit the port, so the content stops overflowing and the clamp
      // takes the list back to 0 — the case where followHead writes nothing
      // because it returns before it gets there.
      Object.defineProperty(lanes, 'scrollWidth', { value: 176 + 16 * 24, configurable: true });
      lanes.scrollLeft = 0;
      store.set((s) => {
        s.board.pattern.stepCount = 16;
      });
      lanes.dispatchEvent(new Event('scroll'));

      // Back to a long pattern, and following works at once — no four-second
      // penalty carried over from a scroll the player never made.
      store.set((s) => {
        s.board.pattern.stepCount = 256;
      });
      measure();
      d.setPlayhead(200);
      expect(lanes.scrollLeft).toBeGreaterThan(0);
    });

    it('leaves the view alone when the whole pattern already fits', () => {
      openWithLane(2, 16, 'hey');
      const d = mount();
      const lanes = el.querySelector<HTMLElement>('.seq__lanes')!;
      Object.defineProperty(lanes, 'clientWidth', { value: 900, configurable: true });
      Object.defineProperty(lanes, 'scrollWidth', { value: 560, configurable: true });
      lanes.scrollLeft = 0;
      d.setPlayhead(15);
      expect(lanes.scrollLeft).toBe(0);
    });
  });

  it('abandons a paint stroke when the board is replaced under it', () => {
    actions.toggleStep = vi.fn((padId: string, i: number) => {
      store.set((s) => {
        s.board.pattern.rows[padId][i] = !s.board.pattern.rows[padId][i];
      });
    });
    openWithLane(2, 16, 'hey');
    mount();
    const c = cells();

    pointer(c[2], 'pointerdown');
    pointer(c[3], 'pointerover');
    expect(actions.toggleStep.mock.calls).toEqual([
      ['p2', 2],
      ['p2', 3],
    ]);

    // A load / import lands mid-drag: every row object is now a different one.
    const next = defaultBoardState();
    next.pattern.rows['p2'] = Array(16).fill(false);
    actions.toggleStep.mockClear();
    store.replace({
      board: next,
      session: { ...store.state.session, seqDrawerOpen: true },
    });

    // The finger is still down and still moving, but the stroke it belonged to
    // is over — carrying on would paint the incoming board with it.
    Array.from(el.querySelectorAll<HTMLElement>('.seq__cell')).forEach((cell, i) => {
      if (i === 5 || i === 6) pointer(cell, 'pointerover');
    });
    expect(actions.toggleStep).not.toHaveBeenCalled();
  });

  it('the handle leaves the effects rack exactly as it found it', () => {
    // The rack is a shell row above the drawer, so opening one has nothing to
    // say about the other.
    store.set((s) => {
      s.session.fxOpen = true;
    });
    shut();
    mount();
    (el.querySelector('.seq__handle') as HTMLElement).click();
    expect(store.state.session.seqDrawerOpen).toBe(true);
    expect(store.state.session.fxOpen).toBe(true);

    (el.querySelector('.seq__handle') as HTMLElement).click();
    expect(store.state.session.seqDrawerOpen).toBe(false);
    expect(store.state.session.fxOpen).toBe(true);
  });

  describe('Escape with both panels open', () => {
    /**
     * Both components answer Escape from a capture listener on `document`, and
     * `stopPropagation` does not stop a sibling listener on the same node — so
     * whichever registered first still runs. The precedence must not depend on
     * that, and mounting them both ways round is the proof.
     */
    function mountBoth(fxFirst: boolean): FxPanel {
      const fxEl = document.getElementById('fx')!;
      const fxActions = { setEffect: vi.fn(), setMasterGain: vi.fn() };
      let panel: FxPanel;
      if (fxFirst) {
        panel = new FxPanel(fxEl, store, fxActions);
        mount();
      } else {
        mount();
        panel = new FxPanel(fxEl, store, fxActions);
      }
      return panel;
    }

    for (const fxFirst of [false, true]) {
      it(`closes the rack first and leaves the drawer (rack mounted ${fxFirst ? 'first' : 'second'})`, () => {
        openWithLane(2, 16, 'hey');
        store.set((s) => {
          s.session.fxOpen = true;
        });
        const panel = mountBoth(fxFirst);
        let reachedGlobal = 0;
        const global = (): void => {
          reachedGlobal++;
        };
        document.addEventListener('keydown', global);

        // Focus is back in the drawer — reachable now that the two coexist, and
        // the case where both handlers would otherwise want the key.
        cells()[0].focus();
        esc();
        // The rack is the sheet on top and it goes first, one press per panel.
        expect(store.state.session.fxOpen).toBe(false);
        expect(store.state.session.seqDrawerOpen).toBe(true);
        expect(reachedGlobal).toBe(0);

        cells()[0].focus();
        esc();
        expect(store.state.session.seqDrawerOpen).toBe(false);
        expect(reachedGlobal).toBe(0);

        // Nothing left to dismiss: the key is STOP ALL's again.
        esc();
        expect(reachedGlobal).toBe(1);

        document.removeEventListener('keydown', global);
        panel.destroy();
      });
    }
  });

  describe('seq.css contracts the drawer relies on', () => {
    // Read, not imported: vitest stubs CSS modules (`css: false`), so nothing
    // here can be measured through jsdom — no computed style, no
    // elementFromPoint. shellLayout.test.ts reads the same file for the height
    // budget; these are the drawer's own, and belong beside its behaviour.
    const css = readFileSync(join(process.cwd(), 'src/styles/seq.css'), 'utf8').replace(
      /\/\*[\s\S]*?\*\//g,
      '',
    );
    /**
     * The body of the rule whose selector is EXACTLY `selector`. Anchored at a
     * rule boundary and requiring the brace to follow the selector directly, so
     * `.seq__cell` cannot resolve to `.seq__lane--dead .seq__cell` or to
     * `.seq__cell--on` — which is what a bare indexOf did, quietly asserting
     * against the wrong declarations.
     */
    const rule = (selector: string): string => {
      const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const m = css.match(new RegExp(`(?:^|[};])\\s*${escaped}\\s*\\{([^}]*)\\}`));
      return m ? m[1] : '';
    };

    it('stretches the ruler gutter so it actually masks the scrolled marks', () => {
      // The gutter has no content, and an empty flex item under the ruler's
      // `align-items: flex-end` computes to height ZERO — so its background
      // painted nothing and bar numbers for scrolled-off bars showed through
      // the pinned lane-name column at every offset. Sticky position without
      // height is a mask that masks nothing.
      const gutter = rule('.seq__ruler-gutter');
      expect(gutter).toMatch(/align-self:\s*stretch/);
      expect(gutter).toMatch(/position:\s*sticky/);
      expect(gutter).toMatch(/background:/);
      // The ruler is what makes the gutter zero-height without it; if this
      // alignment ever goes away, the stretch above stops being load-bearing
      // and this pair should be re-read together rather than one dropped.
      expect(rule('.seq__ruler')).toMatch(/align-items:\s*flex-end/);
    });

    it('sizes the ruler marks off the same tokens as the cells', () => {
      // A mark spans N cells. Both are computed from --seq-cell/--seq-gap, so
      // the phone's wider cell widens the ruler with it; a retyped 22px here
      // is how the numbers come to point between columns.
      expect(rule('.seq')).toMatch(/--seq-cell:/);
      expect(rule('.seq')).toMatch(/--seq-gap:/);
      expect(rule('.seq__cell')).toMatch(/width:\s*var\(--seq-cell\)/);
      expect(rule('.seq__ruler-mark')).toMatch(/var\(--seq-cell\)/);
      expect(rule('.seq__ruler-mark')).toMatch(/var\(--seq-mark-span\)/);
      // ...and the gutter tracks the lane head's width at both sizes.
      expect(rule('.seq__lane-head')).toMatch(/width:\s*11rem/);
      expect(rule('.seq__ruler-gutter')).toMatch(/width:\s*11rem/);
      expect(css).toMatch(/\.seq__lane-head,\s*\.seq__ruler-gutter\s*\{\s*width:\s*7\.5rem/);
    });
  });

  it('destroy unsubscribes from the store', () => {
    openWithLane(2, 16, 'hey');
    const d = mount();
    d.destroy();
    store.set((s) => {
      s.board.pattern.rows['p5'] = Array(16).fill(false);
    });
    expect(el.querySelectorAll('.seq__lane').length).toBe(1);
  });
});
