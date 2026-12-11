/**
 * icon.js — iOS app icon generator for iOS Cloak (zero-build ES module).
 *
 * Center-crops any image to 1:1 (cover fit), flattens transparency onto solid
 * white (#FFFFFF) and produces opaque PNGs (RGB colour type, no alpha channel)
 * for the standard iPhone / iPad icon sizes.
 *
 * In the browser the scaling is done with an HTML5 Canvas (OffscreenCanvas when
 * available). In environments without Canvas (e.g. Node tests) a pure-JS PNG
 * decoder and area-averaging resampler are used instead.
 *
 * PNG compression uses an injected fflate-compatible codec
 * (`{ zlibSync, unzlibSync, inflateSync }`) when available, else the browser's
 * CompressionStream('deflate').
 */

/** Icons written into Payload/<App>.app/ */
export const ICON_SPECS = Object.freeze([
  Object.freeze({ name: 'AppIcon60x60@2x.png', size: 120 }),
  Object.freeze({ name: 'AppIcon60x60@3x.png', size: 180 }),
  Object.freeze({ name: 'AppIcon76x76@2x~ipad.png', size: 152 }),
  Object.freeze({ name: 'AppIcon83.5x83.5@2x~ipad.png', size: 167 }),
  Object.freeze({ name: 'AppIcon1024x1024.png', size: 1024 }),
]);

const MASTER_SIZE = 1024;

/* ------------------------------------------------------------------ */
/* CRC-32                                                              */
/* ------------------------------------------------------------------ */

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

/**
 * CRC-32 (IEEE 802.3), as used by PNG and ZIP.
 * @param {Uint8Array} bytes
 * @param {number} [crc] running value from a previous call
 */
export function crc32(bytes, crc = 0) {
  let c = ~crc >>> 0;
  for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return ~c >>> 0;
}

/* ------------------------------------------------------------------ */
/* Pure pixel helpers                                                  */
/* ------------------------------------------------------------------ */

/**
 * Largest centred square inside a w×h image (cover fit).
 * @param {number} width
 * @param {number} height
 * @returns {{ sx: number, sy: number, size: number }}
 */
export function computeCenterCrop(width, height) {
  if (!(width > 0) || !(height > 0)) throw new Error('Image has no pixels');
  const size = Math.min(width, height);
  return {
    sx: Math.floor((width - size) / 2),
    sy: Math.floor((height - size) / 2),
    size,
  };
}

/**
 * Composite RGBA pixels onto opaque white, in place. Afterwards alpha = 255.
 * @param {Uint8Array | Uint8ClampedArray} rgba
 */
export function flattenOntoWhite(rgba) {
  for (let i = 0; i < rgba.length; i += 4) {
    const a = rgba[i + 3];
    if (a === 255) continue;
    const inv = 255 - a;
    rgba[i] = Math.round((rgba[i] * a + 255 * inv) / 255);
    rgba[i + 1] = Math.round((rgba[i + 1] * a + 255 * inv) / 255);
    rgba[i + 2] = Math.round((rgba[i + 2] * a + 255 * inv) / 255);
    rgba[i + 3] = 255;
  }
  return rgba;
}

/**
 * Area-averaging resample of a square region of an RGBA image to size×size.
 * Works for both down- and up-scaling.
 * @param {{ width: number, height: number, data: Uint8Array | Uint8ClampedArray }} img
 * @param {{ sx: number, sy: number, size: number }} crop
 * @param {number} size target edge length
 * @returns {Uint8ClampedArray} RGBA
 */
