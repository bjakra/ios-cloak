/**
 * bplist.js — Property list toolkit for iOS Cloak (zero-build ES module).
 *
 * - Binary plist (`bplist00`) parser and writer
 * - XML plist 1.0 parser and serializer
 * - `*.lproj/InfoPlist.strings` parser/patcher supporting binary plist,
 *   XML plist and UTF-8 / UTF-16 (LE/BE, with or without BOM) `.strings` text
 *
 * Value mapping (plist -> JS):
 *   string  -> string
 *   boolean -> boolean
 *   integer -> number (or BigInt when outside the safe integer range)
 *   real    -> PlistReal (keeps "real-ness" even for whole numbers like 1.0)
 *   date    -> Date
 *   data    -> Uint8Array
 *   array   -> Array (binary sets are read as arrays)
 *   dict    -> plain Object (insertion ordered)
 *   UID     -> PlistUid (NSKeyedArchiver references)
 *
 * When serializing, a plain JS number is written as <integer> if it is an
 * integer and as <real> otherwise; wrap it in PlistReal to force <real>.
 */

/* ------------------------------------------------------------------ */
/* Value wrapper types                                                 */
/* ------------------------------------------------------------------ */

export class PlistReal {
  /** @param {number} value */
  constructor(value) {
    this.value = Number(value);
  }
  valueOf() {
    return this.value;
  }
  toString() {
    return String(this.value);
  }
  toJSON() {
    return this.value;
  }
}

export class PlistUid {
  /** @param {number} value */
  constructor(value) {
    this.value = Number(value);
  }
  valueOf() {
    return this.value;
  }
  toJSON() {
    return { 'CF$UID': this.value };
  }
}

/** Seconds between the Unix epoch and the Apple (Core Data) epoch 2001-01-01. */
const APPLE_EPOCH_OFFSET = 978307200;

/* ------------------------------------------------------------------ */
/* Small byte / text helpers                                           */
/* ------------------------------------------------------------------ */

/** @param {ArrayBuffer | ArrayBufferView | string} input */
export function toUint8Array(input) {
  if (input instanceof Uint8Array && input.constructor === Uint8Array) return input;
  if (input instanceof ArrayBuffer) return new Uint8Array(input);
  // Other views (incl. Node Buffers, whose slice() shares memory) -> plain Uint8Array view
  if (ArrayBuffer.isView(input)) {
    return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  }
  if (typeof input === 'string') return utf8Encode(input);
  throw new TypeError('Expected ArrayBuffer, typed array or string');
}

const utf8Encoder = new TextEncoder();

/** @param {string} str */
export function utf8Encode(str) {
  return utf8Encoder.encode(str);
}

/**
 * @param {Uint8Array} bytes
 * @param {boolean} [fatal]
 */
export function utf8Decode(bytes, fatal = false) {
  return new TextDecoder('utf-8', { fatal, ignoreBOM: true }).decode(bytes);
}

/** @param {Uint8Array} bytes */
function latin1Decode(bytes) {
  let out = '';
  const CHUNK = 0x2000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    out += String.fromCharCode.apply(null, Array.from(bytes.subarray(i, i + CHUNK)));
  }
  return out;
}

/**
 * Decode UTF-16 code units (no BOM handling).
 * @param {Uint8Array} bytes
 * @param {boolean} littleEndian
 */
export function utf16Decode(bytes, littleEndian) {
  const n = bytes.length >> 1;
  const units = new Uint16Array(n);
  for (let i = 0; i < n; i++) {
    const a = bytes[2 * i];
    const b = bytes[2 * i + 1];
    units[i] = littleEndian ? a | (b << 8) : (a << 8) | b;
  }
  let out = '';
  const CHUNK = 0x2000;
  for (let i = 0; i < n; i += CHUNK) {
    out += String.fromCharCode.apply(null, Array.from(units.subarray(i, i + CHUNK)));
  }
  return out;
}

/**
 * Encode a JS string as UTF-16 code units.
 * @param {string} str
 * @param {boolean} littleEndian
 * @param {boolean} [withBom]
 */
export function utf16Encode(str, littleEndian, withBom = false) {
  const off = withBom ? 2 : 0;
  const out = new Uint8Array(off + str.length * 2);
  if (withBom) {
    out[0] = littleEndian ? 0xff : 0xfe;
    out[1] = littleEndian ? 0xfe : 0xff;
  }
  for (let i = 0; i < str.length; i++) {
    const c = str.charCodeAt(i);
    if (littleEndian) {
      out[off + 2 * i] = c & 0xff;
      out[off + 2 * i + 1] = c >> 8;
    } else {
      out[off + 2 * i] = c >> 8;
      out[off + 2 * i + 1] = c & 0xff;
    }
  }
  return out;
}

const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const B64_LOOKUP = (() => {
  const t = new Int16Array(256).fill(-1);
  for (let i = 0; i < B64.length; i++) t[B64.charCodeAt(i)] = i;
  t['-'.charCodeAt(0)] = 62; // tolerate base64url
  t['_'.charCodeAt(0)] = 63;
  return t;
})();

/** @param {Uint8Array} bytes */
export function bytesToBase64(bytes) {
  const parts = [];
  let chunk = '';
  const len = bytes.length;
  let i = 0;
  for (; i + 2 < len; i += 3) {
    const n = (bytes[i] << 16) | (bytes[i + 1] << 8) | bytes[i + 2];
    chunk += B64[(n >> 18) & 63] + B64[(n >> 12) & 63] + B64[(n >> 6) & 63] + B64[n & 63];
    if (chunk.length >= 8192) {
      parts.push(chunk);
      chunk = '';
    }
  }
  const rem = len - i;
  if (rem === 1) {
    const n = bytes[i] << 16;
    chunk += B64[(n >> 18) & 63] + B64[(n >> 12) & 63] + '==';
  } else if (rem === 2) {
    const n = (bytes[i] << 16) | (bytes[i + 1] << 8);
    chunk += B64[(n >> 18) & 63] + B64[(n >> 12) & 63] + B64[(n >> 6) & 63] + '=';
  }
  parts.push(chunk);
  return parts.join('');
}

