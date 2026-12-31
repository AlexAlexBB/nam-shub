import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { MAX_LABEL, MAX_TEXT } from '../src/board/codec';
import { Inspector } from '../src/ui/Inspector';
import {
  Store,
  defaultState,
  defaultBoardState,
  defaultGlitch,
  DEFAULT_PARAMS,
  LOOP_BEAT_VALUES,
} from '../src/state';
import { VOICE_PRESETS } from '../src/ui/voicePresets';

let el: HTMLElement;
let store: Store;
let actions: any;
beforeEach(() => {
  // The shell class matters: the inspector finds its bottom sheet with
  // `closest('.app__inspector')`, and without it the sheet half goes untested.
  document.body.innerHTML = '<aside id="i" class="app__inspector"></aside>';
  el = document.getElementById('i')!;
  store = new Store(defaultState());
  actions = {
    editPad: vi.fn(),
    applyVoicePreset: vi.fn(),
    triggerTest: vi.fn(),
    clearPad: vi.fn(),
    duplicatePad: vi.fn(),
    toggleLoop: vi.fn(),
  };
});

// The inspector listens on `document` for the pointer that tells a tap-driven
// selection from an arrow-key one, so a leaked instance outlives its test.
const insps: Inspector[] = [];
function mount(): Inspector {
  const insp = new Inspector(el, store, actions);
  insps.push(insp);
  return insp;
}
afterEach(() => {
  while (insps.length) insps.pop()!.destroy();
  vi.useRealTimers();
});

/** Fire the event a control commits on. */
function fire(node: Element, type: 'input' | 'change'): void {
  node.dispatchEvent(new Event(type, { bubbles: true }));
}

function select(sel: string): HTMLSelectElement {
  return el.querySelector(sel) as HTMLSelectElement;
}

/** jsdom has no PointerEvent; the listener only reads the type. */
function tap(): void {
  document.body.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));
}

