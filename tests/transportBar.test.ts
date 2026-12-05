import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { TransportBar } from '../src/ui/TransportBar';
import { FxPanel } from '../src/ui/FxPanel';
import { Store, defaultState, EFFECT_ORDER } from '../src/state';
import { POPULATE_MODES } from '../src/board/populate';
import type { InstallState } from '../src/app/install';

let el: HTMLElement;
let store: Store;
let actions: any;
beforeEach(() => {
  document.body.innerHTML = '<header id="t"></header>';
  el = document.getElementById('t')!;
  store = new Store(defaultState());
  actions = {
    setTempo: vi.fn(),
    tap: vi.fn(),
    resync: vi.fn(),
    playStop: vi.fn(),
    stopAll: vi.fn(),
    setBank: vi.fn(),
    setMasterGain: vi.fn(),
    saveBoard: vi.fn(),
    loadBoard: vi.fn(),
    listBoards: () => [],
    shareUrl: vi.fn(),
    exportBoard: vi.fn(),
    importBoard: vi.fn(),
    setReduceMotion: vi.fn(),
    setReduceFlashing: vi.fn(),
  };
});

/** One Escape, from wherever focus happens to be. */
function esc(): void {
  (document.activeElement ?? document.body).dispatchEvent(
    new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }),
  );
}

// The bar listens on `document`, so a leaked instance would keep answering
// Escape and outside-clicks in later tests. Every mount gets torn down.
const bars: TransportBar[] = [];
function mount(host: HTMLElement, acts: any): TransportBar {
  const bar = new TransportBar(host, store, acts);
  bars.push(bar);
  return bar;
}
afterEach(() => {
  while (bars.length) bars.pop()!.destroy();
});

