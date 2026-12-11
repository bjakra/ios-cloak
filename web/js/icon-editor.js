/**
 * icon-editor.js — App icon photo editor modal for iOS Cloak (zero-build ES module).
 *
 *   import { openIconEditor } from './icon-editor.js';
 *   const file = await openIconEditor(pickedFile, { appName: 'Chess', initialBg: '#ffffff' });
 *   // file: 1024×1024 opaque PNG File ("edited-icon.png"), or null if cancelled
 *
 * Features
 *  - Auto-trim / smart crop: trims transparent or uniform-colour margins
 *    (tolerance + padding) and centres the subject in a 1:1 square
 *  - Manual crop: draggable / resizable crop box (square lock or free-form snip),
 *    zoom slider, pinch & wheel zoom, rotate 90° L/R, flip H/V, iOS squircle overlay
 *  - Drawing: brush, eraser (paints the background colour), line, rectangle,
 *    ellipse, colour + size, background colour (white, black, custom, eyedropper)
 *  - Undo / redo / reset, keyboard shortcuts, pointer + touch (iPhone Safari)
 *
 * The pure geometry / pixel helpers are exported for unit testing in Node; the
 * DOM part is only touched when openIconEditor() is called.
 */

import { encodePng } from './icon.js';

/** Output edge length in pixels. Drawing ops are stored in this coordinate space. */
export const OUTPUT_SIZE = 1024;
/** Decoded sources are downscaled to at most this edge length. */
const MAX_WORKING_SIDE = 2048;

/* ========================================================================== */
/* Pure helpers (unit-tested)                                                 */
/* ========================================================================== */

export const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

/**
 * Normalise a CSS hex colour to "#rrggbb" (lower-case). Returns null if invalid.
 * @param {string} hex
 */
export function normalizeHex(hex) {
  if (typeof hex !== 'string') return null;
  let h = hex.trim().replace(/^#/, '');
  if (/^[0-9a-f]{3}$/i.test(h)) h = h.split('').map((c) => c + c).join('');
  if (/^[0-9a-f]{8}$/i.test(h)) h = h.slice(0, 6);
  if (!/^[0-9a-f]{6}$/i.test(h)) return null;
  return '#' + h.toLowerCase();
}

/** @param {string} hex */
export function hexToRgb(hex) {
  const h = normalizeHex(hex) || '#ffffff';
  return [parseInt(h.slice(1, 3), 16), parseInt(h.slice(3, 5), 16), parseInt(h.slice(5, 7), 16)];
}

export function rgbToHex(r, g, b) {
  return '#' + [r, g, b].map((v) => clamp(Math.round(v), 0, 255).toString(16).padStart(2, '0')).join('');
}

/**
 * Find the bounding box of the "subject" of an image by treating transparent or
 * uniform-colour margins as background.
 *
 * Background reference is detected from the four corners:
 *  - if at least two corners are (nearly) transparent, background = transparency
 *  - otherwise background = the corner colour shared by most corners
 * A pixel is background when its alpha ≤ threshold, or (in colour mode) every RGB
 * channel differs from the reference by ≤ threshold, where
 * threshold = tolerance% × 255.
 *
 * @param {Uint8Array | Uint8ClampedArray} data RGBA pixels
 * @param {number} width
 * @param {number} height
 * @param {{ tolerance?: number }} [opts] tolerance in percent (0–100)
 * @returns {{ x: number, y: number, w: number, h: number, mode: 'transparent' | 'color', color: number[] | null } | null}
 *   null when the whole image is background.
 */
export function computeTrimBounds(data, width, height, opts = {}) {
  if (!(width > 0 && height > 0)) return null;
  const tol = clamp(Number(opts.tolerance ?? 10), 0, 100);
  const t = Math.round((tol / 100) * 255);
  const px = (x, y) => {
    const i = (y * width + x) * 4;
    return [data[i], data[i + 1], data[i + 2], data[i + 3]];
  };
  const corners = [px(0, 0), px(width - 1, 0), px(0, height - 1), px(width - 1, height - 1)];
  const close = (a, b) => Math.abs(a[0] - b[0]) <= t && Math.abs(a[1] - b[1]) <= t && Math.abs(a[2] - b[2]) <= t;

  let mode = 'color';
  let ref = null;
  if (corners.filter((c) => c[3] <= t).length >= 2) {
    mode = 'transparent';
  } else {
    let best = -1;
    for (const c of corners) {
      if (c[3] <= t) continue;
      const votes = corners.filter((o) => o[3] > t && close(c, o)).length;
      if (votes > best) {
        best = votes;
        ref = c;
      }
    }
  }

  const isBg = (i) => {
    const a = data[i + 3];
    if (a <= t) return true;
    if (mode === 'transparent') return false;
    return Math.abs(data[i] - ref[0]) <= t && Math.abs(data[i + 1] - ref[1]) <= t && Math.abs(data[i + 2] - ref[2]) <= t;
  };

  let minX = width;
  let minY = height;
  let maxX = -1;
  let maxY = -1;
  for (let y = 0; y < height; y++) {
    let row = y * width * 4;
    for (let x = 0; x < width; x++, row += 4) {
      if (isBg(row)) continue;
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
    }
  }
  if (maxX < 0) return null;
  return { x: minX, y: minY, w: maxX - minX + 1, h: maxY - minY + 1, mode, color: ref ? ref.slice(0, 3) : null };
}

/**
 * Square crop centred on a subject box with padding (percent of the subject's
 * larger side, on each side). May extend outside the image; the editor fills
 * that area with the background colour.
 * @param {{ x: number, y: number, w: number, h: number }} bounds
 * @param {number} paddingPct 0–100
 */
export function squareAround(bounds, paddingPct = 0) {
  const side0 = Math.max(bounds.w, bounds.h);
  const side = side0 * (1 + (2 * Math.max(0, paddingPct)) / 100);
  const cx = bounds.x + bounds.w / 2;
  const cy = bounds.y + bounds.h / 2;
  return { x: cx - side / 2, y: cy - side / 2, w: side, h: side };
}

/** Largest centred square (cover fit). */
export function coverSquare(width, height) {
  const s = Math.min(width, height);
  return { x: (width - s) / 2, y: (height - s) / 2, w: s, h: s };
}

/** Smallest centred square that contains the whole image (contain fit). */
export function containSquare(width, height) {
  const s = Math.max(width, height);
  return { x: (width - s) / 2, y: (height - s) / 2, w: s, h: s };
}

/**
 * Fit a w×h rectangle inside a size×size square, centred (contain).
 * @returns {{ x: number, y: number, w: number, h: number }}
 */
export function containRect(w, h, size) {
  const s = size / Math.max(w, h);
  const dw = w * s;
  const dh = h * s;
  return { x: (size - dw) / 2, y: (size - dh) / 2, w: dw, h: dh };
}

/**
 * Map a crop rectangle (which may extend beyond the image) onto a destination
 * rectangle, returning drawImage() arguments for the part that overlaps the
 * image. Avoids out-of-bounds source rects, which some Safari versions mishandle.
 * @returns {{ sx: number, sy: number, sw: number, sh: number, dx: number, dy: number, dw: number, dh: number } | null}
 */
export function mapCropToDest(crop, imgW, imgH, dest) {
  const x0 = Math.max(0, crop.x);
  const y0 = Math.max(0, crop.y);
  const x1 = Math.min(imgW, crop.x + crop.w);
  const y1 = Math.min(imgH, crop.y + crop.h);
  if (x1 <= x0 || y1 <= y0) return null;
  const kx = dest.w / crop.w;
  const ky = dest.h / crop.h;
  return {
    sx: x0,
    sy: y0,
    sw: x1 - x0,
    sh: y1 - y0,
    dx: dest.x + (x0 - crop.x) * kx,
    dy: dest.y + (y0 - crop.y) * ky,
    dw: (x1 - x0) * kx,
    dh: (y1 - y0) * ky,
  };
}

/**
 * Resize a crop rectangle by dragging one of its handles.
 * @param {{ x: number, y: number, w: number, h: number }} r rectangle at drag start
 * @param {'n'|'s'|'e'|'w'|'ne'|'nw'|'se'|'sw'} handle
 * @param {number} dx pointer delta in image pixels
 * @param {number} dy
 * @param {{ square?: boolean, minSize?: number }} [opts]
 */
export function resizeCrop(r, handle, dx, dy, opts = {}) {
  const square = !!opts.square;
  const minSize = opts.minSize ?? 8;
  let x0 = r.x;
  let y0 = r.y;
  let x1 = r.x + r.w;
  let y1 = r.y + r.h;
  if (handle.includes('w')) x0 = Math.min(x0 + dx, x1 - minSize);
  if (handle.includes('e')) x1 = Math.max(x1 + dx, x0 + minSize);
  if (handle.includes('n')) y0 = Math.min(y0 + dy, y1 - minSize);
  if (handle.includes('s')) y1 = Math.max(y1 + dy, y0 + minSize);
  if (!square) return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };

  const horiz = /[ew]/.test(handle);
  const vert = /[ns]/.test(handle);
  let side;
  if (horiz && vert) side = Math.max(x1 - x0, y1 - y0);
  else if (horiz) side = x1 - x0;
  else side = y1 - y0;
  side = Math.max(side, minSize);
  // Anchor the opposite edge/corner; centre the free axis for edge handles
  const nx = horiz ? (handle.includes('w') ? r.x + r.w - side : r.x) : r.x + r.w / 2 - side / 2;
  const ny = vert ? (handle.includes('n') ? r.y + r.h - side : r.y) : r.y + r.h / 2 - side / 2;
  return { x: nx, y: ny, w: side, h: side };
}