/** @param {string} str base64 text; whitespace is ignored */
export function base64ToBytes(str) {
  const out = new Uint8Array(Math.floor((str.length * 3) / 4) + 3);
  let o = 0;
  let acc = 0;
  let bits = 0;
  for (let i = 0; i < str.length; i++) {
    const code = str.charCodeAt(i);
    if (code === 61 /* = */) break;
    const v = code < 256 ? B64_LOOKUP[code] : -1;
    if (v < 0) {
      if (code === 32 || code === 9 || code === 10 || code === 13) continue;
      throw new Error(`Invalid base64 character "${str[i]}"`);
    }
    acc = (acc << 6) | v;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out[o++] = (acc >> bits) & 0xff;
    }
  }
  return out.slice(0, o);
}

/* ------------------------------------------------------------------ */
/* Type helpers                                                        */
/* ------------------------------------------------------------------ */

/** True for values that serialize as a plist <dict>. */
export function isPlistDict(v) {
  if (v === null || typeof v !== 'object') return false;
  if (Array.isArray(v) || v instanceof Date || v instanceof PlistReal || v instanceof PlistUid) {
    return false;
  }
  if (ArrayBuffer.isView(v) || v instanceof ArrayBuffer) return false;
  return true;
}

/** Assign a dict key safely (handles "__proto__"). */
function setKey(obj, key, value) {
  if (key === '__proto__') {
    Object.defineProperty(obj, key, { value, enumerable: true, writable: true, configurable: true });
  } else {
    obj[key] = value;
  }
}

/** Iterate dict entries, skipping undefined values. */
function dictEntries(obj) {
  if (obj instanceof Map) return [...obj.entries()].filter(([, v]) => v !== undefined);
  return Object.keys(obj)
    .filter((k) => obj[k] !== undefined)
    .map((k) => [k, obj[k]]);
}

/* ------------------------------------------------------------------ */
/* Format detection                                                    */
/* ------------------------------------------------------------------ */

/** @param {Uint8Array} bytes */
export function isBinaryPlist(bytes) {
  return (
    bytes.length >= 8 &&
    bytes[0] === 0x62 && // b
    bytes[1] === 0x70 && // p
    bytes[2] === 0x6c && // l
    bytes[3] === 0x69 && // i
    bytes[4] === 0x73 && // s
    bytes[5] === 0x74 // t
  );
}

/**
 * Detect the text encoding of a byte buffer.
 * @param {Uint8Array} bytes
 * @returns {{ encoding: 'utf-8' | 'utf-16le' | 'utf-16be', bom: boolean }}
 */
export function detectTextEncoding(bytes) {
  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    return { encoding: 'utf-8', bom: true };
  }
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
    return { encoding: 'utf-16le', bom: true };
  }
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    return { encoding: 'utf-16be', bom: true };
  }
  // No BOM: look at the NUL byte pattern of the first bytes.
  const n = Math.min(bytes.length & ~1, 2048);
  let evenZeros = 0;
  let oddZeros = 0;
  for (let i = 0; i < n; i += 2) {
    if (bytes[i] === 0) evenZeros++;
    if (bytes[i + 1] === 0) oddZeros++;
  }
  const pairs = n / 2;
  if (pairs > 0) {
    if (oddZeros > pairs * 0.3 && oddZeros > evenZeros * 2) return { encoding: 'utf-16le', bom: false };
    if (evenZeros > pairs * 0.3 && evenZeros > oddZeros * 2) return { encoding: 'utf-16be', bom: false };
  }
  return { encoding: 'utf-8', bom: false };
}

/**
 * Decode text bytes, auto-detecting UTF-8 / UTF-16.
 * @param {Uint8Array} bytes
 * @returns {{ text: string, encoding: 'utf-8' | 'utf-16le' | 'utf-16be', bom: boolean }}
 */
export function decodeText(bytes) {
  const { encoding, bom } = detectTextEncoding(bytes);
  if (encoding === 'utf-8') {
    const body = bom ? bytes.subarray(3) : bytes;
    let text;
    try {
      text = utf8Decode(body, true);
    } catch {
      text = latin1Decode(body); // legacy MacRoman/Latin-1 fallback, best effort
    }
    return { text, encoding, bom };
  }
  const body = bom ? bytes.subarray(2) : bytes;
  return { text: utf16Decode(body, encoding === 'utf-16le'), encoding, bom };
}

/**
 * Encode text with a given encoding.
 * @param {string} text
 * @param {'utf-8' | 'utf-16le' | 'utf-16be'} encoding
 * @param {boolean} bom
 */
export function encodeText(text, encoding, bom) {
  if (encoding === 'utf-16le') return utf16Encode(text, true, bom);
  if (encoding === 'utf-16be') return utf16Encode(text, false, bom);
  const body = utf8Encode(text);
  if (!bom) return body;
  const out = new Uint8Array(body.length + 3);
  out.set([0xef, 0xbb, 0xbf]);
  out.set(body, 3);
  return out;
}

/** @param {Uint8Array} bytes */
function looksLikeXmlPlist(text) {
  const t = text.replace(/^﻿/, '').trimStart();
  return t.startsWith('<?xml') || t.startsWith('<!DOCTYPE plist') || t.startsWith('<plist');
}

/**
 * @param {ArrayBuffer | Uint8Array} input
 * @returns {'binary' | 'xml' | 'unknown'}
 */