describe('Inspector', () => {
  it('shows empty state without a selection, binds to the selected pad', () => {
    mount();
    expect(el.textContent).toMatch(/select a pad/i);
    store.set((s) => {
      s.session.selectedPadId = 'p21';
    });
    expect(el.textContent).toContain('B-06'); // p21 → bank 1, slot 6
    expect(el.querySelector('.insp__text')).toBeTruthy();
  });

  it('caps the text fields where the codec would cut them on reload', () => {
    store.set((s) => {
      s.session.selectedPadId = 'p0';
    });
    mount();
    expect(el.querySelector<HTMLTextAreaElement>('.insp__text')!.maxLength).toBe(MAX_TEXT);
    expect(el.querySelector<HTMLInputElement>('.insp__label')!.maxLength).toBe(MAX_LABEL);
  });

  it('commits text on change, not on input', () => {
    store.set((s) => {
      s.session.selectedPadId = 'p0';
    });
    mount();
    const ta = el.querySelector('.insp__text') as HTMLTextAreaElement;
    ta.value = 'DOORS';
    ta.dispatchEvent(new Event('input', { bubbles: true }));
    expect(actions.editPad).not.toHaveBeenCalled();
    ta.dispatchEvent(new Event('change', { bubbles: true }));
    expect(actions.editPad).toHaveBeenCalledWith('p0', { text: 'DOORS' });
  });

  it('loop mode select switches the value control between select and number', () => {
    store.set((s) => {
      s.session.selectedPadId = 'p0';
    });
    mount();
    expect(el.querySelector('.insp__loopvalue select')).toBeTruthy();
    store.set((s) => {
      s.board.pads[0].loop.mode = 'seconds';
    });
    expect(el.querySelector('.insp__loopvalue input[type=number]')).toBeTruthy();
  });

  it('commits the label on change', () => {
    store.set((s) => {
      s.session.selectedPadId = 'p3';
    });
    mount();
    const input = el.querySelector('.insp__label') as HTMLInputElement;
    input.value = 'EXIT';
    fire(input, 'change');
    expect(actions.editPad).toHaveBeenCalledWith('p3', { label: 'EXIT' });
  });

  it('keeps the DOM and does not clobber a focused field on unrelated emits', () => {
    store.set((s) => {
      s.session.selectedPadId = 'p0';
    });
    mount();
    const ta = el.querySelector('.insp__text') as HTMLTextAreaElement;
    ta.focus();
    ta.value = 'HALF TYPED';
    store.set((s) => {
      s.board.tempo = 132;
    });
    expect(el.querySelector('.insp__text')).toBe(ta); // no rebuild
    expect(ta.value).toBe('HALF TYPED'); // not refreshed while focused
  });

  it('rebuilds when the selection changes and refreshes values in place otherwise', () => {
    store.set((s) => {
      s.session.selectedPadId = 'p0';
      s.board.pads[0].text = 'ONE';
    });
    mount();
    const ta = el.querySelector('.insp__text') as HTMLTextAreaElement;
    expect(ta.value).toBe('ONE');
    store.set((s) => {
      s.board.pads[0].text = 'TWO';
    });
    expect(el.querySelector('.insp__text')).toBe(ta);
    expect(ta.value).toBe('TWO');
    store.set((s) => {
      s.session.selectedPadId = 'p1';
    });
    expect(el.querySelector('.insp__text')).not.toBe(ta);
    expect(el.textContent).toContain('A-02');
  });

  it('sends preset picks to applyVoicePreset without touching the pad itself', () => {
    store.set((s) => {
      s.session.selectedPadId = 'p0';
    });
    mount();
    const preset = select('select.insp__preset');
    expect(preset.options.length).toBe(VOICE_PRESETS.length + 1); // + placeholder
    preset.value = 'the-swarm';
    fire(preset, 'change');
    expect(actions.applyVoicePreset).toHaveBeenCalledWith('p0', 'the-swarm');
    expect(actions.editPad).not.toHaveBeenCalled();
    // Held, not snapped back: a pick that resets itself reads as one that was
    // ignored. It is UI-local — the pad stores no "current preset".
    expect(preset.value).toBe('the-swarm');
  });

  it('drops the retained preset when the selection moves to another pad', () => {
    store.set((s) => {
      s.session.selectedPadId = 'p0';
    });
    mount();
    const preset = select('select.insp__preset');
    preset.value = 'the-swarm';
    fire(preset, 'change');
    expect(preset.value).toBe('the-swarm');

    store.set((s) => {
      s.session.selectedPadId = 'p1';
    });
    expect(select('select.insp__preset').value).toBe('');
  });

  it('shows the variant field only for the engines that have variants', () => {
    store.set((s) => {
      s.session.selectedPadId = 'p0';
    }); // defaults to mespeak
    mount();
    const variant = el.querySelector('.insp__variant') as HTMLInputElement;
    expect(variant.closest('label')!.hidden).toBe(false);
    store.set((s) => {
      s.board.pads[0].engineId = 'sam';
    });
    expect(variant.closest('label')!.hidden).toBe(true);
    store.set((s) => {
      s.board.pads[0].engineId = 'kokoro';
    });
    expect(variant.closest('label')!.hidden).toBe(false);
  });

  it('writes voice params through editPad, preserving the untouched ones', () => {
    store.set((s) => {
      s.session.selectedPadId = 'p0';
    });
    mount();
    const pitch = el.querySelector('.insp__pitch input') as HTMLInputElement;
    expect(pitch.min).toBe('0');
    expect(pitch.max).toBe('255');
    pitch.value = '200';
    fire(pitch, 'input');
    expect(actions.editPad).toHaveBeenCalledWith('p0', {
      params: { ...DEFAULT_PARAMS, pitch: 200 },
    });
  });

  it('writes glitch intensity over the pad glitch block, defaults included', () => {
    store.set((s) => {
      s.session.selectedPadId = 'p0';
    });
    mount();
    const glitch = el.querySelector('.insp__glitch input') as HTMLInputElement;
    expect(glitch.max).toBe('1');
    glitch.value = '0.5';
    fire(glitch, 'input');
    expect(actions.editPad).toHaveBeenCalledWith('p0', {
      glitch: { ...defaultGlitch(), intensity: 0.5 },
    });
  });

  it('never surfaces the inert glitch reseed flag', () => {
    store.set((s) => {
      s.session.selectedPadId = 'p0';
    });
    mount();
    expect(el.textContent).not.toMatch(/reseed/i);
    expect(el.querySelector('[class*=reseed]')).toBeNull();
  });

  it('offers every other pad as a duplicate target', () => {
    store.set((s) => {
      s.session.selectedPadId = 'p0';
    });
    mount();
    const dupe = select('select.insp__dupe');
    const targets = [...dupe.options].filter((o) => o.value !== '');
    expect(targets.length).toBe(63);
    expect(targets.some((o) => o.value === 'p0')).toBe(false);
    expect(targets.find((o) => o.value === 'p21')!.textContent).toBe('B-06');
    dupe.value = 'p21';
    fire(dupe, 'change');
    expect(actions.duplicatePad).toHaveBeenCalledWith('p0', 'p21');
    expect(dupe.value).toBe('');
  });

  it('drives the loop block through toggleLoop and editPad', () => {
    store.set((s) => {
      s.session.selectedPadId = 'p0';
    });
    mount();
    const toggle = el.querySelector('.insp__loop input[type=checkbox]') as HTMLInputElement;
    toggle.checked = true;
    fire(toggle, 'change');
    expect(actions.toggleLoop).toHaveBeenCalledWith('p0');

    const beats = select('.insp__loopvalue select');
    expect([...beats.options].map((o) => Number(o.value))).toEqual([...LOOP_BEAT_VALUES]);
    beats.value = '2';
    fire(beats, 'change');
    expect(actions.editPad).toHaveBeenCalledWith('p0', {
      loop: {
        enabled: false,
        mode: 'beats',
        value: 2,
        offsetBeats: 0,
        retrigger: 'cut',
        quantize: 'beat',
      },
    });

    const quantize = select('.insp__quantize select');
    quantize.value = 'bar';
    fire(quantize, 'change');
    expect(actions.editPad).toHaveBeenCalledWith('p0', {
      loop: {
        enabled: false,
        mode: 'beats',
        value: 4,
        offsetBeats: 0,
        retrigger: 'cut',
        quantize: 'bar',
      },
    });

    const retrigger = select('.insp__retrigger select');
    retrigger.value = 'skip';
    fire(retrigger, 'change');
    expect(actions.editPad).toHaveBeenCalledWith('p0', {
      loop: {
        enabled: false,
        mode: 'beats',
        value: 4,
        offsetBeats: 0,
        retrigger: 'skip',
        quantize: 'beat',
      },
    });
  });

  it('offers chorus lengths and names the long ones in bars', () => {
    store.set((s) => {
      s.session.selectedPadId = 'p0';
    });
    mount();
    const beats = select('.insp__loopvalue select');
    const labels = new Map([...beats.options].map((o) => [o.value, o.textContent]));
    // Anything past a bar is unreadable in beats: nobody counts to 128.
    expect(labels.get('1')).toBe('1 BEAT');
    expect(labels.get('8')).toBe('8 BEATS');
    expect(labels.get('16')).toBe('4 BARS');
    expect(labels.get('128')).toBe('32 BARS');

    beats.value = '128';
    fire(beats, 'change');
    expect(actions.editPad).toHaveBeenCalledWith('p0', {
      loop: {
        enabled: false,
        mode: 'beats',
        value: 128,
        offsetBeats: 0,
        retrigger: 'cut',
        quantize: 'beat',
      },
    });
  });

  it('commits a snapped loop offset and hides the control in seconds mode', () => {
    store.set((s) => {
      s.session.selectedPadId = 'p0';
      s.board.pads[0].loop.value = 128;
    });
    mount();
    const offset = el.querySelector('.insp__offset input') as HTMLInputElement;
    expect(offset.value).toBe('0');
    expect(offset.min).toBe('0');
    expect(offset.max).toBe('256');
    expect(offset.step).toBe('0.5');

    offset.value = '32';
    fire(offset, 'change');
    expect(actions.editPad).toHaveBeenCalledWith('p0', {
      loop: {
        enabled: false,
        mode: 'beats',
        value: 128,
        offsetBeats: 32,
        retrigger: 'cut',
        quantize: 'beat',
      },
    });

    // Off the half-beat grid snaps on commit, and the field shows what was
    // actually stored rather than what was typed.
    offset.value = '0.7';
    fire(offset, 'change');
    expect(offset.value).toBe('0.5');
    offset.value = 'soon';
    fire(offset, 'change');
    expect(offset.value).toBe('0');

    // A free-running loop has no grid to slide, so the control goes away.
    const row = el.querySelector('.insp__offset') as HTMLElement;
    expect(row.hidden).toBe(false);
    store.set((s) => {
      s.board.pads[0].loop.mode = 'seconds';
    });
    expect((el.querySelector('.insp__offset') as HTMLElement).hidden).toBe(true);
  });

  it('folds an offset past the loop length back onto the grid it will play on', () => {
    store.set((s) => {
      s.session.selectedPadId = 'p0';
    }); // the default 4-beat loop
    mount();
    const offset = el.querySelector('.insp__offset input') as HTMLInputElement;
    // The repeat grid is n·4 + offset, so 32 beats of offset on a 4-beat loop
    // is the same grid as none at all. Taking the residue on commit stops the
    // field, the chip and the aria label from claiming an offset that does
    // nothing.
    offset.value = '32';
    fire(offset, 'change');
    expect(offset.value).toBe('0');
    expect(actions.editPad).toHaveBeenLastCalledWith('p0', {
      loop: {
        enabled: false,
        mode: 'beats',
        value: 4,
        offsetBeats: 0,
        retrigger: 'cut',
        quantize: 'beat',
      },
    });

    offset.value = '6';
    fire(offset, 'change');
    expect(offset.value).toBe('2');
    expect(actions.editPad).toHaveBeenLastCalledWith('p0', {
      loop: {
        enabled: false,
        mode: 'beats',
        value: 4,
        offsetBeats: 2,
        retrigger: 'cut',
        quantize: 'beat',
      },
    });

    // Half-beat offsets survive the fold: 2.5 on a 2-beat loop is 0.5, not 0.
    store.set((s) => {
      s.board.pads[0].loop.value = 2;
    });
    offset.value = '2.5';
    fire(offset, 'change');
    expect(offset.value).toBe('0.5');
  });

  it('folds a wildly out-of-range offset onto the slot it names', () => {
    store.set((s) => {
      s.session.selectedPadId = 'p0';
      s.board.pads[0].loop.value = 32;
    });
    mount();
    const offset = el.querySelector('.insp__offset input') as HTMLInputElement;
    // 900 beats is past the 256 the board will store, but the number still
    // names a slot: 900 is 28 laps of a 32-beat loop plus 4. Clamping to the
    // storage ceiling first would answer 0 — a different slot, and one the
    // typed number never asked for.
    offset.value = '900';
    fire(offset, 'change');
    expect(offset.value).toBe('4');
    expect(actions.editPad).toHaveBeenLastCalledWith('p0', {
      loop: {
        enabled: false,
        mode: 'beats',
        value: 32,
        offsetBeats: 4,
        retrigger: 'cut',
        quantize: 'beat',
      },
    });
  });

  it('reflects a stored offset into the field', () => {
    store.set((s) => {
      s.session.selectedPadId = 'p0';
      s.board.pads[0].loop = { ...s.board.pads[0].loop, value: 128, offsetBeats: 16 };
    });
    mount();
    expect((el.querySelector('.insp__offset input') as HTMLInputElement).value).toBe('16');
    store.set((s) => {
      s.board.pads[0].loop.offsetBeats = 64;
    });
    expect((el.querySelector('.insp__offset input') as HTMLInputElement).value).toBe('64');
  });

  it('reads the field through the same fold as the pad face', () => {
    store.set((s) => {
      s.session.selectedPadId = 'p0';
      s.board.pads[0].loop = { ...s.board.pads[0].loop, value: 128, offsetBeats: 64 };
    });
    mount();
    const field = (): string => (el.querySelector('.insp__offset input') as HTMLInputElement).value;
    expect(field()).toBe('64');

    // The length moves out from under the stored offset — a LENGTH edit here,
    // or a share link that arrived already stranded. 64 beats on a 32-beat
    // loop is the plain grid, which is what the chip says and what the
    // scheduler plays; the field has to say it too rather than keep showing a
    // number nothing else agrees with.
    store.set((s) => {
      s.board.pads[0].loop.value = 32;
    });
    expect(field()).toBe('0');

    store.set((s) => {
      s.board.pads[0].loop = { ...s.board.pads[0].loop, value: 8, offsetBeats: 10 };
    });
    expect(field()).toBe('2');

    // Back at a length that can carry it, the offset the board still holds
    // comes back: the fold is what is SHOWN, not a rewrite of what is stored.
    store.set((s) => {
      s.board.pads[0].loop = { ...s.board.pads[0].loop, value: 128, offsetBeats: 64 };
    });
    expect(field()).toBe('64');
  });

  it('keeps the loop length legal when the mode changes', () => {
    store.set((s) => {
      s.session.selectedPadId = 'p0';
      s.board.pads[0].loop.value = 8;
    });
    mount();
    const mode = select('.insp__mode select');
    mode.value = 'seconds';
    fire(mode, 'change');
    expect(actions.editPad).toHaveBeenCalledWith('p0', {
      loop: {
        enabled: false,
        mode: 'seconds',
        value: 8,
        offsetBeats: 0,
        retrigger: 'cut',
        quantize: 'beat',
      },
    });

    store.set((s) => {
      s.board.pads[0].loop = { ...s.board.pads[0].loop, mode: 'seconds', value: 37.5 };
    });
    const secs = el.querySelector('.insp__loopvalue input[type=number]') as HTMLInputElement;
    expect(secs.value).toBe('37.5');
    expect(secs.min).toBe('0.25');
    expect(secs.max).toBe('60');
    secs.value = '2.5';
    fire(secs, 'change');
    expect(actions.editPad).toHaveBeenCalledWith('p0', {
      loop: {
        enabled: false,
        mode: 'seconds',
        value: 2.5,
        offsetBeats: 0,
        retrigger: 'cut',
        quantize: 'beat',
      },
    });

    // back to beats: 37.5s is not a legal beat length, so it snaps to the
    // nearest one — 32 beats, eight bars, now that the ladder reaches that far
    actions.editPad.mockClear();
    mode.value = 'beats';
    fire(mode, 'change');
    expect(actions.editPad).toHaveBeenCalledWith('p0', {
      loop: {
        enabled: false,
        mode: 'beats',
        value: 32,
        offsetBeats: 0,
        retrigger: 'cut',
        quantize: 'beat',
      },
    });
  });

  it('writes level to gain and fires the trigger test', () => {
    store.set((s) => {
      s.session.selectedPadId = 'p0';
    });
    mount();
    const level = el.querySelector('.insp__level input') as HTMLInputElement;
    expect(level.value).toBe('1'); // undefined gain reads as unity
    level.value = '0.4';
    fire(level, 'input');
    expect(actions.editPad).toHaveBeenCalledWith('p0', { gain: 0.4 });

    (el.querySelector('.insp__test') as HTMLButtonElement).click();
    expect(actions.triggerTest).toHaveBeenCalledWith('p0');
  });

  it('CLEAR takes two presses, and sits below the text rather than beside the title', () => {
    store.set((s) => {
      s.session.selectedPadId = 'p0';
    });
    mount();
    const clear = el.querySelector('.insp__clear') as HTMLButtonElement;

    // Out of the header block: nothing destructive within a slip of the title.
    expect(clear.closest('.insp__headblock')).toBeNull();
    expect(clear.closest('.insp__clearrow')).toBeTruthy();

    expect(clear.textContent).toBe('CLEAR');
    clear.click();
    expect(actions.clearPad).not.toHaveBeenCalled();
    expect(clear.textContent).toBe('SURE?');
    expect(clear.classList.contains('insp__clear--armed')).toBe(true);

    clear.click();
    expect(actions.clearPad).toHaveBeenCalledWith('p0');
    expect(clear.textContent).toBe('CLEAR');
    expect(clear.classList.contains('insp__clear--armed')).toBe(false);
  });

  it('CLEAR takes neither a held key nor a double-click as its second press', () => {
    store.set((s) => {
      s.session.selectedPadId = 'p0';
    });
    mount();
    const clear = el.querySelector('.insp__clear') as HTMLButtonElement;
    const click = (detail: number, at: number): void => {
      const e = new MouseEvent('click', { bubbles: true, cancelable: true, detail });
      Object.defineProperty(e, 'timeStamp', { value: at });
      clear.dispatchEvent(e);
    };
    click(1, 1000);
    click(2, 1120);
    expect(clear.textContent).toBe('SURE?');
    expect(actions.clearPad).not.toHaveBeenCalled();
    const held = new KeyboardEvent('keydown', { key: 'Enter', repeat: true, cancelable: true });
    expect(clear.dispatchEvent(held)).toBe(false);
    clear.dispatchEvent(new Event('blur'));
    expect(clear.textContent).toBe('CLEAR');
  });

  it('an armed CLEAR stands down after three seconds', () => {
    vi.useFakeTimers();
    store.set((s) => {
      s.session.selectedPadId = 'p0';
    });
    mount();
    const clear = el.querySelector('.insp__clear') as HTMLButtonElement;
    clear.click();
    expect(clear.textContent).toBe('SURE?');
    vi.advanceTimersByTime(2999);
    expect(clear.textContent).toBe('SURE?');
    vi.advanceTimersByTime(1);
    expect(clear.textContent).toBe('CLEAR');

    // Stood down means the next press arms again rather than clearing.
    clear.click();
    expect(actions.clearPad).not.toHaveBeenCalled();
  });

  it('rebuilds when the BOARD is replaced under an unchanged selection', () => {
    store.set((s) => {
      s.session.selectedPadId = 'p0';
      s.board.pads[0].text = 'OLD';
    });
    mount();
    const ta = el.querySelector('.insp__text') as HTMLTextAreaElement;
    ta.focus();
    ta.value = 'HALF TYPED';

    // A load / import / share link: same selection, entirely different pads.
    const next = defaultBoardState();
    next.pads[0].text = 'NEW';
    actions.editPad.mockClear();
    store.replace({ board: next, session: { ...store.state.session } });

    // The node identity has to change. Keeping the field alive is what left the
    // user holding a control over a board that no longer exists — the next blur
    // would have written HALF TYPED onto the incoming pad. Detaching it takes
    // focus with it, so that commit can never be reached.
    const after = el.querySelector('.insp__text') as HTMLTextAreaElement;
    expect(after).not.toBe(ta);
    expect(after.value).toBe('NEW');
    expect(ta.isConnected).toBe(false);
    // And the rebuild itself writes nothing back.
    expect(actions.editPad).not.toHaveBeenCalled();
  });

  it('refreshes in place when neither the selection nor the board object moved', () => {
    store.set((s) => {
      s.session.selectedPadId = 'p0';
    });
    mount();
    const ta = el.querySelector('.insp__text') as HTMLTextAreaElement;
    store.set((s) => {
      s.board.pads[0].text = 'MUTATED IN PLACE';
    });
    expect(el.querySelector('.insp__text')).toBe(ta);
    expect(ta.value).toBe('MUTATED IN PLACE');
  });

  it('flags a typed-but-uncommitted field, and clears the flag on commit', () => {
    store.set((s) => {
      s.session.selectedPadId = 'p0';
    });
    mount();
    const ta = el.querySelector('.insp__text') as HTMLTextAreaElement;
    const wrap = ta.closest('.ctl-field')!;
    expect(wrap.classList.contains('ctl-field--dirty')).toBe(false);

    ta.value = 'HALF TYPED';
    fire(ta, 'input');
    expect(wrap.classList.contains('ctl-field--dirty')).toBe(true);

    // Typing back to what the pad already says is not dirty either.
    ta.value = '';
    fire(ta, 'input');
    expect(wrap.classList.contains('ctl-field--dirty')).toBe(false);

    actions.editPad = vi.fn((_id: string, patch: any) => {
      store.set((s) => {
        s.board.pads[0].text = patch.text;
      });
    });
    ta.value = 'COMMITTED';
    fire(ta, 'input');
    expect(wrap.classList.contains('ctl-field--dirty')).toBe(true);
    fire(ta, 'change');
    expect(wrap.classList.contains('ctl-field--dirty')).toBe(false);
  });

  it('puts the caret in the text field when a TAP selects an empty pad', () => {
    mount();
    tap();
    store.set((s) => {
      s.session.selectedPadId = 'p0';
    });
    expect(document.activeElement).toBe(el.querySelector('.insp__text'));
  });

  it('leaves focus alone when the tapped pad already has words', () => {
    store.set((s) => {
      s.board.pads[0].text = 'ALREADY SAID';
    });
    mount();
    tap();
    store.set((s) => {
      s.session.selectedPadId = 'p0';
    });
    expect(document.activeElement).not.toBe(el.querySelector('.insp__text'));
  });

  it('leaves focus alone when no pointer was involved in the selection', () => {
    // Arrow-key navigation walks the selection with no pointer anywhere near
    // it; dragging focus into the text field on every step would strand a
    // keyboard player halfway across the grid.
    mount();
    store.set((s) => {
      s.session.selectedPadId = 'p0';
    });
    expect(document.activeElement).not.toBe(el.querySelector('.insp__text'));
    expect(document.activeElement).toBe(document.body);
  });

  /** The ✕/▴ button, re-read because the header is rebuilt with the pad. */
  function sheetToggle(): HTMLButtonElement {
    return el.querySelector('.insp__sheet-toggle') as HTMLButtonElement;
  }

  /** Words on a pad, so selecting it is neither of the two raising cases. */
  function fill(...slots: number[]): void {
    store.set((s) => {
      for (const i of slots) s.board.pads[i].text = 'DOORS';
    });
  }

  it('raises the sheet on the first pad tapped in a session, and keeps it dismissible', () => {
    mount();
    expect(el.classList.contains('is-selected')).toBe(false);

    tap();
    store.set((s) => {
      s.session.selectedPadId = 'p0';
    });
    expect(el.classList.contains('is-selected')).toBe(true);
    expect(el.classList.contains('is-open')).toBe(true);

    const toggle = sheetToggle();
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    expect(toggle.textContent).toBe('✕');
    toggle.click();
    // Dismissed, but still SELECTED: the collapsed strip is the way back in for
    // a pad that is already selected, which re-tapping would never reopen.
    expect(el.classList.contains('is-open')).toBe(false);
    expect(el.classList.contains('is-selected')).toBe(true);
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(toggle.textContent).toBe('▴');

    toggle.click();
    expect(el.classList.contains('is-open')).toBe(true);

    store.set((s) => {
      s.session.selectedPadId = undefined;
    });
    expect(el.classList.contains('is-selected')).toBe(false);
    expect(el.classList.contains('is-open')).toBe(false);
  });

  it('leaves the sheet down for later pads once the user has collapsed it', () => {
    fill(1, 2);
    mount();
    tap();
    store.set((s) => {
      s.session.selectedPadId = 'p1';
    });
    sheetToggle().click();
    expect(el.classList.contains('is-open')).toBe(false);

    // Browsing pads under the edit latch must not re-raise the 56dvh sheet on
    // every tap: the strip follows the selection and the sheet stays down.
    tap();
    store.set((s) => {
      s.session.selectedPadId = 'p2';
    });
    expect(el.classList.contains('is-selected')).toBe(true);
    expect(el.classList.contains('is-open')).toBe(false);
    expect(el.textContent).toContain('A-03');
    // The button is a NEW element after that rebuild, so it has to come up
    // saying what the sheet is actually doing.
    expect(sheetToggle().getAttribute('aria-expanded')).toBe('false');
    expect(sheetToggle().textContent).toBe('▴');
  });

  it('keeps the sheet up for later pads once the user has raised it again', () => {
    fill(1, 2);
    mount();
    tap();
    store.set((s) => {
      s.session.selectedPadId = 'p1';
    });
    sheetToggle().click(); // down...
    sheetToggle().click(); // ...and back up: the user's last word
    expect(el.classList.contains('is-open')).toBe(true);

    tap();
    store.set((s) => {
      s.session.selectedPadId = 'p2';
    });
    expect(el.classList.contains('is-open')).toBe(true);
    expect(sheetToggle().getAttribute('aria-expanded')).toBe('true');
    expect(sheetToggle().textContent).toBe('✕');
  });

  it('raises a collapsed sheet for an empty pad tapped for its caret', () => {
    fill(1);
    mount();
    tap();
    store.set((s) => {
      s.session.selectedPadId = 'p1';
    });
    sheetToggle().click();
    expect(el.classList.contains('is-open')).toBe(false);

    // Tapping an empty pad puts the caret where the words go, and a caret under
    // a collapsed sheet is a caret nobody can see: typing beats the latch.
    tap();
    store.set((s) => {
      s.session.selectedPadId = 'p3';
    });
    expect(el.classList.contains('is-open')).toBe(true);
    expect(document.activeElement).toBe(el.querySelector('.insp__text'));
  });

  it('leaves the sheet exactly as the user left it when only the board changes', () => {
    mount();
    tap();
    store.set((s) => {
      s.session.selectedPadId = 'p0';
    });
    expect(el.classList.contains('is-open')).toBe(true);

    // A load, an import or a share link swaps every pad out from under an
    // unchanged selection. That is not the user speaking, in either direction.
    store.replace({ board: defaultBoardState(), session: { ...store.state.session } });
    expect(el.classList.contains('is-open')).toBe(true);

    sheetToggle().click();
    expect(el.classList.contains('is-open')).toBe(false);
    store.replace({ board: defaultBoardState(), session: { ...store.state.session } });
    expect(el.classList.contains('is-open')).toBe(false);
    expect(el.classList.contains('is-selected')).toBe(true);
  });

  it('does not raise the sheet for a selection no pointer drove', () => {
    // Arrow keys walk the selection across the grid. Throwing a 56dvh sheet over
    // the pads being walked is the same mistake as dragging the caret out of the
    // grid, so it is gated on the same recent pointer.
    fill(1, 2);
    mount();
    store.set((s) => {
      s.session.selectedPadId = 'p0';
    });
    expect(el.classList.contains('is-selected')).toBe(true);
    expect(el.classList.contains('is-open')).toBe(false);
    store.set((s) => {
      s.session.selectedPadId = 'p1';
    });
    expect(el.classList.contains('is-open')).toBe(false);
    expect(sheetToggle().getAttribute('aria-expanded')).toBe('false');
    expect(sheetToggle().textContent).toBe('▴');

    // ...and walking past pads does not spend the one raise a tap still gets:
    // the discovery moment belongs to whoever taps, whenever they tap.
    tap();
    store.set((s) => {
      s.session.selectedPadId = 'p2';
    });
    expect(el.classList.contains('is-open')).toBe(true);
  });

  it('does not re-raise a sheet collapsed by a user who never saw it auto-raise', () => {
    // ▴ and then ✕ with no discovery raise in between. The user has still
    // spoken, and the raise they were owed is not owed to them any more.
    fill(1, 2);
    mount();
    store.set((s) => {
      s.session.selectedPadId = 'p1';
    });
    sheetToggle().click();
    sheetToggle().click();
    expect(el.classList.contains('is-open')).toBe(false);

    tap();
    store.set((s) => {
      s.session.selectedPadId = 'p2';
    });
    expect(el.classList.contains('is-open')).toBe(false);
  });

  it('keeps a keyboard-raised sheet up across further keyboard selections', () => {
    fill(1, 2);
    mount();
    store.set((s) => {
      s.session.selectedPadId = 'p1';
    });
    sheetToggle().click(); // the strip's ▴, with no pointer in it
    expect(el.classList.contains('is-open')).toBe(true);

    store.set((s) => {
      s.session.selectedPadId = 'p2';
    });
    expect(el.classList.contains('is-open')).toBe(true);
    expect(sheetToggle().getAttribute('aria-expanded')).toBe('true');
  });

  it('turns word rhythm on with a complete block, and off without one', () => {
    store.set((s) => {
      s.session.selectedPadId = 'p0';
    });
    mount();
    const toggle = el.querySelector('.insp__rhythm input') as HTMLInputElement;
    expect(toggle.checked).toBe(false);

    // A pad that has never carried the block gets a complete one on the first
    // press, built over the resolved default rather than out of nothing.
    toggle.checked = true;
    fire(toggle, 'change');
    expect(actions.editPad).toHaveBeenCalledWith('p0', {
      rhythm: { mode: 'word', intervalBeats: 1, pattern: 'straight' },
    });

    // Off again at the default interval means exactly what no block means, so
    // no block is what gets stored — the pad stays out of the share link.
    store.set((s) => {
      s.board.pads[0].rhythm = { mode: 'word', intervalBeats: 1, pattern: 'straight' };
    });
    toggle.checked = false;
    fire(toggle, 'change');
    expect(actions.editPad).toHaveBeenLastCalledWith('p0', { rhythm: undefined });

    // ...but a spacing the user chose survives being switched off, so turning
    // the mode back on returns the pad they set up.
    store.set((s) => {
      s.board.pads[0].rhythm = { mode: 'word', intervalBeats: 2, pattern: 'straight' };
    });
    toggle.checked = false;
    fire(toggle, 'change');
    expect(actions.editPad).toHaveBeenLastCalledWith('p0', {
      rhythm: { mode: 'off', intervalBeats: 2, pattern: 'straight' },
    });
  });

  it('offers the interval ladder and hides it while the mode is off', () => {
    store.set((s) => {
      s.session.selectedPadId = 'p0';
    });
    mount();
    const interval = select('.insp__interval select');
    expect([...interval.options].map((o) => o.value)).toEqual(['0.5', '1', '2', '4']);
    expect([...interval.options].map((o) => o.textContent)).toEqual([
      '½ BEAT',
      '1 BEAT',
      '2 BEATS',
      '1 BAR',
    ]);

    // Nothing to space out while the mode is off, so the row goes away whole —
    // the same treatment OFFSET gets on a free-running loop.
    const row = el.querySelector('.insp__interval') as HTMLElement;
    expect(row.hidden).toBe(true);
    store.set((s) => {
      s.board.pads[0].rhythm = { mode: 'word', intervalBeats: 1, pattern: 'straight' };
    });
    expect(row.hidden).toBe(false);
    expect(interval.value).toBe('1');

    interval.value = '4';
    fire(interval, 'change');
    expect(actions.editPad).toHaveBeenCalledWith('p0', {
      rhythm: { mode: 'word', intervalBeats: 4, pattern: 'straight' },
    });

    // The control shows what the pad will actually be PLAYED on: a junk
    // interval that got past the codec is snapped on the way to the field.
    store.set((s) => {
      s.board.pads[0].rhythm = { mode: 'word', intervalBeats: Number.NaN, pattern: 'straight' };
    });
    expect(interval.value).toBe('1');
  });

  it('offers the groove ladder beside the interval, and hides it with the mode', () => {
    store.set((s) => {
      s.session.selectedPadId = 'p0';
    });
    mount();
    const pattern = select('.insp__pattern select');
    expect([...pattern.options].map((o) => o.value)).toEqual([
      'straight',
      'offbeat',
      'tresillo',
      'cinquillo',
      'gallop',
      'swung',
      'clave',
    ]);
    expect(pattern.value).toBe('straight');

    // Both rows go away with the mode, not just the interval.
    expect((el.querySelector('.insp__pattern') as HTMLElement).hidden).toBe(true);
    expect((el.querySelector('.insp__interval') as HTMLElement).hidden).toBe(true);
    store.set((s) => {
      s.board.pads[0].rhythm = { mode: 'word', intervalBeats: 1, pattern: 'straight' };
    });
    expect((el.querySelector('.insp__pattern') as HTMLElement).hidden).toBe(false);
    expect((el.querySelector('.insp__interval') as HTMLElement).hidden).toBe(false);

    pattern.value = 'tresillo';
    fire(pattern, 'change');
    expect(actions.editPad).toHaveBeenCalledWith('p0', {
      rhythm: { mode: 'word', intervalBeats: 1, pattern: 'tresillo' },
    });

    // A groove this build does not have shows as the plain pulse rather than
    // leaving the select on a value it cannot represent.
    store.set((s) => {
      s.board.pads[0].rhythm = { mode: 'word', intervalBeats: 1, pattern: 'bossa' as never };
    });
    expect(pattern.value).toBe('straight');
  });

  it('keeps the groove when the mode is switched off and on', () => {
    store.set((s) => {
      s.session.selectedPadId = 'p0';
      s.board.pads[0].rhythm = { mode: 'word', intervalBeats: 1, pattern: 'clave' };
    });
    mount();
    const toggle = el.querySelector('.insp__rhythm input') as HTMLInputElement;
    toggle.checked = false;
    fire(toggle, 'change');
    // Not dropped: the block only vanishes when EVERY field is back at its
    // default, and a chosen groove is not.
    expect(actions.editPad).toHaveBeenLastCalledWith('p0', {
      rhythm: { mode: 'off', intervalBeats: 1, pattern: 'clave' },
    });
  });

  it('returns to the empty state when the selection is cleared', () => {
    store.set((s) => {
      s.session.selectedPadId = 'p0';
    });
    const insp = mount();
    store.set((s) => {
      s.session.selectedPadId = undefined;
    });
    expect(el.querySelector('.insp__text')).toBeNull();
    expect(el.textContent).toMatch(/select a pad/i);
    insp.destroy();
    store.set((s) => {
      s.session.selectedPadId = 'p0';
    });
    expect(el.querySelector('.insp__text')).toBeNull(); // unsubscribed
  });
});

