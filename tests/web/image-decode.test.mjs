import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  DECODER_URLS,
  ImageDecodeError,
  sniffExoticFormat,
  formatFromFilename,
  fileStem,
  decodeImageToPngFile,
  imageDataToPngBytes,
  canDecodeNatively,
  ensureDecodableImage,
} from '../../web/js/image-decode.js';
import { decodePng } from '../../web/js/icon.js';
import { nodeZipLib, makePng, pngHeader } from './helpers.mjs';

const bytes = (...parts) => new Uint8Array(parts.flatMap((p) => (typeof p === 'string' ? [...Buffer.from(p, 'latin1')] : p)));
const be32 = (n) => [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255];
/** ISOBMFF ftyp box */
const ftyp = (major, compat = []) => bytes(be32(16 + compat.length * 4), 'ftyp', major, [0, 0, 0, 0], ...compat, new Array(32).fill(0));

const JXL_CODESTREAM = bytes([0xff, 0x0a, 0xfa, 0x1f, 0x42]);
const JXL_CONTAINER = bytes([0x00, 0x00, 0x00, 0x0c, 0x4a, 0x58, 0x4c, 0x20, 0x0d, 0x0a, 0x87, 0x0a], [0, 0, 0, 0x14], 'ftypjxl ');
const HEIC = ftyp('heic', ['mif1', 'heic']);
const TIFF_LE = bytes('II', [0x2a, 0x00, 8, 0, 0, 0]);
const TIFF_BE = bytes('MM', [0x00, 0x2a, 0, 0, 0, 8]);

/** 3x2 RGBA test image with varying alpha */
function testPixels() {
  const data = new Uint8ClampedArray(3 * 2 * 4);
  for (let i = 0; i < 6; i++) data.set([i * 40, 255 - i * 40, 100, i === 5 ? 128 : 255], i * 4);
  return { width: 3, height: 2, data };
}

/* ---------------- sniffing ---------------- */

test('sniffExoticFormat: JPEG XL codestream and container', () => {
  assert.equal(sniffExoticFormat(JXL_CODESTREAM), 'jxl');
  assert.equal(sniffExoticFormat(JXL_CONTAINER), 'jxl');
  assert.equal(sniffExoticFormat(JXL_CONTAINER.buffer), 'jxl', 'ArrayBuffer input');
  assert.equal(sniffExoticFormat(ftyp('jxl ')), 'jxl');
  assert.equal(sniffExoticFormat(bytes([0x00, 0x00, 0x00, 0x0c, 0x4a, 0x58, 0x4c, 0x20, 0x0d, 0x0a, 0x87])), null, 'truncated container');
});

test('sniffExoticFormat: HEIC/HEIF brands', () => {
  for (const brand of ['heic', 'heix', 'hevc', 'hevx', 'mif1', 'msf1']) {
    assert.equal(sniffExoticFormat(ftyp(brand)), 'heic', brand);
  }
  // HEVC brand only among compatible brands
  assert.equal(sniffExoticFormat(ftyp('miaf', ['mif1', 'heic'])), 'heic');
  // AVIF shares the container and lists mif1, but browsers decode it natively
  assert.equal(sniffExoticFormat(ftyp('avif', ['mif1', 'miaf', 'MA1B'])), null);
  assert.equal(sniffExoticFormat(ftyp('mif1', ['avif', 'miaf'])), 'heic', 'major mif1 wins');
  assert.equal(sniffExoticFormat(ftyp('miaf', ['avif', 'mif1'])), null);
  // MP4 / QuickTime are not images
  assert.equal(sniffExoticFormat(ftyp('isom', ['iso2', 'avc1', 'mp41'])), null);
  assert.equal(sniffExoticFormat(ftyp('qt  ')), null);
});

test('sniffExoticFormat: TIFF byte orders', () => {
  assert.equal(sniffExoticFormat(TIFF_LE), 'tiff');
  assert.equal(sniffExoticFormat(TIFF_BE), 'tiff');
  assert.equal(sniffExoticFormat(bytes('II', [0x2b, 0x00])), null, 'BigTIFF is not claimed');
  assert.equal(sniffExoticFormat(bytes('MM', [0x2a, 0x00])), null, 'wrong byte order marker');
});