export function detectPlistFormat(input) {
  const bytes = toUint8Array(input);
  if (isBinaryPlist(bytes)) return 'binary';
  const head = decodeText(bytes.subarray(0, 512)).text;
  if (looksLikeXmlPlist(head)) return 'xml';
  return 'unknown';
}

/**
 * Parse a binary or XML plist.
 * @param {ArrayBuffer | Uint8Array | string} input
 */
export function parsePlist(input) {
  if (typeof input === 'string') return parseXmlPlist(input);
  const bytes = toUint8Array(input);
  if (isBinaryPlist(bytes)) return parseBinaryPlist(bytes);
  return parseXmlPlist(bytes);
}

/**
 * Parse a plist and report which format it was stored in.
 * @param {ArrayBuffer | Uint8Array} input
 * @returns {{ value: any, format: 'binary' | 'xml' }}
 */
export function readPlist(input) {
  const bytes = toUint8Array(input);
  if (isBinaryPlist(bytes)) return { value: parseBinaryPlist(bytes), format: 'binary' };
  return { value: parseXmlPlist(bytes), format: 'xml' };
}

/**
 * Serialize a plist value.
 * @param {any} value
 * @param {'binary' | 'xml'} [format]
 * @returns {Uint8Array}
 */
export function serializePlist(value, format = 'xml') {
  return format === 'binary' ? serializeBinaryPlist(value) : utf8Encode(serializeXmlPlist(value));
}

/* ------------------------------------------------------------------ */
/* Binary plist parser                                                 */
/* ------------------------------------------------------------------ */

/**
 * @param {ArrayBuffer | Uint8Array} input
 */
export function parseBinaryPlist(input) {
  const bytes = toUint8Array(input);
  if (!isBinaryPlist(bytes) || bytes.length < 8 + 32) {
    throw new Error('Not a binary plist (missing bplist header)');
  }
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const t = bytes.length - 32;
  const offsetIntSize = bytes[t + 6];
  const objectRefSize = bytes[t + 7];
  const numObjects = readUIntBE(dv, t + 8, 8);
  const topObject = readUIntBE(dv, t + 16, 8);
  const offsetTableOffset = readUIntBE(dv, t + 24, 8);

  if (![1, 2, 4, 8].includes(offsetIntSize) || ![1, 2, 4, 8].includes(objectRefSize)) {
    throw new Error('Corrupt binary plist trailer');
  }
  if (
    topObject >= numObjects ||
    offsetTableOffset < 8 ||
    offsetTableOffset + numObjects * offsetIntSize > t
  ) {
    throw new Error('Corrupt binary plist trailer');
  }

  const offsets = new Array(numObjects);
  for (let i = 0; i < numObjects; i++) {
    offsets[i] = readUIntBE(dv, offsetTableOffset + i * offsetIntSize, offsetIntSize);
  }

  const active = new Set();

  const readLength = (pos, info) => {
    // returns [length, dataStart]
    if (info !== 0x0f) return [info, pos + 1];
    const marker = bytes[pos + 1];
    if ((marker & 0xf0) !== 0x10) throw new Error('Corrupt binary plist length');
    const size = 1 << (marker & 0x0f);
    const len = Number(readIntBE(dv, pos + 2, size));
    return [len, pos + 2 + size];
  };

  const readRef = (pos) => readUIntBE(dv, pos, objectRefSize);

  const parseObject = (ref) => {
    if (ref >= numObjects) throw new Error('Corrupt binary plist object reference');
    if (active.has(ref)) throw new Error('Cyclic reference in binary plist');
    const pos = offsets[ref];
    if (pos >= t) throw new Error('Corrupt binary plist object offset');
    const marker = bytes[pos];
    const type = marker >> 4;
    const info = marker & 0x0f;

    switch (type) {
      case 0x0:
        if (info === 0x8) return false;
        if (info === 0x9) return true;
        return null; // null (0x00) / fill (0x0F)
      case 0x1: {
        const size = 1 << info;
        const v = readIntBE(dv, pos + 1, size);
        return v;
      }
      case 0x2: {
        const size = 1 << info;
        if (size === 4) return new PlistReal(dv.getFloat32(pos + 1, false));
        if (size === 8) return new PlistReal(dv.getFloat64(pos + 1, false));
        throw new Error(`Unsupported real size ${size}`);
      }
      case 0x3: {
        if (info !== 0x3) throw new Error('Unsupported date encoding');
        const secs = dv.getFloat64(pos + 1, false);
        return new Date(Math.round((secs + APPLE_EPOCH_OFFSET) * 1000));
      }
      case 0x4: {
        const [len, start] = readLength(pos, info);
        return bytes.slice(start, start + len);
      }
      case 0x5: {
        const [len, start] = readLength(pos, info);
        return latin1Decode(bytes.subarray(start, start + len));
      }
      case 0x6: {
        const [len, start] = readLength(pos, info);
        return utf16Decode(bytes.subarray(start, start + len * 2), false);
      }
      case 0x7: {
        // UTF-8 string (bplist15+), length in bytes
        const [len, start] = readLength(pos, info);
        return utf8Decode(bytes.subarray(start, start + len));
      }
      case 0x8: {
        const v = readUIntBE(dv, pos + 1, info + 1);
        return new PlistUid(v);
      }
      case 0xa:
      case 0xb: // ordset
      case 0xc: {
        // array / set
        const [len, start] = readLength(pos, info);
        active.add(ref);
        const arr = new Array(len);
        for (let i = 0; i < len; i++) arr[i] = parseObject(readRef(start + i * objectRefSize));
        active.delete(ref);
        return arr;
      }
      case 0xd: {
        const [len, start] = readLength(pos, info);
        active.add(ref);
        const obj = {};
        for (let i = 0; i < len; i++) {
          const key = parseObject(readRef(start + i * objectRefSize));
          const val = parseObject(readRef(start + (len + i) * objectRefSize));
          setKey(obj, String(key), val);
        }
        active.delete(ref);
        return obj;
      }
      default:
        throw new Error(`Unsupported binary plist object type 0x${marker.toString(16)}`);
    }
  };

  return parseObject(topObject);
}

