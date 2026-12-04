import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { bindKeyboard } from '../src/ui/keyboard';
import { Store, defaultState } from '../src/state';

const key = (k: string, opts: any = {}) =>
  document.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true, ...opts }));

describe('keyboard', () => {
  let store: Store;
  let actions: any;
  let unbind: () => void;
  beforeEach(() => {
    document.body.innerHTML = '<textarea id="ta"></textarea>';
    store = new Store(defaultState());
    actions = {
      padPressed: vi.fn(),
      toggleLoop: vi.fn(),
      playStop: vi.fn(),
      tap: vi.fn(),
      stopAll: vi.fn(),
      setBank: vi.fn(),
      selectPad: vi.fn(),
    };
    unbind = bindKeyboard(actions, store);
  });
  // The map binds to `document`: without a teardown every test leaves a live
  // handler behind, and the ones from earlier tests answer first, blurring the
  // textarea before this test's handler can see it and cancelling events it
  // then stands down from.
  afterEach(() => unbind());
  it('maps bank-relative pad keys', () => {
    key('q'); // row 2 col 1 → slot 4
    expect(actions.padPressed).toHaveBeenCalledWith('p4');
    store.set((s) => {
      s.session.activeBank = 1;
    });
    key('q');
    expect(actions.padPressed).toHaveBeenCalledWith('p20');
  });
  it('Shift+pad toggles loop instead of playing', () => {
    key('1', { shiftKey: true });
    expect(actions.toggleLoop).toHaveBeenCalledWith('p0');
    expect(actions.padPressed).not.toHaveBeenCalled();
  });
  it('keys are inert while typing, Esc blurs first then panics', () => {
    (document.getElementById('ta') as HTMLTextAreaElement).focus();
    key('1');
    expect(actions.padPressed).not.toHaveBeenCalled();
    key('Escape');
    expect(actions.stopAll).not.toHaveBeenCalled();
    expect(document.activeElement).not.toBe(document.getElementById('ta'));
    key('Escape');
    expect(actions.stopAll).toHaveBeenCalled();
  });
  it('bracket keys cycle banks', () => {
    key(']');
    expect(actions.setBank).toHaveBeenCalledWith(1);
  });
});

describe('keyboard — pad map', () => {
  let store: Store;
  let actions: any;
  let unbind: () => void;

  beforeEach(() => {
    document.body.innerHTML = '<textarea id="ta"></textarea><button id="btn">B</button>';
    store = new Store(defaultState());
    actions = {
      padPressed: vi.fn(),
      toggleLoop: vi.fn(),
      playStop: vi.fn(),
      tap: vi.fn(),
      stopAll: vi.fn(),
      setBank: vi.fn(),
      selectPad: vi.fn(),
    };
    unbind = bindKeyboard(actions, store);
  });
  afterEach(() => unbind());

  it('covers all sixteen hints in the grid s own order', () => {
    const hints = ['1', '2', '3', '4', 'q', 'w', 'e', 'r', 'a', 's', 'd', 'f', 'z', 'x', 'c', 'v'];
    hints.forEach((k, slot) => {
      actions.padPressed.mockClear();
      key(k);
      expect(actions.padPressed).toHaveBeenCalledWith(`p${slot}`);
    });
  });

  it('accepts upper case letters (caps lock, shift-released races)', () => {
    key('Q', { shiftKey: true });
    expect(actions.toggleLoop).toHaveBeenCalledWith('p4');
    actions.toggleLoop.mockClear();
    key('Q'); // caps lock, no shift
    expect(actions.padPressed).toHaveBeenCalledWith('p4');
    expect(actions.toggleLoop).not.toHaveBeenCalled();
  });

  it('accepts the shifted digit row as loop toggles', () => {
    for (const [k, id] of [
      ['!', 'p0'],
      ['@', 'p1'],
      ['#', 'p2'],
      ['$', 'p3'],
    ] as const) {
      key(k, { shiftKey: true });
      expect(actions.toggleLoop).toHaveBeenCalledWith(id);
    }
    expect(actions.padPressed).not.toHaveBeenCalled();
  });

  it('is bank-relative for loop toggles too', () => {
    store.set((s) => {
      s.session.activeBank = 3;
    });
    key('v', { shiftKey: true });
    expect(actions.toggleLoop).toHaveBeenCalledWith('p63');
  });

  it('ignores pad keys under ctrl / meta / alt', () => {
    key('1', { ctrlKey: true });
    key('2', { metaKey: true });
    key('3', { altKey: true });
    expect(actions.padPressed).not.toHaveBeenCalled();
  });

  it('ignores auto-repeat so a held key is one trigger', () => {
    key('1', { repeat: true });
    key(' ', { repeat: true });
    expect(actions.padPressed).not.toHaveBeenCalled();
    expect(actions.playStop).not.toHaveBeenCalled();
  });

  it('stands down when another handler already claimed the key', () => {
    document.dispatchEvent(
      new KeyboardEvent('keydown', { key: '1', bubbles: true, cancelable: true }),
    );
    expect(actions.padPressed).toHaveBeenCalledTimes(1);
    actions.padPressed.mockClear();

    // What the Grid does for a focused pad: preventDefault in its own listener.
    const claimed = new KeyboardEvent('keydown', { key: '1', bubbles: true, cancelable: true });
    claimed.preventDefault();
    document.dispatchEvent(claimed);
    expect(actions.padPressed).not.toHaveBeenCalled();
  });
});

