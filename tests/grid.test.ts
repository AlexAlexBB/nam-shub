import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Grid } from '../src/ui/Grid';
import { Store, defaultState } from '../src/state';

let el: HTMLElement;
let store: Store;
let actions: any;
beforeEach(() => {
  document.body.innerHTML = '<div id="g"></div>';
  el = document.getElementById('g')!;
  store = new Store(defaultState());
  actions = { padPressed: vi.fn(), selectPad: vi.fn(), toggleLoop: vi.fn() };
});

describe('Grid', () => {
  it('renders 16 pads for the active bank with bank-relative key hints', () => {
    new Grid(el, store, actions);
    const pads = el.querySelectorAll('button.pad');
    expect(pads.length).toBe(16);
    expect(pads[0].getAttribute('data-pad-id')).toBe('p0');
    expect(pads[0].querySelector('.pad__hint')!.textContent).toBe('1');
    store.set((s) => {
      s.session.activeBank = 2;
    });
    expect(el.querySelector('button.pad')!.getAttribute('data-pad-id')).toBe('p32');
  });
  it('click calls padPressed; empty pads call selectPad only', () => {
    store.set((s) => {
      s.board.pads[0].text = 'hi';
    });
    new Grid(el, store, actions);
    (el.querySelector('[data-pad-id="p0"]') as HTMLElement).click();
    expect(actions.padPressed).toHaveBeenCalledWith('p0');
    (el.querySelector('[data-pad-id="p1"]') as HTMLElement).click();
    expect(actions.padPressed).not.toHaveBeenCalledWith('p1');
    expect(actions.selectPad).toHaveBeenCalledWith('p1');
  });
  it('reflects runtime + loop state as classes and aria', () => {
    store.set((s) => {
      s.board.pads[0].text = 'x';
      s.board.pads[0].loop.enabled = true;
      s.session.padRuntime['p0'] = { rendering: true, stale: false, queued: false };
      s.session.selectedPadId = 'p0';
    });
    const g = new Grid(el, store, actions);
    const pad = el.querySelector('[data-pad-id="p0"]')!;
    expect(pad.classList.contains('pad--rendering')).toBe(true);
    expect(pad.classList.contains('pad--selected')).toBe(true);
    expect(pad.querySelector('.pad__loop')!.textContent).toContain('4');
    expect(pad.getAttribute('aria-label')).toMatch(/x/);
    g.setPlaying('p0', true);
    expect(pad.classList.contains('pad--playing')).toBe(true);
  });
});

/** jsdom has no PointerEvent constructor; a MouseEvent of the same type works. */
function pointer(target: Element, type: string, init: MouseEventInit = {}): MouseEvent {
  const ev = new MouseEvent(type, { bubbles: true, cancelable: true, button: 0, ...init });
  target.dispatchEvent(ev);
  return ev;
}
function key(target: Element, k: string): KeyboardEvent {
  const ev = new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true });
  target.dispatchEvent(ev);
  return ev;
}
function pad(id: string): HTMLButtonElement {
  return el.querySelector(`[data-pad-id="${id}"]`) as HTMLButtonElement;
}

