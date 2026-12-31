// @vitest-environment node
/**
 * The coexist layout, checked against the stylesheets.
 *
 * The sequencer drawer and the effects rack can be open at the same time, and
 * what stops the two of them from burying the pad grid is arithmetic: a header
 * of a known height, a drawer whose lane list is capped, and a rack with a cap
 * of its own that tightens when the drawer is up. jsdom does no layout and
 * vitest does not even load the CSS, so nothing here can measure a pad — these
 * read the declarations instead and redo the sums with the values actually
 * written down, at every viewport height the desktop layout claims.
 *
 * Everything the sums depend on is PARSED, not retyped, where a stylesheet
 * declares it: the two rack caps, the lane cap, both pad floors, the pad gap
 * and the grid padding. Retyping any of them would let the CSS move out from
 * under a test that still passed. The four that remain retyped (header, banner,
 * drawer chrome, shut drawer) are measurements of computed layout no single
 * declaration states, and are named as such below.
 *
 * Everything else about the two panels — that they open independently, and what
 * Escape does with both up — is behaviour, and lives in transportBar.test.ts,
 * seqDrawer.test.ts and keyboard.test.ts.
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it, expect } from 'vitest';

// Read, not imported: vitest stubs CSS modules (`css: false`), so both the
// module and its `?raw` form come back empty. The run's cwd is the repo root.
const read = (rel: string): string =>
  // Comments carry selectors and sums of their own; strip them before matching.
  readFileSync(join(process.cwd(), rel), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');

const shell = read('src/styles/shell.css');
const seq = read('src/styles/seq.css');
const grid = read('src/styles/grid.css');
const tokens = read('src/styles/base.css');
const html = readFileSync(join(process.cwd(), 'index.html'), 'utf8');

/** The end of the `{...}` block that opens at `open`, brace-matched. */
function blockEnd(src: string, open: number): number {
  let depth = 0;
  for (let i = open; i < src.length; i++) {
    if (src[i] === '{') depth++;
    else if (src[i] === '}' && --depth === 0) return i;
  }
  return src.length;
}

/** The body of an at-rule whose header starts with `header`, or ''. */
function query(src: string, header: string): string {
  const at = src.indexOf(header);
  if (at < 0) return '';
  const open = src.indexOf('{', at);
  return src.slice(open + 1, blockEnd(src, open));
}

/**
 * Everything OUTSIDE any at-rule: the shape a viewport gets before a media
 * query has anything to say about it. Brace-matched rather than matched with a
 * regex — the phone block nests a `prefers-reduced-motion` query inside itself,
 * and a pattern that only counts one level of nesting leaves the whole phone
 * block sitting in here pretending to be the base.
 */
function baseOf(src: string): string {
  let out = '';
  for (let i = 0; i < src.length;) {
    const at = src.indexOf('@', i);
    if (at < 0) {
      out += src.slice(i);
      break;
    }
    out += src.slice(i, at);
    const open = src.indexOf('{', at);
    if (open < 0) break;
    i = blockEnd(src, open) + 1;
  }
  return out;
}

/**
 * Every declaration written for exactly this selector inside `scope`, joined in
 * source order — the same order the cascade would resolve them in.
 */
function decls(scope: string, selector: string): string {
  const esc = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`(?:^|[{};\\n])\\s*${esc}\\s*\\{([^{}]*)\\}`, 'g');
  return [...scope.matchAll(re)].map((m) => m[1]).join(';');
}

/** The value of `prop` in a declaration block, last one winning. */
function value(block: string, prop: string): string {
  const re = new RegExp(`(?:^|[;{\\s])${prop}:\\s*([^;}]+)`, 'g');
  const all = [...block.matchAll(re)];
  expect(all.length, `no ${prop} in: ${block.trim() || '(nothing)'}`).toBeGreaterThan(0);
  return all[all.length - 1][1].trim();
}

