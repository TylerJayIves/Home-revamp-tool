// Flooring textures. Built-in ones are generated procedurally (seamless,
// power-of-two) so the app needs no image assets; users can also upload a
// photo of a real carpet/floor sample.

export type MipLevel = { size: number; data: Uint8ClampedArray };
export type Texture = { size: number; mips: MipLevel[]; preview: HTMLCanvasElement };
export type SwatchDef = { id: string; group: string; name: string; scale: number; make: () => Uint8ClampedArray };

const N = 512;

// --- helpers --------------------------------------------------------------

function rng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Seamless value noise with `period` cells across the texture. Returns -1..1. */
function tileNoise(period: number, seed: number) {
  const r = rng(seed);
  const grid = new Float32Array(period * period).map(() => r() * 2 - 1);
  const cell = N / period;
  const sm = (t: number) => t * t * (3 - 2 * t);
  return (x: number, y: number) => {
    const gx = x / cell, gy = y / cell;
    const x0 = Math.floor(gx), y0 = Math.floor(gy);
    const tx = sm(gx - x0), ty = sm(gy - y0);
    const m = (v: number) => ((v % period) + period) % period;
    const a = grid[m(y0) * period + m(x0)], b = grid[m(y0) * period + m(x0 + 1)];
    const c = grid[m(y0 + 1) * period + m(x0)], d = grid[m(y0 + 1) * period + m(x0 + 1)];
    return a + (b - a) * tx + (c + (d - c) * tx - (a + (b - a) * tx)) * ty;
  };
}

type RGB = [number, number, number];
const hex = (h: string): RGB => [parseInt(h.slice(1, 3), 16), parseInt(h.slice(3, 5), 16), parseInt(h.slice(5, 7), 16)];

function fill(fn: (x: number, y: number) => RGB): Uint8ClampedArray {
  const d = new Uint8ClampedArray(N * N * 4);
  for (let y = 0; y < N; y++)
    for (let x = 0; x < N; x++) {
      const [r, g, b] = fn(x, y);
      const i = (y * N + x) * 4;
      d[i] = r; d[i + 1] = g; d[i + 2] = b; d[i + 3] = 255;
    }
  return d;
}

// --- generators -----------------------------------------------------------

function plush(color: string, seed: number) {
  const c = hex(color);
  const r = rng(seed);
  const n1 = tileNoise(64, seed + 1), n2 = tileNoise(8, seed + 2);
  return () => fill((x, y) => {
    const k = 1 + (r() - 0.5) * 0.16 + n1(x, y) * 0.05 + n2(x, y) * 0.04;
    return [c[0] * k, c[1] * k, c[2] * k];
  });
}

function berber(base: string, fleck: string, seed: number) {
  const c = hex(base), f = hex(fleck);
  const r = rng(seed);
  const n1 = tileNoise(128, seed + 3), n2 = tileNoise(16, seed + 4);
  const loop = 8;
  return () => fill((x, y) => {
    const row = Math.floor(y / loop);
    const ox = (row % 2) * (loop / 2);
    const lx = ((x + ox) % loop) / loop, ly = (y % loop) / loop;
    // Each loop reads as a little bump: bright in the middle, dark in the gaps.
    const bump = Math.sin(lx * Math.PI) * Math.sin(ly * Math.PI);
    let k = 0.72 + 0.38 * bump + (r() - 0.5) * 0.1 + n2(x, y) * 0.04;
    const mix = n1(x, y) > 0.55 ? 0.6 : 0;
    return [
      (c[0] * (1 - mix) + f[0] * mix) * k,
      (c[1] * (1 - mix) + f[1] * mix) * k,
      (c[2] * (1 - mix) + f[2] * mix) * k,
    ];
  });
}

