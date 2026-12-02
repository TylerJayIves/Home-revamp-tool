import { FloorMask, type Mode, type Pt } from './mask';
import { photoLighting, renderFloor } from './render';
import { SWATCHES, buildTexture, textureFromImage, type Texture } from './textures';
import { Viewport } from './viewport';

const MAX_DIM = 1600; // working resolution — keeps rendering snappy on phones

type Step = 'photo' | 'select' | 'floor';
type Tool = 'wand' | 'outline' | 'brush';

const $ = <T extends HTMLElement = HTMLElement>(sel: string) => document.querySelector(sel) as T;
const $$ = <T extends HTMLElement = HTMLElement>(sel: string) => Array.from(document.querySelectorAll(sel)) as T[];

const view = $<HTMLCanvasElement>('#view');
const overlay = $<HTMLCanvasElement>('#overlay');
const vctx = view.getContext('2d')!;
const octx = overlay.getContext('2d')!;

const state = {
  step: 'photo' as Step,
  photo: null as ImageData | null,
  photoCanvas: null as HTMLCanvasElement | null,
  mask: null as FloorMask | null,
  tool: 'wand' as Tool,
  mode: 'add' as Mode,
  outline: [] as Pt[],
  brushing: false,
  lastBrush: null as Pt | null,
  hover: null as Pt | null,
  quad: [] as Pt[],
  dragCorner: -1,
  texture: null as Texture | null,
  swatchId: '',
  lighting: null as ReturnType<typeof photoLighting> | null,
  coverage: null as Uint8ClampedArray | null,
  output: null as ImageData | null,
  comparing: false,
};

// ---------------------------------------------------------------- photo load

async function loadPhoto(file: File) {
  const url = URL.createObjectURL(file);
  const img = new Image();
  img.src = url;
  await img.decode();
  URL.revokeObjectURL(url);

  const k = Math.min(1, MAX_DIM / Math.max(img.naturalWidth, img.naturalHeight));
  const w = Math.round(img.naturalWidth * k), h = Math.round(img.naturalHeight * k);
  const pc = document.createElement('canvas');
  pc.width = w; pc.height = h;
  const pctx = pc.getContext('2d', { willReadFrequently: true })!;
  pctx.drawImage(img, 0, 0, w, h);

  state.photoCanvas = pc;
  state.photo = pctx.getImageData(0, 0, w, h);
  state.mask = new FloorMask(state.photo);
  state.outline = [];
  state.quad = [];
  state.lighting = null;
  view.width = overlay.width = w;
  view.height = overlay.height = h;
  $('#empty').hidden = true;
  $('#canvasWrap').hidden = false;
  $('#newPhotoBtn').hidden = false;
  $('#zoomCtl').hidden = false;
  viewport.reset();
  goto('select');
}

// "camera" inputs use capture= to open the camera directly; the others open
// the normal picker so photos already on the device can be chosen.
for (const id of ['#fileInput', '#fileInput2', '#cameraInput', '#cameraInput2']) {
  $<HTMLInputElement>(id).addEventListener('change', (e) => {
    const f = (e.target as HTMLInputElement).files?.[0];
    if (f) loadPhoto(f).catch((err) => alert('Could not open that image: ' + err));
    (e.target as HTMLInputElement).value = '';
  });
}

// ---------------------------------------------------------------- steps

function goto(step: Step) {
  if (step !== 'photo' && !state.photo) return;
  if (step === 'floor' && (!state.mask || state.mask.isEmpty())) return;
  state.step = step;
  for (const b of $$<HTMLButtonElement>('#steps button')) {
    b.classList.toggle('active', b.dataset.step === step);
  }
  $<HTMLButtonElement>('[data-step="select"]').disabled = !state.photo;
  $<HTMLButtonElement>('[data-step="floor"]').disabled = !state.mask || state.mask.isEmpty();
  for (const p of $$('[data-panel]')) p.hidden = p.dataset.panel !== step;

  if (step === 'floor') {
    state.coverage = state.mask!.coverage();
    state.lighting = photoLighting(state.photo!, state.coverage);
    if (state.quad.length !== 4) resetQuad();
    if (!state.texture) pickSwatch(SWATCHES[0].id);
  }
  scheduleRender();
}

