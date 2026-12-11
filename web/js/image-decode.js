/**
 * image-decode.js — lazy decoding of exotic image formats (JPEG XL, HEIC/HEIF,
 * TIFF) into standard PNG files for iOS Cloak (zero-build ES module).
 *
 * Decoders are only downloaded from the jsDelivr CDN when they are actually
 * needed, i.e. when the browser cannot decode the image natively:
 *
 *   import { ensureDecodableImage } from './image-decode.js';
 *   const usable = await ensureDecodableImage(file); // original file, or a converted PNG
 *
 * or explicitly:
 *
 *   import { decodeImageToPngFile } from './image-decode.js';
 *   const png = await decodeImageToPngFile(file);
 *
 * `loaders` can replace the CDN imports (e.g. for offline tests):
 *   { jxl: () => import(...), heic: () => ..., tiff: () => ... }
 */

import { encodePng } from './icon.js';

/** CDN modules for each decoder (pinned versions). */
export const DECODER_URLS = Object.freeze({
  // decode(ArrayBuffer) -> Promise<ImageData>; WASM is fetched from the same CDN path
  jxl: 'https://cdn.jsdelivr.net/npm/@jsquash/jxl@1.3.0/+esm',
  // heicTo({ blob, type, quality }) -> Promise<Blob>  (libheif in a Web Worker)
  heic: 'https://cdn.jsdelivr.net/npm/heic-to@1.1.14/dist/heic-to.js',
  // default export: { decode(buf) -> IFD[], decodeImage(buf, ifd), toRGBA8(ifd) -> Uint8Array }
  tiff: 'https://cdn.jsdelivr.net/npm/utif2@4.1.0/+esm',
});

const FORMAT_LABELS = { jxl: 'JPEG XL', heic: 'HEIC/HEIF', tiff: 'TIFF' };
/** Refuse absurd dimensions before allocating pixel buffers (~100 megapixels). */
export const MAX_DECODED_PIXELS = 100_000_000;

/** User-facing decoding error. `code`: 'unsupported' | 'loader' | 'decode'. */
export class ImageDecodeError extends Error {
  constructor(message, code, cause) {
    super(message);
    this.name = 'ImageDecodeError';
    this.code = code;
    if (cause !== undefined) this.cause = cause;
  }
}

/* ------------------------------------------------------------------ */
/* Sniffing                                                            */
/* ------------------------------------------------------------------ */

const JXL_CONTAINER = [0x00, 0x00, 0x00, 0x0c, 0x4a, 0x58, 0x4c, 0x20, 0x0d, 0x0a, 0x87, 0x0a];
/** Brands that identify HEIC/HEIF when they are the major brand. */
const HEIF_MAJOR_BRANDS = new Set(['heic', 'heix', 'hevc', 'hevx', 'mif1', 'msf1']);
/** HEVC-specific brands that identify HEIC even among the compatible brands. */
const HEIF_COMPAT_BRANDS = new Set(['heic', 'heix', 'hevc', 'hevx']);
/** Formats browsers decode natively that share the ISOBMFF/HEIF container. */
const NATIVE_ISOBMFF_BRANDS = new Set(['avif', 'avis']);

function toBytes(input) {
  if (input instanceof Uint8Array) return input;
  if (input instanceof ArrayBuffer) return new Uint8Array(input);
  if (ArrayBuffer.isView(input)) return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  return new Uint8Array(0);
}

const ascii = (b, start, len) => String.fromCharCode(...b.subarray(start, start + len));

/**
 * Detect JPEG XL, HEIC/HEIF or TIFF from magic bytes.
 * @param {Uint8Array | ArrayBuffer} input at least the first ~64 bytes
 * @returns {'jxl' | 'heic' | 'tiff' | null}
 */