export function resampleSquare(img, crop, size) {
  const { width, data } = img;
  const out = new Uint8ClampedArray(size * size * 4);
  const scale = crop.size / size;
  // Precompute horizontal spans and weights
  const spans = (n) => {
    const res = [];
    for (let d = 0; d < n; d++) {
      let s0 = d * scale;
      let s1 = (d + 1) * scale;
      if (s1 - s0 < 1) {
        // upscaling: sample a 1px window centred on the target pixel
        const c = (s0 + s1) / 2;
        s0 = Math.max(0, Math.min(crop.size - 1, c - 0.5));
        s1 = s0 + 1;
      }
      const items = [];
      for (let s = Math.floor(s0); s < Math.ceil(s1) && s < crop.size; s++) {
        const w = Math.min(s + 1, s1) - Math.max(s, s0);
        if (w > 1e-9) items.push([s, w]);
      }
      res.push(items);
    }
    return res;
  };
  const xs = spans(size);
  const ys = spans(size);
  for (let dy = 0; dy < size; dy++) {
    for (let dx = 0; dx < size; dx++) {
      let r = 0;
      let g = 0;
      let b = 0;
      let a = 0;
      let wsum = 0;
      for (const [syo, wy] of ys[dy]) {
        const row = (crop.sy + syo) * width;
        for (const [sxo, wx] of xs[dx]) {
          const w = wx * wy;
          const p = (row + crop.sx + sxo) * 4;
          const pa = (data[p + 3] * w) / 255;
          // premultiplied accumulation avoids dark/colour fringes
          r += data[p] * pa;
          g += data[p + 1] * pa;
          b += data[p + 2] * pa;
          a += pa;
          wsum += w;
        }
      }
      const o = (dy * size + dx) * 4;
      if (a > 0) {
        out[o] = r / a;
        out[o + 1] = g / a;
        out[o + 2] = b / a;
      }
      out[o + 3] = wsum > 0 ? (a / wsum) * 255 : 0;
    }
  }
  return out;
}

/* ------------------------------------------------------------------ */
/* zlib plumbing                                                       */
/* ------------------------------------------------------------------ */

async function streamTransform(bytes, stream) {
  const res = new Response(new Blob([bytes]).stream().pipeThrough(stream));
  return new Uint8Array(await res.arrayBuffer());
}

async function zlibCompress(bytes, codec) {
  if (codec && typeof codec.zlibSync === 'function') return codec.zlibSync(bytes, { level: 9 });
  if (typeof CompressionStream === 'function') return streamTransform(bytes, new CompressionStream('deflate'));
  throw new Error('No zlib compressor available (inject a codec with zlibSync)');
}

function zlibDecompressSync(bytes, codec) {
  if (codec && typeof codec.unzlibSync === 'function') return codec.unzlibSync(bytes);
  if (codec && typeof codec.inflateSync === 'function') return codec.inflateSync(bytes.subarray(2));
  throw new Error('No zlib decompressor available (inject a codec with unzlibSync)');
}

function rawInflateSync(bytes, codec) {
  if (codec && typeof codec.inflateSync === 'function') return codec.inflateSync(bytes);
  throw new Error('No raw inflate available (inject a codec with inflateSync)');
}

/* ------------------------------------------------------------------ */
/* PNG encoder                                                         */
/* ------------------------------------------------------------------ */

const PNG_SIGNATURE = Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a);

function pngChunk(type, data) {
  const out = new Uint8Array(12 + data.length);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, data.length, false);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  dv.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)), false);
  return out;
}

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

/**
 * Encode 8-bit pixels as PNG.
 * @param {number} width
 * @param {number} height
 * @param {Uint8Array | Uint8ClampedArray} rgba RGBA input pixels (width*height*4)
 * @param {{ alpha?: boolean, codec?: any }} [opts] alpha=false (default) writes
 *   an opaque RGB PNG (colour type 2) and drops the alpha channel.
 * @returns {Promise<Uint8Array>}
 */
