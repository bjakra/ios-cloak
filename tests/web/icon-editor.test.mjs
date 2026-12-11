import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  OUTPUT_SIZE,
  computeTrimBounds,
  squareAround,
  coverSquare,
  containSquare,
  containRect,
  mapCropToDest,
  resizeCrop,
  constrainCrop,
  toSquare,
  cropZoom,
  zoomCrop,
  transformRect,
  transformPoint,
  transformOp,
  nextOrientation,
  hitTestCrop,
  fitView,
  unionRect,
  squirclePoints,
  normalizeHex,
  hexToRgb,
  rgbToHex,
  HistoryStack,
  openIconEditor,
} from '../../web/js/icon-editor.js';

/** RGBA image filled with `bg`, with a `fg` rectangle. */
function image(w, h, bg, fg, rect) {
  const data = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const inside = rect && x >= rect.x && x < rect.x + rect.w && y >= rect.y && y < rect.y + rect.h;
      data.set(inside ? fg : bg, (y * w + x) * 4);
    }
  }
  return data;
}

const near = (a, b, eps = 1e-9) => Math.abs(a - b) <= eps;
const rectNear = (a, b, eps = 1e-9) => ['x', 'y', 'w', 'h'].every((k) => near(a[k], b[k], eps));

/* ---------------- Auto-trim ---------------- */

test('auto-trim finds the subject inside transparent margins', () => {
  const data = image(40, 30, [0, 0, 0, 0], [200, 10, 10, 255], { x: 10, y: 5, w: 12, h: 8 });
  const b = computeTrimBounds(data, 40, 30, { tolerance: 0 });
  assert.deepEqual({ x: b.x, y: b.y, w: b.w, h: b.h }, { x: 10, y: 5, w: 12, h: 8 });
  assert.equal(b.mode, 'transparent');
  assert.equal(b.color, null);
});

test('auto-trim treats a uniform colour border as background and reports its colour', () => {
  const data = image(50, 50, [255, 255, 255, 255], [0, 0, 255, 255], { x: 20, y: 15, w: 5, h: 25 });
  const b = computeTrimBounds(data, 50, 50, { tolerance: 0 });
  assert.deepEqual({ x: b.x, y: b.y, w: b.w, h: b.h }, { x: 20, y: 15, w: 5, h: 25 });
  assert.equal(b.mode, 'color');
  assert.deepEqual(b.color, [255, 255, 255]);
});

test('auto-trim tolerance absorbs noisy / near-white margins', () => {
  const w = 30;
  const h = 30;
  const data = image(w, h, [255, 255, 255, 255], [20, 20, 20, 255], { x: 12, y: 12, w: 6, h: 6 });
  // off-white speckles (JPEG noise) near the edges
  data.set([243, 248, 240, 255], (2 * w + 3) * 4);
  data.set([250, 238, 252, 255], (27 * w + 25) * 4);
  // semi-transparent anti-aliasing pixel
  data.set([0, 0, 0, 20], (5 * w + 5) * 4);

  const strict = computeTrimBounds(data, w, h, { tolerance: 0 });
  assert.deepEqual({ x: strict.x, y: strict.y, w: strict.w, h: strict.h }, { x: 3, y: 2, w: 23, h: 26 });

  const loose = computeTrimBounds(data, w, h, { tolerance: 10 }); // threshold 26/255
  assert.deepEqual({ x: loose.x, y: loose.y, w: loose.w, h: loose.h }, { x: 12, y: 12, w: 6, h: 6 });
});

test('auto-trim uses the majority corner colour and returns null for empty images', () => {
  const w = 20;
  const h = 20;
  const data = image(w, h, [0, 0, 0, 255], [255, 255, 0, 255], { x: 8, y: 8, w: 4, h: 4 });
  data.set([255, 0, 0, 255], 0); // one odd corner pixel (part of the subject)
  const b = computeTrimBounds(data, w, h, { tolerance: 5 });
  assert.deepEqual(b.color, [0, 0, 0]);
  assert.deepEqual({ x: b.x, y: b.y, w: b.w, h: b.h }, { x: 0, y: 0, w: 12, h: 12 });

  assert.equal(computeTrimBounds(image(8, 8, [0, 0, 0, 0]), 8, 8, { tolerance: 0 }), null);
  assert.equal(computeTrimBounds(image(8, 8, [9, 9, 9, 255]), 8, 8, { tolerance: 0 }), null);
  assert.equal(computeTrimBounds(new Uint8ClampedArray(0), 0, 0), null);
});