describe('TransportBar', () => {
  it('shows bpm from the store and commits typed bpm', () => {
    mount(el, actions);
    const bpm = el.querySelector('.tb__bpm input') as HTMLInputElement;
    expect(bpm.value).toBe('120');
    bpm.value = '93';
    bpm.dispatchEvent(new Event('change', { bubbles: true }));
    expect(actions.setTempo).toHaveBeenCalledWith(93);
  });
  it('TAP and bank tabs dispatch actions', () => {
    mount(el, actions);
    (el.querySelector('.tb__tap') as HTMLElement).click();
    expect(actions.tap).toHaveBeenCalled();
    (el.querySelector('.tb__bank[data-bank="2"]') as HTMLElement).click();
    expect(actions.setBank).toHaveBeenCalledWith(2);
  });
  it('play button mirrors session.playing via aria-pressed', () => {
    mount(el, actions);
    const play = el.querySelector('.tb__play')!;
    expect(play.getAttribute('aria-pressed')).toBe('false');
    store.set((s) => {
      s.session.playing = true;
    });
    expect(play.getAttribute('aria-pressed')).toBe('true');
  });

  it('nudge and multiply buttons read the live tempo and hand off unclamped', () => {
    mount(el, actions);
    (el.querySelector('.tb__nudge-down') as HTMLElement).click();
    expect(actions.setTempo).toHaveBeenLastCalledWith(119);
    (el.querySelector('.tb__nudge-up') as HTMLElement).click();
    expect(actions.setTempo).toHaveBeenLastCalledWith(121);
    (el.querySelector('.tb__double') as HTMLElement).click();
    expect(actions.setTempo).toHaveBeenLastCalledWith(240);
    (el.querySelector('.tb__half') as HTMLElement).click();
    expect(actions.setTempo).toHaveBeenLastCalledWith(60);
    store.set((s) => {
      s.board.tempo = 90;
    });
    (el.querySelector('.tb__double') as HTMLElement).click();
    expect(actions.setTempo).toHaveBeenLastCalledWith(180);
  });

  it('a bpm the store rejected is redrawn from state, and junk never dispatches', () => {
    const bar = mount(el, actions);
    const bpm = el.querySelector('.tb__bpm input') as HTMLInputElement;
    bpm.value = 'abc';
    bpm.dispatchEvent(new Event('change', { bubbles: true }));
    expect(actions.setTempo).not.toHaveBeenCalled();
    expect(bpm.value).toBe('120');
    // A real setTempo clamps; the input must fall back to whatever landed.
    bpm.value = '9000';
    bpm.dispatchEvent(new Event('change', { bubbles: true }));
    expect(actions.setTempo).toHaveBeenCalledWith(9000);
    expect(bpm.value).toBe('120');
    bar.destroy();
  });

  it('does not clobber the bpm field while it has focus', () => {
    mount(el, actions);
    const bpm = el.querySelector('.tb__bpm input') as HTMLInputElement;
    bpm.focus();
    bpm.value = '13';
    store.set((s) => {
      s.board.tempo = 128;
    });
    expect(bpm.value).toBe('13');
    bpm.blur();
    store.set((s) => {
      s.board.tempo = 129;
    });
    expect(bpm.value).toBe('129');
  });

  it('play, panic and re-sync dispatch their actions', () => {
    mount(el, actions);
    (el.querySelector('.tb__play') as HTMLElement).click();
    expect(actions.playStop).toHaveBeenCalled();
    (el.querySelector('.tb__panic') as HTMLElement).click();
    expect(actions.stopAll).toHaveBeenCalled();
    (el.querySelector('.tb__resync') as HTMLElement).click();
    expect(actions.resync).toHaveBeenCalled();
    expect(el.querySelector('.tb__panic')!.classList.contains('ctl-btn--alert')).toBe(true);
  });

  it('bank tabs mirror the active bank and expose per-bank activity', () => {
    const bar = mount(el, actions);
    const tabs = [...el.querySelectorAll('.tb__bank')] as HTMLElement[];
    expect(tabs.map((t) => t.dataset.bank)).toEqual(['0', '1', '2', '3']);
    expect(tabs.map((t) => t.textContent)).toEqual(['A', 'B', 'C', 'D']);
    expect(tabs[0].classList.contains('tb__bank--active')).toBe(true);
    expect(tabs[0].getAttribute('aria-pressed')).toBe('true');

    store.set((s) => {
      s.session.activeBank = 3;
    });
    expect(tabs[0].classList.contains('tb__bank--active')).toBe(false);
    expect(tabs[3].classList.contains('tb__bank--active')).toBe(true);
    expect(tabs[3].getAttribute('aria-pressed')).toBe('true');

    bar.setBankLive(1, true);
    expect(tabs[1].classList.contains('tb__bank--live')).toBe(true);
    bar.setBankLive(1, false);
    expect(tabs[1].classList.contains('tb__bank--live')).toBe(false);
    expect(() => bar.setBankLive(9, true)).not.toThrow();
  });

  it('beatPulse flashes the lamp for 90 ms and marks the downbeat', () => {
    vi.useFakeTimers();
    const bar = mount(el, actions);
    const lamp = el.querySelector('.tb__lamp')!;
    expect(lamp.classList.contains('tb__lamp--on')).toBe(false);

    bar.beatPulse(5);
    expect(lamp.classList.contains('tb__lamp--on')).toBe(true);
    expect(lamp.classList.contains('tb__lamp--bar')).toBe(false);
    vi.advanceTimersByTime(89);
    expect(lamp.classList.contains('tb__lamp--on')).toBe(true);
    vi.advanceTimersByTime(1);
    expect(lamp.classList.contains('tb__lamp--on')).toBe(false);

    bar.beatPulse(8);
    expect(lamp.classList.contains('tb__lamp--on')).toBe(true);
    expect(lamp.classList.contains('tb__lamp--bar')).toBe(true);
    vi.advanceTimersByTime(90);
    expect(lamp.classList.contains('tb__lamp--bar')).toBe(false);
    vi.useRealTimers();
  });

  it('under reduceFlashing the lamp becomes a 1-2-3-4 position readout', () => {
    vi.useFakeTimers();
    const bar = mount(el, actions);
    const lamp = el.querySelector('.tb__lamp') as HTMLElement;
    const beats = el.querySelector('.tb__beats') as HTMLElement;
    expect(beats.hidden).toBe(true);
    expect([...beats.querySelectorAll('.tb__beat')].map((b) => b.textContent)).toEqual([
      '1',
      '2',
      '3',
      '4',
    ]);

    store.set((s) => {
      s.session.reduceFlashing = true;
    });
    expect(lamp.hidden).toBe(true);
    expect(beats.hidden).toBe(false);

    bar.beatPulse(5);
    expect(lamp.classList.contains('tb__lamp--on')).toBe(false);
    const on = [...beats.querySelectorAll('.tb__beat--on')];
    expect(on.map((b) => b.textContent)).toEqual(['2']);
    // No flash means nothing to unwind on the timer either.
    vi.advanceTimersByTime(200);
    expect([...beats.querySelectorAll('.tb__beat--on')].length).toBe(1);
    vi.useRealTimers();
  });

  it('turning on reduceFlashing mid-flash clears the lit lamp', () => {
    vi.useFakeTimers();
    const bar = mount(el, actions);
    const lamp = el.querySelector('.tb__lamp') as HTMLElement;
    bar.beatPulse(4);
    expect(lamp.classList.contains('tb__lamp--on')).toBe(true);
    store.set((s) => {
      s.session.reduceFlashing = true;
    });
    expect(lamp.classList.contains('tb__lamp--on')).toBe(false);
    expect(lamp.classList.contains('tb__lamp--bar')).toBe(false);
    vi.useRealTimers();
  });

  it('EDIT, SEQ and FX toggles write session state and mirror it back', () => {
    store.set((s) => {
      s.session.seqDrawerOpen = false;
    });
    mount(el, actions);
    const edit = el.querySelector('.tb__edit input') as HTMLInputElement;
    const seq = el.querySelector('.tb__seq input') as HTMLInputElement;
    const fx = el.querySelector('.tb__fx input') as HTMLInputElement;

    edit.checked = true;
    edit.dispatchEvent(new Event('change', { bubbles: true }));
    expect(store.state.session.editLatch).toBe(true);
    seq.checked = true;
    seq.dispatchEvent(new Event('change', { bubbles: true }));
    expect(store.state.session.seqDrawerOpen).toBe(true);
    fx.checked = true;
    fx.dispatchEvent(new Event('change', { bubbles: true }));
    expect(store.state.session.fxOpen).toBe(true);

    store.set((s) => {
      s.session.fxOpen = false;
    });
    expect(fx.checked).toBe(false);
  });

  it('the EDIT latch says what it does, in the label and to a screen reader', () => {
    // A bare "EDIT" toggle gives no hint of what it does, so the label and the
    // accessible name both say it.
    mount(el, actions);
    const edit = el.querySelector('.tb__edit') as HTMLElement;
    const input = edit.querySelector('input') as HTMLInputElement;
    expect(edit.textContent).toContain('SILENT EDIT');
    // The consequence, not the mode name — that is the part nobody could guess.
    expect(edit.title).toMatch(/without playing/i);
    // Accessible names lead with the visible label so speech input matches it.
    expect(input.getAttribute('aria-label')).toMatch(/^SILENT EDIT/);
    expect(input.getAttribute('aria-label')).toMatch(/without playing/i);
  });

  it('SEQ and FX name the panels they disclose and report their state', () => {
    store.set((s) => {
      s.session.seqDrawerOpen = false;
    });
    mount(el, actions);
    const seq = el.querySelector('.tb__seq input') as HTMLInputElement;
    const fx = el.querySelector('.tb__fx input') as HTMLInputElement;
    expect(seq.getAttribute('aria-controls')).toBe('seq-drawer');
    expect(fx.getAttribute('aria-controls')).toBe('fx-panel');
    expect(seq.getAttribute('aria-expanded')).toBe('false');
    expect(fx.getAttribute('aria-expanded')).toBe('false');

    // However the panel was opened — latch, handle, keyboard — the control that
    // names it has to say so. Both at once is a state they can both be in.
    store.set((s) => {
      s.session.seqDrawerOpen = true;
    });
    expect(seq.getAttribute('aria-expanded')).toBe('true');
    store.set((s) => {
      s.session.fxOpen = true;
    });
    expect(fx.getAttribute('aria-expanded')).toBe('true');
    expect(seq.getAttribute('aria-expanded')).toBe('true');
  });

  it('the SEQ latch reports the drawer the app opens with', () => {
    mount(el, actions);
    expect((el.querySelector('.tb__seq input') as HTMLInputElement).checked).toBe(true);
    expect(el.querySelector('.tb__seq input')!.getAttribute('aria-expanded')).toBe('true');
  });

  it('SEQ and FX open independently — either, both or neither', () => {
    // The rack is a shell row above the drawer, so neither latch writes the
    // other.
    store.set((s) => {
      s.session.seqDrawerOpen = false;
    });
    mount(el, actions);
    const seq = el.querySelector('.tb__seq input') as HTMLInputElement;
    const fx = el.querySelector('.tb__fx input') as HTMLInputElement;
    const flip = (input: HTMLInputElement, on: boolean): void => {
      input.checked = on;
      input.dispatchEvent(new Event('change', { bubbles: true }));
    };

    flip(seq, true);
    expect(store.state.session).toMatchObject({ seqDrawerOpen: true, fxOpen: false });

    flip(fx, true);
    expect(store.state.session).toMatchObject({ seqDrawerOpen: true, fxOpen: true });

    // And turning either one off still leaves the other where it was.
    flip(seq, false);
    expect(store.state.session).toMatchObject({ seqDrawerOpen: false, fxOpen: true });
    flip(seq, true);
    // Re-opening the drawer with the rack already up is the case the SEQ latch's
    // own write site decides, and the only one where restoring the old
    // `if (v) s.session.fxOpen = false` would show. Without this line every
    // other step here passes with the exclusivity put back.
    expect(store.state.session).toMatchObject({ seqDrawerOpen: true, fxOpen: true });
    flip(fx, false);
    expect(store.state.session).toMatchObject({ seqDrawerOpen: true, fxOpen: false });
  });

  it('the master fader is the big variant and writes through setMasterGain', () => {
    mount(el, actions);
    const master = el.querySelector('.tb__master') as HTMLElement;
    expect(master.classList.contains('ctl-slider--big')).toBe(true);
    const input = master.querySelector('input[type=range]') as HTMLInputElement;
    expect(input.value).toBe('0.9');
    input.value = '0.4';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    expect(actions.setMasterGain).toHaveBeenCalledWith(0.4);
  });

  it('the overflow menu opens, closes and reports state via aria-expanded', () => {
    mount(el, actions);
    const btn = el.querySelector('.tb__more-btn') as HTMLElement;
    const menu = el.querySelector('.tb__menu') as HTMLElement;
    expect(menu.hidden).toBe(true);
    expect(btn.getAttribute('aria-expanded')).toBe('false');
    expect(btn.getAttribute('aria-controls')).toBe(menu.id);

    btn.click();
    expect(menu.hidden).toBe(false);
    expect(btn.getAttribute('aria-expanded')).toBe('true');

    document.body.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
    expect(menu.hidden).toBe(true);

    btn.click();
    expect(menu.hidden).toBe(false);
    el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(menu.hidden).toBe(true);
  });

  it('Escape closes the menu from anywhere, and only swallows the key while open', () => {
    mount(el, actions);
    const menu = el.querySelector('.tb__menu') as HTMLElement;
    let reachedGlobal = 0;
    const global = (): void => {
      reachedGlobal++;
    };
    document.addEventListener('keydown', global);
    const esc = (): void => {
      document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    };

    // Menu closed: Escape belongs to the global binding (Esc → STOP ALL).
    esc();
    expect(reachedGlobal).toBe(1);

    (el.querySelector('.tb__more-btn') as HTMLElement).click();
    // Focus may have moved off the bar entirely by now, so the close path can't
    // hang off the bar's own subtree.
    esc();
    expect(menu.hidden).toBe(true);
    expect(reachedGlobal).toBe(1);

    document.removeEventListener('keydown', global);
  });

  it('the overflow button advertises a dialog, and the popover is one', () => {
    mount(el, actions);
    const menu = el.querySelector('.tb__menu')!;
    expect(el.querySelector('.tb__more-btn')!.getAttribute('aria-haspopup')).toBe('dialog');
    // A popover with no role and no name announces as an unlabelled group.
    expect(menu.getAttribute('role')).toBe('dialog');
    expect(menu.getAttribute('aria-label')).toBe('More controls');
  });

  it('tabbing out of the menu closes it; clicking dead space inside does not', async () => {
    document.body.insertAdjacentHTML('beforeend', '<button id="outside">out</button>');
    const outside = document.getElementById('outside') as HTMLButtonElement;
    mount(el, actions);
    const menu = el.querySelector('.tb__menu') as HTMLElement;
    const moreBtn = el.querySelector('.tb__more-btn') as HTMLElement;

    moreBtn.click();
    expect(menu.hidden).toBe(false);

    // Focus landing on the body is a click on something unfocusable INSIDE the
    // menu, not a departure — closing there would dismiss on every stray click.
    (menu.querySelector('.tb__save-name') as HTMLElement).focus();
    (document.activeElement as HTMLElement).blur();
    menu.dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
    await vi.waitFor(() => expect(menu.hidden).toBe(false));

    (menu.querySelector('.tb__save-name') as HTMLElement).focus();
    outside.focus();
    menu.dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
    await vi.waitFor(() => expect(menu.hidden).toBe(true));
  });

  it('accessibility toggles in the menu dispatch their actions', () => {
    mount(el, actions);
    const motion = el.querySelector('.tb__reduce-motion input') as HTMLInputElement;
    motion.checked = true;
    motion.dispatchEvent(new Event('change', { bubbles: true }));
    expect(actions.setReduceMotion).toHaveBeenCalledWith(true);

    const flash = el.querySelector('.tb__reduce-flashing input') as HTMLInputElement;
    flash.checked = true;
    flash.dispatchEvent(new Event('change', { bubbles: true }));
    expect(actions.setReduceFlashing).toHaveBeenCalledWith(true);
  });

  it('FREE TEMPO dispatches when the action exists and is inert when it does not', () => {
    mount(el, actions);
    const free = el.querySelector('.tb__free-tempo input') as HTMLInputElement;
    expect(free.checked).toBe(false);
    free.checked = true;
    expect(() => free.dispatchEvent(new Event('change', { bubbles: true }))).not.toThrow();
    expect(actions.setFreeTempo).toBeUndefined();

    document.body.innerHTML = '<header id="u"></header>';
    const el2 = document.getElementById('u')!;
    const withFree = { ...actions, setFreeTempo: vi.fn() };
    mount(el2, withFree);
    const free2 = el2.querySelector('.tb__free-tempo input') as HTMLInputElement;
    free2.checked = true;
    free2.dispatchEvent(new Event('change', { bubbles: true }));
    expect(withFree.setFreeTempo).toHaveBeenCalledWith(true);
  });

  it('board controls in the menu dispatch save, load, share, export and import', async () => {
    actions.listBoards = () => ['ALPHA', 'BETA'];
    actions.shareUrl = vi.fn(() => 'https://x/#rb1:abc');
    mount(el, actions);
    (el.querySelector('.tb__more-btn') as HTMLElement).click();

    const name = el.querySelector('.tb__save-name') as HTMLInputElement;
    name.value = 'GAMMA';
    (el.querySelector('.tb__save') as HTMLElement).click();
    expect(actions.saveBoard).toHaveBeenCalledWith('GAMMA');

    const pick = el.querySelector('.tb__load-name') as HTMLSelectElement;
    expect([...pick.options].map((o) => o.value)).toEqual(['ALPHA', 'BETA']);
    pick.value = 'BETA';
    (el.querySelector('.tb__load') as HTMLElement).click();
    expect(actions.loadBoard).toHaveBeenCalledWith('BETA');

    (el.querySelector('.tb__share') as HTMLElement).click();
    expect(actions.shareUrl).toHaveBeenCalled();
    const out = el.querySelector('.tb__share-out') as HTMLInputElement;
    await vi.waitFor(() => expect(out.value).toBe('https://x/#rb1:abc'));

    (el.querySelector('.tb__export') as HTMLElement).click();
    expect(actions.exportBoard).toHaveBeenCalled();

    const file = new File(['{}'], 'b.namshub.json', { type: 'application/json' });
    const imp = el.querySelector('.tb__import') as HTMLInputElement;
    Object.defineProperty(imp, 'files', { value: [file], configurable: true });
    imp.dispatchEvent(new Event('change', { bubbles: true }));
    expect(actions.importBoard).toHaveBeenCalledWith(file);
  });

  it('an async shareUrl resolves into the share field', async () => {
    // The real BoardActions returns Promise<string> (compression is async).
    actions.shareUrl = vi.fn(async () => 'https://x/#rb1:async');
    mount(el, actions);
    (el.querySelector('.tb__more-btn') as HTMLElement).click();
    (el.querySelector('.tb__share') as HTMLElement).click();

    const out = el.querySelector('.tb__share-out') as HTMLInputElement;
    expect(out.value).toBe('');
    await vi.waitFor(() => expect(out.value).toBe('https://x/#rb1:async'));
  });

  it('a failed shareUrl clears the field instead of rejecting', async () => {
    actions.shareUrl = vi.fn(() => Promise.reject(new Error('no clipboard')));
    mount(el, actions);
    (el.querySelector('.tb__more-btn') as HTMLElement).click();
    const out = el.querySelector('.tb__share-out') as HTMLInputElement;
    out.value = 'stale';

    expect(() => (el.querySelector('.tb__share') as HTMLElement).click()).not.toThrow();
    await vi.waitFor(() => expect(out.value).toBe(''));
  });

  it('an empty save name falls back to the board name', () => {
    mount(el, actions);
    (el.querySelector('.tb__more-btn') as HTMLElement).click();
    (el.querySelector('.tb__save') as HTMLElement).click();
    expect(actions.saveBoard).toHaveBeenCalledWith('UNTITLED');
  });

  it('keeps everything in the header when the viewport is wide', () => {
    mount(el, actions);
    const clock = el.querySelector('.tb__group--clock')!;
    expect(clock.querySelector('.tb__tools')).toBeTruthy();
    expect(el.querySelector('.tb__menu .tb__tools')).toBeNull();
    // The header's own master fader, not the menu's.
    expect((el.querySelector('.tb__master') as HTMLElement).closest('.tb__menu')).toBeNull();
    expect((el.querySelector('.tb__menu-output') as HTMLElement).children.length).toBe(0);
  });

  it('moves the fine tempo tools and the master fader into the menu on a phone', () => {
    // jsdom has no matchMedia at all, so the query the bar asks is stubbed.
    let narrow = true;
    const listeners: Array<() => void> = [];
    (window as any).matchMedia = (query: string) => ({
      media: query,
      get matches() {
        return narrow;
      },
      addEventListener: (_t: string, fn: () => void) => {
        listeners.push(fn);
      },
      removeEventListener: () => undefined,
    });
    try {
      mount(el, actions);

      // The five fine controls leave; BPM, TAP, PLAY, STOP ALL and the banks —
      // the ones a performance reaches for — stay put.
      expect(el.querySelector('.tb__menu .tb__tools')).toBeTruthy();
      expect(el.querySelector('.tb__group--clock .tb__tools')).toBeNull();
      expect(el.querySelector('.tb__menu-output .tb__group--master')).toBeTruthy();
      expect(el.querySelector('.tb__group--clock .tb__bpm')).toBeTruthy();
      expect(el.querySelector('.tb__group--clock .tb__tap')).toBeTruthy();
      expect(el.querySelector('.tb__group--play .tb__play')).toBeTruthy();
      expect(el.querySelector('.tb__group--play .tb__panic')).toBeTruthy();
      expect(el.querySelectorAll('.tb__banks .tb__bank').length).toBe(4);
      expect((el.querySelector('.tb__menu-sec--output') as HTMLElement).hidden).toBe(false);

      // Relocated, not duplicated: one RE-SYNC button, wherever it is living.
      expect(el.querySelectorAll('.tb__resync').length).toBe(1);
      (el.querySelector('.tb__resync') as HTMLElement).click();
      expect(actions.resync).toHaveBeenCalled();

      // Rotating back to a wide viewport brings them home.
      narrow = false;
      for (const fn of listeners) fn();
      expect(el.querySelector('.tb__group--clock .tb__tools')).toBeTruthy();
      expect(el.querySelector('.tb__menu .tb__tools')).toBeNull();
      expect((el.querySelector('.tb__menu-sec--output') as HTMLElement).hidden).toBe(true);
      expect(el.querySelectorAll('.tb__master').length).toBe(1);
    } finally {
      delete (window as any).matchMedia;
    }
  });

  it('mirrors session.reduceMotion onto the host so the CSS can damp itself', () => {
    mount(el, actions);
    expect(el.classList.contains('tb--reduce-motion')).toBe(false);
    store.set((s) => {
      s.session.reduceMotion = true;
    });
    expect(el.classList.contains('tb--reduce-motion')).toBe(true);
    store.set((s) => {
      s.session.reduceMotion = false;
    });
    expect(el.classList.contains('tb--reduce-motion')).toBe(false);
  });

  it('destroy() stops mirroring the store', () => {
    const bar = mount(el, actions);
    const play = el.querySelector('.tb__play')!;
    bar.destroy();
    store.set((s) => {
      s.session.playing = true;
    });
    expect(play.getAttribute('aria-pressed')).toBe('false');
  });
});

