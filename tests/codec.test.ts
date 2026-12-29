// @vitest-environment node
import { describe, it, expect } from 'vitest';
import {
  DEFAULT_PARAMS,
  LOOP_BEAT_VALUES,
  PAD_COUNT,
  RHYTHM_PATTERNS,
  speaksInWords,
} from '../src/state';
import {
  defaultBoard,
  normalizeBoard,
  serializeBoard,
  deserializeBoard,
  toHash,
  fromHash,
} from '../src/board/codec';

describe('codec', () => {
  it('serialize omits default fields (sparse) but keeps the version', () => {
    const b = defaultBoard();
    const json = serializeBoard(b);
    expect(json).toBe('{"version":1}'); // self-describing, everything else collapses
    expect(json.length).toBeLessThan(400); // 64 default pads collapse
    b.pads[3].text = 'DOORS CLOSING';
    expect(serializeBoard(b)).toContain('DOORS CLOSING');
    expect(serializeBoard(b)).not.toContain('"p5"'); // untouched pads absent
  });
  it('round-trips a tweaked board', () => {
    const b = defaultBoard();
    b.tempo = 93;
    b.pads[7].text = 'hello';
    b.pads[7].engineId = 'sam';
    b.pads[7].loop = {
      enabled: true,
      mode: 'seconds',
      value: 2.5,
      offsetBeats: 0,
      retrigger: 'overlap',
      quantize: 'off',
    };
    b.pattern.rows['p7'] = Array(16).fill(false);
    b.pattern.rows['p7'][0] = true;
    const back = deserializeBoard(serializeBoard(b));
    expect(back).toEqual(b);
  });
  it('never throws on garbage and clamps hostile numbers', () => {
    expect(() => deserializeBoard('{{{{')).not.toThrow();
    const evil = JSON.stringify({
      tempo: 99999,
      pads: [{ id: 'p0', text: 'x', loop: { value: -5 } }],
      pattern: { stepCount: 400, stepBeats: 3 },
    });
    const b = deserializeBoard(evil);
    expect(b.tempo).toBeLessThanOrEqual(300);
    expect(b.pattern.stepCount).toBeLessThanOrEqual(256);
    expect([0.25, 0.5, 1, 2, 4]).toContain(b.pattern.stepBeats);
    expect(b.pads.length).toBe(64); // always padded back to full board
  });
  it('hash round-trips through deflate', async () => {
    const b = defaultBoard();
    b.pads[0].text = 'attention all personnel';
    const h = await toHash(b);
    expect(h.startsWith('#rb1:')).toBe(true);
    expect(await fromHash(h)).toEqual(normalizeBoard(b));
  });
  it('fromHash returns null on junk', async () => {
    expect(await fromHash('#rb1:%%%%')).toBeNull();
    expect(await fromHash('#vk1:abc')).toBeNull();
  });
});