describe('Grid — bank + content rendering', () => {
  it('keeps key hints positional when the bank changes', () => {
    new Grid(el, store, actions);
    store.set((s) => {
      s.session.activeBank = 3;
    });
    const pads = [...el.querySelectorAll('button.pad')];
    expect(pads.map((p) => p.getAttribute('data-pad-id'))[15]).toBe('p63');
    expect(pads[0].querySelector('.pad__hint')!.textContent).toBe('1');
    expect(pads[12].querySelector('.pad__hint')!.textContent).toBe('Z');
    expect(pads[15].querySelector('.pad__hint')!.textContent).toBe('V');
  });

  it('shows the label over the text, and marks textless pads empty', () => {
    store.set((s) => {
      s.board.pads[0].text = 'all systems nominal';
      s.board.pads[0].label = 'NOMINAL';
      s.board.pads[1].text = 'raw text only';
    });
    new Grid(el, store, actions);
    expect(pad('p0').querySelector('.pad__text')!.textContent).toBe('NOMINAL');
    expect(pad('p0').classList.contains('pad--empty')).toBe(false);
    expect(pad('p1').querySelector('.pad__text')!.textContent).toBe('raw text only');
    expect(pad('p2').classList.contains('pad--empty')).toBe(true);
    expect(pad('p2').querySelector('.pad__text')!.textContent).toBe('');
  });

  it('renders the voice chip and hides the loop chip while looping is off', () => {
    store.set((s) => {
      s.board.pads[0].engineId = 'sam';
      s.board.pads[1].loop = {
        ...s.board.pads[1].loop,
        enabled: true,
        mode: 'seconds',
        value: 2.5,
      };
    });
    new Grid(el, store, actions);
    expect(pad('p0').querySelector('.pad__voice')!.textContent).toBe('SAM');
    expect((pad('p0').querySelector('.pad__loop') as HTMLElement).hidden).toBe(true);
    const chip = pad('p1').querySelector('.pad__loop') as HTMLElement;
    expect(chip.hidden).toBe(false);
    expect(chip.textContent).toBe('2.5s');
  });

  it('names the offset on the loop chip, and only when there is one', () => {
    store.set((s) => {
      s.board.pads[0].loop = { ...s.board.pads[0].loop, enabled: true, value: 128 };
      s.board.pads[1].loop = {
        ...s.board.pads[1].loop,
        enabled: true,
        value: 128,
        offsetBeats: 32,
      };
    });
    new Grid(el, store, actions);
    // Two pads on the same length are told apart by the offset alone, so the
    // chip has to say it — otherwise both faces read `~128b`.
    expect(pad('p0').querySelector('.pad__loop')!.textContent).toBe('128b');
    expect(pad('p1').querySelector('.pad__loop')!.textContent).toBe('128b+32');
  });

  it('reads out the offset the scheduler will actually use, not the stored number', () => {
    store.set((s) => {
      // An offset of a whole loop length is the same grid as no offset at all —
      // reachable by shortening the length under a stored offset, which the
      // codec is free to keep (it clamps to 256, not to the length).
      s.board.pads[0].loop = { ...s.board.pads[0].loop, enabled: true, value: 64, offsetBeats: 64 };
      s.board.pads[1].loop = { ...s.board.pads[1].loop, enabled: true, value: 8, offsetBeats: 10 };
    });
    new Grid(el, store, actions);
    expect(pad('p0').querySelector('.pad__loop')!.textContent).toBe('64b');
    expect(pad('p0').getAttribute('aria-label')).toContain('Loop every 64 beats.');
    expect(pad('p0').getAttribute('aria-label')).not.toContain('offset');
    expect(pad('p1').querySelector('.pad__loop')!.textContent).toBe('8b+2');
    expect(pad('p1').getAttribute('aria-label')).toContain('Loop every 8 beats, offset 2.');
  });

  it('carries queued and stale runtime flags as classes', () => {
    store.set((s) => {
      s.session.padRuntime['p3'] = { rendering: false, stale: true, queued: true };
    });
    new Grid(el, store, actions);
    expect(pad('p3').classList.contains('pad--stale')).toBe(true);
    expect(pad('p3').classList.contains('pad--queued')).toBe(true);
    expect(pad('p3').classList.contains('pad--rendering')).toBe(false);
  });

  it('writes a full-sentence aria-label, naming the pad the way every other panel does', () => {
    store.set((s) => {
      s.board.pads[0].text = 'x';
      s.board.pads[0].loop.enabled = true;
      s.board.pads[0].loop.value = 4;
    });
    new Grid(el, store, actions);
    expect(pad('p0').getAttribute('aria-label')).toBe(
      'Pad A-01: x. Voice: mespeak. Loop every 4 beats.',
    );
    expect(pad('p1').getAttribute('aria-label')).toBe('Pad A-02: empty. Voice: mespeak.');
    store.set((s) => {
      s.board.pads[0].loop.value = 128;
      s.board.pads[0].loop.offsetBeats = 32;
    });
    expect(pad('p0').getAttribute('aria-label')).toContain('Loop every 128 beats, offset 32.');
    // Bank-relative, so it matches the inspector title and the seq lane head.
    store.set((s) => {
      s.session.activeBank = 1;
    });
    expect(pad('p17').getAttribute('aria-label')).toContain('Pad B-02');
  });

  it('spells out every state the face only shows in colour', () => {
    store.set((s) => {
      s.board.pads[0].text = 'x';
      s.session.padRuntime['p0'] = { rendering: true, stale: true, queued: true };
    });
    const g = new Grid(el, store, actions);
    const label = (): string => pad('p0').getAttribute('aria-label') ?? '';
    expect(label()).toContain('Queued.');
    expect(label()).toContain('Synthesizing.');
    expect(label()).toContain('Awaiting re-synthesis.');
    expect(label()).not.toContain('Playing.');

    // Playback state arrives imperatively and has to reach the label too.
    g.setPlaying('p0', true);
    expect(label()).toContain('Playing.');
    g.setFallback('p0', true);
    expect(label()).toContain('Substitute voice.');
    g.setPlaying('p0', false);
    expect(label()).not.toContain('Playing.');
  });

  it('marks the selected pad with aria-current', () => {
    new Grid(el, store, actions);
    expect(pad('p0').hasAttribute('aria-current')).toBe(false);
    store.set((s) => {
      s.session.selectedPadId = 'p2';
    });
    expect(pad('p2').getAttribute('aria-current')).toBe('true');
    expect(pad('p0').hasAttribute('aria-current')).toBe(false);
    store.set((s) => {
      s.session.selectedPadId = 'p3';
    });
    expect(pad('p2').hasAttribute('aria-current')).toBe(false);
    expect(pad('p3').getAttribute('aria-current')).toBe('true');
  });
});