describe('FxPanel', () => {
  let fxEl: HTMLElement;
  let fxActions: any;
  beforeEach(() => {
    document.body.insertAdjacentHTML('beforeend', '<div id="fx"></div>');
    fxEl = document.getElementById('fx')!;
    fxActions = { setEffect: vi.fn(), setMasterGain: vi.fn() };
  });

  // The panel answers Escape on `document`; a leaked one keeps doing so.
  const panels: FxPanel[] = [];
  function mountFx(): FxPanel {
    const panel = new FxPanel(fxEl, store, fxActions);
    panels.push(panel);
    return panel;
  }
  afterEach(() => {
    while (panels.length) panels.pop()!.destroy();
    vi.useRealTimers();
  });

  it('renders one section per effect, in EFFECT_ORDER', () => {
    mountFx();
    const blocks = [...fxEl.querySelectorAll('.fx__effect')] as HTMLElement[];
    expect(blocks.map((b) => b.dataset.effect)).toEqual(EFFECT_ORDER);
    expect(blocks[0].querySelector('.ctl-section__title')!.textContent).toBeTruthy();
  });

  it('enable and wet controls patch through setEffect', () => {
    mountFx();
    const block = fxEl.querySelector('.fx__effect[data-effect="delay"]')!;
    const on = block.querySelector('.fx__enable input') as HTMLInputElement;
    on.checked = true;
    on.dispatchEvent(new Event('change', { bubbles: true }));
    expect(fxActions.setEffect).toHaveBeenCalledWith('delay', { enabled: true });

    const wet = block.querySelector('.fx__wet input') as HTMLInputElement;
    expect(wet.value).toBe('0.35');
    wet.value = '0.8';
    wet.dispatchEvent(new Event('input', { bubbles: true }));
    expect(fxActions.setEffect).toHaveBeenLastCalledWith('delay', { wet: 0.8 });
  });

  it('param sliders patch the whole params map so siblings survive', () => {
    mountFx();
    const block = fxEl.querySelector('.fx__effect[data-effect="delay"]')!;
    const fb = block.querySelector('.fx__param[data-param="feedback"] input') as HTMLInputElement;
    expect(fb.value).toBe('0.4');
    fb.value = '0.6';
    fb.dispatchEvent(new Event('input', { bubbles: true }));
    expect(fxActions.setEffect).toHaveBeenLastCalledWith('delay', {
      params: { time: 0.28, feedback: 0.6 },
    });
  });

  it('the filter type select maps onto the numeric param', () => {
    mountFx();
    const sel = fxEl.querySelector(
      '.fx__effect[data-effect="filter"] .fx__filter-type select',
    ) as HTMLSelectElement;
    expect([...sel.options].map((o) => o.value)).toEqual(['0', '1', '2']);
    expect(sel.value).toBe('0');
    sel.value = '2';
    sel.dispatchEvent(new Event('change', { bubbles: true }));
    expect(fxActions.setEffect).toHaveBeenLastCalledWith('filter', {
      params: { cutoff: 1800, resonance: 6, type: 2 },
    });
  });

  it('mirrors external store writes back into its controls', () => {
    mountFx();
    const block = fxEl.querySelector('.fx__effect[data-effect="reverb"]')!;
    const wet = block.querySelector('.fx__wet input') as HTMLInputElement;
    store.set((s) => {
      s.board.effects.reverb.wet = 0.75;
      s.board.effects.reverb.enabled = true;
    });
    expect(wet.value).toBe('0.75');
    expect((block.querySelector('.fx__enable input') as HTMLInputElement).checked).toBe(true);
  });

  it('visibility follows session.fxOpen', () => {
    const panel = mountFx();
    expect(fxEl.hidden).toBe(true);
    store.set((s) => {
      s.session.fxOpen = true;
    });
    expect(fxEl.hidden).toBe(false);
    (fxEl.querySelector('.fx__close') as HTMLElement).click();
    expect(store.state.session.fxOpen).toBe(false);
    expect(fxEl.hidden).toBe(true);
    panel.destroy();
    store.set((s) => {
      s.session.fxOpen = true;
    });
    expect(fxEl.hidden).toBe(true);
  });

  it('the panel master gain writes through setMasterGain', () => {
    mountFx();
    const input = fxEl.querySelector('.fx__master input[type=range]') as HTMLInputElement;
    expect(input.value).toBe('0.9');
    input.value = '0.55';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    expect(fxActions.setMasterGain).toHaveBeenCalledWith(0.55);
  });

  it('a transport fader move reaches the panel fader on the same emit', () => {
    // Cross-panel sync: the write comes from another panel's control, so the
    // factory guard must suppress only that control, not this whole group.
    const wired = {
      ...actions,
      setMasterGain: (v: number) =>
        store.set((s) => {
          s.board.masterGain = v;
        }),
    };
    mount(el, wired);
    mountFx();
    const barFader = el.querySelector('.tb__master input[type=range]') as HTMLInputElement;
    const panelFader = fxEl.querySelector('.fx__master input[type=range]') as HTMLInputElement;

    barFader.value = '0.3';
    barFader.dispatchEvent(new Event('input', { bubbles: true }));
    expect(store.state.board.masterGain).toBe(0.3);
    expect(panelFader.value).toBe('0.3');
  });

  it('the FX latch in the transport opens this panel', () => {
    mount(el, actions);
    mountFx();
    expect(fxEl.hidden).toBe(true);
    const latch = el.querySelector('.tb__fx input') as HTMLInputElement;
    latch.checked = true;
    latch.dispatchEvent(new Event('change', { bubbles: true }));
    expect(fxEl.hidden).toBe(false);
  });

  it('is a named dialog and takes focus when it opens', () => {
    mount(el, actions);
    mountFx();
    expect(fxEl.getAttribute('role')).toBe('dialog');
    expect(fxEl.getAttribute('aria-label')).toBe('Master effects rack');

    const latch = el.querySelector('.tb__fx input') as HTMLInputElement;
    latch.focus();
    latch.checked = true;
    latch.dispatchEvent(new Event('change', { bubbles: true }));
    expect(document.activeElement).toBe(fxEl);
  });

  it('hands focus back to whatever opened it', () => {
    mount(el, actions);
    mountFx();
    const latch = el.querySelector('.tb__fx input') as HTMLInputElement;
    latch.focus();
    latch.checked = true;
    latch.dispatchEvent(new Event('change', { bubbles: true }));
    expect(document.activeElement).toBe(fxEl);

    (fxEl.querySelector('.fx__close') as HTMLElement).click();
    expect(store.state.session.fxOpen).toBe(false);
    expect(document.activeElement).toBe(latch);
  });

  it('Escape closes it, and only swallows the key while it is open', () => {
    mountFx();
    let reachedGlobal = 0;
    const global = (): void => {
      reachedGlobal++;
    };
    document.addEventListener('keydown', global);
    const esc = (): void => {
      document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    };

    // Closed: Escape belongs to the global binding (Esc → STOP ALL).
    esc();
    expect(reachedGlobal).toBe(1);

    store.set((s) => {
      s.session.fxOpen = true;
    });
    esc();
    expect(store.state.session.fxOpen).toBe(false);
    expect(reachedGlobal).toBe(1);

    document.removeEventListener('keydown', global);
  });

  describe('Escape with the overflow menu open over it', () => {
    /**
     * The menu is the innermost thing on screen, so it goes first and the rack
     * stays. Both answer Escape in the capture phase, and `stopPropagation`
     * does not stop a sibling listener on the same node — so the menu claims
     * the key on `window`, one step earlier in the capture path than the rack's
     * `document`, which settles the precedence whichever was constructed first.
     * Mounting them both ways round is the proof.
     */
    function mountBoth(fxFirst: boolean): void {
      if (fxFirst) {
        mountFx();
        mount(el, actions);
      } else {
        mount(el, actions);
        mountFx();
      }
    }

    for (const fxFirst of [false, true]) {
      it(`closes only the menu, leaving the rack (rack mounted ${fxFirst ? 'first' : 'second'})`, () => {
        store.set((s) => {
          s.session.fxOpen = true;
        });
        mountBoth(fxFirst);
        let reachedGlobal = 0;
        const global = (): void => {
          reachedGlobal++;
        };
        document.addEventListener('keydown', global);

        const menu = el.querySelector('.tb__menu') as HTMLElement;
        (el.querySelector('.tb__more-btn') as HTMLButtonElement).click();
        expect(menu.hidden).toBe(false);

        esc();
        expect(menu.hidden).toBe(true);
        // The rack is untouched: one press dismisses one thing.
        expect(store.state.session.fxOpen).toBe(true);
        expect(reachedGlobal).toBe(0);

        esc();
        expect(store.state.session.fxOpen).toBe(false);
        expect(reachedGlobal).toBe(0);

        // Nothing left to dismiss, and the key is STOP ALL's again.
        esc();
        expect(reachedGlobal).toBe(1);

        document.removeEventListener('keydown', global);
      });
    }

    it('stands down when something nearer the user has already answered the key', () => {
      // The rule the whole Escape chain runs on: whoever answers first marks
      // the event, and everyone further out stands down on the mark. Pinned
      // WITHOUT the menu, because the menu also stops propagation — which would
      // hide whether the rack reads the mark at all.
      mountFx();
      store.set((s) => {
        s.session.fxOpen = true;
      });
      // Window capture, so it runs before the rack's document listener whatever
      // order the two were registered in.
      const claimFirst = (e: KeyboardEvent): void => e.preventDefault();
      window.addEventListener('keydown', claimFirst, true);
      esc();
      expect(store.state.session.fxOpen).toBe(true);
      window.removeEventListener('keydown', claimFirst, true);
    });

    it('marks the key answered for anything sharing its node', () => {
      // The other half of that rule. `stopPropagation` cannot stop a listener
      // on the SAME node, so a sibling still runs — and the mark is the only
      // thing telling it the key is already spoken for.
      mount(el, actions);
      (el.querySelector('.tb__more-btn') as HTMLButtonElement).click();
      let sawUnclaimed = 0;
      const sibling = (e: KeyboardEvent): void => {
        if (!e.defaultPrevented) sawUnclaimed++;
      };
      window.addEventListener('keydown', sibling, true);
      esc();
      expect(sawUnclaimed).toBe(0);
      window.removeEventListener('keydown', sibling, true);
    });

    it('leaves an armed POPULATE disarmed by the same press', () => {
      // The menu's Escape is the path POPULATE's confirm stands down through
      // (openMenu funnels the disarm). It must stand the fill down without
      // also closing the effects rack.
      actions.populateBank = vi.fn();
      store.set((s) => {
        s.session.fxOpen = true;
      });
      mount(el, actions);
      mountFx();
      (el.querySelector('.tb__more-btn') as HTMLButtonElement).click();
      const btn = el.querySelector('.tb__populate[data-mode]') as HTMLButtonElement;
      btn.click();
      expect(btn.classList.contains('tb__populate--armed')).toBe(true);

      esc();
      expect(btn.classList.contains('tb__populate--armed')).toBe(false);
      expect(actions.populateBank).not.toHaveBeenCalled();
      expect(store.state.session.fxOpen).toBe(true);
    });
  });

  it('BYPASS ALL takes every effect out of the chain in one press', () => {
    store.set((s) => {
      for (const id of EFFECT_ORDER) s.board.effects[id].enabled = true;
    });
    mountFx();
    (fxEl.querySelector('.fx__bypass') as HTMLButtonElement).click();
    expect(fxActions.setEffect.mock.calls).toEqual(
      EFFECT_ORDER.map((id) => [id, { enabled: false }]),
    );
    // Wet mixes and parameters are left exactly as they were — this is a
    // bypass, not a reset, so re-engaging brings the sound back.
    for (const call of fxActions.setEffect.mock.calls) {
      expect(Object.keys(call[1])).toEqual(['enabled']);
    }
  });
});