export async function encodePng(width, height, rgba, opts = {}) {
  const alpha = !!opts.alpha;
  const ch = alpha ? 4 : 3;
  const stride = width * ch;
  const raw = new Uint8Array((stride + 1) * height);
  const prev = new Uint8Array(stride);
  const cur = new Uint8Array(stride);
  const cand = [0, 1, 2, 3, 4].map(() => new Uint8Array(stride));

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const s = (y * width + x) * 4;
      const d = x * ch;
      cur[d] = rgba[s];
      cur[d + 1] = rgba[s + 1];
      cur[d + 2] = rgba[s + 2];
      if (alpha) cur[d + 3] = rgba[s + 3];
    }
    // Adaptive filter selection: minimum sum of absolute differences
    let best = 0;
    let bestScore = Infinity;
    for (let f = 0; f < 5; f++) {
      const o = cand[f];
      let score = 0;
      for (let i = 0; i < stride; i++) {
        const a = i >= ch ? cur[i - ch] : 0;
        const b = prev[i];
        const c = i >= ch ? prev[i - ch] : 0;
        let v;
        switch (f) {
          case 0:
            v = cur[i];
            break;
          case 1:
            v = cur[i] - a;
            break;
          case 2:
            v = cur[i] - b;
            break;
          case 3:
            v = cur[i] - ((a + b) >> 1);
            break;
          default:
            v = cur[i] - paeth(a, b, c);
        }
        v &= 0xff;
        o[i] = v;
        score += v < 128 ? v : 256 - v;
      }
      if (score < bestScore) {
        bestScore = score;
        best = f;
      }
    }
    const rowStart = y * (stride + 1);
    raw[rowStart] = best;
    raw.set(cand[best], rowStart + 1);
    prev.set(cur);
  }

  const ihdr = new Uint8Array(13);
  const dv = new DataView(ihdr.buffer);
  dv.setUint32(0, width, false);
  dv.setUint32(4, height, false);
  ihdr[8] = 8; // bit depth
  ihdr[9] = alpha ? 6 : 2; // colour type
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const idat = await zlibCompress(raw, opts.codec);
  const srgb = Uint8Array.of(0); // perceptual rendering intent

  const parts = [PNG_SIGNATURE, pngChunk('IHDR', ihdr), pngChunk('sRGB', srgb), pngChunk('IDAT', idat), pngChunk('IEND', new Uint8Array(0))];
  const total = parts.reduce((n, p) => n + p.length, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}

/* ------------------------------------------------------------------ */
/* PNG decoder (pure JS; used without Canvas and for CgBI icons)       */
/* ------------------------------------------------------------------ */

/** @param {Uint8Array} bytes */
export function isPng(bytes) {
  return bytes && bytes.length >= 8 && PNG_SIGNATURE.every((b, i) => bytes[i] === b);
}

/**
 * Read PNG chunk structure.
 * @param {Uint8Array} bytes
 */
export function readPngInfo(bytes) {
  if (!isPng(bytes)) throw new Error('Not a PNG file');
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let pos = 8;
  const info = { width: 0, height: 0, bitDepth: 0, colorType: 0, interlace: 0, cgbi: false, palette: null, trns: null, idat: [] };
  while (pos + 8 <= bytes.length) {
    const len = dv.getUint32(pos, false);
    const type = String.fromCharCode(bytes[pos + 4], bytes[pos + 5], bytes[pos + 6], bytes[pos + 7]);
    const data = bytes.subarray(pos + 8, pos + 8 + len);
    if (type === 'CgBI') info.cgbi = true;
    else if (type === 'IHDR') {
      info.width = dv.getUint32(pos + 8, false);
      info.height = dv.getUint32(pos + 12, false);
      info.bitDepth = bytes[pos + 16];
      info.colorType = bytes[pos + 17];
      info.interlace = bytes[pos + 20];
    } else if (type === 'PLTE') info.palette = data;
    else if (type === 'tRNS') info.trns = data;
    else if (type === 'IDAT') info.idat.push(data);
    else if (type === 'IEND') break;
    pos += 12 + len;
  }
  return info;
}