for (const b of $$<HTMLButtonElement>('#steps button')) {
  b.addEventListener('click', () => goto(b.dataset.step as Step));
}
$('#toFloor').addEventListener('click', () => goto('floor'));
$('#backToSelect').addEventListener('click', () => goto('select'));

// ---------------------------------------------------------------- selection UI

const TOOL_HINTS: Record<Tool, string> = {
  wand: 'Tap on the floor to select areas of similar colour. Tap again on missed patches. Raise sensitivity if it stops short; lower it if it spills onto walls.',
  outline: 'Tap around the edge of the floor to place points, then tap the first point (or “Close shape”). Great for straight edges.',
  brush: 'Paint to add floor, or switch to Remove and paint over furniture, rugs and feet you want to keep.',
};

function setTool(t: Tool) {
  state.tool = t;
  state.outline = [];
  for (const b of $$<HTMLButtonElement>('#toolSeg button')) b.classList.toggle('active', b.dataset.tool === t);
  $('#tolRow').hidden = t !== 'wand';
  $('#brushRow').hidden = t !== 'brush';
  $('#outlineRow').hidden = t !== 'outline';
  $('#toolHint').textContent = TOOL_HINTS[t];
  drawOverlay();
}
for (const b of $$<HTMLButtonElement>('#toolSeg button')) b.addEventListener('click', () => setTool(b.dataset.tool as Tool));

function setMode(m: Mode) {
  state.mode = m;
  for (const b of $$<HTMLButtonElement>('#modeSeg button')) b.classList.toggle('active', b.dataset.mode === m);
}
for (const b of $$<HTMLButtonElement>('#modeSeg button')) b.addEventListener('click', () => setMode(b.dataset.mode as Mode));

const tolerance = $<HTMLInputElement>('#tolerance');
const brushSize = $<HTMLInputElement>('#brushSize');
bindOutput(tolerance, '#tolOut', (v) => `${v}`);
bindOutput(brushSize, '#brushOut', (v) => `${v}px`);

function maskChanged() {
  state.lighting = null;
  $<HTMLButtonElement>('#toFloor').disabled = state.mask!.isEmpty();
  $<HTMLButtonElement>('[data-step="floor"]').disabled = state.mask!.isEmpty();
  scheduleRender();
}

function closeOutline() {
  if (state.outline.length >= 3) {
    state.mask!.polygon(state.outline, state.mode);
    state.outline = [];
    maskChanged();
  }
}
$('#closeOutline').addEventListener('click', closeOutline);
$('#cancelOutline').addEventListener('click', () => { state.outline = []; drawOverlay(); });
$('#undo').addEventListener('click', () => {
  if (state.tool === 'outline' && state.outline.length) { state.outline.pop(); drawOverlay(); return; }
  if (state.mask?.undo()) maskChanged();
});
$('#clearMask').addEventListener('click', () => { state.mask?.clear(); maskChanged(); });

// ---------------------------------------------------------------- floor UI

const scale = $<HTMLInputElement>('#scale');
const rotation = $<HTMLInputElement>('#rotation');
const shading = $<HTMLInputElement>('#shading');
const brightness = $<HTMLInputElement>('#brightness');
bindOutput(scale, '#scaleOut', (v) => `${v}×`);
bindOutput(rotation, '#rotOut', (v) => `${v}°`);
bindOutput(shading, '#shadeOut', (v) => `${Math.round(+v * 100)}%`);
bindOutput(brightness, '#brightOut', (v) => `${Math.round(+v * 100)}%`);
const showGuide = $<HTMLInputElement>('#showGuide');
showGuide.addEventListener('change', drawOverlay);