describe('TransportBar — POPULATE', () => {
  const open = (): void => {
    (el.querySelector('.tb__more-btn') as HTMLElement).click();
  };
  const btnFor = (mode: string): HTMLButtonElement =>
    el.querySelector(`.tb__populate[data-mode="${mode}"]`) as HTMLButtonElement;

  beforeEach(() => {
    actions.populateBank = vi.fn();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('offers every mode in the overflow menu, named and described', () => {
    mount(el, actions);
    open();
    const btns = [...el.querySelectorAll('.tb__populate')] as HTMLButtonElement[];
    // Driven off POPULATE_MODES rather than a copy of it, so adding a mode
    // extends the coverage instead of breaking the assertion.
    expect(btns.map((b) => b.textContent)).toEqual(POPULATE_MODES.map((m) => m.label));
    expect(btns).toHaveLength(8);
    // The label names a genre; the accessible name goes on to say what pressing
    // it DOES, because "ALIEN" alone does not warn that a bank is about to go.
    for (const b of btns) {
      const name = b.getAttribute('aria-label')!;
      expect(name).toBe(b.title);
      expect(name).toContain('POPULATE THE ACTIVE BANK WITH ');
    }
    expect(btnFor('scifi').title).toContain('TRANSIT ANNOUNCEMENTS');
    expect(btnFor('radio').title).toContain('RADIO PROCEDURE');
    expect(btnFor('alien').title).toContain('ALIEN SPEECH');
  });

  it('leads every accessible name with the text on the button (WCAG 2.5.3)', () => {
    // Voice control matches what the user can SEE. A name that does not start
    // with the visible text means "click SCI-FI" selects nothing — and while
    // armed, that would leave no spoken way to confirm or to back out.
    mount(el, actions);
    open();
    for (const mode of POPULATE_MODES.map((m) => m.id)) {
      const btn = btnFor(mode);
      expect(btn.getAttribute('aria-label')!.startsWith(btn.textContent!), `${mode} idle`).toBe(
        true,
      );

      btn.click();
      expect(btn.textContent).toBe('SURE?');
      expect(btn.getAttribute('aria-label')!.startsWith(btn.textContent!), `${mode} armed`).toBe(
        true,
      );
      expect(btn.getAttribute('aria-label'), `${mode} armed`).toContain('CONFIRM');
      expect(btn.getAttribute('aria-label')).toBe(btn.title);

      btn.click(); // fire it, returning the button to rest for the next mode
    }
  });

  it('needs two presses: the first only arms it', () => {
    mount(el, actions);
    open();
    const scifi = btnFor('scifi');

    scifi.click();
    expect(actions.populateBank).not.toHaveBeenCalled();
    expect(scifi.textContent).toBe('SURE?');
    expect(scifi.classList.contains('tb__populate--armed')).toBe(true);
    // The armed name has to carry the warning too — a screen reader user gets
    // no colour change to read — while still leading with the visible text.
    expect(scifi.getAttribute('aria-label')).toMatch(/^SURE\? — CONFIRM /);

    scifi.click();
    expect(actions.populateBank).toHaveBeenCalledWith('scifi');
    expect(actions.populateBank).toHaveBeenCalledTimes(1);
    expect(scifi.textContent).toBe('SCI-FI');
    expect(scifi.classList.contains('tb__populate--armed')).toBe(false);
  });

  it('re-arms the other mode instead of firing it when the aim changes', () => {
    // The whole point of per-mode arming: an armed SCI-FI must not let a click
    // meant for RADIO overwrite the bank with the genre nobody confirmed.
    mount(el, actions);
    open();
    btnFor('scifi').click();
    btnFor('radio').click();
    expect(actions.populateBank).not.toHaveBeenCalled();
    expect(btnFor('scifi').classList.contains('tb__populate--armed')).toBe(false);
    expect(btnFor('scifi').textContent).toBe('SCI-FI');
    expect(btnFor('radio').classList.contains('tb__populate--armed')).toBe(true);

    btnFor('radio').click();
    expect(actions.populateBank).toHaveBeenCalledWith('radio');
    expect(actions.populateBank).toHaveBeenCalledTimes(1);
  });

  it('stands down when the confirming press does not come', () => {
    vi.useFakeTimers();
    mount(el, actions);
    open();
    const alien = btnFor('alien');
    alien.click();
    expect(alien.classList.contains('tb__populate--armed')).toBe(true);
    vi.advanceTimersByTime(3000);
    expect(alien.classList.contains('tb__populate--armed')).toBe(false);
    expect(alien.textContent).toBe('ALIEN');
    // A press after the window is a fresh arming, not the confirmation.
    alien.click();
    expect(actions.populateBank).not.toHaveBeenCalled();
  });

  it('disarms on every way the menu closes', () => {
    const armed = (): boolean => btnFor('scifi').classList.contains('tb__populate--armed');
    // Each case asserts BEFORE re-opening the menu. Re-opening first would
    // prove nothing: openMenu disarms in both directions, so the re-open alone
    // clears the flag and a dismissal that had stopped disarming entirely would
    // still pass. The buttons stay in the DOM while the menu is hidden, so
    // reading the class needs no re-open at all.
    mount(el, actions);

    // 1. The ••• button toggling it shut.
    open();
    btnFor('scifi').click();
    expect(armed()).toBe(true);
    (el.querySelector('.tb__more-btn') as HTMLElement).click();
    expect(armed(), 'the ••• button').toBe(false);

    // 2. Escape — which the menu claims on window capture, ahead of the rack.
    open();
    btnFor('scifi').click();
    expect(armed()).toBe(true);
    document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(armed(), 'Escape').toBe(false);

    // 3. A click outside.
    open();
    btnFor('scifi').click();
    expect(armed()).toBe(true);
    document.body.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
    expect(armed(), 'a click outside').toBe(false);

    expect(actions.populateBank).not.toHaveBeenCalled();
  });

  it('leaves the menu open so a fill can be re-rolled', () => {
    mount(el, actions);
    open();
    btnFor('alien').click();
    btnFor('alien').click();
    expect((el.querySelector('.tb__menu') as HTMLElement).hidden).toBe(false);
    btnFor('alien').click();
    btnFor('alien').click();
    expect(actions.populateBank).toHaveBeenCalledTimes(2);
  });

  it('drops its pending timer when the bar goes away', () => {
    vi.useFakeTimers();
    const bar = mount(el, actions);
    open();
    btnFor('scifi').click();
    bar.destroy();
    // A timer still holding the element would touch DOM the bar no longer owns.
    expect(() => vi.advanceTimersByTime(5000)).not.toThrow();
  });
});

describe('RANDOMIZE', () => {
  const button = () => el.querySelector('.tb__randomize') as HTMLButtonElement;

  beforeEach(() => {
    actions.randomizeBoard = vi.fn();
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('sits in the header, not in the menu', () => {
    mount(el, actions);
    expect(button()).not.toBeNull();
    expect(el.querySelector('.tb__menu')!.contains(button())).toBe(false);
  });

  it('arms on the first press and replaces the board on the second', () => {
    mount(el, actions);
    button().click();
    expect(actions.randomizeBoard).not.toHaveBeenCalled();
    expect(button().textContent).toBe('SURE?');
    expect(button().getAttribute('aria-label')!.startsWith('SURE?')).toBe(true);
    button().click();
    expect(actions.randomizeBoard).toHaveBeenCalledTimes(1);
    expect(button().textContent).toBe('RANDOMIZE');
  });

  it('stands down if the second press does not come', () => {
    mount(el, actions);
    button().click();
    vi.advanceTimersByTime(3000);
    expect(button().textContent).toBe('RANDOMIZE');
    button().click();
    expect(actions.randomizeBoard).not.toHaveBeenCalled();
  });

  it('leads its accessible name with the visible label', () => {
    mount(el, actions);
    expect(button().getAttribute('aria-label')!.startsWith('RANDOMIZE')).toBe(true);
  });
});

describe('APP section', () => {
  function fakeInstaller(initial: InstallState) {
    let state = initial;
    const listeners = new Set<() => void>();
    return {
      state: () => state,
      install: vi.fn(async () => true),
      subscribe: (fn: () => void) => {
        listeners.add(fn);
        return () => listeners.delete(fn);
      },
      set(next: InstallState) {
        state = next;
        listeners.forEach((fn) => fn());
      },
    };
  }
  const section = () => el.querySelector('.tb__install')!.closest('section') as HTMLElement;
  const installBtn = () => el.querySelector('.tb__install') as HTMLButtonElement;
  const hint = () => el.querySelector('.tb__install-hint') as HTMLElement;

  it('is hidden with no installer, and when there is nothing to offer', () => {
    const bar = new TransportBar(el, store, actions);
    bars.push(bar);
    expect(section().hidden).toBe(true);
    bar.destroy();
    bars.pop();
    document.body.innerHTML = '<header id="t"></header>';
    el = document.getElementById('t')!;
    bars.push(new TransportBar(el, store, actions, fakeInstaller('unavailable')));
    expect(section().hidden).toBe(true);
  });

  it('offers INSTALL when the browser will prompt, and asks it to', () => {
    const installer = fakeInstaller('prompt');
    bars.push(new TransportBar(el, store, actions, installer));
    expect(section().hidden).toBe(false);
    expect(installBtn().hidden).toBe(false);
    expect(hint().hidden).toBe(true);
    installBtn().click();
    expect(installer.install).toHaveBeenCalledTimes(1);
  });

  it('gives the Share-sheet steps on iOS instead of a button', () => {
    bars.push(new TransportBar(el, store, actions, fakeInstaller('ios')));
    expect(section().hidden).toBe(false);
    expect(installBtn().hidden).toBe(true);
    expect(hint().hidden).toBe(false);
  });

  it('goes away once the app is installed', () => {
    const installer = fakeInstaller('prompt');
    bars.push(new TransportBar(el, store, actions, installer));
    installer.set('installed');
    expect(section().hidden).toBe(true);
  });
});