/** Split on top-level commas, ignoring the ones inside nested functions. */
function args(inner: string): string[] {
  const out: string[] = [];
  let depth = 0,
    start = 0;
  for (let i = 0; i < inner.length; i++) {
    if (inner[i] === '(') depth++;
    else if (inner[i] === ')') depth--;
    else if (inner[i] === ',' && depth === 0) {
      out.push(inner.slice(start, i));
      start = i + 1;
    }
  }
  out.push(inner.slice(start));
  return out.map((s) => s.trim());
}

/**
 * Resolve a CSS length to px for a viewport `vh` tall. Handles the shapes the
 * budget is written in — min/max/clamp/calc over px and dvh — and throws on
 * anything else rather than quietly returning a number that means nothing.
 */
function px(expr: string, vh: number): number {
  const e = expr.trim();
  let m = /^clamp\((.*)\)$/s.exec(e);
  if (m) {
    const [lo, mid, hi] = args(m[1]).map((a) => px(a, vh));
    // clamp(MIN, VAL, MAX) is max(MIN, min(VAL, MAX)) — the floor wins a tie.
    return Math.max(lo, Math.min(mid, hi));
  }
  m = /^min\((.*)\)$/s.exec(e);
  if (m) return Math.min(...args(m[1]).map((a) => px(a, vh)));
  m = /^max\((.*)\)$/s.exec(e);
  if (m) return Math.max(...args(m[1]).map((a) => px(a, vh)));
  m = /^calc\((.*)\)$/s.exec(e);
  if (m) {
    const parts = m[1].split(/\s+([+-])\s+/);
    let total = px(parts[0], vh);
    for (let i = 1; i < parts.length; i += 2) {
      total += (parts[i] === '-' ? -1 : 1) * px(parts[i + 1], vh);
    }
    return total;
  }
  m = /^var\((--[\w-]+)(?:,(.*))?\)$/s.exec(e);
  if (m) {
    // The design tokens, read from base.css's :root rather than retyped.
    const token = new RegExp(`${m[1]}:\\s*([^;}]+)`).exec(decls(tokens, ':root'));
    if (token) return px(token[1], vh);
    expect(m[2], `no :root value and no fallback for ${m[1]}`).toBeTruthy();
    return px(m[2]!, vh);
  }
  m = /^(-?[\d.]+)dvh$/.exec(e);
  if (m) return (Number(m[1]) / 100) * vh;
  m = /^(-?[\d.]+)px$/.exec(e);
  if (m) return Number(m[1]);
  throw new Error(`shellLayout: cannot resolve the length "${expr}"`);
}

const desktop = query(shell, '@media (min-width: 761px) and (min-height: 461px)');
const phone = query(shell, '@media (max-width: 760px)');
const base = baseOf(shell);

/**
 * The parts of the shell that do not scale, measured off the other stylesheets
 * and named here because the sums below are unreadable as bare numbers.
 */
const HEADER = 57; // .tb: 0.45rem either side of the 41px master fader, + 1px rule
const BANNER = 33; // .tb--audio-suspended::after, its own wrapped row (transport.css)
const DRAWER_CHROME = 95; // the drawer minus its lane list: handle, borders, padding, controls
const DRAWER_SHUT = 30; // 28px handle + two hairlines
const gridBase = baseOf(grid);
// .app__grid pads top and bottom equally, so the vertical spend is twice the
// declared value.
const GRID_PADDING = 2 * px(value(decls(base, '.app__grid'), 'padding'), 0);
const PAD_GAP = px(value(decls(gridBase, '.pad-grid'), 'gap'), 0);

/** The lane list's cap: the shell sets it, seq.css reads it through the var. */
const laneCap = (vh: number): number => px(value(decls(desktop, '.app'), '--seq-lanes-max'), vh);
/** The rack's cap, with the drawer up and with it shut. */
const rackWithDrawer = (vh: number): number =>
  px(value(decls(desktop, '.app:has(.seq--open) .app__fx'), 'max-height'), vh);
