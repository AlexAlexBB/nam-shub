/**
 * Dependency-free PWA icon generator. Draws the Nam-Shub mark — a 4x4 grid of
 * amber pads glowing on near-black — by per-pixel math, and encodes a PNG using
 * Node's built-in zlib. No canvas, no sharp. Run: `node scripts/gen-icons.mjs`.
 */
import { deflateSync } from 'node:zlib';
import { writeFileSync, mkdirSync } from 'node:fs';

function hexToRgb(h) {
  return [parseInt(h.slice(1, 3), 16), parseInt(h.slice(3, 5), 16), parseInt(h.slice(5, 7), 16)];
}

const COL = {
  bg: hexToRgb('#0a0a0a'), // manifest theme/background color
  pad: hexToRgb('#ffb000'), // --phosphor
  hot: hexToRgb('#ffd070'), // --phosphor-hot
};

const COLS = 4;
/** Fraction of the canvas the grid spans. Maskable stays inside the safe circle. */
const EXTENT = { normal: 0.78, maskable: 0.54 };
/** Pad half-width as a fraction of the cell pitch — the rest is gutter. */
const PAD = 0.36;
/** Squircle exponent: 2 is a circle, higher squares the pads off. */
const N = 3.4;
/** Supersampling per axis. The pads are small enough that hard edges show. */
const SS = 3;

/**
 * Signed-ish distance from the nearest pad's edge, in pixels: negative inside,
 * positive outside. Pads sit on a regular grid, so only the nearest one matters.
 */
function padEdgeDistance(x, y, origin, pitch, half) {
  const col = Math.min(COLS - 1, Math.max(0, Math.round((x - origin) / pitch)));
  const row = Math.min(COLS - 1, Math.max(0, Math.round((y - origin) / pitch)));
  const dx = Math.abs(x - (origin + col * pitch));
  const dy = Math.abs(y - (origin + row * pitch));
  // Superellipse radius: |dx|^N + |dy|^N = half^N.
  return (dx ** N + dy ** N) ** (1 / N) - half;
}

function renderIcon(size, maskable) {
  const span = (maskable ? EXTENT.maskable : EXTENT.normal) * size;
  const pitch = span / COLS;
  const origin = (size - span) / 2 + pitch / 2; // center of the top-left pad
  const half = pitch * PAD;
  const glow = pitch * 0.16;
  // A single hot pad reads as one lit key rather than a dead swatch grid.
  const hotCol = 2;
  const hotRow = 1;

  const px = Buffer.alloc(size * size * 4);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      let r = 0;
      let g = 0;
      let b = 0;
      for (let sy = 0; sy < SS; sy++) {
        for (let sx = 0; sx < SS; sx++) {
          const px0 = x + (sx + 0.5) / SS;
          const py0 = y + (sy + 0.5) / SS;
          const d = padEdgeDistance(px0, py0, origin, pitch, half);
          const col = Math.min(COLS - 1, Math.max(0, Math.round((px0 - origin) / pitch)));
          const row = Math.min(COLS - 1, Math.max(0, Math.round((py0 - origin) / pitch)));
          const ink = col === hotCol && row === hotRow ? COL.hot : COL.pad;
          // Solid inside the pad, phosphor bloom falling off outside it.
          const a = d <= 0 ? 1 : 0.45 * Math.exp(-d / glow);
          r += COL.bg[0] + (ink[0] - COL.bg[0]) * a;
          g += COL.bg[1] + (ink[1] - COL.bg[1]) * a;
          b += COL.bg[2] + (ink[2] - COL.bg[2]) * a;
        }
      }
      const n = SS * SS;
      const i = (y * size + x) * 4;
      px[i] = Math.round(r / n);
      px[i + 1] = Math.round(g / n);
      px[i + 2] = Math.round(b / n);
      px[i + 3] = 255;
    }
  }
  return encodePng(size, size, px);
}

function crc32(buf) {
  let c = ~0;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
  }
  return ~c >>> 0;
}
function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const body = Buffer.concat([typeBuf, data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body), 0);
  return Buffer.concat([len, body, crc]);
}
function encodePng(w, h, rgba) {
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  // rows with filter byte 0
  const stride = w * 4;
  const raw = Buffer.alloc((stride + 1) * h);
  for (let y = 0; y < h; y++) {
    raw[y * (stride + 1)] = 0;
    rgba.copy(raw, y * (stride + 1) + 1, y * stride, y * stride + stride);
  }
  const idat = deflateSync(raw, { level: 9 });
  return Buffer.concat([
    sig,
    chunk('IHDR', ihdr),
    chunk('IDAT', idat),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

mkdirSync(new URL('../public/icons/', import.meta.url), { recursive: true });
const out = (name) => new URL(`../public/icons/${name}`, import.meta.url);
writeFileSync(out('icon-192.png'), renderIcon(192, false));
writeFileSync(out('icon-512.png'), renderIcon(512, false));
writeFileSync(out('icon-maskable-512.png'), renderIcon(512, true));
console.log('icons written to public/icons/');