/** Unsigned big-endian read returning a Number (sizes 1..8). */
function readUIntBE(dv, pos, size) {
  switch (size) {
    case 1:
      return dv.getUint8(pos);
    case 2:
      return dv.getUint16(pos, false);
    case 3:
      return (dv.getUint8(pos) << 16) | dv.getUint16(pos + 1, false);
    case 4:
      return dv.getUint32(pos, false);
    case 8: {
      const hi = dv.getUint32(pos, false);
      const lo = dv.getUint32(pos + 4, false);
      return hi * 0x100000000 + lo;
    }
    default: {
      let v = 0;
      for (let i = 0; i < size; i++) v = v * 256 + dv.getUint8(pos + i);
      return v;
    }
  }
}

/**
 * Binary plist integer read: 1/2/4 byte ints are unsigned, 8 byte ints are
 * signed, 16 byte ints are 128-bit signed. Returns Number when safe, else BigInt.
 */
function readIntBE(dv, pos, size) {
  if (size <= 4) return readUIntBE(dv, pos, size);
  let big;
  if (size === 8) {
    big = dv.getBigInt64(pos, false);
  } else if (size === 16) {
    const hi = dv.getBigInt64(pos, false);
    const lo = dv.getBigUint64(pos + 8, false);
    big = (hi << 64n) | lo;
  } else {
    throw new Error(`Unsupported integer size ${size}`);
  }
  if (big >= BigInt(Number.MIN_SAFE_INTEGER) && big <= BigInt(Number.MAX_SAFE_INTEGER)) {
    return Number(big);
  }
  return big;
}

/* ------------------------------------------------------------------ */
/* Binary plist writer                                                 */
/* ------------------------------------------------------------------ */

/**
 * Serialize a value to `bplist00`.
 * @param {any} root
 * @returns {Uint8Array}
 */