describe('normalizeBoard', () => {
  it('rebuilds a full board from nothing', () => {
    for (const junk of [undefined, null, 42, 'nope', [], { pads: 'no' }]) {
      const b = normalizeBoard(junk);
      expect(b.pads.length).toBe(64);
      expect(b.pads[63].id).toBe('p63');
      expect(b.version).toBe(1);
      expect(Object.keys(b.effects).sort()).toEqual([
        'bitcrush',
        'delay',
        'drive',
        'filter',
        'formant',
        'reverb',
        'ringmod',
      ]);
    }
  });
  it('is idempotent', () => {
    const once = normalizeBoard({ tempo: 77, pads: { p2: { text: 'hi', gain: 0.5 } } });
    expect(normalizeBoard(once)).toEqual(once);
  });
  it('accepts pads as an id-keyed map or an array', () => {
    const fromMap = normalizeBoard({ pads: { p9: { text: 'nine' } } });
    const fromArr = normalizeBoard({ pads: [{ id: 'p9', text: 'nine' }] });
    expect(fromMap.pads[9].text).toBe('nine');
    expect(fromMap).toEqual(fromArr);
  });
  it('drops unknown pad ids and out-of-range indexes', () => {
    const b = normalizeBoard({
      pads: { p64: { text: 'x' }, nope: { text: 'y' }, p0: { text: 'ok' } },
    });
    expect(b.pads.length).toBe(64);
    expect(b.pads[0].text).toBe('ok');
    expect(b.pads.some((p) => p.text === 'x' || p.text === 'y')).toBe(false);
  });
  it('canonicalizes zero-padded pad ids onto their real pad', () => {
    const b = normalizeBoard({
      pads: { p07: { text: 'seven' } },
      pattern: { rows: { p07: [true, true] } },
    });
    expect(b.pads[7].text).toBe('seven');
    expect(b.pads[7].id).toBe('p7');
    // No ghost row survives under the alias — it lands on the pad it names.
    expect(b.pattern.rows['p07']).toBeUndefined();
    expect(b.pattern.rows['p7']?.[0]).toBe(true);
    expect(Object.keys(b.pattern.rows)).toEqual(['p7']);
  });
  it('drops array pads carrying an invalid id instead of using their index', () => {
    const b = normalizeBoard({
      pads: [
        { id: 'p999', text: 'ghost' },
        { id: 'nope', text: 'phantom' },
      ],
    });
    expect(b.pads[0].text).toBe('');
    expect(b.pads.some((p) => p.text === 'ghost' || p.text === 'phantom')).toBe(false);
  });
  it('still falls back to array position when a pad has no id at all', () => {
    const b = normalizeBoard({ pads: [{ text: 'zero' }, { text: 'one' }] });
    expect(b.pads[0].text).toBe('zero');
    expect(b.pads[1].text).toBe('one');
  });
  it('rejects unknown enum members', () => {
    const b = normalizeBoard({
      pads: {
        p1: { engineId: 'skynet', loop: { mode: 'furlongs', retrigger: 'nope', quantize: 'yes' } },
      },
    });
    expect(b.pads[1].engineId).toBe('mespeak');
    expect(b.pads[1].loop.mode).toBe('beats');
    expect(b.pads[1].loop.retrigger).toBe('cut');
    expect(b.pads[1].loop.quantize).toBe('beat');
  });
  it('snaps loop values per mode', () => {
    const beats = normalizeBoard({ pads: { p0: { loop: { mode: 'beats', value: 3.4 } } } });
    expect([...LOOP_BEAT_VALUES]).toContain(beats.pads[0].loop.value);
    expect(beats.pads[0].loop.value).toBe(4);
    // The chorus-length end of the ladder snaps too: 100 beats is 25 bars, and
    // the nearest thing the app can actually play is 128 (32 bars).
    const long = normalizeBoard({ pads: { p0: { loop: { mode: 'beats', value: 100 } } } });
    expect(long.pads[0].loop.value).toBe(128);
    const huge = normalizeBoard({ pads: { p0: { loop: { mode: 'beats', value: 1e9 } } } });
    expect(huge.pads[0].loop.value).toBe(128);
    const secs = normalizeBoard({ pads: { p0: { loop: { mode: 'seconds', value: 900 } } } });
    expect(secs.pads[0].loop.value).toBe(60);
    const tiny = normalizeBoard({ pads: { p0: { loop: { mode: 'seconds', value: 0 } } } });
    expect(tiny.pads[0].loop.value).toBe(0.25);
  });
  it('clamps the loop offset to half-beat steps inside 0..256', () => {
    const at = (offsetBeats: unknown): number =>
      normalizeBoard({ pads: { p0: { loop: { offsetBeats } } } }).pads[0].loop.offsetBeats;
    expect(at(32)).toBe(32);
    expect(at(0.7)).toBe(0.5); // snapped to the half-beat grid
    expect(at(-8)).toBe(0);
    expect(at(1e9)).toBe(256);
    // Junk must land on 0 rather than reaching the scheduler: a NaN offset puts
    // a NaN beat in the loop cursor, which never advances again.
    expect(at('soon')).toBe(0);
    expect(at(Number.NaN)).toBe(0);
  });
  it('round-trips a loop offset and omits it when it is zero', () => {
    const b = defaultBoard();
    b.pads[4].loop = { ...b.pads[4].loop, enabled: true, value: 128, offsetBeats: 32 };
    const json = serializeBoard(b);
    expect(json).toContain('"offsetBeats":32');
    expect(deserializeBoard(json).pads[4].loop).toEqual(b.pads[4].loop);
    // A pad on the default offset says nothing about it — 64 pads' worth of
    // `"offsetBeats":0` is exactly what the sparse form exists to avoid.
    b.pads[4].loop.offsetBeats = 0;
    expect(serializeBoard(b)).not.toContain('offsetBeats');
  });
  it('sanitizes a word-rhythm block and drops junk onto the ladder', () => {
    const at = (rhythm: unknown) => normalizeBoard({ pads: { p0: { rhythm } } }).pads[0].rhythm;
    expect(at({ mode: 'word', intervalBeats: 4, pattern: 'straight' })).toEqual({
      mode: 'word',
      intervalBeats: 4,
      pattern: 'straight',
    });
    expect(at({ mode: 'word', intervalBeats: 3, pattern: 'straight' })).toEqual({
      mode: 'word',
      intervalBeats: 2,
      pattern: 'straight',
    });
    expect(at({ mode: 'word' })).toEqual({ mode: 'word', intervalBeats: 1, pattern: 'straight' });
    expect(at({ mode: 'chorus', intervalBeats: 2 })).toEqual({
      mode: 'off',
      intervalBeats: 2,
      pattern: 'straight',
    });
    // A NaN interval must never reach the word cursor: the sequence would stop
    // advancing and the pad would go silent for the rest of the session.
    expect(at({ mode: 'word', intervalBeats: Number.NaN, pattern: 'straight' })).toEqual({
      mode: 'word',
      intervalBeats: 1,
      pattern: 'straight',
    });
    expect(at({ mode: 'word', intervalBeats: 'soon', pattern: 'straight' })).toEqual({
      mode: 'word',
      intervalBeats: 1,
      pattern: 'straight',
    });
    expect(at({ mode: 'word', intervalBeats: 1e9, pattern: 'straight' })).toEqual({
      mode: 'word',
      intervalBeats: 4,
      pattern: 'straight',
    });
    // Not an object at all: no block, exactly as for glitch and granular.
    expect(at('word')).toBeUndefined();
    expect(at(null)).toBeUndefined();
    expect(normalizeBoard({}).pads[0].rhythm).toBeUndefined();
  });

  it('sanitizes a groove and reads an absent one as STRAIGHT', () => {
    const at = (rhythm: unknown) => normalizeBoard({ pads: { p0: { rhythm } } }).pads[0].rhythm;
    expect(at({ mode: 'word', pattern: 'tresillo' })?.pattern).toBe('tresillo');
    // A block minted before the grooves existed carries no pattern at all, and
    // STRAIGHT is exactly what those boards already sounded like.
    expect(at({ mode: 'word', intervalBeats: 2 })?.pattern).toBe('straight');
    // A groove this build does not have plays the plain pulse rather than
    // reaching the scheduler with an empty onset table, which would stall the
    // sentence for good.
    expect(at({ mode: 'word', pattern: 'bossa' })?.pattern).toBe('straight');
    expect(at({ mode: 'word', pattern: 7 })?.pattern).toBe('straight');
    expect(at({ mode: 'word', pattern: null })?.pattern).toBe('straight');
    for (const p of RHYTHM_PATTERNS) {
      expect(at({ mode: 'word', pattern: p.id })?.pattern).toBe(p.id);
    }
  });

  it('round-trips a word-rhythm pad and says nothing about untouched ones', () => {
    const b = defaultBoard();
    b.pads[9].text = 'THE COLONY SHIP DEPARTS AT NIGHTFALL';
    b.pads[9].rhythm = { mode: 'word', intervalBeats: 2, pattern: 'straight' };
    const json = serializeBoard(b);
    expect(json).toContain('"rhythm":{"mode":"word","intervalBeats":2,"pattern":"straight"}');
    expect(deserializeBoard(json)).toEqual(b);
    expect(json).not.toContain('"p10"');
    // The block is optional, so a board where nobody touched the mode carries
    // no trace of it — the same bytes it had before the feature existed.
    delete b.pads[9].rhythm;
    expect(serializeBoard(b)).not.toContain('rhythm');
    // ...and normalize is still idempotent with the block present.
    b.pads[9].rhythm = { mode: 'word', intervalBeats: 0.5, pattern: 'straight' };
    const once = normalizeBoard(b);
    expect(normalizeBoard(once)).toEqual(once);
  });

  it('clamps gains, tempo and voice params', () => {
    const b = normalizeBoard({
      tempo: -1,
      masterGain: 12,
      pads: { p0: { gain: -3, params: { pitch: 9999, speed: Number.NaN, mouth: -20 } } },
    });
    expect(b.tempo).toBe(30);
    expect(b.masterGain).toBe(1);
    expect(b.pads[0].gain).toBe(0);
    expect(b.pads[0].params.pitch).toBe(255);
    expect(b.pads[0].params.speed).toBe(74); // NaN falls back to the default
    expect(b.pads[0].params.mouth).toBe(0);
  });
  it('carries a 256-step pattern and fits every row to it', () => {
    const b = normalizeBoard({
      pattern: {
        stepCount: 256,
        stepBeats: 0.5,
        rows: { p0: Array.from({ length: 256 }, (_, i) => i % 3 === 0), p1: [true] },
      },
    });
    expect(b.pattern.stepCount).toBe(256);
    expect(b.pattern.rows['p0']).toHaveLength(256);
    expect(b.pattern.rows['p0'][255]).toBe(255 % 3 === 0);
    expect(b.pattern.rows['p0'][254]).toBe(254 % 3 === 0);
    // A short row against a long pattern pads with silence rather than leaving
    // the walk reading `undefined` off the end of the array.
    expect(b.pattern.rows['p1']).toHaveLength(256);
    expect(b.pattern.rows['p1'][0]).toBe(true);
    expect(b.pattern.rows['p1'].slice(1).every((s) => s === false)).toBe(true);
    // ...and the whole thing survives a round trip unchanged.
    expect(deserializeBoard(serializeBoard(b))).toEqual(b);
  });

  it('accepts an off-ladder length rather than rounding someone else pattern onto the menu', () => {
    // Boards saved before the ladder existed used any integer 1–16, so a 7-step
    // board is a real thing someone has autosaved. The ladder is what the menu offers, not
    // the set of legal lengths.
    for (const n of [1, 3, 7, 13, 100, 255]) {
      const b = normalizeBoard({ pattern: { stepCount: n, rows: { p0: Array(n).fill(true) } } });
      expect(b.pattern.stepCount).toBe(n);
      expect(b.pattern.rows['p0']).toHaveLength(n);
    }
  });

  it('fits pattern rows to stepCount and keeps only real pad ids', () => {
    const b = normalizeBoard({
      pattern: {
        stepCount: 4,
        stepBeats: 1,
        rows: { p0: [true, true, true, true, true, true], p1: [true], p99: [true], junk: [true] },
      },
    });
    expect(b.pattern.rows['p0']).toEqual([true, true, true, true]);
    expect(b.pattern.rows['p1']).toEqual([true, false, false, false]);
    expect(b.pattern.rows['p99']).toBeUndefined();
    expect(b.pattern.rows['junk']).toBeUndefined();
  });
  it('clamps effect params to their control ranges', () => {
    // decay 1000 would have buildImpulse allocate a ~240MB impulse response and
    // run a 60M-iteration loop on the main thread, straight from a share link.
    const b = normalizeBoard({
      effects: {
        reverb: { params: { decay: 1000, size: 40 } },
        filter: { params: { resonance: 1e308, cutoff: -5, type: 99 } },
        ringmod: { params: { frequency: 1e9 } },
        delay: { params: { feedback: 3, time: -2 } },
        bitcrush: { params: { bits: 500, reduction: 0 } },
        drive: { params: { amount: 12 } },
        formant: { params: { shift: 400 } },
      },
    });
    expect(b.effects.reverb.params.decay).toBeLessThanOrEqual(30);
    expect(b.effects.reverb.params.decay).toBe(8);
    expect(b.effects.reverb.params.size).toBe(1);
    expect(b.effects.filter.params.resonance).toBe(24);
    expect(Number.isFinite(b.effects.filter.params.resonance)).toBe(true);
    expect(b.effects.filter.params.cutoff).toBe(60);
    expect(b.effects.filter.params.type).toBe(2);
    expect(b.effects.ringmod.params.frequency).toBe(1200);
    expect(b.effects.delay.params.feedback).toBe(0.95);
    expect(b.effects.delay.params.time).toBe(0);
    expect(b.effects.bitcrush.params.bits).toBe(16);
    expect(b.effects.bitcrush.params.reduction).toBe(1);
    expect(b.effects.drive.params.amount).toBe(1);
    expect(b.effects.formant.params.shift).toBe(12);
  });
  it('drops effect param keys that are not in the defaults', () => {
    const params: Record<string, number> = { decay: 2.2 };
    for (let i = 0; i < 50_000; i++) params[`junk${i}`] = i;
    const b = normalizeBoard({ effects: { reverb: { params } } });
    expect(Object.keys(b.effects.reverb.params).sort()).toEqual(['decay', 'size']);
    expect(serializeBoard(b).length).toBeLessThan(400);
  });
  it('merges effects over defaults without losing untouched ones', () => {
    const b = normalizeBoard({
      effects: { delay: { enabled: true, wet: 5, params: { time: 0.5 } } },
    });
    expect(b.effects.delay.enabled).toBe(true);
    expect(b.effects.delay.wet).toBe(1);
    expect(b.effects.delay.params.time).toBe(0.5);
    expect(b.effects.delay.params.feedback).toBe(0.4); // default survives
    expect(b.effects.reverb).toEqual({
      enabled: false,
      wet: 0.3,
      params: { size: 0.6, decay: 2.2 },
    });
  });
  it('caps the board name', () => {
    expect(normalizeBoard({ name: 'x'.repeat(500) }).name.length).toBe(64);
  });
  it('never resurrects a voice variant that was never set', () => {
    // A resurrected variant makes the round-trip inexact AND changes every SAM
    // pad's render-cache key on reload, quietly defeating the cache.
    expect('variant' in DEFAULT_PARAMS).toBe(false);
    const b = defaultBoard();
    b.pads[0].engineId = 'sam';
    b.pads[0].text = 'sam pad';
    const back = deserializeBoard(serializeBoard(b));
    expect(back).toEqual(b);
    expect('variant' in back.pads[0].params).toBe(false);
    expect(Object.keys(back.pads[0].params).sort()).toEqual(['mouth', 'pitch', 'speed', 'throat']);
    expect(serializeBoard(b)).not.toContain('variant');
  });
  it('keeps a variant that WAS explicitly set', () => {
    const b = defaultBoard();
    b.pads[1].params = { ...b.pads[1].params, variant: 'whisper' };
    const back = deserializeBoard(serializeBoard(b));
    expect(back.pads[1].params.variant).toBe('whisper');
    expect(back).toEqual(b);
  });
});