/**
 * Decode a (non-interlaced) PNG, including Apple "CgBI" crushed PNGs, to RGBA.
 * @param {Uint8Array} bytes
 * @param {any} codec fflate-compatible codec ({ unzlibSync, inflateSync })
 * @returns {{ width: number, height: number, data: Uint8ClampedArray }}
 */
export function decodePng(bytes, codec) {
  const info = readPngInfo(bytes);
  const { width, height, bitDepth, colorType, interlace, cgbi } = info;
  if (!width || !height) throw new Error('PNG has no IHDR');
  if (interlace) throw new Error('Interlaced PNGs are not supported by the fallback decoder');
  const channels = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[colorType];
  if (!channels) throw new Error(`Unsupported PNG colour type ${colorType}`);

  const idatLen = info.idat.reduce((n, c) => n + c.length, 0);
  const idat = new Uint8Array(idatLen);
  let o = 0;
  for (const c of info.idat) {
    idat.set(c, o);
    o += c.length;
  }
  const raw = cgbi ? rawInflateSync(idat, codec) : zlibDecompressSync(idat, codec);

  const bitsPP = channels * bitDepth;
  const bpp = Math.max(1, bitsPP >> 3);
  const stride = Math.ceil((width * bitsPP) / 8);
  if (raw.length < (stride + 1) * height) throw new Error('PNG image data is truncated');

  const lines = new Uint8Array(stride * height);
  const prevZero = new Uint8Array(stride);
  for (let y = 0; y < height; y++) {
    const f = raw[y * (stride + 1)];
    const src = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    const line = lines.subarray(y * stride, (y + 1) * stride);
    const prev = y > 0 ? lines.subarray((y - 1) * stride, y * stride) : prevZero;
    for (let i = 0; i < stride; i++) {
      const a = i >= bpp ? line[i - bpp] : 0;
      const b = prev[i];
      const c = i >= bpp ? prev[i - bpp] : 0;
      let v = src[i];
      switch (f) {
        case 0:
          break;
        case 1:
          v += a;
          break;
        case 2:
          v += b;
          break;
        case 3:
          v += (a + b) >> 1;
          break;
        case 4:
          v += paeth(a, b, c);
          break;
        default:
          throw new Error(`Bad PNG filter type ${f}`);
      }
      line[i] = v & 0xff;
    }
  }

  const out = new Uint8ClampedArray(width * height * 4);
  const maxV = (1 << bitDepth) - 1;
  const sample = (line, idx) => {
    // idx = sample index in the line
    if (bitDepth === 8) return line[idx];
    if (bitDepth === 16) return line[idx * 2];
    const bitPos = idx * bitDepth;
    const byte = line[bitPos >> 3];
    const shift = 8 - bitDepth - (bitPos & 7);
    return (byte >> shift) & maxV;
  };
  const to8 = (v) => (bitDepth >= 8 ? v : Math.round((v * 255) / maxV));
  const trns = info.trns;
  const dv = trns ? new DataView(trns.buffer, trns.byteOffset, trns.byteLength) : null;

  for (let y = 0; y < height; y++) {
    const line = lines.subarray(y * stride, (y + 1) * stride);
    for (let x = 0; x < width; x++) {
      const p = (y * width + x) * 4;
      let r;
      let g;
      let b;
      let a = 255;
      if (colorType === 0) {
        const v = sample(line, x);
        r = g = b = to8(v);
        if (dv && trns.length >= 2 && v === (bitDepth === 16 ? dv.getUint16(0) >> 8 : dv.getUint16(0))) a = 0;
      } else if (colorType === 2) {
        r = sample(line, x * 3);
        g = sample(line, x * 3 + 1);
        b = sample(line, x * 3 + 2);
        if (dv && trns.length >= 6) {
          const tr = dv.getUint16(0);
          const tg = dv.getUint16(2);
          const tb = dv.getUint16(4);
          const sh = bitDepth === 16 ? 8 : 0;
          if (r === tr >> sh && g === tg >> sh && b === tb >> sh) a = 0;
        }
      } else if (colorType === 3) {
        const idx = sample(line, x);
        const pal = info.palette;
        if (!pal || idx * 3 + 2 >= pal.length) throw new Error('PNG palette index out of range');
        r = pal[idx * 3];
        g = pal[idx * 3 + 1];
        b = pal[idx * 3 + 2];
        if (trns && idx < trns.length) a = trns[idx];
      } else if (colorType === 4) {
        r = g = b = to8(sample(line, x * 2));
        a = to8(sample(line, x * 2 + 1));
      } else {
        r = sample(line, x * 4);
        g = sample(line, x * 4 + 1);
        b = sample(line, x * 4 + 2);
        a = sample(line, x * 4 + 3);
      }
      if (cgbi) {
        // CgBI: BGRA order with premultiplied alpha
        const t = r;
        r = b;
        b = t;
        if (a > 0 && a < 255) {
          r = Math.min(255, Math.round((r * 255) / a));
          g = Math.min(255, Math.round((g * 255) / a));
          b = Math.min(255, Math.round((b * 255) / a));
        }
      }
      out[p] = r;
      out[p + 1] = g;
      out[p + 2] = b;
      out[p + 3] = a;
    }
  }
  return { width, height, data: out };
}

