import { test } from 'node:test';
import assert from 'node:assert/strict';
import zlib from 'node:zlib';
import {
  ICON_SPECS,
  computeCenterCrop,
  flattenOntoWhite,
  encodePng,
  decodePng,
  normalizePng,
  generateIcons,
  crc32,
} from '../../web/js/icon.js';
import { nodeZipLib, makePng, pngHeader } from './helpers.mjs';

test('icon specs match SPEC §2.5', () => {
  assert.deepEqual(
    ICON_SPECS.map((s) => [s.name, s.size]),
    [
      ['AppIcon60x60@2x.png', 120],
      ['AppIcon60x60@3x.png', 180],
      ['AppIcon76x76@2x~ipad.png', 152],
      ['AppIcon83.5x83.5@2x~ipad.png', 167],
      ['AppIcon1024x1024.png', 1024],
    ],
  );
});

test('center crop is a centred 1:1 cover crop', () => {
  assert.deepEqual(computeCenterCrop(300, 200), { sx: 50, sy: 0, size: 200 });
  assert.deepEqual(computeCenterCrop(200, 301), { sx: 0, sy: 50, size: 200 });
  assert.deepEqual(computeCenterCrop(64, 64), { sx: 0, sy: 0, size: 64 });
  assert.throws(() => computeCenterCrop(0, 10));
});

test('flattenOntoWhite composites transparency onto #FFFFFF', () => {
  const px = new Uint8ClampedArray([0, 0, 0, 0, 255, 0, 0, 255, 0, 0, 0, 128]);
  flattenOntoWhite(px);
  assert.deepEqual([...px], [255, 255, 255, 255, 255, 0, 0, 255, 127, 127, 127, 255]);
});

test('crc32 matches zlib', () => {
  const data = new Uint8Array(5000).map((_, i) => (i * 13) & 0xff);
  assert.equal(crc32(data), zlib.crc32(data) >>> 0);
});

test('encodePng writes a valid opaque RGB PNG', async () => {
  const w = 7;
  const h = 5;
  const rgba = new Uint8ClampedArray(w * h * 4).map((_, i) => (i % 4 === 3 ? 255 : (i * 29) & 0xff));
  const png = await encodePng(w, h, rgba, { codec: nodeZipLib });
  const hdr = pngHeader(png);
  assert.equal(hdr.width, w);
  assert.equal(hdr.height, h);
  assert.equal(hdr.colorType, 2, 'RGB, no alpha channel');
  assert.equal(hdr.bitDepth, 8);
  const back = decodePng(png, nodeZipLib);
  assert.deepEqual([...back.data], [...rgba]);
});

test('decodePng reads PNGs from an independent encoder (RGBA and RGB)', () => {
  const fn = (x, y) => [x * 10, y * 20, 100, x === 0 ? 0 : 255];
  const rgba = decodePng(makePng(6, 4, fn), nodeZipLib);
  assert.equal(rgba.width, 6);
  assert.deepEqual([...rgba.data.subarray(4, 8)], [10, 0, 100, 255]);
  assert.equal(rgba.data[3], 0);
  const rgb = decodePng(makePng(6, 4, fn, { colorType: 2 }), nodeZipLib);
  assert.deepEqual([...rgb.data.subarray(0, 4)], [0, 0, 100, 255]);
});

test('normalizePng converts Xcode CgBI-crushed PNGs to standard PNG', async () => {
  const fn = (x) => (x < 2 ? [200, 100, 50, 255] : [0, 0, 255, 128]);
  const cgbi = makePng(4, 2, fn, { cgbi: true });
  const normal = await normalizePng(cgbi, nodeZipLib);
  const hdr = pngHeader(normal); // must now be a standard zlib-compressed PNG
  assert.ok(!hdr.chunks.includes('CgBI'));
  const img = decodePng(normal, nodeZipLib);
  assert.deepEqual([...img.data.subarray(0, 4)], [200, 100, 50, 255]);
  const [r, g, b, a] = img.data.subarray(8, 12);
  assert.equal(a, 128);
  assert.ok(r <= 1 && g <= 1 && b >= 254, `un-premultiplied blue, got ${[r, g, b]}`);

  // Standard PNGs pass through untouched; garbage returns null
  const plain = makePng(2, 2, () => [1, 2, 3, 255]);
  assert.equal(await normalizePng(plain, nodeZipLib), plain);
  assert.equal(await normalizePng(new Uint8Array([1, 2, 3]), nodeZipLib), null);
});