/** Build a valid `#rb1:` hash around arbitrary JSON, bypassing serializeBoard. */
async function forgeHash(json: string): Promise<string> {
  const cs = new CompressionStream('deflate-raw');
  const writer = cs.writable.getWriter();
  const written = writer.write(new TextEncoder().encode(json)).then(() => writer.close());
  const reader = cs.readable.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    total += value.length;
  }
  await written;
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x2000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x2000));
  }
  return `#rb1:${btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')}`;
}

describe('hash codec', () => {
  it('refuses a decompression bomb instead of inflating it', async () => {
    // Valid JSON, so the ONLY thing that can reject this is a size cap:
    // without one it parses fine and normalizes to a real board.
    const json = `{"name":"${'A'.repeat(8 * 1024 * 1024)}"}`;
    const hash = await forgeHash(json);
    expect(hash.length).toBeLessThan(100_000); // tiny link...
    expect(json.length / hash.length).toBeGreaterThan(100); // ...enormous expansion
    expect(await fromHash(hash)).toBeNull();
  });
  it('still accepts a legitimately large payload', async () => {
    const b = defaultBoard();
    for (let i = 0; i < 64; i++) b.pads[i].text = 'x'.repeat(2000);
    b.pattern.stepCount = 16;
    for (let i = 0; i < 64; i++) {
      b.pattern.rows[`p${i}`] = Array.from({ length: 16 }, (_, s) => s % 2 === 0);
      b.pads[i].label = 'L'.repeat(64);
      b.pads[i].gain = 0.5;
      b.pads[i].glitch = {
        intensity: 0.5,
        stutter: 0.4,
        drop: 0.3,
        shuffle: 0.2,
        substitute: 0.1,
        bitcrushGlitch: 0.6,
        granular: 0.7,
        reseed: false,
      };
      b.pads[i].granular = {
        enabled: true,
        grainSize: 61,
        density: 33,
        spray: 0.44,
        pitchJitter: 3,
        reverseProb: 0.22,
        freeze: true,
      };
    }
    // Pins the headroom the MAX_INFLATED_BYTES comment claims, so neither the
    // cap nor the comment can drift without this failing. Measured ~153KB.
    const json = serializeBoard(b);
    expect(json.length).toBeGreaterThan(100_000);
    expect(json.length).toBeLessThan(4 * 1024 * 1024);
    expect(await fromHash(await toHash(b))).toEqual(normalizeBoard(b));
  });
  it('keeps a fully-armed 256-step board inside a pasteable share link', async () => {
    // The worst case the new ceiling opens up: the longest pattern, every one
    // of eight lanes armed on every step. 2048 booleans is ~10KB of raw JSON
    // and the whole point of deflating the payload is that a repeating pattern
    // costs almost nothing — but "deflate loves repetition" is a claim, so it
    // is measured here rather than assumed.
    const b = defaultBoard();
    b.pattern.stepCount = 256;
    for (let i = 0; i < 8; i++) {
      b.pads[i].text = `SECTOR ${i} REPORTING`;
      b.pattern.rows[`p${i}`] = Array.from({ length: 256 }, () => true);
    }
    const json = serializeBoard(b);
    const hash = await toHash(b);
    expect(json.length).toBeGreaterThan(10_000); // the rows really are there
    // Measured: 10,635 chars of JSON deflate to a 288-char link, ~37:1. Well
    // under the ~2000-char ceiling the least generous browsers and chat clients
    // put on a URL, so the link stays pasteable.
    expect(hash.length).toBeLessThan(400);
    expect(await fromHash(hash)).toEqual(normalizeBoard(b));
  });

  it('keeps the WORST reachable 256-step board inside a shareable link', async () => {
    // The adversarial twin of the test above, at the real ceiling. The
    // sequencer gives one lane per pad and there are 64 pads, so 64 lanes of a
    // pattern deflate cannot fold is not a hypothetical — it is the largest
    // pattern the UI can actually be made to hold.
    const b = defaultBoard();
    b.pattern.stepCount = 256;
    let seed = 1;
    const bit = (): boolean => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) & 0x10000) !== 0;
    for (let i = 0; i < PAD_COUNT; i++) {
      b.pads[i].text = `SECTOR ${i} REPORTING`;
      b.pattern.rows[`p${i}`] = Array.from({ length: 256 }, bit);
    }
    const hash = await toHash(b);
    // Measured 6648 chars, against 1313 for the same board capped at 16 steps:
    // the 256-step ceiling puts the reachable worst case about 5x higher, past
    // the ~2000 chars a URL is conventionally held to.
    //
    // Still acceptable, and worth saying why rather than leaving the number to
    // be rediscovered: nothing here is a URL BAR limit. Browsers and clipboards
    // handle fragments in the tens of KB (the fragment never reaches a server,
    // so no request-line limit applies either). What actually truncates a link
    // this long is a QR code or a chat client that clips on paste, and a player
    // who has armed 16,384 steps is not the one hitting that first. A
    // share-time size warning would be the real answer.
    expect(hash.length).toBeLessThan(9000);
    expect(await fromHash(hash)).toEqual(normalizeBoard(b));
  });

  it('round-trips a heavily edited board', async () => {
    const b = defaultBoard();
    b.name = 'PLATFORM 4';
    b.tempo = 174;
    b.masterGain = 0.6;
    b.pattern = { stepCount: 8, stepBeats: 0.25, rows: {} };
    for (let i = 0; i < 64; i++) {
      b.pads[i].text = `announcement number ${i}`;
      b.pads[i].engineId = i % 2 ? 'sam' : 'mespeak';
      b.pads[i].gain = 0.5;
      b.pattern.rows[`p${i}`] = Array.from({ length: 8 }, (_, s) => (s + i) % 3 === 0);
    }
    b.effects.reverb = { enabled: true, wet: 0.5, params: { size: 0.9, decay: 4 } };
    const h = await toHash(b);
    expect(await fromHash(h)).toEqual(normalizeBoard(b));
  });
  it('compresses better than raw base64 of the JSON', async () => {
    const b = defaultBoard();
    for (let i = 0; i < 64; i++) b.pads[i].text = 'MIND THE GAP BETWEEN THE TRAIN AND THE PLATFORM';
    const h = await toHash(b);
    expect(h.length).toBeLessThan(serializeBoard(b).length);
  });
  it('accepts a hash with or without the leading #', async () => {
    const b = defaultBoard();
    b.tempo = 101;
    const h = await toHash(b);
    expect(await fromHash(h.slice(1))).toEqual(normalizeBoard(b));
  });
  it('returns null for empty, prefixless and truncated payloads', async () => {
    expect(await fromHash('')).toBeNull();
    expect(await fromHash('#')).toBeNull();
    expect(await fromHash('#rb1:')).toBeNull();
    expect(await fromHash('just some text')).toBeNull();
    const h = await toHash(defaultBoard());
    expect(await fromHash(h.slice(0, h.length - 4))).toBeNull();
  });
});

