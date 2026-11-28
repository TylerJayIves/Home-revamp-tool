// Perspective floor renderer.
//
// The user places 4 corners on the photo that outline a (roughly) square patch
// of floor. We solve the homography from the unit square to those corners and
// invert it, so every floor pixel in the photo maps back to (u, v) floor-plane
// coordinates. The flooring texture is then sampled there (with mipmaps so the
// far side of the room doesn't shimmer), and re-lit using the brightness of the
// original photo so shadows and light falloff survive.

import type { Pt } from './mask';
import type { Texture } from './textures';

export type Mat3 = [number, number, number, number, number, number, number, number, number];

/** Homography mapping unit-square corners (0,0),(1,0),(1,1),(0,1) to quad q[0..3]. */
export function squareToQuad(q: Pt[]): Mat3 {
  const [p0, p1, p2, p3] = q;
  const dx1 = p1.x - p2.x, dx2 = p3.x - p2.x, dx3 = p0.x - p1.x + p2.x - p3.x;
  const dy1 = p1.y - p2.y, dy2 = p3.y - p2.y, dy3 = p0.y - p1.y + p2.y - p3.y;
  let g = 0, h = 0;
  if (Math.abs(dx3) > 1e-9 || Math.abs(dy3) > 1e-9) {
    const den = dx1 * dy2 - dx2 * dy1;
    g = (dx3 * dy2 - dx2 * dy3) / den;
    h = (dx1 * dy3 - dx3 * dy1) / den;
  }
  return [
    p1.x - p0.x + g * p1.x, p3.x - p0.x + h * p3.x, p0.x,
    p1.y - p0.y + g * p1.y, p3.y - p0.y + h * p3.y, p0.y,
    g, h, 1,
  ];
}

export function invert(m: Mat3): Mat3 {
  const [a, b, c, d, e, f, g, h, i] = m;
  const A = e * i - f * h, B = -(d * i - f * g), C = d * h - e * g;
  const det = a * A + b * B + c * C;
  const s = 1 / det;
  return [
    A * s, -(b * i - c * h) * s, (b * f - c * e) * s,
    B * s, (a * i - c * g) * s, -(a * f - c * d) * s,
    C * s, -(a * h - b * g) * s, (a * e - b * d) * s,
  ];
}

export type RenderParams = {
  quad: Pt[];
  scale: number;      // pattern repeats across the square patch
  rotationDeg: number;
  shading: number;    // 0 = flat texture, 1 = full photo lighting
  brightness: number;
};

/**
 * Composite the new floor onto the photo.
 * lum / lumMean are precomputed from the photo (see photoLighting).
 */
export function renderFloor(
  photo: ImageData,
  coverage: Uint8ClampedArray,
  lighting: { lum: Float32Array; mean: number },
  tex: Texture,
  p: RenderParams,
  out: ImageData,
) {
  const { width: w, height: h } = photo;
  const src = photo.data;
  const dst = out.data;
  dst.set(src);

  const Hi = invert(squareToQuad(p.quad));
  const [a, b, c, d, e, f, g, hh, ii] = Hi;
  const T = tex.size;
  const rot = (p.rotationDeg * Math.PI) / 180;
  const cr = Math.cos(rot), sr = Math.sin(rot);
  const k = p.scale * T; // texels per unit of floor
  const levels = tex.mips;
  const maxLevel = levels.length - 1;
  const { lum, mean } = lighting;
  const shade = p.shading;
  const bright = p.brightness;

  // Sign of w' inside the quad tells us which side of the horizon is "floor".
  const cx = (p.quad[0].x + p.quad[2].x) / 2, cy = (p.quad[0].y + p.quad[2].y) / 2;
  const wSign = Math.sign(g * cx + hh * cy + ii) || 1;

  for (let y = 0; y < h; y++) {
    const row = y * w;
    for (let x = 0; x < w; x++) {
      const pi = row + x;
      const cov = coverage[pi];
      if (cov === 0) continue;

      const W = g * x + hh * y + ii;
      if (W * wSign <= 1e-9) continue; // beyond the horizon
      const iw = 1 / W;
      const u = (a * x + b * y + c) * iw;
      const v = (d * x + e * y + f) * iw;

      // Footprint: how many texels one screen pixel covers (for mip selection).
      const Wx = W + g, Wy = W + hh;
      const ux = (a * (x + 1) + b * y + c) / Wx - u, vx = (d * (x + 1) + e * y + f) / Wx - v;
      const uy = (a * x + b * (y + 1) + c) / Wy - u, vy = (d * x + e * (y + 1) + f) / Wy - v;
      const foot = Math.sqrt(Math.max(ux * ux + vx * vx, uy * uy + vy * vy)) * k;
      let lvl = foot > 1 ? Math.log2(foot) : 0;
      if (lvl > maxLevel) lvl = maxLevel;
      const l0 = lvl | 0;
      const lt = lvl - l0;

      // Rotate in floor plane, then scale to texels.
      const tu = (u * cr - v * sr) * k;
      const tv = (u * sr + v * cr) * k;

      let r: number, gg: number, bb: number;
      const s0 = sample(levels[l0], tu / (1 << l0), tv / (1 << l0), buf0);
      if (lt > 0.01 && l0 < maxLevel) {
        const s1 = sample(levels[l0 + 1], tu / (1 << (l0 + 1)), tv / (1 << (l0 + 1)), buf1);
        r = s0[0] + (s1[0] - s0[0]) * lt;
        gg = s0[1] + (s1[1] - s0[1]) * lt;
        bb = s0[2] + (s1[2] - s0[2]) * lt;
      } else {
        r = s0[0]; gg = s0[1]; bb = s0[2];
      }

      // Re-light with the photo's own brightness relative to the floor average.
      let light = 1 + shade * (lum[pi] / mean - 1);
      if (light < 0.15) light = 0.15;
      else if (light > 1.8) light = 1.8;
      light *= bright;

      const alpha = cov / 255;
      const o = pi * 4;
      dst[o] = src[o] + (r * light - src[o]) * alpha;
      dst[o + 1] = src[o + 1] + (gg * light - src[o + 1]) * alpha;
      dst[o + 2] = src[o + 2] + (bb * light - src[o + 2]) * alpha;
    }
  }
}