export function serializeBinaryPlist(root) {
  /** @type {any[]} */
  const objects = [];
  /** @type {Map<string, number>} scalar de-duplication */
  const uniq = new Map();
  const visiting = new Set();

  const scalarKey = (v) => {
    if (typeof v === 'string') return 's' + v;
    if (typeof v === 'boolean') return 'b' + v;
    if (typeof v === 'number') return Number.isInteger(v) ? 'i' + v : 'r' + v;
    if (typeof v === 'bigint') return 'i' + v.toString();
    if (v instanceof PlistReal) return 'r' + v.value;
    return null;
  };

  // Flatten into an object table. Each entry: { v, refs? }
  const add = (v) => {
    const key = scalarKey(v);
    if (key !== null) {
      const existing = uniq.get(key);
      if (existing !== undefined) return existing;
      const idx = objects.length;
      objects.push({ v });
      uniq.set(key, idx);
      return idx;
    }
    if (v === null || v === undefined) {
      const idx = objects.length;
      objects.push({ v: null });
      return idx;
    }
    if (typeof v === 'object' && (Array.isArray(v) || isPlistDict(v))) {
      if (visiting.has(v)) throw new Error('Cannot serialize cyclic structure to plist');
      visiting.add(v);
      const idx = objects.length;
      const entry = { v, refs: null, keyRefs: null };
      objects.push(entry);
      if (Array.isArray(v)) {
        entry.refs = v.filter((x) => x !== undefined).map(add);
      } else {
        const entries = dictEntries(v);
        entry.keyRefs = entries.map(([k]) => add(String(k)));
        entry.refs = entries.map(([, val]) => add(val));
      }
      visiting.delete(v);
      return idx;
    }
    const idx = objects.length;
    objects.push({ v });
    return idx;
  };

  const top = add(root);
  const numObjects = objects.length;
  const refSize = numObjects < 0x100 ? 1 : numObjects < 0x10000 ? 2 : 4;

  const chunks = [];
  let size = 8;
  const offsets = new Array(numObjects);
  chunks.push(utf8Encode('bplist00'));

  const pushChunk = (u8) => {
    chunks.push(u8);
    size += u8.length;
  };

  const intBytes = (n) => {
    // returns marker+payload for an integer object
    let big = typeof n === 'bigint' ? n : BigInt(n);
    if (big < 0n) {
      const b = new Uint8Array(9);
      b[0] = 0x13;
      new DataView(b.buffer).setBigInt64(1, big, false);
      return b;
    }
    if (big < 0x100n) return Uint8Array.of(0x10, Number(big));
    if (big < 0x10000n) {
      const b = new Uint8Array(3);
      b[0] = 0x11;
      new DataView(b.buffer).setUint16(1, Number(big), false);
      return b;
    }
    if (big < 0x100000000n) {
      const b = new Uint8Array(5);
      b[0] = 0x12;
      new DataView(b.buffer).setUint32(1, Number(big), false);
      return b;
    }
    if (big < 0x8000000000000000n) {
      const b = new Uint8Array(9);
      b[0] = 0x13;
      new DataView(b.buffer).setBigInt64(1, big, false);
      return b;
    }
    const b = new Uint8Array(17);
    b[0] = 0x14;
    const dv = new DataView(b.buffer);
    dv.setBigUint64(1, (big >> 64n) & 0xffffffffffffffffn, false);
    dv.setBigUint64(9, big & 0xffffffffffffffffn, false);
    return b;
  };

  const header = (type, len) => {
    if (len < 15) return Uint8Array.of((type << 4) | len);
    const ib = intBytes(len);
    const out = new Uint8Array(1 + ib.length);
    out[0] = (type << 4) | 0x0f;
    out.set(ib, 1);
    return out;
  };

  const refsBytes = (refs) => {
    const out = new Uint8Array(refs.length * refSize);
    const dv = new DataView(out.buffer);
    refs.forEach((r, i) => {
      if (refSize === 1) dv.setUint8(i, r);
      else if (refSize === 2) dv.setUint16(i * 2, r, false);
      else dv.setUint32(i * 4, r, false);
    });
    return out;
  };

  for (let i = 0; i < numObjects; i++) {
    offsets[i] = size;
    const { v, refs, keyRefs } = objects[i];
    if (v === null) {
      pushChunk(Uint8Array.of(0x00));
    } else if (typeof v === 'boolean') {
      pushChunk(Uint8Array.of(v ? 0x09 : 0x08));
    } else if (typeof v === 'bigint' || (typeof v === 'number' && Number.isInteger(v))) {
      pushChunk(intBytes(v));
    } else if (typeof v === 'number' || v instanceof PlistReal) {
      const b = new Uint8Array(9);
      b[0] = 0x23;
      new DataView(b.buffer).setFloat64(1, Number(v), false);
      pushChunk(b);
    } else if (v instanceof Date) {
      const b = new Uint8Array(9);
      b[0] = 0x33;
      new DataView(b.buffer).setFloat64(1, v.getTime() / 1000 - APPLE_EPOCH_OFFSET, false);
      pushChunk(b);
    } else if (v instanceof Uint8Array || v instanceof ArrayBuffer || ArrayBuffer.isView(v)) {
      const data = toUint8Array(v);
      pushChunk(header(0x4, data.length));
      pushChunk(data);
    } else if (typeof v === 'string') {
      // eslint-disable-next-line no-control-regex
      if (/^[\x00-\x7f]*$/.test(v)) {
        pushChunk(header(0x5, v.length));
        const b = new Uint8Array(v.length);
        for (let j = 0; j < v.length; j++) b[j] = v.charCodeAt(j);
        pushChunk(b);
      } else {
        pushChunk(header(0x6, v.length));
        pushChunk(utf16Encode(v, false));
      }
    } else if (v instanceof PlistUid) {
      let n = v.value;
      const len = n < 0x100 ? 1 : n < 0x10000 ? 2 : 4;
      const b = new Uint8Array(1 + len);
      b[0] = 0x80 | (len - 1);
      for (let j = len; j >= 1; j--) {
        b[j] = n & 0xff;
        n = Math.floor(n / 256);
      }
      pushChunk(b);
    } else if (Array.isArray(v)) {
      pushChunk(header(0xa, refs.length));
      pushChunk(refsBytes(refs));
    } else if (keyRefs) {
      pushChunk(header(0xd, refs.length));
      pushChunk(refsBytes(keyRefs));
      pushChunk(refsBytes(refs));
    } else {
      throw new TypeError(`Unsupported plist value: ${Object.prototype.toString.call(v)}`);
    }
  }

  const offsetTableOffset = size;
  const offsetIntSize = offsetTableOffset < 0x100 ? 1 : offsetTableOffset < 0x10000 ? 2 : offsetTableOffset < 0x100000000 ? 4 : 8;
  const table = new Uint8Array(numObjects * offsetIntSize);
  const tdv = new DataView(table.buffer);
  offsets.forEach((o, i) => {
    if (offsetIntSize === 1) tdv.setUint8(i, o);
    else if (offsetIntSize === 2) tdv.setUint16(i * 2, o, false);
    else if (offsetIntSize === 4) tdv.setUint32(i * 4, o, false);
    else tdv.setBigUint64(i * 8, BigInt(o), false);
  });
  pushChunk(table);

  const trailer = new Uint8Array(32);
  const trdv = new DataView(trailer.buffer);
  trailer[6] = offsetIntSize;
  trailer[7] = refSize;
  trdv.setBigUint64(8, BigInt(numObjects), false);
  trdv.setBigUint64(16, BigInt(top), false);
  trdv.setBigUint64(24, BigInt(offsetTableOffset), false);
  pushChunk(trailer);

  const out = new Uint8Array(size);
  let p = 0;
  for (const c of chunks) {
    out.set(c, p);
    p += c.length;
  }
  return out;
}

/* ------------------------------------------------------------------ */
/* XML plist parser                                                    */
/* ------------------------------------------------------------------ */

const XML_ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };

function decodeXmlEntities(s) {
  if (s.indexOf('&') < 0) return s;
  return s.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|[A-Za-z]+);/g, (m, ent) => {
    if (ent[0] === '#') {
      const code = ent[1] === 'x' || ent[1] === 'X' ? parseInt(ent.slice(2), 16) : parseInt(ent.slice(1), 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : m;
    }
    return Object.prototype.hasOwnProperty.call(XML_ENTITIES, ent) ? XML_ENTITIES[ent] : m;
  });
}

/**
 * Minimal XML element tree parser (sufficient for plist documents).
 * @param {string} src
 * @returns {{ name: string, children: any[], text: string }}
 */
