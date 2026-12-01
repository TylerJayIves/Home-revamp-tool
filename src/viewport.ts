// Zoom & pan for the photo. The canvas wrapper keeps its normal "fit to
// screen" layout box; zoom is a CSS transform on top of that, so pointer
// maths elsewhere (getBoundingClientRect) keeps working unchanged.

export const MIN_ZOOM = 1;
export const MAX_ZOOM = 12;

export class Viewport {
  z = 1;
  private tx = 0;
  private ty = 0;

  constructor(private wrap: HTMLElement, private onChange: () => void) {}

  reset() {
    this.z = 1;
    this.tx = this.ty = 0;
    this.apply();
  }

  /** Zoom by `factor`, keeping the screen point (cx, cy) fixed under the cursor/fingers. */
  zoomAt(cx: number, cy: number, factor: number) {
    const nz = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, this.z * factor));
    if (nz === this.z) return;
    const { bx, by } = this.base();
    const lx = (cx - bx - this.tx) / this.z;
    const ly = (cy - by - this.ty) / this.z;
    this.tx = cx - bx - nz * lx;
    this.ty = cy - by - nz * ly;
    this.z = nz;
    this.apply();
  }

  /** Zoom around the centre of the photo's normal on-screen box (for the +/- buttons). */
  zoomCentre(factor: number) {
    const { bx, by } = this.base();
    this.zoomAt(bx + this.wrap.offsetWidth / 2, by + this.wrap.offsetHeight / 2, factor);
  }

  panBy(dx: number, dy: number) {
    this.tx += dx;
    this.ty += dy;
    this.apply();
  }

  /** Top-left of the wrapper's untransformed layout box, in client coords. */
  private base() {
    const r = this.wrap.getBoundingClientRect();
    return { bx: r.left - this.tx, by: r.top - this.ty };
  }

  private apply() {
    // Keep the zoomed photo covering its normal box, so you can't lose it off-screen.
    const w = this.wrap.offsetWidth, h = this.wrap.offsetHeight;
    this.tx = Math.min(0, Math.max(w - w * this.z, this.tx));
    this.ty = Math.min(0, Math.max(h - h * this.z, this.ty));
    this.wrap.style.transform = this.z === 1 ? '' : `translate(${this.tx}px, ${this.ty}px) scale(${this.z})`;
    this.onChange();
  }
}