/**
 * Keep a crop usable: clamp its size and keep its centre over the image.
 * @param {{ x: number, y: number, w: number, h: number }} r
 * @param {number} imgW
 * @param {number} imgH
 * @param {{ square?: boolean, minSize?: number, maxScale?: number }} [opts]
 */
export function constrainCrop(r, imgW, imgH, opts = {}) {
  const minSize = opts.minSize ?? 8;
  const maxSide = Math.max(imgW, imgH) * (opts.maxScale ?? 4);
  let w = clamp(r.w, minSize, maxSide);
  let h = clamp(r.h, minSize, maxSide);
  if (opts.square) w = h = clamp(Math.max(w, h), minSize, maxSide);
  const cx = clamp(r.x + r.w / 2, 0, imgW);
  const cy = clamp(r.y + r.h / 2, 0, imgH);
  return { x: cx - w / 2, y: cy - h / 2, w, h };
}

/** Make a rectangle square around its centre, using its larger side. */
export function toSquare(r) {
  const s = Math.max(r.w, r.h);
  return { x: r.x + r.w / 2 - s / 2, y: r.y + r.h / 2 - s / 2, w: s, h: s };
}

/**
 * Zoom level of a crop relative to the cover-fit square (1 = cover, 2 = 2× in).
 * @param {{ w: number, h: number }} r
 * @param {number} refSide usually min(imgW, imgH)
 */
export function cropZoom(r, refSide) {
  return refSide / Math.max(r.w, r.h);
}

/** Scale a crop about its centre so that cropZoom() === zoom. */
export function zoomCrop(r, zoom, refSide) {
  const f = refSide / zoom / Math.max(r.w, r.h);
  const w = r.w * f;
  const h = r.h * f;
  return { x: r.x + r.w / 2 - w / 2, y: r.y + r.h / 2 - h / 2, w, h };
}

/**
 * Transform a rectangle together with its image (rotate 90° / flip).
 * @param {{ x: number, y: number, w: number, h: number }} r
 * @param {number} W image width before the transform
 * @param {number} H image height before the transform
 * @param {'rotateCW'|'rotateCCW'|'flipH'|'flipV'} op
 * @returns {{ rect: { x: number, y: number, w: number, h: number }, width: number, height: number }}
 */
export function transformRect(r, W, H, op) {
  switch (op) {
    case 'rotateCW':
      return { rect: { x: H - r.y - r.h, y: r.x, w: r.h, h: r.w }, width: H, height: W };
    case 'rotateCCW':
      return { rect: { x: r.y, y: W - r.x - r.w, w: r.h, h: r.w }, width: H, height: W };
    case 'flipH':
      return { rect: { x: W - r.x - r.w, y: r.y, w: r.w, h: r.h }, width: W, height: H };
    case 'flipV':
      return { rect: { x: r.x, y: H - r.y - r.h, w: r.w, h: r.h }, width: W, height: H };
    default:
      throw new Error(`Unknown transform ${op}`);
  }
}

/** Transform a point in a size×size square (used for drawing ops). */
export function transformPoint(x, y, size, op) {
  switch (op) {
    case 'rotateCW':
      return [size - y, x];
    case 'rotateCCW':
      return [y, size - x];
    case 'flipH':
      return [size - x, y];
    case 'flipV':
      return [x, size - y];
    default:
      throw new Error(`Unknown transform ${op}`);
  }
}

/** Return a transformed copy of a drawing op (output-space coordinates). */
export function transformOp(op, operation, size = OUTPUT_SIZE) {
  if (op.points) {
    const points = [];
    for (let i = 0; i < op.points.length; i += 2) points.push(...transformPoint(op.points[i], op.points[i + 1], size, operation));
    return { ...op, points };
  }
  const [x0, y0] = transformPoint(op.x0, op.y0, size, operation);
  const [x1, y1] = transformPoint(op.x1, op.y1, size, operation);
  return { ...op, x0, y0, x1, y1 };
}

/**
 * Next rotation/flip state after a screen-space operation. Rendering applies
 * the flips first, then the rotation, so on a 90°/270° rotation a horizontal
 * flip on screen is a vertical flip of the source.
 * @param {{ rotation: number, flipH: boolean, flipV: boolean }} t
 * @param {'rotateCW'|'rotateCCW'|'flipH'|'flipV'} op
 */
export function nextOrientation(t, op) {
  const sideways = t.rotation % 180 !== 0;
  switch (op) {
    case 'rotateCW':
      return { ...t, rotation: (t.rotation + 90) % 360 };
    case 'rotateCCW':
      return { ...t, rotation: (t.rotation + 270) % 360 };
    case 'flipH':
      return sideways ? { ...t, flipV: !t.flipV } : { ...t, flipH: !t.flipH };
    case 'flipV':
      return sideways ? { ...t, flipH: !t.flipH } : { ...t, flipV: !t.flipV };
    default:
      throw new Error(`Unknown transform ${op}`);
  }
}

/**
 * Which part of a crop box a point hits.
 * @param {{ x: number, y: number, w: number, h: number }} r box in view coordinates
 * @param {number} px
 * @param {number} py
 * @param {number} tol hit radius in view units
 * @returns {'nw'|'ne'|'sw'|'se'|'n'|'s'|'e'|'w'|'move'|null}
 */
export function hitTestCrop(r, px, py, tol) {
  const x1 = r.x + r.w;
  const y1 = r.y + r.h;
  const nearL = Math.abs(px - r.x) <= tol;
  const nearR = Math.abs(px - x1) <= tol;
  const nearT = Math.abs(py - r.y) <= tol;
  const nearB = Math.abs(py - y1) <= tol;
  const inX = px >= r.x - tol && px <= x1 + tol;
  const inY = py >= r.y - tol && py <= y1 + tol;
  if (!inX || !inY) return null;
  if (nearT && nearL) return 'nw';
  if (nearT && nearR) return 'ne';
  if (nearB && nearL) return 'sw';
  if (nearB && nearR) return 'se';
  // Edge handles only away from the corners, and only if the box is big enough
  if (nearT) return 'n';
  if (nearB) return 's';
  if (nearL) return 'w';
  if (nearR) return 'e';
  if (px > r.x && px < x1 && py > r.y && py < y1) return 'move';
  return null;
}

/**
 * Scale + offset to fit a content rect into a viewport with a margin.
 * @returns {{ scale: number, ox: number, oy: number }} view = content * scale + offset
 */
export function fitView(content, viewW, viewH, margin = 16) {
  const aw = Math.max(1, viewW - 2 * margin);
  const ah = Math.max(1, viewH - 2 * margin);
  const scale = Math.min(aw / content.w, ah / content.h);
  return {
    scale,
    ox: (viewW - content.w * scale) / 2 - content.x * scale,
    oy: (viewH - content.h * scale) / 2 - content.y * scale,
  };
}

/** Bounding box of two rectangles. */
export function unionRect(a, b) {
  const x = Math.min(a.x, b.x);
  const y = Math.min(a.y, b.y);
  return { x, y, w: Math.max(a.x + a.w, b.x + b.w) - x, h: Math.max(a.y + a.h, b.y + b.h) - y };
}

/**
 * Points of a superellipse |x|^n + |y|^n = r^n — a close approximation of the
 * iOS app icon "squircle" (n ≈ 5).
 * @returns {number[]} flat [x0, y0, x1, y1, ...]
 */
export function squirclePoints(cx, cy, r, n = 5, steps = 120) {
  const pts = [];
  for (let i = 0; i < steps; i++) {
    const t = (i / steps) * Math.PI * 2;
    const c = Math.cos(t);
    const s = Math.sin(t);
    pts.push(cx + r * Math.sign(c) * Math.abs(c) ** (2 / n), cy + r * Math.sign(s) * Math.abs(s) ** (2 / n));
  }
  return pts;
}

/**
 * Bounded undo/redo history of immutable snapshots.
 */
export class HistoryStack {
  /**
   * @param {any} initial
   * @param {{ limit?: number, equals?: (a: any, b: any) => boolean }} [opts]
   */
  constructor(initial, opts = {}) {
    this.limit = opts.limit ?? 100;
    this.equals = opts.equals ?? ((a, b) => a === b);
    this.past = [];
    this.present = initial;
    this.future = [];
  }

  get canUndo() {
    return this.past.length > 0;
  }

  get canRedo() {
    return this.future.length > 0;
  }

  /** Record a new state. Returns false (and records nothing) if it equals the present. */
  push(state) {
    if (this.equals(state, this.present)) return false;
    this.past.push(this.present);
    if (this.past.length > this.limit) this.past.splice(0, this.past.length - this.limit);
    this.present = state;
    this.future = [];
    return true;
  }

  /** @returns the restored state, or undefined if there is nothing to undo */
  undo() {
    if (!this.past.length) return undefined;
    this.future.push(this.present);
    this.present = this.past.pop();
    return this.present;
  }