function parseXmlTree(src) {
  let i = 0;
  const n = src.length;

  const fail = (msg) => {
    throw new Error(`XML plist parse error at offset ${i}: ${msg}`);
  };

  const skipTo = (token) => {
    const idx = src.indexOf(token, i);
    if (idx < 0) fail(`expected "${token}"`);
    i = idx + token.length;
  };

  const skipMisc = () => {
    for (;;) {
      while (i < n && /\s/.test(src[i])) i++;
      if (src.startsWith('<?', i)) skipTo('?>');
      else if (src.startsWith('<!--', i)) skipTo('-->');
      else if (src.startsWith('<!DOCTYPE', i) || src.startsWith('<!doctype', i)) {
        // DOCTYPE, possibly with an internal subset [...]
        let depth = 0;
        while (i < n) {
          const c = src[i++];
          if (c === '[') depth++;
          else if (c === ']') depth--;
          else if (c === '>' && depth <= 0) break;
        }
      } else return;
    }
  };

  const parseElement = () => {
    if (src[i] !== '<') fail('expected "<"');
    i++;
    const m = /^[A-Za-z_:][-A-Za-z0-9_:.]*/.exec(src.slice(i, i + 256));
    if (!m) fail('invalid tag name');
    const name = m[0];
    i += name.length;
    // attributes
    for (;;) {
      while (i < n && /\s/.test(src[i])) i++;
      if (src.startsWith('/>', i)) {
        i += 2;
        return { name, children: [], text: '' };
      }
      if (src[i] === '>') {
        i++;
        break;
      }
      const am = /^[^\s=/>]+\s*=\s*("[^"]*"|'[^']*')/.exec(src.slice(i, i + 4096));
      if (!am) fail(`malformed attribute in <${name}>`);
      i += am[0].length;
    }
    const node = { name, children: [], text: '' };
    const textParts = [];
    for (;;) {
      if (i >= n) fail(`unterminated <${name}>`);
      if (src.startsWith('</', i)) {
        i += 2;
        const close = /^[^\s>]+/.exec(src.slice(i, i + 256));
        if (!close || close[0] !== name) fail(`mismatched closing tag for <${name}>`);
        i += close[0].length;
        while (i < n && /\s/.test(src[i])) i++;
        if (src[i] !== '>') fail('expected ">"');
        i++;
        break;
      }
      if (src.startsWith('<!--', i)) {
        skipTo('-->');
      } else if (src.startsWith('<![CDATA[', i)) {
        const end = src.indexOf(']]>', i + 9);
        if (end < 0) fail('unterminated CDATA');
        textParts.push(src.slice(i + 9, end));
        i = end + 3;
      } else if (src.startsWith('<?', i)) {
        skipTo('?>');
      } else if (src[i] === '<') {
        node.children.push(parseElement());
      } else {
        const end = src.indexOf('<', i);
        const stop = end < 0 ? n : end;
        textParts.push(decodeXmlEntities(src.slice(i, stop)));
        i = stop;
      }
    }
    node.text = textParts.join('');
    return node;
  };

  skipMisc();
  if (i >= n) fail('empty document');
  const root = parseElement();
  return root;
}

function xmlNodeToValue(node) {
  switch (node.name) {
    case 'dict': {
      const obj = {};
      const ch = node.children;
      for (let k = 0; k < ch.length; k += 2) {
        if (ch[k].name !== 'key') throw new Error(`XML plist: expected <key> in <dict>, got <${ch[k].name}>`);
        if (k + 1 >= ch.length) throw new Error(`XML plist: missing value for key "${ch[k].text}"`);
        setKey(obj, ch[k].text, xmlNodeToValue(ch[k + 1]));
      }
      // NSKeyedArchiver UID representation
      const keys = Object.keys(obj);
      if (keys.length === 1 && keys[0] === 'CF$UID' && typeof obj['CF$UID'] === 'number') {
        return new PlistUid(obj['CF$UID']);
      }
      return obj;
    }
    case 'array':
      return node.children.map(xmlNodeToValue);
    case 'string':
    case 'key':
      return node.text;
    case 'true':
      return true;
    case 'false':
      return false;
    case 'integer': {
      const s = node.text.trim();
      if (!/^[+-]?(\d+|0x[0-9a-fA-F]+)$/.test(s)) throw new Error(`XML plist: invalid integer "${s}"`);
      const neg = s.startsWith('-');
      const body = s.replace(/^[+-]/, '');
      let big = BigInt(body);
      if (neg) big = -big;
      if (big >= BigInt(Number.MIN_SAFE_INTEGER) && big <= BigInt(Number.MAX_SAFE_INTEGER)) return Number(big);
      return big;
    }
    case 'real': {
      const s = node.text.trim().toLowerCase();
      if (s === 'nan') return new PlistReal(NaN);
      if (s === 'inf' || s === '+inf' || s === 'infinity' || s === '+infinity') return new PlistReal(Infinity);
      if (s === '-inf' || s === '-infinity') return new PlistReal(-Infinity);
      const v = Number(s);
      if (Number.isNaN(v)) throw new Error(`XML plist: invalid real "${node.text}"`);
      return new PlistReal(v);
    }
    case 'date': {
      const d = new Date(node.text.trim());
      if (Number.isNaN(d.getTime())) throw new Error(`XML plist: invalid date "${node.text}"`);
      return d;
    }
    case 'data':
      return base64ToBytes(node.text);
    default:
      throw new Error(`XML plist: unsupported element <${node.name}>`);
  }
}

/**
 * Parse an XML plist document.
 * @param {string | ArrayBuffer | Uint8Array} input
 */
export function parseXmlPlist(input) {
  const text = typeof input === 'string' ? input.replace(/^﻿/, '') : decodeText(toUint8Array(input)).text;
  const root = parseXmlTree(text);
  if (root.name !== 'plist') {
    // Be lenient: accept a bare value element as root
    return xmlNodeToValue(root);
  }
  if (root.children.length === 0) return undefined;
  return xmlNodeToValue(root.children[0]);
}

/* ------------------------------------------------------------------ */
/* XML plist serializer                                                */
/* ------------------------------------------------------------------ */

function escapeXml(s) {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/\r/g, '&#13;');
}

function formatDate(d) {
  // Apple plists use second precision ISO 8601 in UTC
  return d.toISOString().replace(/\.\d{3}Z$/, 'Z');
}