/**
 * A board saved before `offsetBeats` existed — the exact bytes an autosave, an
 * export or a share link from that build would hand back today. The persisted
 * formats are frozen, so this payload has to keep decoding, keep meaning the
 * same thing, and keep re-serializing to itself for as long as the app ships.
 */
const PRE_OFFSET_JSON =
  '{"version":1,"name":"OLD SHIFT","tempo":93,"pads":{"p3":{"text":"DOORS CLOSING",' +
  '"loop":{"enabled":true,"value":8}},"p7":{"text":"FREE RUN","loop":{"enabled":true,' +
  '"mode":"seconds","value":2.5}}}}';

describe('backward compatibility with pre-offset boards', () => {
  it('reads a loop with no offsetBeats as offset 0, and writes the file back byte for byte', () => {
    const b = deserializeBoard(PRE_OFFSET_JSON);
    expect(b.name).toBe('OLD SHIFT');
    expect(b.tempo).toBe(93);
    expect(b.pads[3].loop).toEqual({
      enabled: true,
      mode: 'beats',
      value: 8,
      offsetBeats: 0,
      retrigger: 'cut',
      quantize: 'beat',
    });
    expect(b.pads[7].loop).toEqual({
      enabled: true,
      mode: 'seconds',
      value: 2.5,
      offsetBeats: 0,
      retrigger: 'cut',
      quantize: 'beat',
    });
    // A missing field must land on 0, never on NaN: a NaN offset reaches the
    // scheduler as a beat that never advances, and the pad goes silent forever.
    for (const pad of b.pads) {
      expect(pad.loop.offsetBeats).toBe(0);
      expect(Number.isNaN(pad.loop.offsetBeats)).toBe(false);
    }
    // The new field is sparse at its default, so an untouched old board still
    // saves as the bytes it arrived as — an upgrade cannot rewrite everyone's
    // autosave, and a re-shared link stays the same link.
    expect(serializeBoard(b)).toBe(PRE_OFFSET_JSON);
  });

  it('still opens a share link minted before the offset existed', async () => {
    const board = await fromHash(await forgeHash(PRE_OFFSET_JSON));
    expect(board).not.toBeNull();
    expect(board!.name).toBe('OLD SHIFT');
    expect(board!.tempo).toBe(93);
    expect(board!.pads[3].loop.value).toBe(8);
    expect(board!.pads[3].loop.offsetBeats).toBe(0);
    expect(board!.pads[7].loop.mode).toBe('seconds');
    expect(board!.pads.every((p) => p.loop.offsetBeats === 0)).toBe(true);
    // The whole board, not just the loops: an old link is the same document it
    // always was, now carrying the default offset.
    expect(board).toEqual(normalizeBoard(JSON.parse(PRE_OFFSET_JSON)));
  });
});