  /** @returns the restored state, or undefined if there is nothing to redo */
  redo() {
    if (!this.future.length) return undefined;
    this.past.push(this.present);
    this.present = this.future.pop();
    return this.present;
  }

  /** Forget all history and start over from `state`. */
  clear(state) {
    this.past = [];
    this.future = [];
    this.present = state;
  }
}

/* ========================================================================== */
/* DOM / Canvas editor                                                        */
/* ========================================================================== */

const SVG = {
  close: '<path d="M6 6l12 12M18 6L6 18"/>',
  undo: '<path d="M9 14L4 9l5-5"/><path d="M4 9h10.5a5.5 5.5 0 010 11H11"/>',
  redo: '<path d="M15 14l5-5-5-5"/><path d="M20 9H9.5a5.5 5.5 0 000 11H13"/>',
  reset: '<path d="M4 12a8 8 0 108-8 8.5 8.5 0 00-6 2.5L4 8.5"/><path d="M4 4v4.5h4.5"/>',
  rotL: '<path d="M4 8.5V4m0 4.5h4.5"/><path d="M4.6 8.5A8 8 0 1112 20"/>',
  rotR: '<path d="M20 8.5V4m0 4.5h-4.5"/><path d="M19.4 8.5A8 8 0 1012 20"/>',
  flipH: '<path d="M12 3v18"/><path d="M8.5 7L3 17h5.5V7z"/><path d="M15.5 7L21 17h-5.5V7z"/>',
  flipV: '<path d="M3 12h18"/><path d="M7 8.5L17 3V8.5H7z"/><path d="M7 15.5L17 21v-5.5H7z"/>',
  trim: '<path d="M7 3v14h14"/><path d="M3 7h14v14"/><path d="M10.5 10.5h3v3h-3z"/>',
  fit: '<rect x="4" y="4" width="16" height="16" rx="2"/><path d="M9 9h6v6H9z"/>',
  fill: '<rect x="4" y="4" width="16" height="16" rx="2"/><path d="M4 9h16M4 15h16"/>',
  brush: '<path d="M4 20c2.5 0 4.5-1.5 4.5-4a2.5 2.5 0 012.5-2.5"/><path d="M11 13.5L19.5 5a1.8 1.8 0 012.5 2.5L13.5 16"/><path d="M8.5 16a2.5 2.5 0 112.5-2.5"/>',
  eraser: '<path d="M8 20h12"/><path d="M5.5 15.5l9-9a2 2 0 012.8 0l2.2 2.2a2 2 0 010 2.8L12 19H8.5l-3-3a.7.7 0 010-.5z"/><path d="M9.5 11.5l5 5"/>',
  line: '<path d="M5 19L19 5"/><circle cx="5" cy="19" r="1.5"/><circle cx="19" cy="5" r="1.5"/>',
  rect: '<rect x="4" y="6" width="16" height="12" rx="1.5"/>',
  ellipse: '<ellipse cx="12" cy="12" rx="8.5" ry="6.5"/>',
  dropper: '<path d="M14.5 5.5l4 4"/><path d="M17 3.5a2.1 2.1 0 013 3L17.5 9l-3-3L17 3.5z"/><path d="M15.5 8.5L7 17l-3 1 1-3 8.5-8.5"/>',
  mask: '<path d="M12 3.5c6.8 0 8.5 1.7 8.5 8.5s-1.7 8.5-8.5 8.5S3.5 18.8 3.5 12 5.2 3.5 12 3.5z"/>',
};

const icon = (name) => `<svg class="ice-svg" viewBox="0 0 24 24" aria-hidden="true">${SVG[name]}</svg>`;

const BRUSH_SWATCHES = ['#000000', '#ffffff', '#ff3b30', '#ff9500', '#ffcc00', '#34c759', '#0a84ff', '#5e5ce6', '#ff2d55'];

const escapeHtml = (s) =>
  String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

let uid = 0;

function makeCanvas(w, h) {
  const c = document.createElement('canvas');
  c.width = Math.max(1, Math.round(w));
  c.height = Math.max(1, Math.round(h));
  return c;
}

async function decodeImage(blob) {
  if (typeof createImageBitmap === 'function') {
    try {
      return await createImageBitmap(blob);
    } catch {
      /* fall back to <img> (e.g. SVG, older Safari) */
    }
  }
  const url = URL.createObjectURL(blob);
  try {
    const img = new Image();
    img.decoding = 'async';
    img.src = url;
    await img.decode();
    return img;
  } finally {
    // revoke after the image has been decoded
    setTimeout(() => URL.revokeObjectURL(url), 0);
  }
}

/** Decode a File/Blob into a canvas no larger than MAX_WORKING_SIDE. */
async function loadSource(blob) {
  let img;
  try {
    img = await decodeImage(blob);
  } catch {
    throw new Error('This image could not be opened. Please choose a PNG, JPEG, WebP or HEIC (on Safari) image.');
  }
  const w0 = img.naturalWidth || img.width;
  const h0 = img.naturalHeight || img.height;
  if (!w0 || !h0) throw new Error('This image appears to be empty.');
  const k = Math.min(1, MAX_WORKING_SIDE / Math.max(w0, h0));
  const c = makeCanvas(w0 * k, h0 * k);
  const ctx = c.getContext('2d');
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(img, 0, 0, c.width, c.height);
  if (typeof img.close === 'function') img.close();
  return c;
}

function ensureStylesheet() {
  if (typeof document === 'undefined') return Promise.resolve();
  const existing = [...document.querySelectorAll('link[rel="stylesheet"]')].find((l) => /icon-editor\.css(\?|$)/.test(l.getAttribute('href') || ''));
  if (existing) return Promise.resolve();
  const link = document.createElement('link');
  link.rel = 'stylesheet';
  link.href = new URL('../css/icon-editor.css', import.meta.url).href;
  return new Promise((resolve) => {
    const done = () => resolve();
    link.addEventListener('load', done, { once: true });
    link.addEventListener('error', done, { once: true });
    setTimeout(done, 1500);
    document.head.appendChild(link);
  });
}

/** Trace a squircle path (no beginPath) */
function squirclePath(ctx, cx, cy, r) {
  const pts = squirclePoints(cx, cy, r);
  ctx.moveTo(pts[0], pts[1]);
  for (let i = 2; i < pts.length; i += 2) ctx.lineTo(pts[i], pts[i + 1]);
  ctx.closePath();
}

/** Render one drawing op (output-space coordinates; caller sets the transform). */
function drawOp(ctx, op, bg) {
  ctx.save();
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  const color = op.type === 'erase' ? bg : op.color;
  ctx.strokeStyle = color;
  ctx.fillStyle = color;
  ctx.lineWidth = op.size;
  if (op.type === 'stroke' || op.type === 'erase') {
    const p = op.points;
    if (p.length === 2) {
      ctx.beginPath();
      ctx.arc(p[0], p[1], op.size / 2, 0, Math.PI * 2);
      ctx.fill();
    } else {
      ctx.beginPath();
      ctx.moveTo(p[0], p[1]);
      // smooth the polyline with quadratic curves through midpoints
      for (let i = 2; i < p.length - 2; i += 2) {
        const mx = (p[i] + p[i + 2]) / 2;
        const my = (p[i + 1] + p[i + 3]) / 2;
        ctx.quadraticCurveTo(p[i], p[i + 1], mx, my);
      }
      ctx.lineTo(p[p.length - 2], p[p.length - 1]);
      ctx.stroke();
    }
  } else if (op.type === 'line') {
    ctx.beginPath();
    ctx.moveTo(op.x0, op.y0);
    ctx.lineTo(op.x1, op.y1);
    ctx.stroke();
  } else if (op.type === 'rect' || op.type === 'ellipse') {
    const x = Math.min(op.x0, op.x1);
    const y = Math.min(op.y0, op.y1);
    const w = Math.abs(op.x1 - op.x0);
    const h = Math.abs(op.y1 - op.y0);
    ctx.beginPath();
    if (op.type === 'rect') ctx.rect(x, y, w, h);
    else ctx.ellipse(x + w / 2, y + h / 2, Math.max(0.5, w / 2), Math.max(0.5, h / 2), 0, 0, Math.PI * 2);
    if (op.fill) ctx.fill();
    else ctx.stroke();
  }
  ctx.restore();
}

/** Render the base image for an orientation (flip first, then rotate). */
function renderBase(src, t) {
  const sideways = t.rotation % 180 !== 0;
  const W = sideways ? src.height : src.width;
  const H = sideways ? src.width : src.height;
  const c = makeCanvas(W, H);
  const ctx = c.getContext('2d');
  ctx.translate(W / 2, H / 2);
  ctx.rotate((t.rotation * Math.PI) / 180);
  ctx.scale(t.flipH ? -1 : 1, t.flipV ? -1 : 1);
  ctx.drawImage(src, -src.width / 2, -src.height / 2);
  return c;
}

/** Where the crop lands inside the output square. */
function cropDest(crop) {
  return containRect(crop.w, crop.h, OUTPUT_SIZE);
}