function bindOutput(input: HTMLInputElement, out: string, fmt: (v: string) => string) {
  const o = $(out);
  const upd = () => { o.textContent = fmt(input.value); scheduleRender(); };
  input.addEventListener('input', upd);
  o.textContent = fmt(input.value);
}

const textureCache = new Map<string, Texture>();
function getTexture(id: string): Texture {
  let t = textureCache.get(id);
  if (!t) {
    const def = SWATCHES.find((s) => s.id === id)!;
    t = buildTexture(def.make());
    textureCache.set(id, t);
  }
  return t;
}

// ---- name label for the saved image

const labelText = $<HTMLInputElement>('#labelText');
const labelCorner = $<HTMLSelectElement>('#labelCorner');
/** What the user typed for each sample, so switching back and forth keeps their wording. */
const labelBySwatch = new Map<string, string>();
const defaultLabel = (id: string) =>
  SWATCHES.find((s) => s.id === id)?.name ?? `Sample ${id.replace('custom', '')}`;

labelText.addEventListener('input', () => {
  labelBySwatch.set(state.swatchId, labelText.value);
  // Uploaded samples have no real name, so let the typed one caption their tile.
  if (state.swatchId.startsWith('custom')) {
    const cap = $(`.swatch[data-id="${state.swatchId}"] small`);
    if (cap) cap.textContent = labelText.value.trim() || defaultLabel(state.swatchId);
  }
  drawOverlay();
});
labelCorner.addEventListener('change', drawOverlay);

type Corner = 'tl' | 'tr' | 'bl' | 'br';

/** Draws the name as a dark rounded tag in a corner, sized relative to the photo. */
function drawLabel(ctx: CanvasRenderingContext2D, w: number, h: number) {
  let text = labelText.value.trim();
  if (!text) return;
  const corner = labelCorner.value as Corner;
  const size = Math.round(Math.min(64, Math.max(14, Math.min(w, h) * 0.035)));
  const pad = size * 0.6, margin = size * 0.8;
  ctx.save();
  ctx.font = `600 ${size}px system-ui, -apple-system, "Segoe UI", Roboto, sans-serif`;
  ctx.textBaseline = 'middle';
  const maxText = w - 2 * margin - 2 * pad;
  if (ctx.measureText(text).width > maxText) {
    while (text.length > 1 && ctx.measureText(text + '…').width > maxText) text = text.slice(0, -1);
    text += '…';
  }
  const bw = ctx.measureText(text).width + 2 * pad, bh = size + 2 * pad * 0.75;
  const x = corner.endsWith('l') ? margin : w - margin - bw;
  const y = corner.startsWith('t') ? margin : h - margin - bh;
  ctx.fillStyle = 'rgba(20, 22, 25, 0.72)';
  ctx.beginPath();
  if (ctx.roundRect) ctx.roundRect(x, y, bw, bh, bh * 0.25);
  else ctx.rect(x, y, bw, bh);
  ctx.fill();
  ctx.fillStyle = '#fff';
  ctx.fillText(text, x + pad, y + bh / 2 + size * 0.04);
  ctx.restore();
}

function pickSwatch(id: string) {
  state.swatchId = id;
  state.texture = getTexture(id);
  const def = SWATCHES.find((s) => s.id === id);
  if (def) { scale.value = String(def.scale); scale.dispatchEvent(new Event('input')); }
  labelText.value = labelBySwatch.get(id) ?? defaultLabel(id);
  for (const el of $$('.swatch')) el.classList.toggle('active', el.dataset.id === id);
  scheduleRender();
}

function buildSwatchGrid() {
  const grid = $('#swatches');
  let group = '';
  for (const s of SWATCHES) {
    if (s.group !== group) {
      group = s.group;
      const h = document.createElement('div');
      h.className = 'swatch-group';
      h.textContent = group;
      grid.appendChild(h);
    }
    const b = document.createElement('button');
    b.className = 'swatch';
    b.dataset.id = s.id;
    b.title = s.name;
    b.appendChild(getTexture(s.id).preview);
    const label = document.createElement('small');
    label.textContent = s.name;
    b.appendChild(label);
    b.addEventListener('click', () => pickSwatch(s.id));
    grid.appendChild(b);
  }
}