/**
 * A board saved by the SHIPPED build — offsets and all — before word rhythm
 * existed. The same contract as `PRE_OFFSET_JSON` one format revision later: it has to
 * keep decoding, keep meaning the same thing, and keep re-serializing to itself.
 */
const PRE_RHYTHM_JSON =
  '{"version":1,"name":"NIGHT SHIFT","tempo":118,"pads":{"p2":{"text":"THE COLONY SHIP ' +
  'DEPARTS AT NIGHTFALL","engineId":"sam","loop":{"enabled":true,"value":128,"offsetBeats":32}},' +
  '"p5":{"text":"SIGNAL CHECK","glitch":{"intensity":0.4,"stutter":0,"drop":0,"shuffle":0,' +
  '"substitute":0,"bitcrushGlitch":0,"granular":0,"reseed":true}}}}';

describe('backward compatibility with pre-rhythm boards', () => {
  it('reads a pad with no rhythm block as no block at all, and writes the file back byte for byte', () => {
    const b = deserializeBoard(PRE_RHYTHM_JSON);
    expect(b.name).toBe('NIGHT SHIFT');
    expect(b.tempo).toBe(118);
    expect(b.pads[2].loop.value).toBe(128);
    expect(b.pads[2].loop.offsetBeats).toBe(32);
    expect(b.pads[5].glitch?.intensity).toBe(0.4);
    // ABSENT, not a defaulted block: a resurrected `{mode:'off'}` on all 64
    // pads would rewrite every autosave on upgrade and lengthen every link.
    for (const pad of b.pads) expect(pad.rhythm).toBeUndefined();
    expect(speaksInWords(b.pads[2])).toBe(false);
    expect(serializeBoard(b)).toBe(PRE_RHYTHM_JSON);
  });

  it('still opens a share link minted before word rhythm existed', async () => {
    const board = await fromHash(await forgeHash(PRE_RHYTHM_JSON));
    expect(board).not.toBeNull();
    expect(board!.name).toBe('NIGHT SHIFT');
    expect(board!.pads[2].text).toBe('THE COLONY SHIP DEPARTS AT NIGHTFALL');
    expect(board!.pads.every((p) => p.rhythm === undefined)).toBe(true);
    // The whole board, not just the pads: an old link is the same document it
    // always was, and the new mode is simply not part of it.
    expect(board).toEqual(normalizeBoard(JSON.parse(PRE_RHYTHM_JSON)));
  });

  it('an untouched board still serializes to nothing but its version', () => {
    expect(serializeBoard(defaultBoard())).toBe('{"version":1}');
  });
});