const rackAlone = (vh: number): number => px(value(decls(desktop, '.app__fx'), 'max-height'), vh);
/** The pad floor the shell drops to while the drawer is open, and the usual one. */
const padFloorOpen = (): number =>
  px(value(decls(shell, '.app:has(.seq--open) .pad'), 'min-height'), 0);
const PAD_FLOOR_SHUT = px(value(decls(gridBase, '.pad'), 'min-height'), 0); // grid.css's floor, untouched by the drawer

/** Whole pad rows visible in `usable` px of grid, at row height `row`. */
function rows(usable: number, row: number): number {
  return usable < row ? 0 : Math.floor((usable + PAD_GAP) / (row + PAD_GAP));
}

/** Rows visible with BOTH panels open at viewport height `vh`. */
function rowsBothOpen(vh: number, banner: boolean): number {
  const chrome = HEADER + (banner ? BANNER : 0) + GRID_PADDING;
  return rows(vh - chrome - rackWithDrawer(vh) - DRAWER_CHROME - laneCap(vh), padFloorOpen());
}

/** Rows visible with the rack open over a collapsed drawer. */
function rowsRackOnly(vh: number, banner: boolean): number {
  const chrome = HEADER + (banner ? BANNER : 0) + GRID_PADDING;
  return rows(vh - chrome - rackAlone(vh) - DRAWER_SHUT, PAD_FLOOR_SHUT);
}