let customCount = 0;
$<HTMLInputElement>('#swatchInput').addEventListener('change', async (e) => {
  const input = e.target as HTMLInputElement;
  const f = input.files?.[0];
  input.value = '';
  if (!f) return;
  const url = URL.createObjectURL(f);
  const img = new Image();
  img.src = url;
  await img.decode();
  URL.revokeObjectURL(url);
  const id = `custom${++customCount}`;
  const tex = textureFromImage(img);
  textureCache.set(id, tex);

  const grid = $('#swatches');
  if (customCount === 1) {
    const h = document.createElement('div');
    h.className = 'swatch-group';
    h.textContent = 'Your samples';
    grid.appendChild(h);
  }
  const b = document.createElement('button');
  b.className = 'swatch';
  b.dataset.id = id;
  b.appendChild(tex.preview);
  const label = document.createElement('small');
  label.textContent = `Sample ${customCount}`;
  b.appendChild(label);
  b.addEventListener('click', () => pickSwatch(id));
  grid.appendChild(b);
  pickSwatch(id);
});

function resetQuad() {
  const b = state.mask!.bounds();
  const w = state.photo!.width, h = state.photo!.height;
  const { x0, y0, x1, y1 } = b ?? { x0: 0, y0: h / 2, x1: w, y1: h };
  const bw = x1 - x0, bh = y1 - y0, cx = (x0 + x1) / 2;
  const top = y0 + bh * 0.3, bot = y1 - bh * 0.08;
  state.quad = [
    { x: cx - bw * 0.22, y: top },
    { x: cx + bw * 0.22, y: top },
    { x: cx + bw * 0.38, y: bot },
    { x: cx - bw * 0.38, y: bot },
  ];
  scheduleRender();
}
$('#resetQuad').addEventListener('click', resetQuad);

const compareBtn = $('#compare');
const startCompare = (e: Event) => { e.preventDefault(); state.comparing = true; scheduleRender(); };
const endCompare = () => { if (state.comparing) { state.comparing = false; scheduleRender(); } };
compareBtn.addEventListener('pointerdown', startCompare);
compareBtn.addEventListener('pointerup', endCompare);
compareBtn.addEventListener('pointerleave', endCompare);
compareBtn.addEventListener('pointercancel', endCompare);

$('#save').addEventListener('click', async () => {
  // Copy the rendered photo and stamp the name on the copy.
  const out = document.createElement('canvas');
  out.width = view.width; out.height = view.height;
  const ctx = out.getContext('2d')!;
  ctx.drawImage(view, 0, 0);
  drawLabel(ctx, out.width, out.height);
  const blob: Blob | null = await new Promise((r) => out.toBlob(r, 'image/jpeg', 0.92));
  if (!blob) return;
  const slug = (labelText.value.trim() || defaultLabel(state.swatchId))
    .toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 50) || 'sample';
  const name = `floor-${slug}.jpg`;
  const file = new File([blob], name, { type: 'image/jpeg' });
  // On phones the share sheet offers "Save image" to the camera roll.
  if (navigator.canShare?.({ files: [file] }) && matchMedia('(pointer: coarse)').matches) {
    try { await navigator.share({ files: [file] }); return; } catch { /* cancelled — fall back */ }
  }
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 2000);
});

// ---------------------------------------------------------------- rendering

let pending = false;
function scheduleRender() {
  if (pending) return;
  pending = true;
  requestAnimationFrame(() => { pending = false; render(); });
}