export function sniffExoticFormat(input) {
  const b = toBytes(input);
  if (b.length >= 2 && b[0] === 0xff && b[1] === 0x0a) return 'jxl'; // JXL codestream
  if (b.length >= 12 && JXL_CONTAINER.every((v, i) => b[i] === v)) return 'jxl'; // JXL ISOBMFF container
  if (b.length >= 4) {
    if (b[0] === 0x49 && b[1] === 0x49 && b[2] === 0x2a && b[3] === 0x00) return 'tiff'; // "II*\0"
    if (b[0] === 0x4d && b[1] === 0x4d && b[2] === 0x00 && b[3] === 0x2a) return 'tiff'; // "MM\0*"
  }
  if (b.length >= 12 && ascii(b, 4, 4) === 'ftyp') {
    const major = ascii(b, 8, 4);
    if (major === 'jxl ') return 'jxl';
    if (NATIVE_ISOBMFF_BRANDS.has(major)) return null; // AVIF also lists mif1
    if (HEIF_MAJOR_BRANDS.has(major)) return 'heic';
    // compatible brands follow major_brand (4) + minor_version (4)
    const boxSize = (b[0] << 24) | (b[1] << 16) | (b[2] << 8) | b[3];
    const end = Math.min(b.length, boxSize >>> 0 || b.length, 256);
    const compat = [];
    for (let p = 16; p + 4 <= end; p += 4) compat.push(ascii(b, p, 4));
    if (compat.some((c) => NATIVE_ISOBMFF_BRANDS.has(c))) return null;
    if (compat.some((c) => HEIF_COMPAT_BRANDS.has(c))) return 'heic';
  }
  return null;
}

/**
 * Format from a file name extension.
 * @param {string} name
 * @returns {'jxl' | 'heic' | 'tiff' | null}
 */
export function formatFromFilename(name) {
  const m = /\.([a-z0-9]+)$/i.exec(String(name || ''));
  if (!m) return null;
  switch (m[1].toLowerCase()) {
    case 'jxl':
      return 'jxl';
    case 'heic':
    case 'heif':
    case 'hif':
      return 'heic';
    case 'tif':
    case 'tiff':
      return 'tiff';
    default:
      return null;
  }
}

/** "photo.final.HEIC" -> "photo.final" */
export function fileStem(name) {
  const base = String(name || '').split(/[\\/]/).pop() || '';
  const stem = base.replace(/\.[^.]*$/, '').trim();
  return stem || 'image';
}

/* ------------------------------------------------------------------ */
/* Loaders                                                             */
/* ------------------------------------------------------------------ */

const defaultLoaders = {
  jxl: () => import(/* @vite-ignore */ DECODER_URLS.jxl),
  heic: () => import(/* @vite-ignore */ DECODER_URLS.heic),
  tiff: () => import(/* @vite-ignore */ DECODER_URLS.tiff),
};

/** Module promises cached per loader function (failed loads are retried next time). */
const moduleCache = new WeakMap();

function loadModule(format, loader) {
  let p = moduleCache.get(loader);
  if (!p) {
    p = Promise.resolve()
      .then(() => loader())
      .catch((err) => {
        moduleCache.delete(loader);
        throw err;
      });
    moduleCache.set(loader, p);
  }
  return p.catch((err) => {
    throw new ImageDecodeError(
      `Couldn't load the ${FORMAT_LABELS[format]} decoder from cdn.jsdelivr.net. Check your internet connection or disable content blockers for this page, then try again — or convert the image to PNG or JPEG first.`,
      'loader',
      err,
    );
  });
}

/* ------------------------------------------------------------------ */
/* Pixels -> PNG                                                       */
/* ------------------------------------------------------------------ */

function checkImageData(img, format) {
  const w = img && Number(img.width);
  const h = img && Number(img.height);
  if (!img || !Number.isInteger(w) || !Number.isInteger(h) || w <= 0 || h <= 0 || !img.data) {
    throw new ImageDecodeError(`This ${FORMAT_LABELS[format]} image could not be decoded (no image data).`, 'decode');
  }
  if (w * h > MAX_DECODED_PIXELS) {
    throw new ImageDecodeError(`This image is too large (${w}×${h}). Please use an image under 100 megapixels.`, 'decode');
  }
  if (img.data.length < w * h * 4) {
    throw new ImageDecodeError(`This ${FORMAT_LABELS[format]} image could not be decoded (truncated pixel data).`, 'decode');
  }
  return { width: w, height: h, data: img.data };
}