describe('shell layout — the rack and the drawer share the bottom', () => {
  it('gives the rack a shell row of its own, above the drawer', () => {
    expect(desktop, 'the desktop layout query is gone').not.toBe('');
    const rack = Number(value(decls(desktop, '.app__fx'), 'grid-row'));
    const drawer = Number(value(decls(desktop, '.app__seq'), 'grid-row'));
    const main = Number(value(decls(desktop, '.app__main'), 'grid-row'));
    // The drawer is the floor of the instrument; the rack stacks on top of it,
    // and the grid keeps a row above them both or there is nothing to play.
    expect(main).toBeLessThan(rack);
    expect(rack).toBeLessThan(drawer);
  });

  it('lists the panels in the DOM in the order it draws them', () => {
    // Tab order and the reading order a screen reader announces both follow the
    // DOM, so the rack has to come before the drawer there as well as visually
    // (WCAG 2.4.3 focus order, 1.3.2 meaningful sequence).
    const order = ['app__main', 'app__fx', 'app__seq'].map((cls) => html.indexOf(`class="${cls}"`));
    expect(
      order.every((i) => i >= 0),
      'a shell landmark lost its class',
    ).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
  });

  it('takes the rack out of the fixed sheet on a desktop and leaves it there elsewhere', () => {
    // In flow it pushes the grid up. Fixed, it would lie over the grid and the
    // whole drawer, so the two panels could not be open together.
    expect(value(decls(desktop, '.app__fx'), 'position')).toBe('relative');
    // A phone has no room for a third row, so the sheet is still the shape
    // there — and the shape any browser without the query support falls back to.
    expect(value(decls(base, '.app__fx'), 'position')).toBe('fixed');
  });

  it('keeps pad rows across the whole height band the desktop layout claims', () => {
    // The band opens at 461px tall. The layout has to hold across all of it, not
    // just at 900: a fixed ~327px drawer with only the rack scaling would leave
    // one row at 720px tall, a 14px slit at 640 and nothing at all at 461.
    //
    // Read with the AUDIO SUSPENDED banner up — the tallest the header ever
    // gets, and the state a player is most likely to be poking at the UI in.
    const least: Array<[number, number]> = [
      [1080, 4], // everything, with room to spare
      [900, 3], // the reference viewport
      [800, 3],
      [768, 2], // a maximized 1366×768 laptop
      [720, 2],
      [640, 2], // the same laptop with browser chrome taking its cut
      [600, 2],
      [520, 1], // squashed, but still an instrument
      [461, 1], // the floor of the band — never zero
    ];
    for (const [vh, n] of least) {
      expect(rowsBothOpen(vh, true), `${vh}px tall, banner up`).toBeGreaterThanOrEqual(n);
      // Without the banner there is a whole row more to give away, never less.
      expect(rowsBothOpen(vh, false), `${vh}px tall`).toBeGreaterThanOrEqual(n);
    }
  });

  it('never buries the grid with the rack open over a collapsed drawer', () => {
    for (const vh of [1080, 900, 768, 720, 640, 520, 461]) {
      expect(rowsRackOnly(vh, true), `${vh}px tall, banner up`).toBeGreaterThanOrEqual(1);
    }
    // At the reference viewport the whole bank is still there.
    expect(rowsRackOnly(900, false)).toBeGreaterThanOrEqual(4);
  });

  it('tightens the rack when the drawer is open rather than the other way round', () => {
    for (const vh of [1080, 900, 640]) {
      expect(rackWithDrawer(vh), `${vh}px tall`).toBeLessThan(rackAlone(vh));
    }
  });

  it('caps the lane list from the shell budget, and seq.css reads that cap', () => {
    // The lane list is the drawer's whole variable part, so its cap belongs to
    // the shell's budget. seq.css keeps the fallback for every viewport the
    // desktop query does not cover.
    expect(decls(baseOf(seq), '.seq__lanes')).toMatch(/max-height:\s*var\(--seq-lanes-max/);
    expect(laneCap(900)).toBeGreaterThan(laneCap(640));
  });

  it('lets the phone inspector sheet come up over an open drawer', () => {
    // It must not stand down while the drawer is open. The drawer opens with the
    // app, so such a rule would leave a phone where tapping a pad does nothing.
    expect(shell).not.toMatch(/\.seq--open[^{]*\.app__inspector\s*\{[^}]*display:\s*none/);
  });

  it('reserves grid room for the collapsed strip only while the drawer is shut', () => {
    // The strip sits one handle-height up from the bottom of the screen, so it
    // lands on the GRID only when the drawer is collapsed to that handle. With
    // the drawer open the drawer itself is between the two, and the reservation
    // would be padding under an overlap that is not there.
    const shut = decls(
      phone,
      '.app:has(.app__inspector.is-selected):not(:has(.seq--open)) .app__grid',
    );
    expect(px(value(shut, 'padding-bottom'), 0)).toBeGreaterThanOrEqual(
      px('var(--insp-strip-h)', 0),
    );
    // And no unscoped version survives beside it, quietly padding both states.
    expect(decls(phone, '.app:has(.app__inspector.is-selected) .app__grid')).toBe('');
  });

  it('keeps every lane reachable while the collapsed strip is up', () => {
    // With the drawer OPEN the strip lands on the lane list instead — the lane
    // list is the bottom of the drawer — and parks over roughly two lanes of
    // it. Extending the list's own scroll range past the strip is what lets
    // those lanes be scrolled back into the clear.
    const lanes = decls(phone, '.app:has(.app__inspector.is-selected) .seq__lanes');
    const stripTop = px('var(--seq-handle-h)', 0) + px('var(--insp-strip-h)', 0);
    const BODY_PAD = 9.6; // .seq__body's own 0.6rem, already lifting the list
    expect(px(value(lanes, 'padding-bottom'), 0)).toBeGreaterThanOrEqual(stripTop - BODY_PAD);
  });

  it('keeps the folded pad editor out of reach of Tab and a screen reader', () => {
    // Clipping hides the editor from the eye alone: its fields could still be
    // tabbed or swiped to, with nothing on screen to show for it.
    const folded = decls(
      phone.replace(/\s+/g, ' '),
      '.app__inspector.is-selected:not(.is-open) :is(.insp > :not(.insp__headblock), .insp__headblock > :not(.insp__head))',
    );
    expect(value(folded, 'visibility')).toBe('hidden');
  });
});