/**
 * Convert an Xcode-"crushed" CgBI PNG into a standard PNG that browsers can
 * display. Standard PNGs are returned unchanged. Returns null on failure.
 * @param {Uint8Array} bytes
 * @param {any} codec
 * @returns {Promise<Uint8Array | null>}
 */
export async function normalizePng(bytes, codec) {
  try {
    if (!isPng(bytes)) return null;
    const info = readPngInfo(bytes);
    if (!info.cgbi) return bytes;
    const img = decodePng(bytes, codec);
    return await encodePng(img.width, img.height, img.data, { alpha: true, codec });
  } catch {
    return null;
  }
}

/* ------------------------------------------------------------------ */
/* Canvas path                                                         */
/* ------------------------------------------------------------------ */

function hasCanvas() {
  return (
    typeof OffscreenCanvas === 'function' ||
    (typeof document !== 'undefined' && typeof document.createElement === 'function')
  );
}

function makeCanvas(w, h) {
  if (typeof OffscreenCanvas === 'function') return new OffscreenCanvas(w, h);
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  return c;
}

async function loadBitmap(blob) {
  if (typeof createImageBitmap === 'function') {
    try {
      return await createImageBitmap(blob);
    } catch {
      /* fall through to <img> */
    }
  }
  if (typeof Image === 'function' && typeof URL !== 'undefined' && URL.createObjectURL) {
    const url = URL.createObjectURL(blob);
    try {
      const img = new Image();
      img.src = url;
      await img.decode();
      return img;
    } finally {
      URL.revokeObjectURL(url);
    }
  }
  return null;
}

function sourceSize(src) {
  return {
    width: src.naturalWidth || src.videoWidth || src.width,
    height: src.naturalHeight || src.videoHeight || src.height,
  };
}

/**
 * Draw a square region of `src` into a new opaque white-backed size×size canvas,
 * halving in steps for high quality downscaling.
 */
function drawSquare(src, sx, sy, side, size) {
  let cur = { img: src, x: sx, y: sy, s: side };
  for (;;) {
    const target = cur.s > size * 2 ? Math.max(size, Math.round(cur.s / 2)) : size;
    const c = makeCanvas(target, target);
    const ctx = c.getContext('2d', { alpha: false });
    ctx.fillStyle = '#FFFFFF';
    ctx.fillRect(0, 0, target, target);
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(cur.img, cur.x, cur.y, cur.s, cur.s, 0, 0, target, target);
    if (target === size) return c;
    cur = { img: c, x: 0, y: 0, s: target };
  }
}