function render() {
  if (!state.photo) return;
  if (state.step === 'floor' && state.texture && !state.comparing) {
    if (!state.lighting || !state.coverage) {
      state.coverage = state.mask!.coverage();
      state.lighting = photoLighting(state.photo, state.coverage);
    }
    if (!state.output) state.output = new ImageData(state.photo.width, state.photo.height);
    renderFloor(state.photo, state.coverage, state.lighting, state.texture, {
      quad: state.quad,
      scale: +scale.value,
      rotationDeg: +rotation.value,
      shading: +shading.value,
      brightness: +brightness.value,
    }, state.output);
    vctx.putImageData(state.output, 0, 0);
  } else {
    vctx.putImageData(state.photo, 0, 0);
  }
  drawOverlay();
}

const tint = document.createElement('canvas');
/** Screen pixels → image pixels, so handles & lines look the same size at any zoom. */
const px = () => overlay.width / overlay.getBoundingClientRect().width || 1;

function drawOverlay() {
  if (!state.photo) return;
  const { width: w, height: h } = overlay;
  octx.clearRect(0, 0, w, h);
  const s = px();

  if (state.step === 'select' && state.mask) {
    // Orange tint over the current selection.
    tint.width = w; tint.height = h;
    const t = tint.getContext('2d')!;
    t.fillStyle = 'rgba(255,120,40,0.45)';
    t.fillRect(0, 0, w, h);
    t.globalCompositeOperation = 'destination-in';
    t.drawImage(state.mask.canvas, 0, 0);
    octx.drawImage(tint, 0, 0);

    if (state.outline.length) {
      octx.lineWidth = 2 * s;
      octx.strokeStyle = '#fff';
      octx.setLineDash([6 * s, 4 * s]);
      octx.beginPath();
      state.outline.forEach((p, i) => (i ? octx.lineTo(p.x, p.y) : octx.moveTo(p.x, p.y)));
      if (state.hover) octx.lineTo(state.hover.x, state.hover.y);
      octx.stroke();
      octx.setLineDash([]);
      state.outline.forEach((p, i) => {
        octx.beginPath();
        octx.arc(p.x, p.y, (i === 0 ? 8 : 5) * s, 0, Math.PI * 2);
        octx.fillStyle = i === 0 ? '#ff7828' : '#fff';
        octx.fill();
        octx.strokeStyle = '#000';
        octx.lineWidth = 1 * s;
        octx.stroke();
      });
    }
    if (state.tool === 'brush' && state.hover) {
      octx.beginPath();
      octx.arc(state.hover.x, state.hover.y, brushRadius(), 0, Math.PI * 2);
      octx.strokeStyle = state.mode === 'add' ? '#fff' : '#ff4d4d';
      octx.lineWidth = 2 * s;
      octx.stroke();
    }
  }

  if (state.step === 'floor' && showGuide.checked && state.quad.length === 4 && !state.comparing) {
    octx.lineWidth = 2 * s;
    octx.strokeStyle = 'rgba(255,255,255,0.9)';
    octx.setLineDash([8 * s, 5 * s]);
    octx.beginPath();
    state.quad.forEach((p, i) => (i ? octx.lineTo(p.x, p.y) : octx.moveTo(p.x, p.y)));
    octx.closePath();
    octx.stroke();
    octx.setLineDash([]);
    for (const p of state.quad) {
      octx.beginPath();
      octx.arc(p.x, p.y, 11 * s, 0, Math.PI * 2);
      octx.fillStyle = 'rgba(255,120,40,0.95)';
      octx.fill();
      octx.lineWidth = 2 * s;
      octx.strokeStyle = '#fff';
      octx.stroke();
    }
  }

  // Preview of the name tag exactly as it will appear on the saved image.
  if (state.step === 'floor' && !state.comparing) drawLabel(octx, w, h);
}

// ---------------------------------------------------------------- zoom & pan