describe('keyboard — transport and latches', () => {
  let store: Store;
  let actions: any;
  let unbind: () => void;

  beforeEach(() => {
    document.body.innerHTML = '<textarea id="ta"></textarea><button id="btn">B</button>';
    store = new Store(defaultState());
    actions = {
      padPressed: vi.fn(),
      toggleLoop: vi.fn(),
      playStop: vi.fn(),
      tap: vi.fn(),
      stopAll: vi.fn(),
      setBank: vi.fn(),
      selectPad: vi.fn(),
    };
    unbind = bindKeyboard(actions, store);
  });
  afterEach(() => unbind());

  it('Space plays/stops and swallows the page scroll', () => {
    const ev = new KeyboardEvent('keydown', { key: ' ', bubbles: true, cancelable: true });
    document.dispatchEvent(ev);
    expect(actions.playStop).toHaveBeenCalledTimes(1);
    expect(ev.defaultPrevented).toBe(true);
  });

  it('T taps the tempo', () => {
    key('t');
    key('T');
    expect(actions.tap).toHaveBeenCalledTimes(2);
  });

  it('bracket keys wrap in both directions', () => {
    key('[');
    expect(actions.setBank).toHaveBeenCalledWith(3);
    store.set((s) => {
      s.session.activeBank = 3;
    });
    key(']');
    expect(actions.setBank).toHaveBeenCalledWith(0);
  });

  it('Alt+E and Alt+S drive the latches the pad keys took over', () => {
    key('e', { altKey: true });
    expect(store.state.session.editLatch).toBe(true);
    expect(actions.padPressed).not.toHaveBeenCalled();

    // The drawer opens with the app, so the first Alt+S shuts it.
    key('s', { altKey: true });
    expect(store.state.session.seqDrawerOpen).toBe(false);
    key('s', { altKey: true });
    expect(store.state.session.seqDrawerOpen).toBe(true);

    key('e', { altKey: true, code: 'KeyE' });
    expect(store.state.session.editLatch).toBe(false);
  });

  it('Alt+S leaves the effects rack alone in both directions', () => {
    // The rack is a shell row above the drawer and the two coexist; the
    // keyboard is the third way into the drawer and has to agree with the
    // handle and the transport latch that neither one touches the other.
    store.set((s) => {
      s.session.seqDrawerOpen = false;
      s.session.fxOpen = true;
    });
    key('s', { altKey: true, code: 'KeyS' });
    expect(store.state.session.seqDrawerOpen).toBe(true);
    expect(store.state.session.fxOpen).toBe(true);

    key('s', { altKey: true, code: 'KeyS' });
    expect(store.state.session.seqDrawerOpen).toBe(false);
    expect(store.state.session.fxOpen).toBe(true);
  });

  it('identifies Alt latches by physical key when the character is remapped', () => {
    // macOS turns Alt+E into a dead key; only `code` survives.
    key('´', { altKey: true, code: 'KeyE' });
    expect(store.state.session.editLatch).toBe(true);
  });

  it('Esc panics even when a button holds focus', () => {
    (document.getElementById('btn') as HTMLButtonElement).focus();
    key('Escape');
    expect(actions.stopAll).toHaveBeenCalledTimes(1);
    expect(document.activeElement).toBe(document.getElementById('btn'));
  });

  it('leaves Space and Enter to a focused button', () => {
    (document.getElementById('btn') as HTMLButtonElement).focus();
    store.set((s) => {
      s.session.selectedPadId = 'p2';
    });
    key(' ');
    key('Enter');
    expect(actions.playStop).not.toHaveBeenCalled();
    expect(actions.padPressed).not.toHaveBeenCalled();
  });

  it('unbind stops everything', () => {
    unbind();
    key('1');
    key(' ');
    key('Escape');
    expect(actions.padPressed).not.toHaveBeenCalled();
    expect(actions.playStop).not.toHaveBeenCalled();
    expect(actions.stopAll).not.toHaveBeenCalled();
    unbind = () => {};
  });
});