async function canvasToPng(canvas, size, codec) {
  const ctx = canvas.getContext('2d');
  const { data } = ctx.getImageData(0, 0, size, size);
  flattenOntoWhite(data);
  if ((codec && codec.zlibSync) || typeof CompressionStream === 'function') {
    return encodePng(size, size, data, { alpha: false, codec });
  }
  // Last resort: the browser's own PNG encoder (opaque pixels, RGBA container)
  const blob =
    typeof canvas.convertToBlob === 'function'
      ? await canvas.convertToBlob({ type: 'image/png' })
      : await new Promise((res, rej) => canvas.toBlob((b) => (b ? res(b) : rej(new Error('PNG encoding failed'))), 'image/png'));
  return new Uint8Array(await blob.arrayBuffer());
}

/* ------------------------------------------------------------------ */
/* Public API                                                          */
/* ------------------------------------------------------------------ */

function isImageDataLike(src) {
  return src && typeof src === 'object' && typeof src.width === 'number' && typeof src.height === 'number' && src.data && src.data.length >= src.width * src.height * 4;
}

/**
 * Generate all iOS icon PNGs from a source image.
 *
 * @param {File | Blob | ArrayBuffer | Uint8Array | ImageBitmap | HTMLImageElement |
 *   { width: number, height: number, data: Uint8Array | Uint8ClampedArray }} source
 * @param {{ codec?: any, specs?: ReadonlyArray<{ name: string, size: number }> }} [opts]
 * @returns {Promise<Array<{ name: string, size: number, bytes: Uint8Array }>>}
 */
export async function generateIcons(source, opts = {}) {
  const codec = opts.codec;
  const specs = opts.specs || ICON_SPECS;
  if (!source) throw new Error('No icon image provided');

  // Raw RGBA pixels (ImageData-like) -> pure JS path
  if (isImageDataLike(source)) return generateFromPixels(source, specs, codec);

  let blob = null;
  if (typeof Blob !== 'undefined' && source instanceof Blob) blob = source;
  else if (source instanceof ArrayBuffer || ArrayBuffer.isView(source)) {
    const bytes = source instanceof ArrayBuffer ? new Uint8Array(source) : new Uint8Array(source.buffer, source.byteOffset, source.byteLength);
    blob = new Blob([bytes]);
  }

  if (hasCanvas()) {
    const bitmap = blob ? await loadBitmap(blob) : source;
    if (!bitmap) throw new Error('Could not decode the icon image. Please use a PNG or JPEG file.');
    const { width, height } = sourceSize(bitmap);
    const crop = computeCenterCrop(width, height);
    const master = drawSquare(bitmap, crop.sx, crop.sy, crop.size, MASTER_SIZE);
    if (typeof bitmap.close === 'function' && bitmap !== source) bitmap.close();
    const results = [];
    for (const spec of specs) {
      const canvas = spec.size === MASTER_SIZE ? master : drawSquare(master, 0, 0, MASTER_SIZE, spec.size);
      results.push({ name: spec.name, size: spec.size, bytes: await canvasToPng(canvas, spec.size, codec) });
    }
    return results;
  }

  // No Canvas (e.g. Node): decode PNG in pure JS
  if (!blob) throw new Error('Unsupported icon source');
  const bytes = new Uint8Array(await blob.arrayBuffer());
  if (!isPng(bytes)) throw new Error('Only PNG icons are supported without Canvas support');
  return generateFromPixels(decodePng(bytes, codec), specs, codec);
}

async function generateFromPixels(img, specs, codec) {
  const crop = computeCenterCrop(img.width, img.height);
  const results = [];
  for (const spec of specs) {
    const px = resampleSquare(img, crop, spec.size);
    flattenOntoWhite(px);
    results.push({ name: spec.name, size: spec.size, bytes: await encodePng(spec.size, spec.size, px, { alpha: false, codec }) });
  }
  return results;
}