const stage = $('#stage');
const viewport = new Viewport($('#canvasWrap'), () => {
  $('#zoomLabel').textContent = `${Math.round(viewport.z * 100)}%`;
  drawOverlay();
});
$('#zoomIn').addEventListener('click', () => viewport.zoomCentre(1.5));
$('#zoomOut').addEventListener('click', () => viewport.zoomCentre(1 / 1.5));
$('#zoomFit').addEventListener('click', () => viewport.reset());

stage.addEventListener('wheel', (e) => {
  if (!state.photo) return;
  e.preventDefault();
  // Trackpad pinch arrives as wheel + ctrlKey with small deltas.
  const k = e.ctrlKey ? 0.01 : 0.0015;
  viewport.zoomAt(e.clientX, e.clientY, Math.exp(-e.deltaY * k));
}, { passive: false });

let spaceDown = false;
const isTyping = (t: EventTarget | null) => t instanceof HTMLInputElement && t.type !== 'range' && t.type !== 'checkbox';
window.addEventListener('keydown', (e) => {
  if (!state.photo || isTyping(e.target)) return;
  if (e.code === 'Space') {
    if (!spaceDown) { spaceDown = true; stage.classList.add('grab'); }
    e.preventDefault();
  } else if (e.key === '+' || e.key === '=') viewport.zoomCentre(1.5);
  else if (e.key === '-' || e.key === '_') viewport.zoomCentre(1 / 1.5);
  else if (e.key === '0') viewport.reset();
});
window.addEventListener('keyup', (e) => {
  if (e.code === 'Space') { spaceDown = false; stage.classList.remove('grab'); }
});

/** Brush size is in screen pixels, so zooming in gives a finer brush. */
const brushRadius = () => (+brushSize.value / 2) * px();

// ---------------------------------------------------------------- pointer input
//
// One pointer:  wand / outline act on a *tap*; dragging instead pans the view.
//               brush paints; perspective corners drag; elsewhere drags pan.
// Two pointers: pinch to zoom + move (cancels whatever the first finger began).
// Space+drag or middle-button drag always pans.

function toImage(e: { clientX: number; clientY: number }): Pt {
  const r = overlay.getBoundingClientRect();
  return { x: ((e.clientX - r.left) / r.width) * overlay.width, y: ((e.clientY - r.top) / r.height) * overlay.height };
}

const pointers = new Map<number, { x: number; y: number }>();
let pinch: { dist: number; mid: { x: number; y: number } } | null = null;
let pan: { x: number; y: number } | null = null;
let tap: { x: number; y: number } | null = null;
let cornerOrig: Pt | null = null;
let gestureDone = false; // after a pinch, ignore the remaining finger until all lift
const TAP_SLOP = 8;

function pinchInfo() {
  const [a, b] = [...pointers.values()];
  return { dist: Math.hypot(a.x - b.x, a.y - b.y), mid: { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 } };
}

/** Undo whatever a first finger started when it turns out to be a pinch. */
function cancelToolAction() {
  if (state.brushing) {
    state.brushing = false;
    state.lastBrush = null;
    state.mask!.undo();
    maskChanged();
  }
  if (state.dragCorner >= 0 && cornerOrig) {
    state.quad[state.dragCorner] = cornerOrig;
    scheduleRender();
  }
  state.dragCorner = -1;
  tap = null;
  pan = null;
}

function startPan(e: PointerEvent) {
  pan = { x: e.clientX, y: e.clientY };
  stage.classList.add('grabbing');
}

stage.addEventListener('contextmenu', (e) => { if (state.photo) e.preventDefault(); });