describe('Grid — pointer input', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('routes clicks to selectPad while the edit latch is on', () => {
    store.set((s) => {
      s.board.pads[0].text = 'hi';
      s.session.editLatch = true;
    });
    new Grid(el, store, actions);
    pad('p0').click();
    expect(actions.padPressed).not.toHaveBeenCalled();
    expect(actions.selectPad).toHaveBeenCalledWith('p0');
  });

  // SILENT EDIT is silent in both directions: with a one-shot press now able to
  // STOP a pad, a latched click that reached `padPressed` would cut the sound
  // it was never allowed to start.
  it('selects a SOUNDING pad under the edit latch instead of stopping it', () => {
    store.set((s) => {
      s.board.pads[0].text = 'hi';
      s.session.editLatch = true;
    });
    const g = new Grid(el, store, actions);
    g.setPlaying('p0', true);
    pad('p0').click();
    expect(actions.padPressed).not.toHaveBeenCalled();
    expect(actions.selectPad).toHaveBeenCalledWith('p0');
  });

  it('treats whitespace-only text as empty', () => {
    store.set((s) => {
      s.board.pads[0].text = '   \n ';
    });
    new Grid(el, store, actions);
    pad('p0').click();
    expect(actions.padPressed).not.toHaveBeenCalled();
    expect(actions.selectPad).toHaveBeenCalledWith('p0');
  });

  it('selects on contextmenu and suppresses the browser menu', () => {
    store.set((s) => {
      s.board.pads[2].text = 'hi';
    });
    new Grid(el, store, actions);
    const ev = pointer(pad('p2'), 'contextmenu', { button: 2 });
    expect(ev.defaultPrevented).toBe(true);
    expect(actions.selectPad).toHaveBeenCalledWith('p2');
    expect(actions.padPressed).not.toHaveBeenCalled();
  });

  it('selects after a 500 ms long press and swallows the trailing click', () => {
    vi.useFakeTimers();
    store.set((s) => {
      s.board.pads[0].text = 'hi';
    });
    new Grid(el, store, actions);
    pointer(pad('p0'), 'pointerdown');
    vi.advanceTimersByTime(499);
    expect(actions.selectPad).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(actions.selectPad).toHaveBeenCalledWith('p0');
    pointer(pad('p0'), 'pointerup');
    pad('p0').click();
    expect(actions.padPressed).not.toHaveBeenCalled();
    // The suppression is spent: the next plain click plays.
    pointer(pad('p0'), 'pointerdown');
    pointer(pad('p0'), 'pointerup');
    pad('p0').click();
    expect(actions.padPressed).toHaveBeenCalledWith('p0');
  });

  it('cancels a long press on pointerup and on a dragging pointermove', () => {
    vi.useFakeTimers();
    store.set((s) => {
      s.board.pads[0].text = 'hi';
    });
    new Grid(el, store, actions);

    pointer(pad('p0'), 'pointerdown');
    pointer(pad('p0'), 'pointerup');
    vi.advanceTimersByTime(600);
    expect(actions.selectPad).not.toHaveBeenCalled();

    pointer(pad('p0'), 'pointerdown', { clientX: 10, clientY: 10 });
    pointer(pad('p0'), 'pointermove', { clientX: 10, clientY: 60 });
    vi.advanceTimersByTime(600);
    expect(actions.selectPad).not.toHaveBeenCalled();
  });

  it('ignores a long press started with a non-primary button', () => {
    vi.useFakeTimers();
    new Grid(el, store, actions);
    pointer(pad('p0'), 'pointerdown', { button: 2 });
    vi.advanceTimersByTime(600);
    expect(actions.selectPad).not.toHaveBeenCalled();
  });
});