/** Compose the final icon at `size` px into ctx (origin at 0,0). */
function composeOutput(ctx, size, state, base, extraOp) {
  ctx.save();
  ctx.fillStyle = state.bg;
  ctx.fillRect(0, 0, size, size);
  const k = size / OUTPUT_SIZE;
  const m = mapCropToDest(state.crop, base.width, base.height, cropDest(state.crop));
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  if (m) ctx.drawImage(base, m.sx, m.sy, m.sw, m.sh, m.dx * k, m.dy * k, m.dw * k, m.dh * k);
  ctx.scale(k, k);
  for (const op of state.ops) drawOp(ctx, op, state.bg);
  if (extraOp) drawOp(ctx, extraOp, state.bg);
  ctx.restore();
}

function cloneState(s) {
  return { ...s, crop: { ...s.crop }, ops: s.ops.slice() };
}

function statesEqual(a, b) {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.rotation === b.rotation &&
    a.flipH === b.flipH &&
    a.flipV === b.flipV &&
    a.square === b.square &&
    a.bg === b.bg &&
    a.ops.length === b.ops.length &&
    a.ops.every((op, i) => op === b.ops[i]) &&
    Math.abs(a.crop.x - b.crop.x) < 1e-6 &&
    Math.abs(a.crop.y - b.crop.y) < 1e-6 &&
    Math.abs(a.crop.w - b.crop.w) < 1e-6 &&
    Math.abs(a.crop.h - b.crop.h) < 1e-6
  );
}

function buildMarkup(id, appName) {
  const title = appName ? `Edit icon <span class="ice-title__app">for “${escapeHtml(appName)}”</span>` : 'Edit icon';
  const tool = (name, label, svg, pressed = false) =>
    `<button type="button" class="ice-tool" data-tool="${name}" aria-pressed="${pressed}" title="${label}">${icon(svg)}<span>${label}</span></button>`;
  return `
<div class="ice-dialog" role="dialog" aria-modal="true" aria-labelledby="${id}-title" tabindex="-1">
  <header class="ice-header">
    <h2 class="ice-title" id="${id}-title">${title}</h2>
    <button type="button" class="ice-iconbtn" data-act="cancel" aria-label="Close editor" title="Close (Esc)">${icon('close')}</button>
  </header>
  <div class="ice-body">
    <div class="ice-stage" data-stage>
      <canvas class="ice-canvas" data-canvas aria-label="Icon editing canvas" role="img"></canvas>
      <div class="ice-stage__bar">
        <button type="button" class="ice-chip" data-act="mask" aria-pressed="true" title="Show the iOS icon shape">${icon('mask')}<span>iOS mask</span></button>
      </div>
      <p class="ice-stage__hint" data-hint></p>
      <div class="ice-toast" data-toast role="status" aria-live="polite"></div>
    </div>
    <aside class="ice-panel">
      <div class="ice-preview">
        <canvas class="ice-preview__canvas" data-preview width="152" height="152" aria-label="Icon preview" role="img"></canvas>
        <div class="ice-preview__text"><strong>Preview</strong><span>1024 × 1024 PNG, opaque</span></div>
      </div>
      <div class="ice-tabs" role="tablist" aria-label="Editor tools">
        <button type="button" role="tab" class="ice-tab" id="${id}-tab-crop" data-tab="crop" aria-selected="true" aria-controls="${id}-pane-crop">Crop</button>
        <button type="button" role="tab" class="ice-tab" id="${id}-tab-draw" data-tab="draw" aria-selected="false" aria-controls="${id}-pane-draw" tabindex="-1">Draw</button>
        <button type="button" role="tab" class="ice-tab" id="${id}-tab-bg" data-tab="bg" aria-selected="false" aria-controls="${id}-pane-bg" tabindex="-1">Background</button>
      </div>

      <section class="ice-pane" data-pane="crop" id="${id}-pane-crop" role="tabpanel" aria-labelledby="${id}-tab-crop">
        <div class="ice-group">
          <div class="ice-group__head"><h3>Smart crop</h3></div>
          <label class="ice-range">
            <span>Tolerance <output data-out="tolerance"></output></span>
            <input type="range" min="0" max="60" step="1" value="10" data-input="tolerance">
          </label>
          <label class="ice-range">
            <span>Padding <output data-out="padding"></output></span>
            <input type="range" min="0" max="40" step="1" value="8" data-input="padding">
          </label>
          <button type="button" class="ice-btn ice-btn--accent ice-btn--block" data-act="trim">${icon('trim')}<span>Auto-trim &amp; center</span></button>
          <p class="ice-note">Removes transparent or solid-colour margins and centres the subject in a square.</p>
        </div>
        <div class="ice-group">
          <div class="ice-group__head"><h3>Crop</h3></div>
          <div class="ice-seg" role="radiogroup" aria-label="Crop shape">
            <button type="button" class="ice-seg__btn" role="radio" data-aspect="square" aria-checked="true">Square 1:1</button>
            <button type="button" class="ice-seg__btn" role="radio" data-aspect="free" aria-checked="false">Free snip</button>
          </div>
          <label class="ice-range">
            <span>Zoom <output data-out="zoom"></output></span>
            <input type="range" min="25" max="400" step="1" value="100" data-input="zoom">
          </label>
          <div class="ice-row">
            <button type="button" class="ice-btn" data-act="fit" title="Show the whole image">${icon('fit')}<span>Fit</span></button>
            <button type="button" class="ice-btn" data-act="fill" title="Fill the square">${icon('fill')}<span>Fill</span></button>
          </div>
          <div class="ice-row ice-row--4">
            <button type="button" class="ice-btn ice-btn--icon" data-act="rotateCCW" aria-label="Rotate left" title="Rotate left">${icon('rotL')}</button>
            <button type="button" class="ice-btn ice-btn--icon" data-act="rotateCW" aria-label="Rotate right" title="Rotate right">${icon('rotR')}</button>
            <button type="button" class="ice-btn ice-btn--icon" data-act="flipH" aria-label="Flip horizontally" title="Flip horizontally">${icon('flipH')}</button>
            <button type="button" class="ice-btn ice-btn--icon" data-act="flipV" aria-label="Flip vertically" title="Flip vertically">${icon('flipV')}</button>
          </div>
        </div>
      </section>

      <section class="ice-pane" data-pane="draw" id="${id}-pane-draw" role="tabpanel" aria-labelledby="${id}-tab-draw" hidden>
        <div class="ice-group">
          <div class="ice-group__head"><h3>Tool</h3></div>
          <div class="ice-tools">
            ${tool('brush', 'Brush', 'brush', true)}
            ${tool('eraser', 'Eraser', 'eraser')}
            ${tool('line', 'Line', 'line')}
            ${tool('rect', 'Rectangle', 'rect')}
            ${tool('ellipse', 'Circle', 'ellipse')}
          </div>
        </div>
        <div class="ice-group">
          <div class="ice-group__head"><h3>Colour</h3><input type="color" class="ice-color" data-input="brushColor" value="#000000" aria-label="Custom brush colour"></div>
          <div class="ice-swatches" data-swatches="brush">
            ${BRUSH_SWATCHES.map((c) => `<button type="button" class="ice-swatch" style="--c:${c}" data-color="${c}" aria-label="Colour ${c}" aria-pressed="false"></button>`).join('')}
          </div>
          <label class="ice-range">
            <span>Size <output data-out="size"></output></span>
            <input type="range" min="2" max="160" step="1" value="28" data-input="size">
          </label>
          <label class="ice-check"><input type="checkbox" data-input="fillShapes"><span>Fill rectangles &amp; circles</span></label>
          <p class="ice-note">The eraser paints with the background colour.</p>
        </div>
      </section>

      <section class="ice-pane" data-pane="bg" id="${id}-pane-bg" role="tabpanel" aria-labelledby="${id}-tab-bg" hidden>
        <div class="ice-group">
          <div class="ice-group__head"><h3>Background</h3><code class="ice-hex" data-bg-hex></code></div>
          <div class="ice-bgopts">
            <button type="button" class="ice-bgopt" data-bg="#ffffff" aria-pressed="false"><span class="ice-bgopt__sw" style="--c:#ffffff"></span>White</button>
            <button type="button" class="ice-bgopt" data-bg="#000000" aria-pressed="false"><span class="ice-bgopt__sw" style="--c:#000000"></span>Black</button>
            <label class="ice-bgopt" data-bg-custom><input type="color" data-input="bgColor" value="#ffffff" aria-label="Custom background colour"><span>Custom</span></label>
            <button type="button" class="ice-bgopt" data-act="eyedropper" aria-pressed="false">${icon('dropper')}<span>Eyedropper</span></button>
          </div>
          <p class="ice-note">iOS icons can’t be transparent: transparent areas and space around the crop are filled with this colour.</p>
        </div>
      </section>
    </aside>
  </div>
  <footer class="ice-footer">
    <div class="ice-footer__group">
      <button type="button" class="ice-btn ice-btn--icon" data-act="undo" aria-label="Undo" title="Undo (Ctrl/⌘+Z)" disabled>${icon('undo')}</button>
      <button type="button" class="ice-btn ice-btn--icon" data-act="redo" aria-label="Redo" title="Redo (Ctrl/⌘+Shift+Z)" disabled>${icon('redo')}</button>
      <button type="button" class="ice-btn" data-act="reset" title="Start over">${icon('reset')}<span>Reset</span></button>
    </div>
    <div class="ice-footer__group">
      <button type="button" class="ice-btn ice-btn--ghost" data-act="cancel">Cancel</button>
      <button type="button" class="ice-btn ice-btn--primary" data-act="apply">Apply</button>
    </div>
  </footer>
</div>`;
}