function makeCanvas(w, h) {
  if (typeof OffscreenCanvas === 'function') return new OffscreenCanvas(w, h);
  if (typeof document !== 'undefined' && typeof document.createElement === 'function') {
    const c = document.createElement('canvas');
    c.width = w;
    c.height = h;
    return c;
  }
  return null;
}

async function canvasToPngBlob(canvas) {
  if (typeof canvas.convertToBlob === 'function') return canvas.convertToBlob({ type: 'image/png' });
  return new Promise((resolve, reject) => canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('PNG encoding failed'))), 'image/png'));
}

/**
 * Encode RGBA pixels as PNG bytes: via <canvas> in the browser, or the pure-JS
 * encoder from icon.js where Canvas is unavailable.
 * @param {{ width: number, height: number, data: Uint8Array | Uint8ClampedArray }} img
 * @returns {Promise<Uint8Array>}
 */
export async function imageDataToPngBytes(img) {
  const { width, height } = img;
  const data = img.data instanceof Uint8ClampedArray ? img.data : new Uint8ClampedArray(img.data.buffer, img.data.byteOffset, width * height * 4);
  const canvas = typeof ImageData === 'function' ? makeCanvas(width, height) : null;
  if (canvas) {
    const ctx = canvas.getContext('2d');
    ctx.putImageData(new ImageData(data.length === width * height * 4 ? data : data.slice(0, width * height * 4), width, height), 0, 0);
    const blob = await canvasToPngBlob(canvas);
    return new Uint8Array(await blob.arrayBuffer());
  }
  return encodePng(width, height, data, { alpha: true });
}

/* ------------------------------------------------------------------ */
/* Format adapters                                                     */
/* ------------------------------------------------------------------ */

async function decodeJxl(mod, buffer) {
  const decode = mod.decode || (mod.default && mod.default.decode);
  if (typeof decode !== 'function') throw new Error('decoder module has no decode()');
  return { kind: 'pixels', image: await decode(buffer) };
}

async function decodeHeic(mod, blob) {
  const heicTo = mod.heicTo || (mod.default && (mod.default.heicTo || mod.default));
  if (typeof heicTo !== 'function') throw new Error('decoder module has no heicTo()');
  const out = await heicTo({ blob, type: 'image/png' });
  if (!out || typeof out.arrayBuffer !== 'function') throw new Error('heicTo() returned no image');
  return { kind: 'png', bytes: new Uint8Array(await out.arrayBuffer()) };
}

async function decodeTiff(mod, buffer) {
  const UTIF = mod.decodeImage ? mod : mod.default;
  if (!UTIF || typeof UTIF.decode !== 'function' || typeof UTIF.decodeImage !== 'function' || typeof UTIF.toRGBA8 !== 'function') {
    throw new Error('decoder module has no decode()/decodeImage()/toRGBA8()');
  }
  const ifds = UTIF.decode(buffer);
  if (!Array.isArray(ifds) || !ifds.length) throw new Error('no images in TIFF');
  // Decode pages until we find the largest real image (skips thumbnails / EXIF IFDs)
  let best = null;
  for (const ifd of ifds.slice(0, 16)) {
    try {
      UTIF.decodeImage(buffer, ifd);
    } catch {
      continue;
    }
    const w = ifd.width;
    const h = ifd.height;
    if (w > 0 && h > 0 && (!best || w * h > best.width * best.height)) best = ifd;
  }
  if (!best) throw new Error('no decodable image in TIFF');
  const rgba = UTIF.toRGBA8(best);
  return { kind: 'pixels', image: { width: best.width, height: best.height, data: rgba } };
}

const ADAPTERS = {
  jxl: (mod, ctx) => decodeJxl(mod, ctx.buffer),
  heic: (mod, ctx) => decodeHeic(mod, ctx.blob),
  tiff: (mod, ctx) => decodeTiff(mod, ctx.buffer),
};

/* ------------------------------------------------------------------ */
/* Public API                                                          */
/* ------------------------------------------------------------------ */