describe('Grid — keyboard', () => {
  it('gives the selected pad the only tabbable stop', () => {
    new Grid(el, store, actions);
    expect(pad('p0').tabIndex).toBe(0);
    expect(pad('p1').tabIndex).toBe(-1);
    store.set((s) => {
      s.session.selectedPadId = 'p5';
    });
    expect(pad('p5').tabIndex).toBe(0);
    expect(pad('p0').tabIndex).toBe(-1);
    // A selection in another bank leaves the roving stop on the first pad.
    store.set((s) => {
      s.session.selectedPadId = 'p40';
    });
    expect(pad('p0').tabIndex).toBe(0);
  });

  it('moves the selection with the arrow keys and clamps at the edges', () => {
    store.set((s) => {
      s.session.selectedPadId = 'p5';
    });
    new Grid(el, store, actions);
    expect(key(pad('p5'), 'ArrowRight').defaultPrevented).toBe(true);
    expect(actions.selectPad).toHaveBeenLastCalledWith('p6');
    key(pad('p5'), 'ArrowLeft');
    expect(actions.selectPad).toHaveBeenLastCalledWith('p4');
    key(pad('p5'), 'ArrowDown');
    expect(actions.selectPad).toHaveBeenLastCalledWith('p9');
    key(pad('p5'), 'ArrowUp');
    expect(actions.selectPad).toHaveBeenLastCalledWith('p1');

    actions.selectPad.mockClear();
    key(pad('p0'), 'ArrowLeft');
    key(pad('p0'), 'ArrowUp');
    key(pad('p15'), 'ArrowRight');
    key(pad('p15'), 'ArrowDown');
    expect(actions.selectPad).not.toHaveBeenCalled();
  });

  it('navigates within the active bank, not the raw pad numbering', () => {
    store.set((s) => {
      s.session.activeBank = 1;
      s.session.selectedPadId = 'p16';
    });
    new Grid(el, store, actions);
    key(pad('p16'), 'ArrowDown');
    expect(actions.selectPad).toHaveBeenLastCalledWith('p20');
  });

  it('activates the focused pad with Enter and Space', () => {
    store.set((s) => {
      s.board.pads[0].text = 'hi';
    });
    new Grid(el, store, actions);
    expect(key(pad('p0'), 'Enter').defaultPrevented).toBe(true);
    expect(actions.padPressed).toHaveBeenCalledWith('p0');
    expect(key(pad('p0'), ' ').defaultPrevented).toBe(true);
    expect(actions.padPressed).toHaveBeenCalledTimes(2);
    key(pad('p1'), 'Enter');
    expect(actions.selectPad).toHaveBeenCalledWith('p1');
  });

  it('keeps keyboard focus inside the grid when the store emits', () => {
    store.set((s) => {
      s.session.selectedPadId = 'p5';
    });
    new Grid(el, store, actions);
    pad('p5').focus();
    store.set((s) => {
      s.board.pads[5].text = 'later';
    });
    expect((document.activeElement as HTMLElement).getAttribute('data-pad-id')).toBe('p5');
    // Selection moves ⇒ focus follows it (roving tabindex).
    store.set((s) => {
      s.session.selectedPadId = 'p6';
    });
    expect((document.activeElement as HTMLElement).getAttribute('data-pad-id')).toBe('p6');
  });

  it('does not steal focus when nothing in the grid has it', () => {
    new Grid(el, store, actions);
    store.set((s) => {
      s.session.selectedPadId = 'p6';
    });
    expect(document.activeElement).toBe(document.body);
  });
});