const buf0 = [0, 0, 0], buf1 = [0, 0, 0];
/** Bilinear, wrapping sample from a square power-of-two mip level. */
function sample(level: { size: number; data: Uint8ClampedArray }, x: number, y: number, tmp: number[]): number[] {
  const n = level.size, m = n - 1, dd = level.data;
  x -= 0.5; y -= 0.5;
  const fx = Math.floor(x), fy = Math.floor(y);
  const tx = x - fx, ty = y - fy;
  const x0 = fx & m, x1 = (fx + 1) & m, y0 = fy & m, y1 = (fy + 1) & m;
  const i00 = (y0 * n + x0) * 4, i10 = (y0 * n + x1) * 4, i01 = (y1 * n + x0) * 4, i11 = (y1 * n + x1) * 4;
  for (let ch = 0; ch < 3; ch++) {
    const top = dd[i00 + ch] + (dd[i10 + ch] - dd[i00 + ch]) * tx;
    const bot = dd[i01 + ch] + (dd[i11 + ch] - dd[i01 + ch]) * tx;
    tmp[ch] = top + (bot - top) * ty;
  }
  return tmp;
}

/** Per-pixel luminance of the photo plus the average over the selected floor. */
export function photoLighting(photo: ImageData, coverage: Uint8ClampedArray) {
  const { width: w, height: h, data } = photo;
  // Blur luminance a little so the old carpet's own texture doesn't print through.
  const raw = new Float32Array(w * h);
  for (let i = 0; i < raw.length; i++) {
    raw[i] = 0.299 * data[i * 4] + 0.587 * data[i * 4 + 1] + 0.114 * data[i * 4 + 2];
  }
  const lum = blur1(raw, w, h, 4);
  let sum = 0, wsum = 0;
  for (let i = 0; i < lum.length; i++) {
    const c = coverage[i];
    if (c) { sum += lum[i] * c; wsum += c; }
  }
  return { lum, mean: wsum ? Math.max(sum / wsum, 1) : 128 };
}

function blur1(src: Float32Array, w: number, h: number, r: number): Float32Array {
  const tmpA = new Float32Array(w * h), out = new Float32Array(w * h);
  const span = 2 * r + 1;
  const cl = (v: number, hi: number) => (v < 0 ? 0 : v > hi ? hi : v);
  for (let y = 0; y < h; y++) {
    let acc = 0;
    for (let x = -r; x <= r; x++) acc += src[y * w + cl(x, w - 1)];
    for (let x = 0; x < w; x++) {
      tmpA[y * w + x] = acc / span;
      acc += src[y * w + cl(x + r + 1, w - 1)] - src[y * w + cl(x - r, w - 1)];
    }
  }
  for (let x = 0; x < w; x++) {
    let acc = 0;
    for (let y = -r; y <= r; y++) acc += tmpA[cl(y, h - 1) * w + x];
    for (let y = 0; y < h; y++) {
      out[y * w + x] = acc / span;
      acc += tmpA[cl(y + r + 1, h - 1) * w + x] - tmpA[cl(y - r, h - 1) * w + x];
    }
  }
  return out;
}
