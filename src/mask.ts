// Floor selection mask: a single-channel 0..255 coverage map at photo resolution.
// Selection tools (magic wand, outline polygon, brush) draw into an offscreen
// canvas so we get anti-aliased edges for free.

export type Pt = { x: number; y: number };
export type Mode = 'add' | 'remove';

export class FloorMask {
  readonly w: number;
  readonly h: number;
  readonly canvas: HTMLCanvasElement;
  private ctx: CanvasRenderingContext2D;
  private history: ImageData[] = [];
  /** Lightly blurred copy of the photo used by the magic wand so carpet texture/noise doesn't stop the fill. */
  private smooth: Uint8ClampedArray;

  constructor(photo: ImageData) {
    this.w = photo.width;
    this.h = photo.height;
    this.canvas = document.createElement('canvas');
    this.canvas.width = this.w;
    this.canvas.height = this.h;
    this.ctx = this.canvas.getContext('2d', { willReadFrequently: true })!;
    this.smooth = boxBlur(photo.data, this.w, this.h, 3);
  }

  /** Snapshot before each edit so Undo works. */
  checkpoint() {
    this.history.push(this.ctx.getImageData(0, 0, this.w, this.h));
    if (this.history.length > 25) this.history.shift();
  }

  undo(): boolean {
    const prev = this.history.pop();
    if (!prev) return false;
    this.ctx.putImageData(prev, 0, 0);
    return true;
  }

  clear() {
    this.checkpoint();
    this.ctx.clearRect(0, 0, this.w, this.h);
  }

  /** Alpha channel as coverage 0..255. */
  coverage(): Uint8ClampedArray {
    const d = this.ctx.getImageData(0, 0, this.w, this.h).data;
    const out = new Uint8ClampedArray(this.w * this.h);
    for (let i = 0; i < out.length; i++) out[i] = d[i * 4 + 3];
    return out;
  }

  isEmpty(): boolean {
    const c = this.coverage();
    for (let i = 0; i < c.length; i += 7) if (c[i] > 0) return false;
    return true;
  }

  /** Bounding box of selected pixels, or null if nothing is selected. */
  bounds(): { x0: number; y0: number; x1: number; y1: number } | null {
    const c = this.coverage();
    let x0 = this.w, y0 = this.h, x1 = -1, y1 = -1;
    for (let y = 0; y < this.h; y++) {
      const row = y * this.w;
      for (let x = 0; x < this.w; x++) {
        if (c[row + x] > 127) {
          if (x < x0) x0 = x;
          if (x > x1) x1 = x;
          if (y < y0) y0 = y;
          y1 = y;
        }
      }
    }
    return x1 < 0 ? null : { x0, y0, x1, y1 };
  }

  private setComposite(mode: Mode) {
    this.ctx.globalCompositeOperation = mode === 'add' ? 'source-over' : 'destination-out';
    this.ctx.fillStyle = '#000';
    this.ctx.strokeStyle = '#000';
  }

  polygon(pts: Pt[], mode: Mode) {
    if (pts.length < 3) return;
    this.checkpoint();
    this.setComposite(mode);
    this.ctx.beginPath();
    this.ctx.moveTo(pts[0].x, pts[0].y);
    for (const p of pts.slice(1)) this.ctx.lineTo(p.x, p.y);
    this.ctx.closePath();
    this.ctx.fill();
    this.ctx.globalCompositeOperation = 'source-over';
  }

  /** Brush stroke segment. Call checkpoint() once at stroke start. */
  brush(from: Pt, to: Pt, radius: number, mode: Mode) {
    this.setComposite(mode);
    this.ctx.lineCap = 'round';
    this.ctx.lineJoin = 'round';
    this.ctx.lineWidth = radius * 2;
    this.ctx.beginPath();
    this.ctx.moveTo(from.x, from.y);
    this.ctx.lineTo(to.x, to.y);
    this.ctx.stroke();
    this.ctx.globalCompositeOperation = 'source-over';
  }