/**
 * Decode a JPEG XL, HEIC/HEIF or TIFF image into a standard PNG File.
 * @param {File | Blob} file
 * @param {{ loaders?: Partial<Record<'jxl' | 'heic' | 'tiff', () => Promise<any>>> }} [options]
 * @returns {Promise<File>} `<stem>.png`, type image/png
 */
export async function decodeImageToPngFile(file, { loaders } = {}) {
  if (!file || typeof file.arrayBuffer !== 'function') {
    throw new ImageDecodeError('Please choose an image file.', 'unsupported');
  }
  const buffer = await file.arrayBuffer();
  const bytes = new Uint8Array(buffer);
  const format = sniffExoticFormat(bytes) || formatFromFilename(file.name);
  if (!format) {
    throw new ImageDecodeError(
      "This image format isn't supported. Please use a PNG, JPEG, WebP, HEIC, JPEG XL or TIFF image.",
      'unsupported',
    );
  }

  const loader = (loaders && loaders[format]) || defaultLoaders[format];
  const mod = await loadModule(format, loader);

  let result;
  try {
    const blob = file instanceof Blob ? file : new Blob([bytes]);
    // decoders may transfer/detach the buffer they are given: hand each a copy
    result = await ADAPTERS[format](mod, { buffer: buffer.slice(0), blob });
  } catch (err) {
    if (err instanceof ImageDecodeError) throw err;
    throw new ImageDecodeError(
      `This ${FORMAT_LABELS[format]} image could not be decoded. It may be damaged or use an unsupported variant — try converting it to PNG or JPEG first.`,
      'decode',
      err,
    );
  }

  let png;
  if (result.kind === 'png') {
    png = result.bytes;
    if (!(png.length > 8 && png[0] === 0x89 && png[1] === 0x50)) {
      throw new ImageDecodeError(`This ${FORMAT_LABELS[format]} image could not be decoded (the converter returned no PNG).`, 'decode');
    }
  } else {
    const img = checkImageData(result.image, format);
    try {
      png = await imageDataToPngBytes(img);
    } catch (err) {
      throw new ImageDecodeError('The decoded image could not be converted to PNG.', 'decode', err);
    }
  }
  return new File([png], `${fileStem(file.name)}.png`, { type: 'image/png', lastModified: Date.now() });
}

/**
 * Can this browser decode the image natively (createImageBitmap / <img>)?
 * @param {Blob} file
 * @returns {Promise<boolean>}
 */
export async function canDecodeNatively(file) {
  if (typeof createImageBitmap === 'function') {
    try {
      const bmp = await createImageBitmap(file);
      const ok = bmp.width > 0 && bmp.height > 0;
      if (typeof bmp.close === 'function') bmp.close();
      if (ok) return true;
    } catch {
      /* try <img> below (Safari decodes some formats only via <img>) */
    }
  }
  if (typeof Image === 'function' && typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function') {
    const url = URL.createObjectURL(file);
    try {
      const img = new Image();
      img.src = url;
      await img.decode();
      return img.naturalWidth > 0 && img.naturalHeight > 0;
    } catch {
      return false;
    } finally {
      URL.revokeObjectURL(url);
    }
  }
  return false;
}

/**
 * Return `file` unchanged if it is not an exotic format or the browser can decode
 * it natively (e.g. HEIC on Safari, JPEG XL on newer Safari); otherwise decode it
 * to PNG with the lazily-loaded decoder.
 * @param {File | Blob} file
 * @param {{ loaders?: object, nativeCheck?: (file: Blob) => Promise<boolean> }} [options]
 * @returns {Promise<File | Blob>}
 */
export async function ensureDecodableImage(file, { loaders, nativeCheck = canDecodeNatively } = {}) {
  if (!file || typeof file.arrayBuffer !== 'function') throw new ImageDecodeError('Please choose an image file.', 'unsupported');
  const head = new Uint8Array(await file.slice(0, 256).arrayBuffer());
  const format = sniffExoticFormat(head) || formatFromFilename(file.name);
  if (!format) return file;
  if (await nativeCheck(file)) return file;
  return decodeImageToPngFile(file, { loaders });
}