/**
 * A board saved while 16 was the CEILING, not merely the default — the exact
 * bytes the shipped build hands back today. Two things have to survive the
 * ceiling moving to 256: the length itself (7 is off the new ladder, and
 * rounding it onto the menu would re-cut somebody's pattern), and the bytes
 * (16 is still the default, so a board that never touched the length must not
 * grow a `stepCount` on the way through an upgrade).
 */
const PRE_LONG_JSON =
  '{"version":1,"name":"SHORT LOOP","tempo":128,"pads":{"p1":{"text":"CYCLE COMPLETE"},' +
  '"p4":{"text":"HOLD POSITION"}},"pattern":{"stepCount":7,"rows":{"p1":[true,false,false,' +
  'true,false,false,false],"p4":[false,false,true,false,false,true,false]}}}';

/** ...and its sibling, a board that left the length alone entirely. */
const PRE_LONG_DEFAULT_JSON =
  '{"version":1,"name":"FULL BAR","tempo":110,"pads":{"p0":{"text":"STAND BY"}},' +
  '"pattern":{"stepBeats":0.25,"rows":{"p0":[true,false,false,false,false,false,false,false,' +
  'false,false,false,false,false,false,false,false]}}}';

describe('backward compatibility with pre-256 boards', () => {
  it('keeps an off-ladder length exactly, and writes the file back byte for byte', () => {
    const b = deserializeBoard(PRE_LONG_JSON);
    expect(b.name).toBe('SHORT LOOP');
    expect(b.tempo).toBe(128);
    // 7 is not on the new ladder. It is still a legal length, and the pattern
    // it names is still seven steps long — the ladder governs the menu, never
    // the document.
    expect(b.pattern.stepCount).toBe(7);
    expect(b.pattern.rows['p1']).toEqual([true, false, false, true, false, false, false]);
    expect(b.pattern.rows['p4']).toEqual([false, false, true, false, false, true, false]);
    expect(serializeBoard(b)).toBe(PRE_LONG_JSON);
  });

  it('leaves a board that never touched the length carrying no length at all', () => {
    const b = deserializeBoard(PRE_LONG_DEFAULT_JSON);
    expect(b.pattern.stepCount).toBe(16);
    expect(b.pattern.stepBeats).toBe(0.25);
    expect(b.pattern.rows['p0']?.[0]).toBe(true);
    expect(b.pattern.rows['p0']).toHaveLength(16);
    // The ceiling moved; the DEFAULT did not. A 16 emitted here would rewrite
    // every autosave on upgrade and lengthen every link already in the wild.
    const json = serializeBoard(b);
    expect(json).not.toContain('stepCount');
    expect(json).toBe(PRE_LONG_DEFAULT_JSON);
  });

  it('still opens share links minted before the ceiling moved', async () => {
    for (const fixture of [PRE_LONG_JSON, PRE_LONG_DEFAULT_JSON]) {
      const board = await fromHash(await forgeHash(fixture));
      expect(board).not.toBeNull();
      // The whole board, not just the pattern: an old link is the same document
      // it always was, and the longer ceiling is simply not part of it.
      expect(board).toEqual(normalizeBoard(JSON.parse(fixture)));
    }
  });
});

describe('deserializeBoard', () => {
  it('falls back to defaults for unparseable or non-object JSON', () => {
    expect(deserializeBoard('{{{{')).toEqual(defaultBoard());
    expect(deserializeBoard('')).toEqual(defaultBoard());
    expect(deserializeBoard('null')).toEqual(defaultBoard());
    expect(deserializeBoard('[1,2,3]')).toEqual(defaultBoard());
  });
});