/**
 * Open the icon editor modal.
 * @param {File | Blob} sourceFile
 * @param {{ appName?: string, initialBg?: string }} [options]
 * @returns {Promise<File | null>} 1024×1024 opaque PNG (edited-icon.png) on Apply, null on Cancel/Escape
 */
export async function openIconEditor(sourceFile, options = {}) {
  if (typeof document === 'undefined') throw new Error('openIconEditor() requires a browser environment');
  if (!sourceFile || typeof sourceFile.arrayBuffer !== 'function') throw new TypeError('openIconEditor() expects a File or Blob');

  const [src] = await Promise.all([loadSource(sourceFile), ensureStylesheet()]);
  const id = `ice-${++uid}`;
  const initialBg = normalizeHex(options.initialBg || '') || '#ffffff';

  /* ---------------- DOM ---------------- */
  const root = document.createElement('div');
  root.className = 'ice-backdrop';
  root.innerHTML = buildMarkup(id, options.appName ? String(options.appName) : '');
  const $ = (sel) => root.querySelector(sel);
  const $$ = (sel) => [...root.querySelectorAll(sel)];
  const stage = $('[data-stage]');
  const canvas = $('[data-canvas]');
  const ctx = canvas.getContext('2d');
  const preview = $('[data-preview]');
  const pctx = preview.getContext('2d');
  const hint = $('[data-hint]');
  const toastEl = $('[data-toast]');
  const inputs = Object.fromEntries($$('[data-input]').map((n) => [n.dataset.input, n]));
  const outs = Object.fromEntries($$('[data-out]').map((n) => [n.dataset.out, n]));

  /* ---------------- State ---------------- */
  const initialState = () => {
    const c = coverSquare(src.width, src.height);
    return { rotation: 0, flipH: false, flipV: false, crop: c, square: true, bg: initialBg, ops: [] };
  };
  let state = initialState();
  const history = new HistoryStack(cloneState(state), { limit: 80, equals: statesEqual });
  let base = src; // rotation 0, no flips
  let baseKey = '0|false|false';

  const ui = {
    tab: 'crop',
    tool: 'brush',
    brushColor: '#000000',
    size: 28,
    fillShapes: false,
    mask: true,
    eyedropper: false,
    tolerance: 10,
    padding: 8,
    trimActive: false,
    busy: false,
    hintSeen: false, // hide the usage hint once the user has interacted with the canvas
  };

  // interaction state
  let drag = null; // { kind, ... }
  const pointers = new Map(); // pointerId -> {x, y}
  let liveOp = null;
  let frozenContent = null; // crop view content box frozen during drags
  let view = { scale: 1, ox: 0, oy: 0 };
  let dpr = 1;
  let rafId = 0;
  let outCache = null; // composed output canvas (OUTPUT_SIZE) for the current state
  let outCacheKey = null; // snapshot of the state outCache was rendered from
  let hover = null; // mouse position for the brush cursor (view coords)
  let lastTrimPushed = false;

  /* ---------------- Helpers ---------------- */
  const refSide = () => Math.min(base.width, base.height);
  const minCrop = () => Math.max(8, Math.min(base.width, base.height) * 0.02);
  const viewMode = () => (ui.tab === 'crop' ? 'crop' : 'output');

  function syncBase() {
    const key = `${state.rotation}|${state.flipH}|${state.flipV}`;
    if (key === baseKey) return;
    base = key === '0|false|false' ? src : renderBase(src, state);
    baseKey = key;
  }

  let toastTimer = 0;
  function toast(msg) {
    toastEl.textContent = msg;
    toastEl.classList.add('is-visible');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => toastEl.classList.remove('is-visible'), 2200);
  }

  /** Record the current state in the undo history. Returns true if it changed. */
  function commit() {
    const pushed = history.push(cloneState(state));
    syncControls();
    return pushed;
  }

  function restore(s) {
    state = cloneState(s);
    syncBase();
    ui.trimActive = false;
    syncControls();
    requestRender();
  }

  function getOutput() {
    if (outCache && outCacheKey && statesEqual(outCacheKey, state)) return outCache;
    const c = outCache || makeCanvas(OUTPUT_SIZE, OUTPUT_SIZE);
    composeOutput(c.getContext('2d', { willReadFrequently: true }), OUTPUT_SIZE, state, base, null);
    outCache = c;
    outCacheKey = cloneState(state);
    return c;
  }

  /* ---------------- Controls sync ---------------- */
  function syncControls() {
    $('[data-act="undo"]').disabled = !history.canUndo;
    $('[data-act="redo"]').disabled = !history.canRedo;
    for (const b of $$('[data-aspect]')) b.setAttribute('aria-checked', String((b.dataset.aspect === 'square') === state.square));
    const zoom = Math.round(cropZoom(state.crop, refSide()) * 100);
    inputs.zoom.value = String(clamp(zoom, 25, 400));
    outs.zoom.textContent = `${zoom}%`;
    outs.tolerance.textContent = `${ui.tolerance}%`;
    outs.padding.textContent = `${ui.padding}%`;
    outs.size.textContent = `${ui.size}px`;
    for (const b of $$('[data-tool]')) b.setAttribute('aria-pressed', String(b.dataset.tool === ui.tool));
    for (const b of $$('[data-swatches="brush"] [data-color]')) b.setAttribute('aria-pressed', String(b.dataset.color === ui.brushColor));
    inputs.brushColor.value = ui.brushColor;
    inputs.size.value = String(ui.size);
    inputs.fillShapes.checked = ui.fillShapes;
    for (const b of $$('[data-bg]')) b.setAttribute('aria-pressed', String(b.dataset.bg === state.bg));
    const custom = state.bg !== '#ffffff' && state.bg !== '#000000';
    $('[data-bg-custom]').classList.toggle('is-active', custom);
    inputs.bgColor.value = state.bg;
    $('[data-bg-hex]').textContent = state.bg.toUpperCase();
    $('[data-act="eyedropper"]').setAttribute('aria-pressed', String(ui.eyedropper));
    $('[data-act="mask"]').setAttribute('aria-pressed', String(ui.mask));
    for (const t of $$('[data-tab]')) {
      const on = t.dataset.tab === ui.tab;
      t.setAttribute('aria-selected', String(on));
      t.tabIndex = on ? 0 : -1;
    }
    for (const p of $$('[data-pane]')) p.hidden = p.dataset.pane !== ui.tab;
    stage.dataset.mode = ui.eyedropper ? 'eyedropper' : viewMode() === 'crop' ? 'crop' : ui.tab === 'draw' ? 'draw' : 'view';
    hint.textContent = ui.eyedropper
      ? 'Tap the image to pick a background colour'
      : ui.tab === 'crop'
        ? 'Drag the box to move it, drag the corners to resize. Pinch or scroll to zoom.'
        : ui.tab === 'draw'
          ? 'Draw directly on the icon.'
          : '';
    hint.hidden = !hint.textContent || (ui.hintSeen && !ui.eyedropper);
  }

  /* ---------------- Layout ---------------- */
  function resizeCanvas() {
    const r = stage.getBoundingClientRect();
    dpr = Math.min(3, window.devicePixelRatio || 1);
    const w = Math.max(1, Math.round(r.width * dpr));
    const h = Math.max(1, Math.round(r.height * dpr));
    if (canvas.width !== w || canvas.height !== h) {
      canvas.width = w;
      canvas.height = h;
    }
    requestRender();
  }

  function computeView() {
    const W = canvas.width / dpr;
    const H = canvas.height / dpr;
    // keep the top strip free for the "iOS mask" chip
    const top = 44;
    if (viewMode() === 'crop') {
      const content = frozenContent || unionRect({ x: 0, y: 0, w: base.width, h: base.height }, state.crop);
      view = fitView(content, W, H - top, W < 480 ? 16 : 28);
    } else {
      view = fitView({ x: 0, y: 0, w: OUTPUT_SIZE, h: OUTPUT_SIZE }, W, H - top, W < 480 ? 12 : 24);
    }
    view.oy += top * 0.6;
  }

  const toView = (x, y) => [x * view.scale + view.ox, y * view.scale + view.oy];
  const fromView = (x, y) => [(x - view.ox) / view.scale, (y - view.oy) / view.scale];

  /* ---------------- Rendering ---------------- */
  function requestRender() {
    if (!rafId) rafId = requestAnimationFrame(render);
  }

  function render() {
    rafId = 0;
    if (!root.isConnected) return;
    computeView();
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    if (viewMode() === 'crop') renderCropView();
    else renderOutputView();
    renderPreview();
  }

  function renderCropView() {
    const c = state.crop;
    const s = view.scale;
    const [ix, iy] = toView(0, 0);
    const [cx, cy] = toView(c.x, c.y);
    const cw = c.w * s;
    const ch = c.h * s;
    const W = canvas.width / dpr;
    const H = canvas.height / dpr;

    // background colour behind the image and inside the crop
    ctx.fillStyle = state.bg;
    ctx.fillRect(ix, iy, base.width * s, base.height * s);
    ctx.fillRect(cx, cy, cw, ch);
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(base, ix, iy, base.width * s, base.height * s);

    // drawing ops, mapped from output space into the crop box
    if (state.ops.length) {
      const d = cropDest(c);
      const k = (c.w / d.w) * s; // output px -> view px
      ctx.save();
      ctx.beginPath();
      ctx.rect(cx, cy, cw, ch);
      ctx.clip();
      ctx.translate(cx - d.x * k, cy - d.y * k);
      ctx.scale(k, k);
      for (const op of state.ops) drawOp(ctx, op, state.bg);
      ctx.restore();
    }

    // dim outside the crop
    ctx.save();
    ctx.beginPath();
    ctx.rect(0, 0, W, H);
    ctx.rect(cx, cy, cw, ch);
    ctx.fillStyle = 'rgba(0, 0, 0, 0.55)';
    ctx.fill('evenodd');
    ctx.restore();

    // squircle guide
    if (ui.mask) {
      const side = Math.min(cw, ch);
      ctx.save();
      ctx.beginPath();
      squirclePath(ctx, cx + cw / 2, cy + ch / 2, side / 2);
      ctx.lineWidth = 3;
      ctx.strokeStyle = 'rgba(0, 0, 0, 0.35)';
      ctx.stroke();
      ctx.setLineDash([6, 5]);
      ctx.lineWidth = 1.25;
      ctx.strokeStyle = 'rgba(255, 255, 255, 0.95)';
      ctx.stroke();
      ctx.restore();
    }

    // rule-of-thirds grid while dragging
    if (drag && drag.kind === 'crop') {
      ctx.save();
      ctx.strokeStyle = 'rgba(255, 255, 255, 0.45)';
      ctx.lineWidth = 1;
      ctx.beginPath();
      for (let i = 1; i < 3; i++) {
        ctx.moveTo(cx + (cw * i) / 3, cy);
        ctx.lineTo(cx + (cw * i) / 3, cy + ch);
        ctx.moveTo(cx, cy + (ch * i) / 3);
        ctx.lineTo(cx + cw, cy + (ch * i) / 3);
      }
      ctx.stroke();
      ctx.restore();
    }

    // border + handles
    ctx.save();
    ctx.strokeStyle = '#ffffff';
    ctx.lineWidth = 1.5;
    ctx.strokeRect(cx, cy, cw, ch);
    ctx.lineWidth = 4;
    ctx.lineCap = 'round';
    const L = Math.min(22, cw / 3, ch / 3);
    ctx.beginPath();
    for (const [hx, hy, sx, sy] of [
      [cx, cy, 1, 1],
      [cx + cw, cy, -1, 1],
      [cx, cy + ch, 1, -1],
      [cx + cw, cy + ch, -1, -1],
    ]) {
      ctx.moveTo(hx, hy + sy * L);
      ctx.lineTo(hx, hy);
      ctx.lineTo(hx + sx * L, hy);
    }
    if (!state.square) {
      const e = Math.min(14, cw / 4, ch / 4);
      ctx.moveTo(cx + cw / 2 - e, cy);
      ctx.lineTo(cx + cw / 2 + e, cy);
      ctx.moveTo(cx + cw / 2 - e, cy + ch);
      ctx.lineTo(cx + cw / 2 + e, cy + ch);
      ctx.moveTo(cx, cy + ch / 2 - e);
      ctx.lineTo(cx, cy + ch / 2 + e);
      ctx.moveTo(cx + cw, cy + ch / 2 - e);
      ctx.lineTo(cx + cw, cy + ch / 2 + e);
    }
    ctx.shadowColor = 'rgba(0, 0, 0, 0.45)';
    ctx.shadowBlur = 4;
    ctx.stroke();
    ctx.restore();
  }

  function renderOutputView() {
    const out = getOutput();
    const [x, y] = toView(0, 0);
    const size = OUTPUT_SIZE * view.scale;
    ctx.save();
    ctx.shadowColor = 'rgba(0, 0, 0, 0.35)';
    ctx.shadowBlur = 18;
    ctx.shadowOffsetY = 6;
    ctx.fillStyle = state.bg;
    ctx.fillRect(x, y, size, size);
    ctx.restore();
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(out, x, y, size, size);

    if (liveOp) {
      ctx.save();
      ctx.beginPath();
      ctx.rect(x, y, size, size);
      ctx.clip();
      ctx.translate(x, y);
      ctx.scale(view.scale, view.scale);
      drawOp(ctx, liveOp, state.bg);
      ctx.restore();
    }

    if (ui.mask) {
      ctx.save();
      ctx.beginPath();
      ctx.rect(x, y, size, size);
      squirclePath(ctx, x + size / 2, y + size / 2, size / 2);
      ctx.fillStyle = 'rgba(0, 0, 0, 0.45)';
      ctx.fill('evenodd');
      ctx.beginPath();
      squirclePath(ctx, x + size / 2, y + size / 2, size / 2);
      ctx.setLineDash([6, 5]);
      ctx.lineWidth = 1.25;
      ctx.strokeStyle = 'rgba(255, 255, 255, 0.8)';
      ctx.stroke();
      ctx.restore();
    }

    // brush cursor outline for drawing tools
    if (ui.tab === 'draw' && hover && !ui.eyedropper && (ui.tool === 'brush' || ui.tool === 'eraser')) {
      ctx.save();
      ctx.beginPath();
      ctx.arc(hover[0], hover[1], Math.max(2, (ui.size * view.scale) / 2), 0, Math.PI * 2);
      ctx.lineWidth = 1.5;
      ctx.strokeStyle = 'rgba(255, 255, 255, 0.9)';
      ctx.stroke();
      ctx.lineWidth = 1;
      ctx.strokeStyle = 'rgba(0, 0, 0, 0.6)';
      ctx.stroke();
      ctx.restore();
    }
  }

  function renderPreview() {
    const size = preview.width;
    pctx.setTransform(1, 0, 0, 1, 0, 0);
    pctx.clearRect(0, 0, size, size);
    pctx.save();
    pctx.beginPath();
    squirclePath(pctx, size / 2, size / 2, size / 2);
    pctx.clip();
    composeOutput(pctx, size, state, base, liveOp);
    pctx.restore();
  }

  /* ---------------- Crop operations ---------------- */
  function setCrop(r, { constrain = true } = {}) {
    state.crop = constrain ? constrainCrop(r, base.width, base.height, { square: state.square, minSize: minCrop() }) : r;
    ui.trimActive = false;
    requestRender();
  }

  function applyTransform(op) {
    const t = transformRect(state.crop, base.width, base.height, op);
    const o = nextOrientation(state, op);
    state.rotation = o.rotation;
    state.flipH = o.flipH;
    state.flipV = o.flipV;
    state.crop = t.rect;
    state.ops = state.ops.map((d) => transformOp(d, op));
    syncBase();
    frozenContent = null;
    commit();
    requestRender();
  }

  function autoTrim(showToast) {
    // analyse a downscaled copy for speed
    const k = Math.min(1, 512 / Math.max(base.width, base.height));
    const w = Math.max(1, Math.round(base.width * k));
    const h = Math.max(1, Math.round(base.height * k));
    const c = makeCanvas(w, h);
    const cctx = c.getContext('2d', { willReadFrequently: true });
    cctx.drawImage(base, 0, 0, w, h);
    let data;
    try {
      data = cctx.getImageData(0, 0, w, h).data;
    } catch {
      toast('Auto-trim is not available for this image');
      return;
    }
    const b = computeTrimBounds(data, w, h, { tolerance: ui.tolerance });
    if (!b) {
      if (showToast) toast('Nothing to trim — the image looks empty at this tolerance');
      return;
    }
    const bounds = { x: b.x / k, y: b.y / k, w: b.w / k, h: b.h / k };
    const sq = squareAround(bounds, ui.padding);
    state.square = true;
    state.crop = constrainCrop(sq, base.width, base.height, { square: true, minSize: minCrop() });
    // Fill the margin with the detected background colour when it was a solid colour
    if (b.mode === 'color' && b.color) state.bg = rgbToHex(...b.color);
    frozenContent = null;
    lastTrimPushed = commit();
    ui.trimActive = true;
    if (showToast) {
      toast(b.mode === 'transparent' ? 'Trimmed transparent margins' : `Trimmed ${rgbToHex(...b.color).toUpperCase()} margins`);
    }
    requestRender();
  }

  /* ---------------- Pointer handling ---------------- */

  function eventPoint(e) {
    const r = canvas.getBoundingClientRect();
    return [e.clientX - r.left, e.clientY - r.top];
  }

  function pickColor(vx, vy) {
    let rgb = null;
    if (viewMode() === 'crop') {
      const [x, y] = fromView(vx, vy);
      if (x >= 0 && y >= 0 && x < base.width && y < base.height) {
        const c = makeCanvas(1, 1);
        const cctx = c.getContext('2d', { willReadFrequently: true });
        cctx.fillStyle = state.bg;
        cctx.fillRect(0, 0, 1, 1);
        cctx.drawImage(base, Math.floor(x), Math.floor(y), 1, 1, 0, 0, 1, 1);
        rgb = cctx.getImageData(0, 0, 1, 1).data;
      }
    } else {
      const [x, y] = fromView(vx, vy);
      if (x >= 0 && y >= 0 && x < OUTPUT_SIZE && y < OUTPUT_SIZE) {
        rgb = getOutput().getContext('2d', { willReadFrequently: true }).getImageData(Math.floor(x), Math.floor(y), 1, 1).data;
      }
    }
    if (!rgb) {
      toast('Pick a colour inside the image');
      return;
    }
    state.bg = rgbToHex(rgb[0], rgb[1], rgb[2]);
    ui.eyedropper = false;
    commit();
    toast(`Background set to ${state.bg.toUpperCase()}`);
    requestRender();
  }

  function onPointerDown(e) {
    if (ui.busy) return;
    if (!ui.hintSeen) {
      ui.hintSeen = true;
      if (!ui.eyedropper) hint.hidden = true;
    }
    if (e.button !== undefined && e.button !== 0 && e.pointerType === 'mouse') return;
    const [vx, vy] = eventPoint(e);
    pointers.set(e.pointerId, { x: vx, y: vy });
    try {
      canvas.setPointerCapture(e.pointerId);
    } catch {
      /* ignore */
    }
    e.preventDefault();

    if (ui.eyedropper) {
      pickColor(vx, vy);
      pointers.delete(e.pointerId);
      return;
    }

    if (viewMode() === 'crop') {
      frozenContent = unionRect({ x: 0, y: 0, w: base.width, h: base.height }, state.crop);
      if (pointers.size === 2) {
        // pinch zoom
        const [a, b] = [...pointers.values()];
        drag = { kind: 'pinch', startDist: Math.hypot(a.x - b.x, a.y - b.y) || 1, startCrop: { ...state.crop }, before: drag && drag.before ? drag.before : cloneState(state) };
        requestRender();
        return;
      }
      const c = state.crop;
      const [cx, cy] = toView(c.x, c.y);
      const tol = e.pointerType === 'touch' ? 24 : 12;
      let handle = hitTestCrop({ x: cx, y: cy, w: c.w * view.scale, h: c.h * view.scale }, vx, vy, tol);
      if (!handle) {
        // tap outside the box: centre the box there
        const [x, y] = fromView(vx, vy);
        setCrop({ ...c, x: x - c.w / 2, y: y - c.h / 2 });
        handle = 'move';
      }
      drag = { kind: 'crop', handle, start: [vx, vy], startCrop: { ...state.crop }, before: cloneState(state) };
      requestRender();
      return;
    }

    if (ui.tab === 'draw') {
      if (pointers.size > 1) {
        // second finger: abort the stroke (likely a pinch / accidental touch)
        liveOp = null;
        drag = null;
        requestRender();
        return;
      }
      const [x, y] = fromView(vx, vy);
      const size = ui.size;
      if (ui.tool === 'brush' || ui.tool === 'eraser') {
        liveOp = { type: ui.tool === 'brush' ? 'stroke' : 'erase', color: ui.brushColor, size, points: [x, y] };
      } else {
        liveOp = { type: ui.tool, color: ui.brushColor, size, fill: ui.fillShapes && ui.tool !== 'line', x0: x, y0: y, x1: x, y1: y };
      }
      drag = { kind: 'draw' };
      requestRender();
    }
  }

  function onPointerMove(e) {
    const [vx, vy] = eventPoint(e);
    if (pointers.has(e.pointerId)) pointers.set(e.pointerId, { x: vx, y: vy });
    hover = e.pointerType === 'mouse' ? [vx, vy] : null;
    if (!drag) {
      if (viewMode() === 'crop' && !ui.eyedropper) {
        const c = state.crop;
        const [cx, cy] = toView(c.x, c.y);
        const h = hitTestCrop({ x: cx, y: cy, w: c.w * view.scale, h: c.h * view.scale }, vx, vy, 12);
        const cursors = { nw: 'nwse-resize', se: 'nwse-resize', ne: 'nesw-resize', sw: 'nesw-resize', n: 'ns-resize', s: 'ns-resize', e: 'ew-resize', w: 'ew-resize', move: 'move' };
        canvas.style.cursor = h ? cursors[h] : 'crosshair';
      } else {
        canvas.style.cursor = '';
      }
      if (ui.tab === 'draw') requestRender();
      return;
    }
    e.preventDefault();

    if (drag.kind === 'pinch') {
      if (pointers.size < 2) return;
      const [a, b] = [...pointers.values()];
      const d = Math.hypot(a.x - b.x, a.y - b.y) || 1;
      const f = drag.startDist / d;
      const s = drag.startCrop;
      const w = s.w * f;
      const h = s.h * f;
      setCrop({ x: s.x + s.w / 2 - w / 2, y: s.y + s.h / 2 - h / 2, w, h });
      syncControls();
      return;
    }

    if (drag.kind === 'crop') {
      const dx = (vx - drag.start[0]) / view.scale;
      const dy = (vy - drag.start[1]) / view.scale;
      const s = drag.startCrop;
      if (drag.handle === 'move') setCrop({ ...s, x: s.x + dx, y: s.y + dy });
      else setCrop(resizeCrop(s, drag.handle, dx, dy, { square: state.square, minSize: minCrop() }));
      syncControls();
      return;
    }

    if (drag.kind === 'draw' && liveOp) {
      const [x, y] = fromView(vx, vy);
      if (liveOp.points) {
        const p = liveOp.points;
        const lx = p[p.length - 2];
        const ly = p[p.length - 1];
        // coalesced events give smoother strokes where supported
        const evs = typeof e.getCoalescedEvents === 'function' ? e.getCoalescedEvents() : [];
        if (evs.length > 1) {
          for (const ce of evs) {
            const [cvx, cvy] = eventPoint(ce);
            const [cx, cy] = fromView(cvx, cvy);
            const px = p[p.length - 2];
            const py = p[p.length - 1];
            if (Math.hypot(cx - px, cy - py) >= 1.5) p.push(cx, cy);
          }
        } else if (Math.hypot(x - lx, y - ly) >= 1.5) {
          p.push(x, y);
        }
      } else {
        let nx = x;
        let ny = y;
        if (e.shiftKey) {
          // constrain: squares / circles / 45° lines
          const dx = x - liveOp.x0;
          const dy = y - liveOp.y0;
          if (liveOp.type === 'line') {
            const ang = Math.round(Math.atan2(dy, dx) / (Math.PI / 4)) * (Math.PI / 4);
            const len = Math.hypot(dx, dy);
            nx = liveOp.x0 + Math.cos(ang) * len;
            ny = liveOp.y0 + Math.sin(ang) * len;
          } else {
            const m = Math.max(Math.abs(dx), Math.abs(dy));
            nx = liveOp.x0 + Math.sign(dx || 1) * m;
            ny = liveOp.y0 + Math.sign(dy || 1) * m;
          }
        }
        liveOp.x1 = nx;
        liveOp.y1 = ny;
      }
      requestRender();
    }
  }

  function endPointer(e, cancelled) {
    pointers.delete(e.pointerId);
    try {
      canvas.releasePointerCapture(e.pointerId);
    } catch {
      /* ignore */
    }
    if (!drag) return;
    if (drag.kind === 'pinch' && pointers.size === 1) {
      // continue as a move with the remaining finger
      const [p] = [...pointers.values()];
      drag = { kind: 'crop', handle: 'move', start: [p.x, p.y], startCrop: { ...state.crop }, before: drag.before };
      return;
    }
    if (pointers.size > 0) return;

    if (drag.kind === 'draw') {
      if (liveOp && !cancelled) {
        const op = liveOp;
        const isShape = !op.points;
        const tiny = isShape && Math.hypot(op.x1 - op.x0, op.y1 - op.y0) < 2;
        if (!tiny) {
          state.ops = [...state.ops, Object.freeze(op)];
          commit();
        }
      }
      liveOp = null;
    } else if (cancelled && drag.before) {
      state = cloneState(drag.before);
    } else {
      commit();
    }
    drag = null;
    frozenContent = null;
    syncControls();
    requestRender();
  }

  let wheelTimer = 0;
  function onWheel(e) {
    if (viewMode() !== 'crop' || ui.busy) return;
    e.preventDefault();
    const f = Math.exp(clamp(e.deltaY, -100, 100) * 0.002);
    const c = state.crop;
    const w = c.w * f;
    const h = c.h * f;
    if (!frozenContent) frozenContent = unionRect({ x: 0, y: 0, w: base.width, h: base.height }, state.crop);
    setCrop({ x: c.x + c.w / 2 - w / 2, y: c.y + c.h / 2 - h / 2, w, h });
    syncControls();
    clearTimeout(wheelTimer);
    wheelTimer = setTimeout(() => {
      frozenContent = null;
      commit();
      requestRender();
    }, 250);
  }

  /* ---------------- Control events ---------------- */
  function setTab(tab) {
    if (tab !== ui.tab) ui.hintSeen = false;
    ui.tab = tab;
    ui.eyedropper = false;
    frozenContent = null;
    liveOp = null;
    drag = null;
    syncControls();
    requestRender();
  }

  let trimTimer = 0;
  function onInput(e) {
    const t = e.target;
    const key = t.dataset && t.dataset.input;
    if (!key) return;
    switch (key) {
      case 'tolerance':
      case 'padding':
        ui[key] = Number(t.value);
        syncControls();
        if (ui.trimActive) {
          // live re-trim while the sliders move (re-uses the last undo slot)
          clearTimeout(trimTimer);
          trimTimer = setTimeout(() => {
            if (lastTrimPushed && history.canUndo && statesEqual(history.present, state)) history.undo();
            autoTrim(false);
          }, 60);
        }
        break;
      case 'zoom': {
        const z = Number(t.value) / 100;
        if (!frozenContent) frozenContent = unionRect({ x: 0, y: 0, w: base.width, h: base.height }, state.crop);
        setCrop(zoomCrop(state.crop, z, refSide()), { constrain: true });
        outs.zoom.textContent = `${Math.round(cropZoom(state.crop, refSide()) * 100)}%`;
        break;
      }
      case 'brushColor':
        ui.brushColor = normalizeHex(t.value) || ui.brushColor;
        syncControls();
        break;
      case 'size':
        ui.size = Number(t.value);
        syncControls();
        requestRender();
        break;
      case 'fillShapes':
        ui.fillShapes = t.checked;
        break;
      case 'bgColor':
        state.bg = normalizeHex(t.value) || state.bg;
        requestRender();
        $('[data-bg-hex]').textContent = state.bg.toUpperCase();
        break;
      default:
        break;
    }
  }

  function onChange(e) {
    const key = e.target.dataset && e.target.dataset.input;
    if (key === 'zoom') {
      frozenContent = null;
      commit();
      requestRender();
    } else if (key === 'bgColor') {
      commit();
    }
  }

  function onClick(e) {
    const btn = e.target.closest('button');
    if (!btn || !root.contains(btn) || btn.disabled || ui.busy) return;
    if (btn.dataset.tab) return setTab(btn.dataset.tab);
    if (btn.dataset.tool) {
      ui.tool = btn.dataset.tool;
      ui.eyedropper = false;
      return syncControls();
    }
    if (btn.dataset.color) {
      ui.brushColor = btn.dataset.color;
      if (ui.tool === 'eraser') ui.tool = 'brush';
      return syncControls();
    }
    if (btn.dataset.aspect) {
      const square = btn.dataset.aspect === 'square';
      if (square !== state.square) {
        state.square = square;
        if (square) state.crop = constrainCrop(toSquare(state.crop), base.width, base.height, { square: true, minSize: minCrop() });
        commit();
        requestRender();
      }
      return undefined;
    }
    if (btn.dataset.bg) {
      state.bg = btn.dataset.bg;
      ui.eyedropper = false;
      commit();
      requestRender();
      return undefined;
    }
    switch (btn.dataset.act) {
      case 'cancel':
        return close(null);
      case 'apply':
        return apply();
      case 'undo':
        return doUndo();
      case 'redo':
        return doRedo();
      case 'reset': {
        const s = initialState();
        state = s;
        syncBase();
        ui.trimActive = false;
        frozenContent = null;
        commit();
        requestRender();
        toast('Reset to the original image');
        return undefined;
      }
      case 'trim':
        return autoTrim(true);
      case 'fit':
        setCrop(containSquare(base.width, base.height));
        state.square = true;
        commit();
        return undefined;
      case 'fill':
        setCrop(coverSquare(base.width, base.height));
        state.square = true;
        commit();
        return undefined;
      case 'rotateCW':
      case 'rotateCCW':
      case 'flipH':
      case 'flipV':
        return applyTransform(btn.dataset.act);
      case 'mask':
        ui.mask = !ui.mask;
        syncControls();
        requestRender();
        return undefined;
      case 'eyedropper':
        ui.eyedropper = !ui.eyedropper;
        syncControls();
        if (ui.eyedropper) toast('Tap the image to pick a colour');
        return undefined;
      default:
        return undefined;
    }
  }

  function doUndo() {
    const s = history.undo();
    if (s) restore(s);
  }

  function doRedo() {
    const s = history.redo();
    if (s) restore(s);
  }

  function focusables() {
    return $$('button, input, [tabindex]:not([tabindex="-1"])').filter((n) => !n.disabled && n.offsetParent !== null && n.tabIndex !== -1);
  }

  function onKeyDown(e) {
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      if (ui.eyedropper) {
        ui.eyedropper = false;
        syncControls();
      } else if (drag) {
        pointers.clear();
        endPointer({ pointerId: -1 }, true);
      } else close(null);
      return;
    }
    const mod = e.metaKey || e.ctrlKey;
    if (mod && (e.key === 'z' || e.key === 'Z')) {
      e.preventDefault();
      if (e.shiftKey) doRedo();
      else doUndo();
      return;
    }
    if (mod && (e.key === 'y' || e.key === 'Y')) {
      e.preventDefault();
      doRedo();
      return;
    }
    if (e.key === 'Tab') {
      const f = focusables();
      if (!f.length) return;
      const first = f[0];
      const last = f[f.length - 1];
      if (e.shiftKey && (document.activeElement === first || !root.contains(document.activeElement))) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && document.activeElement === last) {
        e.preventDefault();
        first.focus();
      }
      return;
    }
    // arrow keys switch tabs in the tablist
    if ((e.key === 'ArrowRight' || e.key === 'ArrowLeft') && e.target.matches && e.target.matches('[role="tab"]')) {
      const tabs = $$('[data-tab]');
      const i = tabs.indexOf(e.target);
      const next = tabs[(i + (e.key === 'ArrowRight' ? 1 : tabs.length - 1)) % tabs.length];
      next.focus();
      setTab(next.dataset.tab);
    }
  }

  /* ---------------- Apply / close ---------------- */
  let resolveFn;
  const result = new Promise((r) => {
    resolveFn = r;
  });
  const prevFocus = document.activeElement;
  const prevOverflow = document.documentElement.style.overflow;
  let resizeObs = null;
  let closed = false;

  function close(value) {
    if (closed) return;
    closed = true;
    cancelAnimationFrame(rafId);
    clearTimeout(toastTimer);
    clearTimeout(trimTimer);
    clearTimeout(wheelTimer);
    document.removeEventListener('keydown', onKeyDown, true);
    window.removeEventListener('resize', resizeCanvas);
    if (resizeObs) resizeObs.disconnect();
    root.classList.add('is-closing');
    const finish = () => {
      root.remove();
      document.documentElement.style.overflow = prevOverflow;
      if (prevFocus && typeof prevFocus.focus === 'function') {
        try {
          prevFocus.focus({ preventScroll: true });
        } catch {
          /* ignore */
        }
      }
    };
    const reduce = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (reduce) finish();
    else setTimeout(finish, 160);
    resolveFn(value);
  }

  async function apply() {
    if (ui.busy) return;
    ui.busy = true;
    const applyBtn = $('[data-act="apply"]');
    applyBtn.disabled = true;
    applyBtn.classList.add('is-busy');
    applyBtn.textContent = 'Saving…';
    try {
      const out = makeCanvas(OUTPUT_SIZE, OUTPUT_SIZE);
      const octx = out.getContext('2d', { willReadFrequently: true });
      composeOutput(octx, OUTPUT_SIZE, state, base, null);
      let bytes;
      try {
        const { data } = octx.getImageData(0, 0, OUTPUT_SIZE, OUTPUT_SIZE);
        for (let i = 3; i < data.length; i += 4) data[i] = 255; // guarantee opacity
        bytes = await encodePng(OUTPUT_SIZE, OUTPUT_SIZE, data, { alpha: false });
      } catch {
        // No CompressionStream (very old browsers): use the canvas encoder; pixels are opaque anyway
        const blob = await new Promise((res, rej) => out.toBlob((b) => (b ? res(b) : rej(new Error('PNG export failed'))), 'image/png'));
        bytes = new Uint8Array(await blob.arrayBuffer());
      }
      const file = new File([bytes], 'edited-icon.png', { type: 'image/png', lastModified: Date.now() });
      close(file);
    } catch (err) {
      ui.busy = false;
      applyBtn.disabled = false;
      applyBtn.classList.remove('is-busy');
      applyBtn.textContent = 'Apply';
      toast(`Could not export the icon: ${err && err.message ? err.message : err}`);
    }
  }

  /* ---------------- Mount ---------------- */
  root.addEventListener('click', onClick);
  root.addEventListener('input', onInput);
  root.addEventListener('change', onChange);
  root.addEventListener('pointerdown', (e) => {
    // click on the backdrop (outside the dialog) does nothing: avoids losing edits by accident
    if (e.target === root) e.preventDefault();
  });
  canvas.addEventListener('pointerdown', onPointerDown);
  canvas.addEventListener('pointermove', onPointerMove);
  canvas.addEventListener('pointerup', (e) => endPointer(e, false));
  canvas.addEventListener('pointercancel', (e) => endPointer(e, true));
  canvas.addEventListener('pointerleave', () => {
    hover = null;
    if (ui.tab === 'draw') requestRender();
  });
  canvas.addEventListener('wheel', onWheel, { passive: false });
  // iOS Safari: block page-level gestures on the canvas
  canvas.addEventListener('gesturestart', (e) => e.preventDefault());
  canvas.addEventListener('touchmove', (e) => e.preventDefault(), { passive: false });
  document.addEventListener('keydown', onKeyDown, true);

  document.documentElement.style.overflow = 'hidden';
  document.body.appendChild(root);
  if (typeof ResizeObserver === 'function') {
    resizeObs = new ResizeObserver(() => resizeCanvas());
    resizeObs.observe(stage);
  }
  window.addEventListener('resize', resizeCanvas);
  syncControls();
  resizeCanvas();
  requestAnimationFrame(() => {
    root.classList.add('is-open');
    root.querySelector('.ice-dialog').focus({ preventScroll: true });
  });

  return result;
}