test('squareAround centres the subject in a padded square', () => {
  assert.deepEqual(squareAround({ x: 10, y: 20, w: 40, h: 20 }, 0), { x: 10, y: 10, w: 40, h: 40 });
  // 10% padding on each side of the larger edge: 40 * 1.2 = 48
  assert.ok(rectNear(squareAround({ x: 10, y: 20, w: 40, h: 20 }, 10), { x: 6, y: 6, w: 48, h: 48 }));
  // tall subject
  assert.deepEqual(squareAround({ x: 0, y: 0, w: 10, h: 30 }, 0), { x: -10, y: 0, w: 30, h: 30 });
  // negative padding is ignored
  assert.deepEqual(squareAround({ x: 0, y: 0, w: 10, h: 10 }, -5), { x: 0, y: 0, w: 10, h: 10 });
});

/* ---------------- Crop / square fit ---------------- */

test('cover / contain squares and contain rect', () => {
  assert.deepEqual(coverSquare(300, 200), { x: 50, y: 0, w: 200, h: 200 });
  assert.deepEqual(containSquare(300, 200), { x: 0, y: -50, w: 300, h: 300 });
  assert.deepEqual(containRect(200, 100, 1024), { x: 0, y: 256, w: 1024, h: 512 });
  assert.deepEqual(containRect(50, 100, 100), { x: 25, y: 0, w: 50, h: 100 });
  assert.deepEqual(toSquare({ x: 0, y: 0, w: 10, h: 4 }), { x: 0, y: -3, w: 10, h: 10 });
});

test('mapCropToDest clips crops that extend beyond the image', () => {
  // crop fully inside
  assert.deepEqual(mapCropToDest({ x: 10, y: 10, w: 50, h: 50 }, 100, 100, { x: 0, y: 0, w: 100, h: 100 }), {
    sx: 10, sy: 10, sw: 50, sh: 50, dx: 0, dy: 0, dw: 100, dh: 100,
  });
  // contain-square of a 300x200 image: top/bottom bands are outside the image
  const m = mapCropToDest({ x: 0, y: -50, w: 300, h: 300 }, 300, 200, { x: 0, y: 0, w: 1024, h: 1024 });
  assert.equal(m.sx, 0);
  assert.equal(m.sy, 0);
  assert.equal(m.sw, 300);
  assert.equal(m.sh, 200);
  assert.ok(near(m.dy, (50 * 1024) / 300, 1e-9));
  assert.ok(near(m.dh, (200 * 1024) / 300, 1e-9));
  // no overlap
  assert.equal(mapCropToDest({ x: 200, y: 0, w: 50, h: 50 }, 100, 100, { x: 0, y: 0, w: 10, h: 10 }), null);
});

test('resizeCrop free-form moves only the dragged edges and respects minSize', () => {
  const r = { x: 10, y: 10, w: 100, h: 50 };
  assert.deepEqual(resizeCrop(r, 'se', 20, 10), { x: 10, y: 10, w: 120, h: 60 });
  assert.deepEqual(resizeCrop(r, 'nw', 5, -5), { x: 15, y: 5, w: 95, h: 55 });
  assert.deepEqual(resizeCrop(r, 'e', -30, 999), { x: 10, y: 10, w: 70, h: 50 });
  assert.deepEqual(resizeCrop(r, 'n', 0, 100, { minSize: 8 }), { x: 10, y: 52, w: 100, h: 8 });
});

test('resizeCrop with square lock keeps 1:1 and anchors the opposite corner', () => {
  const r = { x: 0, y: 0, w: 100, h: 100 };
  // SE corner: larger delta wins, top-left anchored
  assert.deepEqual(resizeCrop(r, 'se', 30, 10, { square: true }), { x: 0, y: 0, w: 130, h: 130 });
  // NW corner: bottom-right anchored
  assert.deepEqual(resizeCrop(r, 'nw', 20, 20, { square: true }), { x: 20, y: 20, w: 80, h: 80 });
  // E edge: width drives the size, vertically centred
  assert.deepEqual(resizeCrop(r, 'e', 20, 0, { square: true }), { x: 0, y: -10, w: 120, h: 120 });
  // N edge: height drives, horizontally centred
  assert.deepEqual(resizeCrop(r, 'n', 0, 40, { square: true }), { x: 20, y: 40, w: 60, h: 60 });
  // collapse is limited by minSize
  const tiny = resizeCrop(r, 'sw', 500, -500, { square: true, minSize: 10 });
  assert.equal(tiny.w, 10);
  assert.equal(tiny.h, 10);
  assert.equal(tiny.x + tiny.w, 100, 'right edge anchored');
  assert.equal(tiny.y, 0, 'top edge anchored');
});