function fleck(base: string, spot: string, seed: number) {
  const c = hex(base), s = hex(spot);
  const r = rng(seed);
  const n1 = tileNoise(128, seed + 5), n2 = tileNoise(16, seed + 6);
  return () => fill((x, y) => {
    const k = 1 + (r() - 0.5) * 0.18 + n2(x, y) * 0.04;
    const t = n1(x, y) > 0.35 || r() < 0.06 ? 0.85 : 0;
    return [(c[0] * (1 - t) + s[0] * t) * k, (c[1] * (1 - t) + s[1] * t) * k, (c[2] * (1 - t) + s[2] * t) * k];
  });
}

function planks(light: string, dark: string, seed: number) {
  const L = hex(light), D = hex(dark);
  const r = rng(seed);
  const rows = 8, pw = N / rows; // 8 planks across the tile
  const plankLen = N / 2;
  const offsets = Array.from({ length: rows }, () => Math.floor(r() * 4) * (N / 8));
  const tones = Array.from({ length: rows * 2 }, () => 0.85 + r() * 0.3);
  const warp = tileNoise(16, seed + 7), fine = tileNoise(128, seed + 8), knot = tileNoise(8, seed + 9);
  return () => fill((x, y) => {
    const row = Math.floor(y / pw);
    const xs = (x + offsets[row]) % N;
    const piece = Math.floor(xs / plankLen);
    const ly = y - row * pw, lx = xs - piece * plankLen;
    // Gaps between boards and at board ends.
    if (ly < 1.5 || lx < 1.5) return [D[0] * 0.55, D[1] * 0.55, D[2] * 0.55];
    const tone = tones[row * 2 + piece];
    const grain = Math.sin((ly + warp(x, y) * 9 + row * 13) * 0.55) * 0.5 + 0.5;
    const t = Math.min(1, Math.max(0, grain * 0.55 + fine(x, y) * 0.25 + Math.max(0, knot(x, y) - 0.6) * 1.5));
    return [
      (L[0] + (D[0] - L[0]) * t) * tone,
      (L[1] + (D[1] - L[1]) * t) * tone,
      (L[2] + (D[2] - L[2]) * t) * tone,
    ];
  });
}

function tiles(color: string, grout: string, seed: number, perSide = 4) {
  const C = hex(color), G = hex(grout);
  const r = rng(seed);
  const ts = N / perSide;
  const tones = Array.from({ length: perSide * perSide }, () => 0.93 + r() * 0.12);
  const vein = tileNoise(16, seed + 10), fine = tileNoise(128, seed + 11);
  return () => fill((x, y) => {
    const lx = x % ts, ly = y % ts;
    if (lx < 3 || ly < 3) return G;
    const tone = tones[Math.floor(y / ts) * perSide + Math.floor(x / ts)];
    const v = Math.abs(vein(x, y)) < 0.05 ? 0.85 : 1;
    const k = tone * v * (1 + fine(x, y) * 0.04);
    return [C[0] * k, C[1] * k, C[2] * k];
  });
}