test('sniffExoticFormat: common and invalid inputs return null', () => {
  assert.equal(sniffExoticFormat(makePng(1, 1, () => [0, 0, 0, 255])), null);
  assert.equal(sniffExoticFormat(bytes([0xff, 0xd8, 0xff, 0xe0])), null, 'JPEG');
  assert.equal(sniffExoticFormat(bytes('RIFF', [0, 0, 0, 0], 'WEBPVP8 ')), null, 'WebP');
  assert.equal(sniffExoticFormat(bytes('GIF89a')), null);
  assert.equal(sniffExoticFormat(new Uint8Array(0)), null);
  assert.equal(sniffExoticFormat(bytes([0xff])), null);
  assert.equal(sniffExoticFormat(undefined), null);
  assert.equal(sniffExoticFormat('II*\0'), null, 'strings are not bytes');
});

test('formatFromFilename and fileStem', () => {
  assert.equal(formatFromFilename('a.JXL'), 'jxl');
  assert.equal(formatFromFilename('IMG_0001.HEIC'), 'heic');
  assert.equal(formatFromFilename('x.heif'), 'heic');
  assert.equal(formatFromFilename('scan.tif'), 'tiff');
  assert.equal(formatFromFilename('scan.TIFF'), 'tiff');
  assert.equal(formatFromFilename('a.png'), null);
  assert.equal(formatFromFilename('heic'), null);
  assert.equal(formatFromFilename(undefined), null);
  assert.equal(fileStem('photo.final.HEIC'), 'photo.final');
  assert.equal(fileStem('dir/sub/pic.jxl'), 'pic');
  assert.equal(fileStem('noext'), 'noext');
  assert.equal(fileStem(''), 'image');
  assert.equal(fileStem(undefined), 'image');
});

test('decoder CDN URLs are pinned jsDelivr modules', () => {
  assert.equal(DECODER_URLS.jxl, 'https://cdn.jsdelivr.net/npm/@jsquash/jxl@1.3.0/+esm');
  assert.equal(DECODER_URLS.tiff, 'https://cdn.jsdelivr.net/npm/utif2@4.1.0/+esm');
  assert.match(DECODER_URLS.heic, /^https:\/\/cdn\.jsdelivr\.net\/npm\/heic-to@1\.1\.14\/dist\/.*heic-to\.js$/);
});

/* ---------------- decoding with mocked loaders ---------------- */

test('JPEG XL: decode(ArrayBuffer) -> ImageData -> PNG File', async () => {
  const px = testPixels();
  let received = null;
  const file = new File([JXL_CODESTREAM], 'photo.jxl', { type: 'image/jxl' });
  const out = await decodeImageToPngFile(file, {
    loaders: {
      jxl: async () => ({
        decode: async (buf) => {
          received = buf;
          return px;
        },
      }),
    },
  });
  assert.ok(received instanceof ArrayBuffer);
  assert.deepEqual(new Uint8Array(received), JXL_CODESTREAM);
  assert.ok(out instanceof File);
  assert.equal(out.name, 'photo.png');
  assert.equal(out.type, 'image/png');
  const png = new Uint8Array(await out.arrayBuffer());
  const hdr = pngHeader(png);
  assert.deepEqual([hdr.width, hdr.height, hdr.colorType], [3, 2, 6]);
  assert.deepEqual([...decodePng(png, nodeZipLib).data], [...px.data], 'pixels incl. alpha preserved');
});

test('HEIC: heicTo({ blob, type: "image/png" }) result is returned as <stem>.png', async () => {
  const png = makePng(5, 4, () => [1, 2, 3, 255]);
  let args = null;
  const file = new File([HEIC], 'IMG_1234.HEIC');
  const out = await decodeImageToPngFile(file, {
    loaders: {
      heic: async () => ({
        heicTo: async (a) => {
          args = a;
          return new Blob([png], { type: 'image/png' });
        },
      }),
    },
  });
  assert.equal(args.type, 'image/png');
  assert.ok(args.blob instanceof Blob);
  assert.deepEqual(new Uint8Array(await args.blob.arrayBuffer()), HEIC);
  assert.equal(out.name, 'IMG_1234.png');
  assert.equal(out.type, 'image/png');
  assert.deepEqual(new Uint8Array(await out.arrayBuffer()), png);
});