describe('Inspector focus', () => {
  /** A phone-width query the test can flip, since jsdom has no matchMedia. */
  let narrow: { matches: boolean; listeners: Set<() => void> };
  const setNarrow = (on: boolean): void => {
    narrow.matches = on;
    narrow.listeners.forEach((fn) => fn());
  };
  beforeEach(() => {
    narrow = { matches: false, listeners: new Set() };
    (window as any).matchMedia = () => ({
      get matches() {
        return narrow.matches;
      },
      addEventListener: (_: string, fn: () => void) => narrow.listeners.add(fn),
      removeEventListener: (_: string, fn: () => void) => narrow.listeners.delete(fn),
    });
  });
  afterEach(() => {
    delete (window as any).matchMedia;
  });

  const choose = (id: string): void =>
    store.set((s) => {
      s.session.selectedPadId = id;
    });
  const find = (selector: string): HTMLElement => el.querySelector<HTMLElement>(selector)!;

  it('opens the folded sheet when the window narrows around a field being typed in', () => {
    // Folded, the phone layout hides the field, which drops the focus to the
    // page, and the rest of the word plays pads.
    mount();
    choose('p2');
    expect(el.classList.contains('is-open')).toBe(false);
    find('.insp__text').focus();
    setNarrow(true);
    expect(el.classList.contains('is-open')).toBe(true);
    expect(document.activeElement).toBe(find('.insp__text'));
  });

  it('leaves the sheet folded when the window narrows with the focus elsewhere', () => {
    mount();
    choose('p2');
    setNarrow(true);
    expect(el.classList.contains('is-open')).toBe(false);
  });

  it('stops listening to the width once destroyed', () => {
    const insp = mount();
    expect(narrow.listeners.size).toBe(1);
    insp.destroy();
    expect(narrow.listeners.size).toBe(0);
  });

  it('puts the focus on the pad name when a key moves the selection', () => {
    // Never on the same button of the next pad: it would answer Space, which
    // the player means for the sequencer, and Space twice on CLEAR erases.
    mount();
    choose('p2');
    for (const button of ['.insp__clear', '.insp__sheet-toggle', 'input[type="range"]']) {
      find(button).focus();
      choose(store.state.session.selectedPadId === 'p2' ? 'p3' : 'p2');
      expect(document.activeElement).toBe(find('.insp__id'));
    }
  });

  it('shows a loop switched by a key while the LOOP button has the focus', () => {
    mount();
    choose('p2');
    const loop = [...el.querySelectorAll<HTMLElement>('button, input')].find((c) =>
      /^LOOP$/.test((c.getAttribute('aria-label') ?? c.textContent ?? '').trim()),
    )!;
    const shown = (): unknown =>
      loop instanceof HTMLInputElement
        ? loop.checked
        : loop.getAttribute('aria-pressed') === 'true';
    loop.focus();
    expect(shown()).toBe(false);
    store.set((s) => {
      s.board.pads[2].loop.enabled = true;
    });
    expect(shown()).toBe(true);
    expect(document.activeElement).toBe(loop);
  });

  it('does not take the focus when it was not in the editor', () => {
    mount();
    choose('p2');
    choose('p3');
    expect(document.activeElement).toBe(document.body);
  });
});