export const SWATCHES: SwatchDef[] = [
  { id: 'oat', group: 'Carpet', name: 'Oatmeal plush', scale: 3, make: plush('#c8b89c', 1) },
  { id: 'dove', group: 'Carpet', name: 'Dove grey plush', scale: 3, make: plush('#a7a6a1', 2) },
  { id: 'char', group: 'Carpet', name: 'Charcoal plush', scale: 3, make: plush('#4a4b4e', 3) },
  { id: 'navy', group: 'Carpet', name: 'Navy plush', scale: 3, make: plush('#2f3d5c', 4) },
  { id: 'sage', group: 'Carpet', name: 'Sage plush', scale: 3, make: plush('#8f9a7e', 5) },
  { id: 'berN', group: 'Carpet', name: 'Natural berber', scale: 4, make: berber('#cdbd9f', '#8a7a62', 6) },
  { id: 'berG', group: 'Carpet', name: 'Grey berber', scale: 4, make: berber('#9c9b97', '#5d5c59', 7) },
  { id: 'flC', group: 'Carpet', name: 'Cream twist', scale: 3, make: fleck('#ddd2bd', '#9b8f7a', 8) },
  { id: 'flS', group: 'Carpet', name: 'Slate twist', scale: 3, make: fleck('#6c7077', '#2f3236', 9) },
  { id: 'oak', group: 'Wood & laminate', name: 'Natural oak', scale: 2.5, make: planks('#c9a173', '#94693f', 10) },
  { id: 'wal', group: 'Wood & laminate', name: 'Walnut', scale: 2.5, make: planks('#7a5236', '#4a2f1d', 11) },
  { id: 'goak', group: 'Wood & laminate', name: 'Grey oak', scale: 2.5, make: planks('#a9a294', '#726b5e', 12) },
  { id: 'wwash', group: 'Wood & laminate', name: 'Whitewash', scale: 2.5, make: planks('#e2d9c9', '#b8ab95', 13) },
  { id: 'stone', group: 'Tile', name: 'Stone grey', scale: 2, make: tiles('#a8a49c', '#7c786f', 14) },
  { id: 'marble', group: 'Tile', name: 'White tile', scale: 2, make: tiles('#ecebe7', '#bdbab3', 15) },
];

// --- building -------------------------------------------------------------

export function buildTexture(data: Uint8ClampedArray, size = N): Texture {
  const mips: MipLevel[] = [{ size, data }];
  let cur = mips[0];
  while (cur.size > 1) {
    const s = cur.size / 2;
    const d = new Uint8ClampedArray(s * s * 4);
    for (let y = 0; y < s; y++)
      for (let x = 0; x < s; x++) {
        const o = (y * s + x) * 4;
        const i = (y * 2 * cur.size + x * 2) * 4, j = i + cur.size * 4;
        for (let c = 0; c < 4; c++) d[o + c] = (cur.data[i + c] + cur.data[i + 4 + c] + cur.data[j + c] + cur.data[j + 4 + c]) / 4;
      }
    cur = { size: s, data: d };
    mips.push(cur);
  }
  const preview = document.createElement('canvas');
  preview.width = preview.height = 128;
  const full = document.createElement('canvas');
  full.width = full.height = size;
  full.getContext('2d')!.putImageData(new ImageData(new Uint8ClampedArray(data), size, size), 0, 0);
  preview.getContext('2d')!.drawImage(full, 0, 0, size / 2, size / 2, 0, 0, 128, 128);
  return { size, mips, preview };
}

/**
 * Turn an uploaded sample photo into a texture: centre-crop to a square and
 * blend the edges so it repeats with softer seams.
 */
export function textureFromImage(img: CanvasImageSource & { width: number; height: number }): Texture {
  const s = Math.min(img.width, img.height);
  const c = document.createElement('canvas');
  c.width = c.height = N;
  const ctx = c.getContext('2d', { willReadFrequently: true })!;
  ctx.drawImage(img, (img.width - s) / 2, (img.height - s) / 2, s, s, 0, 0, N, N);
  const src = ctx.getImageData(0, 0, N, N).data;

  // Cross-fade with a half-offset copy near the edges to hide seams.
  const out = new Uint8ClampedArray(src.length);
  const band = N * 0.18;
  for (let y = 0; y < N; y++)
    for (let x = 0; x < N; x++) {
      const ex = Math.min(x, N - 1 - x), ey = Math.min(y, N - 1 - y);
      const wgt = Math.min(1, Math.min(ex, ey) / band); // 1 in centre, 0 at edge
      const i = (y * N + x) * 4;
      const j = (((y + N / 2) % N) * N + ((x + N / 2) % N)) * 4;
      for (let k = 0; k < 3; k++) out[i + k] = src[i + k] * wgt + src[j + k] * (1 - wgt);
      out[i + 3] = 255;
    }
  return buildTexture(out);
}