function formatReal(v) {
  if (Number.isNaN(v)) return 'nan';
  if (v === Infinity) return '+infinity';
  if (v === -Infinity) return '-infinity';
  return String(v);
}

/**
 * Serialize a value to an XML plist 1.0 string.
 * @param {any} value
 * @returns {string}
 */
export function serializeXmlPlist(value) {
  const lines = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
  ];
  const visiting = new Set();

  const write = (v, depth) => {
    const ind = '\t'.repeat(depth);
    if (typeof v === 'string') {
      lines.push(`${ind}<string>${escapeXml(v)}</string>`);
    } else if (typeof v === 'boolean') {
      lines.push(`${ind}<${v ? 'true' : 'false'}/>`);
    } else if (typeof v === 'bigint') {
      lines.push(`${ind}<integer>${v.toString()}</integer>`);
    } else if (typeof v === 'number') {
      if (Number.isInteger(v)) lines.push(`${ind}<integer>${v}</integer>`);
      else lines.push(`${ind}<real>${formatReal(v)}</real>`);
    } else if (v instanceof PlistReal) {
      lines.push(`${ind}<real>${formatReal(v.value)}</real>`);
    } else if (v instanceof PlistUid) {
      lines.push(`${ind}<dict>`, `${ind}\t<key>CF$UID</key>`, `${ind}\t<integer>${v.value}</integer>`, `${ind}</dict>`);
    } else if (v instanceof Date) {
      lines.push(`${ind}<date>${formatDate(v)}</date>`);
    } else if (v instanceof Uint8Array || v instanceof ArrayBuffer || ArrayBuffer.isView(v)) {
      const b64 = bytesToBase64(toUint8Array(v));
      if (b64.length === 0) {
        lines.push(`${ind}<data></data>`);
      } else {
        lines.push(`${ind}<data>`);
        for (let k = 0; k < b64.length; k += 68) lines.push(`${ind}${b64.slice(k, k + 68)}`);
        lines.push(`${ind}</data>`);
      }
    } else if (Array.isArray(v)) {
      if (visiting.has(v)) throw new Error('Cannot serialize cyclic structure to plist');
      const items = v.filter((x) => x !== undefined && x !== null);
      if (items.length === 0) {
        lines.push(`${ind}<array/>`);
        return;
      }
      visiting.add(v);
      lines.push(`${ind}<array>`);
      for (const item of items) write(item, depth + 1);
      lines.push(`${ind}</array>`);
      visiting.delete(v);
    } else if (isPlistDict(v)) {
      if (visiting.has(v)) throw new Error('Cannot serialize cyclic structure to plist');
      const entries = dictEntries(v).filter(([, val]) => val !== null);
      if (entries.length === 0) {
        lines.push(`${ind}<dict/>`);
        return;
      }
      visiting.add(v);
      lines.push(`${ind}<dict>`);
      for (const [k, val] of entries) {
        lines.push(`${ind}\t<key>${escapeXml(String(k))}</key>`);
        write(val, depth + 1);
      }
      lines.push(`${ind}</dict>`);
      visiting.delete(v);
    } else {
      throw new TypeError(`Unsupported plist value: ${Object.prototype.toString.call(v)}`);
    }
  };

  write(value, 0);
  lines.push('</plist>', '');
  return lines.join('\n');
}

/* ------------------------------------------------------------------ */
/* .strings files (InfoPlist.strings)                                  */
/* ------------------------------------------------------------------ */

const UNQUOTED_CHAR = /[A-Za-z0-9_$+/:.\-]/;

function unescapeStringsLiteral(s) {
  let out = '';
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c !== '\\') {
      out += c;
      continue;
    }
    const d = s[++i];
    switch (d) {
      case 'n':
        out += '\n';
        break;
      case 't':
        out += '\t';
        break;
      case 'r':
        out += '\r';
        break;
      case 'a':
        out += '\x07';
        break;
      case 'b':
        out += '\b';
        break;
      case 'f':
        out += '\f';
        break;
      case 'v':
        out += '\v';
        break;
      case 'U':
      case 'u': {
        const hex = /^[0-9a-fA-F]{1,4}/.exec(s.slice(i + 1, i + 5));
        if (hex) {
          out += String.fromCharCode(parseInt(hex[0], 16));
          i += hex[0].length;
        } else out += d;
        break;
      }
      case undefined:
        break;
      default:
        if (d >= '0' && d <= '7') {
          const oct = /^[0-7]{1,3}/.exec(s.slice(i, i + 3))[0];
          out += String.fromCharCode(parseInt(oct, 8));
          i += oct.length - 1;
        } else {
          out += d; // \" \\ \' and unknown escapes
        }
    }
  }
  return out;
}

/** Escape a value for use inside a double-quoted .strings literal. */
export function escapeStringsLiteral(s) {
  return s
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\n/g, '\\n')
    .replace(/\r/g, '\\r')
    .replace(/\t/g, '\\t');
}

/**
 * Tokenize old-style `.strings` text into entries with source ranges.
 * @param {string} text
 * @returns {Array<{ key: string, value: string, keyStart: number, keyEnd: number,
 *   valueStart: number, valueEnd: number, terminator: number }>}
 *   valueStart/valueEnd are -1 when the entry has no explicit value (`"key";`).
 */