  /**
   * Magic wand: flood fill outward from the tapped point over pixels whose
   * (blurred) colour is close to the seed colour. tolerance is 0..100.
   */
  wand(seed: Pt, tolerance: number, mode: Mode) {
    const { w, h, smooth } = this;
    const sx = Math.round(seed.x), sy = Math.round(seed.y);
    if (sx < 0 || sy < 0 || sx >= w || sy >= h) return;

    // Average a small patch around the seed for a stable reference colour.
    let r0 = 0, g0 = 0, b0 = 0, n = 0;
    for (let dy = -4; dy <= 4; dy++)
      for (let dx = -4; dx <= 4; dx++) {
        const x = sx + dx, y = sy + dy;
        if (x < 0 || y < 0 || x >= w || y >= h) continue;
        const i = (y * w + x) * 4;
        r0 += smooth[i]; g0 += smooth[i + 1]; b0 += smooth[i + 2]; n++;
      }
    r0 /= n; g0 /= n; b0 /= n;
    const lum0 = 0.299 * r0 + 0.587 * g0 + 0.114 * b0;

    // Distance that separates chroma from brightness, and is lenient on
    // brightness so shadows across the floor are still picked up.
    const tol = tolerance * 1.2;
    const tol2 = tol * tol;
    const close = (i: number) => {
      const r = smooth[i], g = smooth[i + 1], b = smooth[i + 2];
      const lum = 0.299 * r + 0.587 * g + 0.114 * b;
      const scale = lum0 > 1 ? lum / lum0 : 1; // compare colour normalised for brightness
      const dr = r - r0 * scale, dg = g - g0 * scale, db = b - b0 * scale;
      const dl = (lum - lum0) * 0.45;
      return dr * dr + dg * dg + db * db + dl * dl <= tol2;
    };

    const filled = new Uint8Array(w * h);
    const stack: number[] = [sy * w + sx];
    filled[sy * w + sx] = 1;
    while (stack.length) {
      const p = stack.pop()!;
      const x = p % w, y = (p - x) / w;
      // Scanline fill: extend left and right, then queue row above/below.
      let xl = x, xr = x;
      while (xl > 0 && !filled[p - (x - xl) - 1] && close((p - (x - xl) - 1) * 4)) { xl--; filled[y * w + xl] = 1; }
      while (xr < w - 1 && !filled[p + (xr - x) + 1] && close((p + (xr - x) + 1) * 4)) { xr++; filled[y * w + xr] = 1; }
      for (const ny of [y - 1, y + 1]) {
        if (ny < 0 || ny >= h) continue;
        const row = ny * w;
        for (let xx = xl; xx <= xr; xx++) {
          const q = row + xx;
          if (!filled[q] && close(q * 4)) { filled[q] = 1; stack.push(q); }
        }
      }
    }

    // Close small pinholes (carpet speckle) with a dilate-then-erode pass.
    const closed = erode(dilate(filled, w, h, 2), w, h, 2);

    this.checkpoint();
    const img = this.ctx.getImageData(0, 0, w, h);
    const d = img.data;
    for (let i = 0; i < closed.length; i++) {
      if (!closed[i]) continue;
      if (mode === 'add') d[i * 4 + 3] = 255;
      else d[i * 4 + 3] = 0;
    }
    this.ctx.putImageData(img, 0, 0);
    // Soften the hard wand edge slightly.
    this.featherEdges();
  }

  private featherEdges() {
    const tmp = document.createElement('canvas');
    tmp.width = this.w; tmp.height = this.h;
    const t = tmp.getContext('2d')!;
    t.filter = 'blur(1px)';
    t.drawImage(this.canvas, 0, 0);
    this.ctx.clearRect(0, 0, this.w, this.h);
    this.ctx.drawImage(tmp, 0, 0);
  }
}

function boxBlur(src: Uint8ClampedArray, w: number, h: number, r: number): Uint8ClampedArray {
  const tmp = new Float32Array(w * h * 3);
  const out = new Uint8ClampedArray(w * h * 4);
  const span = 2 * r + 1;
  // horizontal
  for (let y = 0; y < h; y++) {
    for (let c = 0; c < 3; c++) {
      let acc = 0;
      for (let x = -r; x <= r; x++) acc += src[(y * w + clamp(x, 0, w - 1)) * 4 + c];
      for (let x = 0; x < w; x++) {
        tmp[(y * w + x) * 3 + c] = acc / span;
        acc += src[(y * w + clamp(x + r + 1, 0, w - 1)) * 4 + c] - src[(y * w + clamp(x - r, 0, w - 1)) * 4 + c];
      }
    }
  }
  // vertical
  for (let x = 0; x < w; x++) {
    for (let c = 0; c < 3; c++) {
      let acc = 0;
      for (let y = -r; y <= r; y++) acc += tmp[(clamp(y, 0, h - 1) * w + x) * 3 + c];
      for (let y = 0; y < h; y++) {
        out[(y * w + x) * 4 + c] = acc / span;
        acc += tmp[(clamp(y + r + 1, 0, h - 1) * w + x) * 3 + c] - tmp[(clamp(y - r, 0, h - 1) * w + x) * 3 + c];
      }
    }
  }
  return out;
}

function dilate(m: Uint8Array, w: number, h: number, r: number): Uint8Array {
  return morph(m, w, h, r, true);
}
function erode(m: Uint8Array, w: number, h: number, r: number): Uint8Array {
  return morph(m, w, h, r, false);
}
/** Separable square-kernel min/max filter. */
function morph(m: Uint8Array, w: number, h: number, r: number, isMax: boolean): Uint8Array {
  const a = new Uint8Array(w * h), b = new Uint8Array(w * h);
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      let v = isMax ? 0 : 1;
      for (let k = -r; k <= r; k++) {
        const s = m[y * w + clamp(x + k, 0, w - 1)];
        v = isMax ? v | s : v & s;
      }
      a[y * w + x] = v;
    }
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      let v = isMax ? 0 : 1;
      for (let k = -r; k <= r; k++) {
        const s = a[clamp(y + k, 0, h - 1) * w + x];
        v = isMax ? v | s : v & s;
      }
      b[y * w + x] = v;
    }
  return b;
}

const clamp = (v: number, lo: number, hi: number) => (v < lo ? lo : v > hi ? hi : v);