test('generateIcons center-crops, flattens transparency and outputs all sizes as opaque PNGs', async () => {
  // 300x200: left 150px fully transparent, right half red; center crop is x=50..250
  const src = makePng(300, 200, (x) => (x < 150 ? [0, 0, 0, 0] : [255, 0, 0, 255]));
  const blob = new Blob([src], { type: 'image/png' });
  const icons = await generateIcons(blob, { codec: nodeZipLib });
  assert.equal(icons.length, 5);
  for (const icon of icons) {
    const hdr = pngHeader(icon.bytes);
    assert.equal(hdr.width, icon.size);
    assert.equal(hdr.height, icon.size, `${icon.name} must be square`);
    assert.equal(hdr.colorType, 2, `${icon.name} must have no alpha channel`);
    const img = decodePng(icon.bytes, nodeZipLib);
    const px = (x, y) => [...img.data.subarray((y * icon.size + x) * 4, (y * icon.size + x) * 4 + 4)];
    assert.deepEqual(px(0, 0), [255, 255, 255, 255], 'transparent area flattened to white');
    assert.deepEqual(px(icon.size - 1, icon.size - 1), [255, 0, 0, 255], 'opaque area kept');
    // left half of crop is white, right half red => boundary in the middle
    assert.deepEqual(px(Math.floor(icon.size * 0.4), 5), [255, 255, 255, 255]);
    assert.deepEqual(px(Math.ceil(icon.size * 0.6), 5), [255, 0, 0, 255]);
  }
});

test('generateIcons accepts ImageData-like pixel buffers and upscales small images', async () => {
  const data = new Uint8ClampedArray(4 * 4 * 4).fill(255);
  data.set([0, 128, 255, 255], 0);
  const icons = await generateIcons({ width: 4, height: 4, data }, { codec: nodeZipLib, specs: [{ name: 'x.png', size: 167 }] });
  assert.equal(icons.length, 1);
  const img = decodePng(icons[0].bytes, nodeZipLib);
  assert.equal(img.width, 167);
  assert.deepEqual([...img.data.subarray(0, 4)], [0, 128, 255, 255]);
});

test('generateIcons rejects non-PNG input without Canvas', async () => {
  await assert.rejects(generateIcons(new Blob([new Uint8Array([0xff, 0xd8, 0xff])]), { codec: nodeZipLib }), /PNG/);
  await assert.rejects(generateIcons(null, { codec: nodeZipLib }), /No icon/);
});

test('Canvas path: crops the centre square, fills white, steps down and emits opaque PNGs', async () => {
  const draws = [];
  const fills = [];
  class FakeCtx {
    constructor(canvas) {
      this.canvas = canvas;
    }
    fillRect(...a) {
      fills.push([this.fillStyle, ...a]);
    }
    drawImage(img, sx, sy, sw, sh, dx, dy, dw, dh) {
      draws.push({ from: img.width, sx, sy, sw, sh, dw, dh, smoothing: this.imageSmoothingQuality });
    }
    getImageData(x, y, w, h) {
      // semi-transparent pixels: must be flattened to opaque before encoding
      return { data: new Uint8ClampedArray(w * h * 4).fill(128) };
    }
  }
  class FakeOffscreenCanvas {
    constructor(w, h) {
      this.width = w;
      this.height = h;
    }
    getContext() {
      return new FakeCtx(this);
    }
  }
  const saved = { OffscreenCanvas: globalThis.OffscreenCanvas, createImageBitmap: globalThis.createImageBitmap };
  let closed = false;
  globalThis.OffscreenCanvas = FakeOffscreenCanvas;
  globalThis.createImageBitmap = async () => ({ width: 5000, height: 4000, close: () => (closed = true) });
  try {
    const icons = await generateIcons(new Blob([new Uint8Array([1])]), { codec: nodeZipLib });
    assert.equal(icons.length, 5);
    assert.ok(closed, 'ImageBitmap released');
    // first draw: centre 4000x4000 square of the 5000x4000 source, halved first
    assert.deepEqual(
      { sx: draws[0].sx, sy: draws[0].sy, sw: draws[0].sw, dw: draws[0].dw },
      { sx: 500, sy: 0, sw: 4000, dw: 2000 },
    );
    assert.equal(draws[1].dw, 1024);
    assert.ok(draws.every((d) => d.smoothing === 'high'));
    assert.ok(draws.every((d) => d.dw * 2 >= d.sw), 'never downscale more than 2x per step');
    assert.ok(fills.every((f) => f[0] === '#FFFFFF'));
    for (const icon of icons) {
      const hdr = pngHeader(icon.bytes);
      assert.deepEqual([hdr.width, hdr.colorType], [icon.size, 2]);
      const img = decodePng(icon.bytes, nodeZipLib);
      assert.deepEqual([...img.data.subarray(0, 4)], [191, 191, 191, 255]); // (128*128 + 255*127) / 255 = 191.25
    }
  } finally {
    globalThis.OffscreenCanvas = saved.OffscreenCanvas;
    globalThis.createImageBitmap = saved.createImageBitmap;
    if (saved.OffscreenCanvas === undefined) delete globalThis.OffscreenCanvas;
    if (saved.createImageBitmap === undefined) delete globalThis.createImageBitmap;
  }
});