describe('keyboard — a focused control only keeps the keys it uses', () => {
  let store: Store;
  let actions: any;
  let unbind: () => void;

  beforeEach(() => {
    document.body.innerHTML = `
      <input id="text" type="text">
      <input id="num" type="number">
      <input id="range" type="range" min="0" max="1" step="0.1">
      <input id="check" type="checkbox">
      <select id="sel"><option>a</option></select>`;
    store = new Store(defaultState());
    actions = {
      padPressed: vi.fn(),
      toggleLoop: vi.fn(),
      playStop: vi.fn(),
      tap: vi.fn(),
      stopAll: vi.fn(),
      setBank: vi.fn(),
      selectPad: vi.fn(),
    };
    unbind = bindKeyboard(actions, store);
  });
  afterEach(() => unbind());

  const focus = (id: string) => (document.getElementById(id) as HTMLElement).focus();

  it('keeps playing while a fader has focus — a hand rests there while mixing', () => {
    focus('range');
    key('1');
    expect(actions.padPressed).toHaveBeenCalledWith('p0');
    store.set((s) => {
      s.session.seqDrawerOpen = false;
    });
    key('s', { altKey: true, code: 'KeyS' });
    expect(store.state.session.seqDrawerOpen).toBe(true);
    key(' ');
    expect(actions.playStop).toHaveBeenCalledTimes(1);
  });

  it('leaves the arrows to the fader it is nudging', () => {
    focus('range');
    store.set((s) => {
      s.session.selectedPadId = 'p5';
    });
    key('ArrowRight');
    key('ArrowUp');
    expect(actions.selectPad).not.toHaveBeenCalled();
  });

  it('leaves Space to a focused checkbox instead of hijacking the transport', () => {
    focus('check');
    key(' ');
    expect(actions.playStop).not.toHaveBeenCalled();
    // ...but the pad keys still play, because nobody types into a checkbox.
    key('1');
    expect(actions.padPressed).toHaveBeenCalledWith('p0');
  });

  it('still goes fully inert for anything that takes text', () => {
    for (const id of ['text', 'num', 'sel']) {
      actions.padPressed.mockClear();
      actions.playStop.mockClear();
      focus(id);
      key('1');
      key(' ');
      key('ArrowRight');
      expect(actions.padPressed).not.toHaveBeenCalled();
      expect(actions.playStop).not.toHaveBeenCalled();
      expect(actions.selectPad).not.toHaveBeenCalled();
    }
  });

  it('Esc still escapes a text field, and panics from a fader', () => {
    focus('text');
    key('Escape');
    expect(actions.stopAll).not.toHaveBeenCalled();
    expect(document.activeElement).not.toBe(document.getElementById('text'));

    focus('range');
    key('Escape');
    expect(actions.stopAll).toHaveBeenCalledTimes(1);
  });
});

describe('keyboard — selection', () => {
  let store: Store;
  let actions: any;
  let unbind: () => void;

  beforeEach(() => {
    document.body.innerHTML = '';
    store = new Store(defaultState());
    actions = {
      padPressed: vi.fn(),
      toggleLoop: vi.fn(),
      playStop: vi.fn(),
      tap: vi.fn(),
      stopAll: vi.fn(),
      setBank: vi.fn(),
      selectPad: vi.fn(),
    };
    unbind = bindKeyboard(actions, store);
  });
  afterEach(() => unbind());

  it('Enter plays the selected pad, and nothing without a selection', () => {
    key('Enter');
    expect(actions.padPressed).not.toHaveBeenCalled();
    store.set((s) => {
      s.session.selectedPadId = 'p9';
    });
    key('Enter');
    expect(actions.padPressed).toHaveBeenCalledWith('p9');
  });

  it('arrows walk the selection inside the bank', () => {
    store.set((s) => {
      s.session.selectedPadId = 'p5';
    });
    key('ArrowRight');
    expect(actions.selectPad).toHaveBeenCalledWith('p6');
    key('ArrowDown');
    expect(actions.selectPad).toHaveBeenCalledWith('p9');
    key('ArrowUp');
    expect(actions.selectPad).toHaveBeenCalledWith('p1');
    key('ArrowLeft');
    expect(actions.selectPad).toHaveBeenCalledWith('p4');
  });

  it('arrows stop at the edges rather than wrapping rows or banks', () => {
    store.set((s) => {
      s.session.selectedPadId = 'p4';
    }); // row 2, col 1
    key('ArrowLeft');
    expect(actions.selectPad).not.toHaveBeenCalled();
    store.set((s) => {
      s.session.selectedPadId = 'p3';
    }); // row 1, col 4
    key('ArrowRight');
    key('ArrowUp');
    expect(actions.selectPad).not.toHaveBeenCalled();
    store.set((s) => {
      s.session.selectedPadId = 'p15';
    }); // last slot
    key('ArrowDown');
    expect(actions.selectPad).not.toHaveBeenCalled();
  });

  it('an arrow with nothing selected lands on the first pad of the bank', () => {
    store.set((s) => {
      s.session.activeBank = 2;
    });
    key('ArrowRight');
    expect(actions.selectPad).toHaveBeenCalledWith('p32');
  });

  it('an arrow from a pad in another bank lands on the active bank', () => {
    store.set((s) => {
      s.session.activeBank = 1;
      s.session.selectedPadId = 'p2';
    });
    key('ArrowRight');
    expect(actions.selectPad).toHaveBeenCalledWith('p16');
  });
});