export function tokenizeStringsText(text) {
  let i = 0;
  const n = text.length;
  const entries = [];

  const fail = (msg) => {
    const line = text.slice(0, i).split('\n').length;
    throw new Error(`.strings parse error on line ${line}: ${msg}`);
  };

  const skipWs = () => {
    for (;;) {
      while (i < n && /[\s﻿]/.test(text[i])) i++;
      if (text.startsWith('/*', i)) {
        const end = text.indexOf('*/', i + 2);
        if (end < 0) fail('unterminated comment');
        i = end + 2;
      } else if (text.startsWith('//', i)) {
        const end = text.indexOf('\n', i);
        i = end < 0 ? n : end + 1;
      } else return;
    }
  };

  const readToken = () => {
    const start = i;
    if (text[i] === '"') {
      i++;
      let raw = '';
      for (;;) {
        if (i >= n) fail('unterminated string');
        const c = text[i];
        if (c === '\\') {
          raw += c + (text[i + 1] ?? '');
          i += 2;
          continue;
        }
        if (c === '"') {
          i++;
          break;
        }
        raw += c;
        i++;
      }
      return { value: unescapeStringsLiteral(raw), start, end: i };
    }
    while (i < n && UNQUOTED_CHAR.test(text[i])) i++;
    if (i === start) fail(`unexpected character "${text[i]}"`);
    return { value: text.slice(start, i), start, end: i };
  };

  skipWs();
  let braced = false;
  if (text[i] === '{') {
    braced = true;
    i++;
  }
  for (;;) {
    skipWs();
    if (i >= n) break;
    if (braced && text[i] === '}') {
      i++;
      skipWs();
      if (i < n) fail('unexpected content after "}"');
      break;
    }
    const key = readToken();
    skipWs();
    let value = null;
    if (text[i] === '=') {
      i++;
      skipWs();
      value = readToken();
      skipWs();
    }
    if (text[i] !== ';') fail('expected ";"');
    entries.push({
      key: key.value,
      value: value ? value.value : key.value,
      keyStart: key.start,
      keyEnd: key.end,
      valueStart: value ? value.start : -1,
      valueEnd: value ? value.end : -1,
      terminator: i,
    });
    i++;
  }
  return entries;
}

/**
 * Parse `.strings` text into a dict.
 * @param {string} text
 */
export function parseStringsText(text) {
  const dict = {};
  for (const e of tokenizeStringsText(text)) setKey(dict, e.key, e.value);
  return dict;
}

/**
 * Serialize a flat dict as `.strings` text.
 * @param {Record<string, string>} dict
 */
export function serializeStringsText(dict) {
  return (
    dictEntries(dict)
      .map(([k, v]) => `"${escapeStringsLiteral(String(k))}" = "${escapeStringsLiteral(String(v))}";`)
      .join('\n') + '\n'
  );
}

/**
 * Parse an InfoPlist.strings file in any supported representation.
 * @param {ArrayBuffer | Uint8Array} input
 * @returns {{ format: 'binary' | 'xml' | 'text', encoding: string | null, bom: boolean, dict: Record<string, any> }}
 */
export function parseStringsFile(input) {
  const bytes = toUint8Array(input);
  if (isBinaryPlist(bytes)) {
    return { format: 'binary', encoding: null, bom: false, dict: parseBinaryPlist(bytes) };
  }
  const { text, encoding, bom } = decodeText(bytes);
  if (looksLikeXmlPlist(text)) {
    return { format: 'xml', encoding, bom, dict: parseXmlPlist(text) };
  }
  return { format: 'text', encoding, bom, dict: parseStringsText(text) };
}

/**
 * Update existing keys of an InfoPlist.strings file, preserving its format,
 * text encoding, comments and all other keys. Keys that are not already
 * present are NOT added.
 *
 * @param {ArrayBuffer | Uint8Array} input
 * @param {Record<string, string>} updates e.g. { CFBundleDisplayName: 'X', CFBundleName: 'X' }
 * @returns {{ bytes: Uint8Array, changedKeys: string[], format: 'binary' | 'xml' | 'text' }}
 */
export function patchStringsFile(input, updates) {
  const bytes = toUint8Array(input);
  const updateKeys = Object.keys(updates).filter((k) => typeof updates[k] === 'string');

  if (isBinaryPlist(bytes)) {
    const dict = parseBinaryPlist(bytes);
    const changed = applyDictUpdates(dict, updates, updateKeys);
    return {
      bytes: changed.length ? serializeBinaryPlist(dict) : bytes,
      changedKeys: changed,
      format: 'binary',
    };
  }

  const { text, encoding, bom } = decodeText(bytes);

  if (looksLikeXmlPlist(text)) {
    const dict = parseXmlPlist(text);
    const changed = applyDictUpdates(dict, updates, updateKeys);
    return {
      bytes: changed.length ? utf8Encode(serializeXmlPlist(dict)) : bytes,
      changedKeys: changed,
      format: 'xml',
    };
  }

  const entries = tokenizeStringsText(text);
  /** @type {Array<{ start: number, end: number, text: string }>} */
  const edits = [];
  const changed = new Set();
  for (const e of entries) {
    if (!updateKeys.includes(e.key)) continue;
    const quoted = `"${escapeStringsLiteral(updates[e.key])}"`;
    if (e.valueStart >= 0) {
      edits.push({ start: e.valueStart, end: e.valueEnd, text: quoted });
    } else {
      edits.push({ start: e.keyEnd, end: e.keyEnd, text: ` = ${quoted}` });
    }
    changed.add(e.key);
  }
  if (edits.length === 0) return { bytes, changedKeys: [], format: 'text' };
  edits.sort((a, b) => b.start - a.start);
  let out = text;
  for (const ed of edits) out = out.slice(0, ed.start) + ed.text + out.slice(ed.end);
  return { bytes: encodeText(out, encoding, bom), changedKeys: [...changed], format: 'text' };
}

function applyDictUpdates(dict, updates, keys) {
  if (!isPlistDict(dict)) return [];
  const changed = [];
  for (const k of keys) {
    if (Object.prototype.hasOwnProperty.call(dict, k)) {
      dict[k] = updates[k];
      changed.push(k);
    }
  }
  return changed;
}