test('TIFF: UTIF decode + decodeImage + toRGBA8 (largest page, default export)', async () => {
  const px = testPixels();
  const calls = [];
  const UTIF = {
    decode(buf) {
      calls.push(['decode', buf instanceof ArrayBuffer]);
      return [{ id: 'thumb' }, { id: 'main' }, { id: 'broken' }];
    },
    decodeImage(buf, ifd) {
      calls.push(['decodeImage', ifd.id]);
      if (ifd.id === 'broken') throw new Error('unsupported compression');
      Object.assign(ifd, ifd.id === 'thumb' ? { width: 1, height: 1 } : { width: 3, height: 2 });
    },
    toRGBA8(ifd) {
      calls.push(['toRGBA8', ifd.id]);
      return new Uint8Array(px.data);
    },
  };
  const out = await decodeImageToPngFile(new File([TIFF_BE], 'scan.tiff'), { loaders: { tiff: async () => ({ default: UTIF }) } });
  assert.deepEqual(calls, [['decode', true], ['decodeImage', 'thumb'], ['decodeImage', 'main'], ['decodeImage', 'broken'], ['toRGBA8', 'main']]);
  assert.equal(out.name, 'scan.png');
  const img = decodePng(new Uint8Array(await out.arrayBuffer()), nodeZipLib);
  assert.deepEqual([img.width, img.height], [3, 2]);
  assert.deepEqual([...img.data], [...px.data]);
});

test('extension fallback is used when magic bytes are inconclusive', async () => {
  let used = null;
  const loader = (fmt) => async () => {
    used = fmt;
    return { heicTo: async () => new Blob([makePng(1, 1, () => [0, 0, 0, 255])]), decode: async () => testPixels() };
  };
  await decodeImageToPngFile(new File([bytes('garbage-bytes-here')], 'x.heif'), { loaders: { heic: loader('heic'), jxl: loader('jxl') } });
  assert.equal(used, 'heic');
  // magic bytes win over a misleading extension
  await decodeImageToPngFile(new File([JXL_CODESTREAM], 'x.heic'), { loaders: { heic: loader('heic'), jxl: loader('jxl') } });
  assert.equal(used, 'jxl');
});

test('unsupported formats throw a friendly error without loading anything', async () => {
  let loaded = false;
  const loaders = { jxl: async () => ((loaded = true), {}), heic: async () => ((loaded = true), {}), tiff: async () => ((loaded = true), {}) };
  for (const f of [new File([makePng(1, 1, () => [0, 0, 0, 255])], 'a.png'), new File([bytes('BM....')], 'a.bmp'), new Blob([new Uint8Array(4)])]) {
    await assert.rejects(
      decodeImageToPngFile(f, { loaders }),
      (e) => e instanceof ImageDecodeError && e.code === 'unsupported' && /isn't supported.*PNG, JPEG/.test(e.message),
    );
  }
  assert.equal(loaded, false);
  await assert.rejects(decodeImageToPngFile(null), /choose an image/);
});