describe('Grid — imperative playback state', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('mirrors the loop latch into pad--looping and aria-pressed', () => {
    store.set((s) => {
      s.board.pads[0].text = 'a';
      s.board.pads[0].loop.enabled = true;
    });
    const g = new Grid(el, store, actions);
    expect(pad('p0').getAttribute('aria-pressed')).toBe('false');
    // A one-shot pad is not a toggle: no aria-pressed at all.
    expect(pad('p1').hasAttribute('aria-pressed')).toBe(false);

    g.setPlaying('p0', true);
    expect(pad('p0').classList.contains('pad--looping')).toBe(true);
    expect(pad('p0').getAttribute('aria-pressed')).toBe('true');

    g.setPlaying('p0', false);
    expect(pad('p0').classList.contains('pad--looping')).toBe(false);
    expect(pad('p0').classList.contains('pad--playing')).toBe(false);
    expect(pad('p0').getAttribute('aria-pressed')).toBe('false');
  });

  it('shows an armed loop between its passes, when nothing is sounding', () => {
    store.set((s) => {
      s.board.pads[0].text = 'a';
      s.board.pads[0].loop.enabled = true;
    });
    const g = new Grid(el, store, actions);
    expect(pad('p0').classList.contains('pad--armed')).toBe(false);

    // A 32-bar loop is silent for most of a minute. Without this the pad looks
    // exactly like one that was never launched.
    g.setArmed('p0', true);
    expect(pad('p0').classList.contains('pad--armed')).toBe(true);
    expect(pad('p0').classList.contains('pad--playing')).toBe(false);
    expect(pad('p0').getAttribute('aria-label')).toContain('Loop armed.');

    g.setArmed('p0', false);
    expect(pad('p0').classList.contains('pad--armed')).toBe(false);
    expect(pad('p0').getAttribute('aria-label')).not.toContain('Loop armed.');
  });

  it('never paints armed on a pad whose loop is switched off', () => {
    // duplicatePad and clearPad both overwrite a pad's loop wholesale, so a
    // cursor can outlive the loop it was started for. The pad face must not
    // keep claiming a loop the board no longer has.
    const g = new Grid(el, store, actions);
    g.setArmed('p0', true);
    expect(pad('p0').classList.contains('pad--armed')).toBe(false);
    expect(pad('p0').getAttribute('aria-label')).not.toContain('Loop armed.');

    store.set((s) => {
      s.board.pads[0].loop.enabled = true;
    });
    expect(pad('p0').classList.contains('pad--armed')).toBe(true);
    expect(pad('p0').getAttribute('aria-label')).toContain('Loop armed.');
  });

  it('shows the word-rhythm chip and spells it out for a screen reader', () => {
    store.set((s) => {
      s.board.pads[0].text = 'ALL DOORS SEALED';
    });
    new Grid(el, store, actions);
    const chip = pad('p0').querySelector('.pad__rhythm') as HTMLElement;
    expect(chip.hidden).toBe(true);
    expect(pad('p0').getAttribute('aria-label')).not.toContain('One word');

    store.set((s) => {
      s.board.pads[0].rhythm = { mode: 'word', intervalBeats: 2, pattern: 'straight' };
    });
    expect(chip.hidden).toBe(false);
    // Terse: it shares the pad's bottom strip with the engine chip at 88px.
    expect(chip.textContent).toBe('w2');
    expect(pad('p0').getAttribute('aria-label')).toContain('One word every 2 beats.');

    store.set((s) => {
      s.board.pads[0].rhythm = { mode: 'word', intervalBeats: 0.5, pattern: 'straight' };
    });
    expect(chip.textContent).toBe('w½');

    // A groove earns three letters on the face; the plain pulse earns none,
    // since a mark that appears on every pad tells you nothing.
    store.set((s) => {
      s.board.pads[0].rhythm = { mode: 'word', intervalBeats: 0.5, pattern: 'tresillo' };
    });
    expect(chip.textContent).toBe('w½·tre');
    expect(pad('p0').getAttribute('aria-label')).toContain('One word every 0.5 beats, tresillo.');
    store.set((s) => {
      s.board.pads[0].rhythm = { mode: 'word', intervalBeats: 1, pattern: 'clave' };
    });
    expect(chip.textContent).toBe('w1·cla');
    expect(pad('p0').getAttribute('aria-label')).toContain('One word every 1 beat, clave 3-2.');
    store.set((s) => {
      s.board.pads[0].rhythm = { mode: 'word', intervalBeats: 1, pattern: 'straight' };
    });
    expect(pad('p0').getAttribute('aria-label')).toContain('One word every 1 beat.');

    store.set((s) => {
      s.board.pads[0].rhythm = { mode: 'off', intervalBeats: 2, pattern: 'straight' };
    });
    expect(chip.hidden).toBe(true);
    expect(pad('p0').getAttribute('aria-label')).not.toContain('One word');
  });

  it('announces a word pad as a toggle, because a press now stops it', () => {
    // A press stops a sounding pad, and a sentence sounds for tens of seconds —
    // so a word pad is as much a toggle as a latched loop is. A plain one-shot
    // stays momentary: a pressed state lasting one word is noise.
    store.set((s) => {
      s.board.pads[0].text = 'ALL DOORS SEALED';
    });
    const g = new Grid(el, store, actions);
    expect(pad('p0').hasAttribute('aria-pressed')).toBe(false);

    store.set((s) => {
      s.board.pads[0].rhythm = { mode: 'word', intervalBeats: 1, pattern: 'straight' };
    });
    expect(pad('p0').getAttribute('aria-pressed')).toBe('false');
    // Armed counts as pressed as well as sounding: the sentence is silent
    // between its words, and the press that lands there still cancels it.
    g.setArmed('p0', true);
    expect(pad('p0').getAttribute('aria-pressed')).toBe('true');
    g.setArmed('p0', false);
    g.setPlaying('p0', true);
    expect(pad('p0').getAttribute('aria-pressed')).toBe('true');
  });

  it('paints a running sentence as armed, on a pad with no loop at all', () => {
    // A sentence is silent between its words exactly as a long loop is silent
    // between its passes, and a press on it CANCELS rather than restarts — so
    // the face has to say something is under way.
    store.set((s) => {
      s.board.pads[0].text = 'ALL DOORS SEALED';
      s.board.pads[0].rhythm = { mode: 'word', intervalBeats: 1, pattern: 'straight' };
    });
    const g = new Grid(el, store, actions);
    g.setArmed('p0', true);
    expect(pad('p0').classList.contains('pad--armed')).toBe(true);
    expect(pad('p0').getAttribute('aria-label')).toContain('Speaking a sentence.');
    expect(pad('p0').getAttribute('aria-label')).not.toContain('Loop armed.');

    // ...and the same stuck-light guard the loop chip gets: a cursor can
    // outlive the mode being switched off.
    store.set((s) => {
      s.board.pads[0].rhythm = { mode: 'off', intervalBeats: 1, pattern: 'straight' };
    });
    expect(pad('p0').classList.contains('pad--armed')).toBe(false);
  });

  it('keeps the armed mark across a repaint and a trip through another bank', () => {
    store.set((s) => {
      s.board.pads[1].loop.enabled = true;
      s.board.pads[20].loop.enabled = true;
    });
    const g = new Grid(el, store, actions);
    g.setArmed('p1', true);
    store.set((s) => {
      s.board.pads[1].text = 'changed';
    });
    expect(pad('p1').classList.contains('pad--armed')).toBe(true);

    g.setArmed('p20', true);
    expect(el.querySelectorAll('.pad--armed').length).toBe(1); // p20 is off-screen
    store.set((s) => {
      s.session.activeBank = 1;
    });
    expect(pad('p20').classList.contains('pad--armed')).toBe(true);
    expect(pad('p16').classList.contains('pad--armed')).toBe(false);
    store.set((s) => {
      s.session.activeBank = 0;
    });
    expect(pad('p1').classList.contains('pad--armed')).toBe(true);
  });

  it('a playing one-shot gets pad--playing but not pad--looping', () => {
    const g = new Grid(el, store, actions);
    g.setPlaying('p2', true);
    expect(pad('p2').classList.contains('pad--playing')).toBe(true);
    expect(pad('p2').classList.contains('pad--looping')).toBe(false);
  });

  it('keeps playing and fallback state across a re-render', () => {
    const g = new Grid(el, store, actions);
    g.setPlaying('p1', true);
    g.setFallback('p1', true);
    store.set((s) => {
      s.board.pads[1].text = 'changed';
    });
    expect(pad('p1').classList.contains('pad--playing')).toBe(true);
    expect(pad('p1').classList.contains('pad--fallback')).toBe(true);
    g.setFallback('p1', false);
    expect(pad('p1').classList.contains('pad--fallback')).toBe(false);
  });

  it('holds state for pads outside the active bank and restores it on return', () => {
    const g = new Grid(el, store, actions);
    g.setPlaying('p20', true);
    g.setFallback('p20', true);
    expect(el.querySelector('.pad--playing')).toBeNull();
    store.set((s) => {
      s.session.activeBank = 1;
    });
    expect(pad('p20').classList.contains('pad--playing')).toBe(true);
    expect(pad('p20').classList.contains('pad--fallback')).toBe(true);
    expect(pad('p16').classList.contains('pad--playing')).toBe(false);
  });

  it('flashes pad--fired for 120 ms', () => {
    vi.useFakeTimers();
    const g = new Grid(el, store, actions);
    g.flash('p0');
    expect(pad('p0').classList.contains('pad--fired')).toBe(true);
    vi.advanceTimersByTime(119);
    expect(pad('p0').classList.contains('pad--fired')).toBe(true);
    vi.advanceTimersByTime(1);
    expect(pad('p0').classList.contains('pad--fired')).toBe(false);
  });

  it('re-triggering a flash restarts the window instead of cutting it short', () => {
    vi.useFakeTimers();
    const g = new Grid(el, store, actions);
    g.flash('p0');
    vi.advanceTimersByTime(100);
    g.flash('p0');
    vi.advanceTimersByTime(100);
    expect(pad('p0').classList.contains('pad--fired')).toBe(true);
    vi.advanceTimersByTime(20);
    expect(pad('p0').classList.contains('pad--fired')).toBe(false);
  });

  it('skips the flash entirely when reduceFlashing is set', () => {
    vi.useFakeTimers();
    store.set((s) => {
      s.session.reduceFlashing = true;
    });
    const g = new Grid(el, store, actions);
    g.flash('p0');
    expect(pad('p0').classList.contains('pad--fired')).toBe(false);
  });

  it('ignores flashes for pads that are not on screen', () => {
    vi.useFakeTimers();
    const g = new Grid(el, store, actions);
    expect(() => g.flash('p33')).not.toThrow();
    expect(el.querySelector('.pad--fired')).toBeNull();
  });

  it('does not leave a flash latched on the cell a bank change hands to another pad', () => {
    vi.useFakeTimers();
    const g = new Grid(el, store, actions);
    g.flash('p0');
    expect(pad('p0').classList.contains('pad--fired')).toBe(true);

    // p0's cell now shows p16. The flash belongs to a pad nobody can see.
    store.set((s) => {
      s.session.activeBank = 1;
    });
    expect(pad('p16').classList.contains('pad--fired')).toBe(false);

    // And the expiry must still find the cell it painted rather than giving up
    // because `p0` is off-bank; giving up would latch the fired class on for good.
    vi.advanceTimersByTime(200);
    store.set((s) => {
      s.session.activeBank = 0;
    });
    expect(pad('p0').classList.contains('pad--fired')).toBe(false);
  });

  it('clears a flash off the cell it was painted on, not the one that slot shows later', () => {
    vi.useFakeTimers();
    const g = new Grid(el, store, actions);
    g.flash('p0');
    store.set((s) => {
      s.session.activeBank = 1;
    });
    // A fresh flash on the pad now in that slot, landing before p0's expires.
    g.flash('p16');
    expect(pad('p16').classList.contains('pad--fired')).toBe(true);
    vi.advanceTimersByTime(119);
    expect(pad('p16').classList.contains('pad--fired')).toBe(true);
    vi.advanceTimersByTime(1);
    expect(pad('p16').classList.contains('pad--fired')).toBe(false);
  });
});