test('constrainCrop clamps size and keeps the centre over the image', () => {
  assert.deepEqual(constrainCrop({ x: 500, y: 500, w: 50, h: 50 }, 100, 100), { x: 75, y: 75, w: 50, h: 50 });
  assert.deepEqual(constrainCrop({ x: 0, y: 0, w: 2, h: 2 }, 100, 100, { minSize: 10 }), { x: -4, y: -4, w: 10, h: 10 });
  const big = constrainCrop({ x: 0, y: 0, w: 1000, h: 1000 }, 100, 50, { maxScale: 2 });
  assert.equal(big.w, 200);
  assert.deepEqual(constrainCrop({ x: 0, y: 0, w: 40, h: 20 }, 100, 100, { square: true }), { x: 0, y: -10, w: 40, h: 40 });
});

test('zoom maps to crop size relative to the cover square', () => {
  const ref = 200;
  const r = coverSquare(300, 200);
  assert.equal(cropZoom(r, ref), 1);
  const z2 = zoomCrop(r, 2, ref);
  assert.deepEqual(z2, { x: 100, y: 50, w: 100, h: 100 });
  assert.equal(cropZoom(z2, ref), 2);
  const out = zoomCrop(r, 0.5, ref);
  assert.equal(out.w, 400);
  assert.equal(out.x + out.w / 2, 150, 'zoom keeps the centre');
  // free-form keeps its aspect ratio
  const free = zoomCrop({ x: 0, y: 0, w: 200, h: 100 }, 2, ref);
  assert.deepEqual(free, { x: 50, y: 25, w: 100, h: 50 });
});

test('rotate / flip transforms keep the crop on the same pixels', () => {
  const W = 300;
  const H = 200;
  const r = { x: 10, y: 20, w: 50, h: 40 };
  const cw = transformRect(r, W, H, 'rotateCW');
  assert.deepEqual(cw, { rect: { x: 140, y: 10, w: 40, h: 50 }, width: 200, height: 300 });
  // CW then CCW is the identity
  assert.deepEqual(transformRect(cw.rect, cw.width, cw.height, 'rotateCCW').rect, r);
  // four CW rotations are the identity
  let t = { rect: r, width: W, height: H };
  for (let i = 0; i < 4; i++) t = transformRect(t.rect, t.width, t.height, 'rotateCW');
  assert.deepEqual(t, { rect: r, width: W, height: H });
  assert.deepEqual(transformRect(r, W, H, 'flipH').rect, { x: 240, y: 20, w: 50, h: 40 });
  assert.deepEqual(transformRect(r, W, H, 'flipV').rect, { x: 10, y: 140, w: 50, h: 40 });

  // A pixel's corner point maps consistently with transformPoint in a square
  assert.deepEqual(transformPoint(100, 30, 1024, 'rotateCW'), [994, 100]);
  assert.deepEqual(transformPoint(994, 100, 1024, 'rotateCCW'), [100, 30]);
  assert.deepEqual(transformPoint(100, 30, 1024, 'flipH'), [924, 30]);
  assert.deepEqual(transformPoint(100, 30, 1024, 'flipV'), [100, 994]);
});

test('drawing ops follow rotate/flip', () => {
  const stroke = { type: 'stroke', color: '#000', size: 4, points: [0, 0, 1024, 512] };
  assert.deepEqual(transformOp(stroke, 'rotateCW').points, [1024, 0, 512, 1024]);
  const rect = { type: 'rect', x0: 10, y0: 20, x1: 30, y1: 40 };
  assert.deepEqual(transformOp(rect, 'flipH'), { type: 'rect', x0: 1014, y0: 20, x1: 994, y1: 40 });
  assert.equal(stroke.points[2], 1024, 'original op untouched');
  assert.equal(OUTPUT_SIZE, 1024);
});

test('screen-space flips map to source flips under rotation', () => {
  const t0 = { rotation: 0, flipH: false, flipV: false };
  assert.deepEqual(nextOrientation(t0, 'flipH'), { rotation: 0, flipH: true, flipV: false });
  const t90 = nextOrientation(t0, 'rotateCW');
  assert.equal(t90.rotation, 90);
  assert.deepEqual(nextOrientation(t90, 'flipH'), { rotation: 90, flipH: false, flipV: true });
  assert.equal(nextOrientation(t0, 'rotateCCW').rotation, 270);
  assert.equal(nextOrientation({ ...t0, rotation: 270 }, 'rotateCW').rotation, 0);
});