test('CDN/loader failures produce a clear error and are retried next time', async () => {
  let attempts = 0;
  const flaky = async () => {
    attempts++;
    if (attempts === 1) throw new TypeError('Failed to fetch dynamically imported module');
    return { decode: async () => testPixels() };
  };
  const file = new File([JXL_CODESTREAM], 'a.jxl');
  await assert.rejects(decodeImageToPngFile(file, { loaders: { jxl: flaky } }), (e) => {
    assert.ok(e instanceof ImageDecodeError);
    assert.equal(e.code, 'loader');
    assert.match(e.message, /Couldn't load the JPEG XL decoder from cdn\.jsdelivr\.net/);
    assert.match(e.cause.message, /Failed to fetch/);
    return true;
  });
  const ok = await decodeImageToPngFile(file, { loaders: { jxl: flaky } });
  assert.equal(ok.type, 'image/png');
  assert.equal(attempts, 2);
});

test('decoder modules are loaded once and cached', async () => {
  let loads = 0;
  const loader = async () => {
    loads++;
    return { decode: async () => testPixels() };
  };
  const file = new File([JXL_CODESTREAM], 'a.jxl');
  await decodeImageToPngFile(file, { loaders: { jxl: loader } });
  await decodeImageToPngFile(file, { loaders: { jxl: loader } });
  assert.equal(loads, 1);
});

test('decode failures and bad decoder output are reported as decode errors', async () => {
  const file = new File([JXL_CODESTREAM], 'a.jxl');
  const cases = [
    [{ decode: async () => { throw new Error('bad codestream'); } }, /JPEG XL image could not be decoded.*damaged/],
    [{}, /JPEG XL image could not be decoded/],
    [{ decode: async () => ({ width: 0, height: 2, data: new Uint8ClampedArray(0) }) }, /no image data/],
    [{ decode: async () => ({ width: 2, height: 2, data: new Uint8ClampedArray(4) }) }, /truncated/],
    [{ decode: async () => ({ width: 20000, height: 20000, data: new Uint8ClampedArray(4) }) }, /too large \(20000×20000\)/],
  ];
  for (const [mod, re] of cases) {
    await assert.rejects(
      decodeImageToPngFile(file, { loaders: { jxl: async () => mod } }),
      (e) => e instanceof ImageDecodeError && e.code === 'decode' && re.test(e.message),
    );
  }
  // HEIC converter that returns something other than a PNG
  await assert.rejects(
    decodeImageToPngFile(new File([HEIC], 'a.heic'), { loaders: { heic: async () => ({ heicTo: async () => new Blob(['nope']) }) } }),
    /returned no PNG/,
  );
  // TIFF with no decodable pages
  const UTIF = { decode: () => [{}], decodeImage: () => { throw new Error('x'); }, toRGBA8: () => new Uint8Array() };
  await assert.rejects(decodeImageToPngFile(new File([TIFF_LE], 'a.tif'), { loaders: { tiff: async () => UTIF } }), /TIFF image could not be decoded/);
});

test('imageDataToPngBytes falls back to the pure-JS encoder without Canvas', async () => {
  const px = testPixels();
  const png = await imageDataToPngBytes(px);
  assert.deepEqual([...decodePng(png, nodeZipLib).data], [...px.data]);
  // plain Uint8Array pixel data with extra trailing bytes
  const png2 = await imageDataToPngBytes({ width: 3, height: 2, data: new Uint8Array([...px.data, 9, 9, 9, 9]) });
  assert.deepEqual([...decodePng(png2, nodeZipLib).data], [...px.data]);
});

/* ---------------- native-first helper ---------------- */

test('ensureDecodableImage only decodes exotic formats the browser cannot show', async () => {
  const pngFile = new File([makePng(1, 1, () => [0, 0, 0, 255])], 'a.png');
  let checked = 0;
  const nativeYes = async () => ((checked++), true);
  const nativeNo = async () => ((checked++), false);
  const loaders = { heic: async () => ({ heicTo: async () => new Blob([makePng(2, 2, () => [9, 9, 9, 255])]) }) };

  assert.equal(await ensureDecodableImage(pngFile, { nativeCheck: nativeNo, loaders }), pngFile, 'common formats untouched');
  assert.equal(checked, 0, 'no native probe for common formats');

  const heic = new File([HEIC], 'IMG.HEIC');
  assert.equal(await ensureDecodableImage(heic, { nativeCheck: nativeYes, loaders }), heic, 'Safari decodes HEIC natively');
  const converted = await ensureDecodableImage(heic, { nativeCheck: nativeNo, loaders });
  assert.equal(converted.name, 'IMG.png');
  assert.equal(converted.type, 'image/png');
  assert.equal(checked, 2);
  await assert.rejects(ensureDecodableImage(undefined), /choose an image/);
});

test('canDecodeNatively is false without browser decoders (Node)', async () => {
  assert.equal(await canDecodeNatively(new Blob([HEIC])), false);
});