describe('Grid — lifecycle', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('destroy unsubscribes, drops the DOM and stops pending timers', () => {
    vi.useFakeTimers();
    const g = new Grid(el, store, actions);
    g.flash('p0');
    g.destroy();
    expect(el.querySelector('button.pad')).toBeNull();
    expect(el.querySelector('.pad-grid')).toBeNull();
    expect(() => vi.advanceTimersByTime(1000)).not.toThrow();
    expect(() =>
      store.set((s) => {
        s.session.activeBank = 1;
      }),
    ).not.toThrow();
  });

  it('destroy detaches the input handlers', () => {
    const g = new Grid(el, store, actions);
    const p0 = pad('p0');
    g.destroy();
    p0.click();
    expect(actions.padPressed).not.toHaveBeenCalled();
    expect(actions.selectPad).not.toHaveBeenCalled();
  });

  it('mounts a .pad-grid container inside the host element', () => {
    new Grid(el, store, actions);
    const root = el.querySelector('.pad-grid')!;
    expect(root.parentElement).toBe(el);
    expect(root.querySelectorAll('button.pad').length).toBe(16);
  });

  it('mirrors the reduce-motion switch onto the container', () => {
    new Grid(el, store, actions);
    const root = el.querySelector('.pad-grid')!;
    expect(root.classList.contains('pad-grid--reduce-motion')).toBe(false);
    store.set((s) => {
      s.session.reduceMotion = true;
    });
    expect(root.classList.contains('pad-grid--reduce-motion')).toBe(true);
  });
});