test('hit testing the crop box', () => {
  const r = { x: 100, y: 100, w: 200, h: 200 };
  assert.equal(hitTestCrop(r, 102, 98, 10), 'nw');
  assert.equal(hitTestCrop(r, 305, 305, 10), 'se');
  assert.equal(hitTestCrop(r, 298, 101, 10), 'ne');
  assert.equal(hitTestCrop(r, 100, 300, 10), 'sw');
  assert.equal(hitTestCrop(r, 200, 95, 10), 'n');
  assert.equal(hitTestCrop(r, 200, 305, 10), 's');
  assert.equal(hitTestCrop(r, 92, 200, 10), 'w');
  assert.equal(hitTestCrop(r, 309, 200, 10), 'e');
  assert.equal(hitTestCrop(r, 200, 200, 10), 'move');
  assert.equal(hitTestCrop(r, 50, 50, 10), null);
  assert.equal(hitTestCrop(r, 200, 320, 10), null);
});

test('fitView and unionRect', () => {
  const v = fitView({ x: 0, y: 0, w: 200, h: 100 }, 440, 440, 20);
  assert.equal(v.scale, 2);
  assert.equal(v.ox, 20);
  assert.equal(v.oy, 120);
  const v2 = fitView({ x: -50, y: 0, w: 100, h: 100 }, 100, 100, 0);
  assert.equal(v2.ox, 50, 'content origin offset is compensated');
  assert.deepEqual(unionRect({ x: 0, y: 0, w: 10, h: 10 }, { x: -5, y: 5, w: 10, h: 10 }), { x: -5, y: 0, w: 15, h: 15 });
});

test('squircle points lie inside the bounding square and touch its edges', () => {
  const pts = squirclePoints(50, 50, 50, 5, 64);
  assert.equal(pts.length, 128);
  let maxX = -Infinity;
  for (let i = 0; i < pts.length; i += 2) {
    assert.ok(pts[i] >= -1e-9 && pts[i] <= 100 + 1e-9 && pts[i + 1] >= -1e-9 && pts[i + 1] <= 100 + 1e-9);
    maxX = Math.max(maxX, pts[i]);
  }
  assert.ok(near(maxX, 100));
  // corners are rounder than a square but fuller than a circle
  const diag = Math.cos(Math.PI / 4) ** (2 / 5) * 50;
  assert.ok(diag > 50 * Math.SQRT1_2 && diag < 50);
});

test('colour helpers', () => {
  assert.equal(normalizeHex('#ABC'), '#aabbcc');
  assert.equal(normalizeHex('ff00ff'), '#ff00ff');
  assert.equal(normalizeHex('#11223344'), '#112233');
  assert.equal(normalizeHex('red'), null);
  assert.equal(normalizeHex(undefined), null);
  assert.deepEqual(hexToRgb('#0a84ff'), [10, 132, 255]);
  assert.deepEqual(hexToRgb('nope'), [255, 255, 255]);
  assert.equal(rgbToHex(10, 132, 255.4), '#0a84ff');
  assert.equal(rgbToHex(-5, 300, 0), '#00ff00');
});

/* ---------------- Undo stack ---------------- */

test('HistoryStack undo / redo', () => {
  const h = new HistoryStack('a');
  assert.equal(h.canUndo, false);
  assert.equal(h.undo(), undefined);
  h.push('b');
  h.push('c');
  assert.equal(h.present, 'c');
  assert.equal(h.undo(), 'b');
  assert.equal(h.undo(), 'a');
  assert.equal(h.undo(), undefined);
  assert.equal(h.present, 'a');
  assert.equal(h.redo(), 'b');
  assert.equal(h.canRedo, true);
  // a new push clears the redo branch
  h.push('x');
  assert.equal(h.canRedo, false);
  assert.equal(h.redo(), undefined);
  assert.equal(h.undo(), 'b');
});

test('HistoryStack skips duplicates, honours its limit and can be cleared', () => {
  const h = new HistoryStack({ v: 0 }, { limit: 3, equals: (a, b) => a.v === b.v });
  assert.equal(h.push({ v: 0 }), false, 'equal state not recorded');
  for (let i = 1; i <= 5; i++) assert.equal(h.push({ v: i }), true);
  assert.equal(h.past.length, 3);
  const seen = [];
  while (h.canUndo) seen.push(h.undo().v);
  assert.deepEqual(seen, [4, 3, 2], 'oldest entries dropped');
  h.clear({ v: 9 });
  assert.equal(h.canUndo || h.canRedo, false);
  assert.equal(h.present.v, 9);
});

test('openIconEditor refuses to run without a DOM', async () => {
  await assert.rejects(openIconEditor(new Blob([])), /browser/);
});