stage.addEventListener('pointerdown', (e) => {
  if (!state.mask || (e.target as Element).closest('.zoom-ctl')) return;
  try { stage.setPointerCapture(e.pointerId); } catch { /* pointer already gone */ }
  pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });

  if (pointers.size === 2) {
    cancelToolAction();
    pinch = pinchInfo();
    gestureDone = true;
    return;
  }
  if (pointers.size > 2 || gestureDone) return;

  if (e.button === 1 || spaceDown) { e.preventDefault(); startPan(e); return; }
  if (e.button !== 0) return;

  const p = toImage(e);
  if (state.step === 'floor') {
    let best = -1, bestD = 28 * px(); // generous hit area for fingers
    if (showGuide.checked) {
      state.quad.forEach((q, i) => {
        const d = Math.hypot(q.x - p.x, q.y - p.y);
        if (d < bestD) { best = i; bestD = d; }
      });
    }
    state.dragCorner = best;
    if (best >= 0) cornerOrig = { ...state.quad[best] };
    else startPan(e);
    return;
  }

  if (state.step !== 'select') return;
  if (state.tool === 'brush') {
    state.mask.checkpoint();
    state.brushing = true;
    state.lastBrush = p;
    state.mask.brush(p, p, brushRadius(), state.mode);
    drawOverlay();
  } else {
    tap = { x: e.clientX, y: e.clientY }; // decide on pointerup: tap → act, drag → pan
  }
});

stage.addEventListener('pointermove', (e) => {
  if (!state.mask) return;
  const prev = pointers.get(e.pointerId);
  if (prev) pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });

  if (pinch && pointers.size === 2) {
    const now = pinchInfo();
    viewport.panBy(now.mid.x - pinch.mid.x, now.mid.y - pinch.mid.y);
    if (pinch.dist > 0) viewport.zoomAt(now.mid.x, now.mid.y, now.dist / pinch.dist);
    pinch = now;
    return;
  }

  if (tap && Math.hypot(e.clientX - tap.x, e.clientY - tap.y) > TAP_SLOP) {
    pan = { x: tap.x, y: tap.y };
    stage.classList.add('grabbing');
    tap = null;
  }
  if (pan) {
    viewport.panBy(e.clientX - pan.x, e.clientY - pan.y);
    pan = { x: e.clientX, y: e.clientY };
    return;
  }

  const p = toImage(e);
  state.hover = p;
  if (state.step === 'floor' && state.dragCorner >= 0) {
    state.quad[state.dragCorner] = p;
    scheduleRender();
    return;
  }
  if (state.brushing && state.lastBrush) {
    state.mask.brush(state.lastBrush, p, brushRadius(), state.mode);
    state.lastBrush = p;
  }
  if (state.step === 'select') drawOverlay();
});

function endPointer(e: PointerEvent) {
  if (!pointers.delete(e.pointerId)) return;
  if (pinch) { if (pointers.size < 2) pinch = null; }
  else if (tap && e.type === 'pointerup') {
    const p = toImage({ clientX: tap.x, clientY: tap.y });
    if (state.tool === 'wand') {
      document.body.style.cursor = 'progress';
      // Let the cursor update before the (brief) fill runs.
      setTimeout(() => {
        state.mask!.wand(p, +tolerance.value, state.mode);
        document.body.style.cursor = '';
        maskChanged();
      }, 0);
    } else if (state.tool === 'outline') {
      p.x = Math.min(overlay.width, Math.max(0, p.x)); // let points snap to the photo edge
      p.y = Math.min(overlay.height, Math.max(0, p.y));
      const first = state.outline[0];
      if (first && state.outline.length >= 3 && Math.hypot(first.x - p.x, first.y - p.y) < 16 * px()) closeOutline();
      else { state.outline.push(p); drawOverlay(); }
    }
  }
  if (state.brushing) { state.brushing = false; state.lastBrush = null; maskChanged(); }
  tap = null;
  pan = null;
  state.dragCorner = -1;
  stage.classList.remove('grabbing');
  if (pointers.size === 0) gestureDone = false;
}
stage.addEventListener('pointerup', endPointer);
stage.addEventListener('pointercancel', endPointer);
stage.addEventListener('pointerleave', () => { state.hover = null; if (state.step === 'select') drawOverlay(); });

window.addEventListener('resize', () => viewport.reset());

// ---------------------------------------------------------------- init

buildSwatchGrid();
setTool('wand');
