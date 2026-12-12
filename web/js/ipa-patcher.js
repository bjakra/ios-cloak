/**
 * ipa-patcher.js — Client-side iOS .ipa inspection & patching engine for
 * iOS Cloak (zero-build browser ES module).
 *
 * Implements SPEC.md §2 (patching rules) and §3 (API contract).
 *
 * The archive is handled with a purpose-built ZIP reader/writer so that
 * untouched entries (the Mach-O binaries, Assets.car, frameworks, …) are copied
 * byte-for-byte in their already-compressed form — including their Unix
 * permission bits (`external_attr`), timestamps and extra fields. Only the
 * files we modify are decompressed and recompressed, which keeps memory and
 * CPU usage low even for very large IPAs. ZIP64 archives are supported.
 *
 * DEFLATE is provided by fflate (loaded lazily from the jsDelivr ESM CDN). An
 * fflate-compatible `zipLib` ({ inflateSync, deflateSync, zlibSync, unzlibSync })
 * can be injected via `setZipLib()` or the `zipLib` option, e.g. for offline
 * Node.js tests.
 */

import {
  readPlist,
  serializePlist,
  patchStringsFile,
  bytesToBase64,
  isPlistDict,
} from './bplist.js';
import { generateIcons, normalizePng, crc32, ICON_SPECS } from './icon.js';
import { copyCatalogIcon } from './asset-catalog.js';

export const FFLATE_URL = 'https://cdn.jsdelivr.net/npm/fflate@0.8.2/esm/browser.js';

/* ------------------------------------------------------------------ */
/* Dependency injection                                                */
/* ------------------------------------------------------------------ */

let injectedZipLib = null;
let fflatePromise = null;

/**
 * Inject an fflate-compatible compression library (pass null to reset).
 * Required members: inflateSync(raw) and deflateSync(raw, { level }).
 * Optional: zlibSync / unzlibSync (used for PNG encoding/decoding).
 * @param {any} lib
 */
export function setZipLib(lib) {
  injectedZipLib = lib || null;
}

async function getZipLib(override) {
  const lib = override || injectedZipLib;
  if (lib) {
    if (typeof lib.inflateSync !== 'function' || typeof lib.deflateSync !== 'function') {
      throw new Error('zipLib must provide inflateSync() and deflateSync()');
    }
    return lib;
  }
  if (!fflatePromise) {
    fflatePromise = import(/* @vite-ignore */ FFLATE_URL).catch((err) => {
      fflatePromise = null;
      throw new Error(`Could not load the compression library (fflate) from the CDN. Check your internet connection. (${err && err.message ? err.message : err})`);
    });
  }
  return fflatePromise;
}

/* ------------------------------------------------------------------ */
/* ZIP reading                                                         */
/* ------------------------------------------------------------------ */

const SIG_LOCAL = 0x04034b50;
const SIG_CENTRAL = 0x02014b50;
const SIG_EOCD = 0x06054b50;
const SIG_ZIP64_EOCD = 0x06064b50;
const SIG_ZIP64_LOCATOR = 0x07064b50;
const MAX32 = 0xffffffff;
const MAX16 = 0xffff;

const S_IFMT = 0o170000;
const S_IFREG = 0o100000;
const S_IFDIR = 0o040000;
const UNIX_HOST = 3;

const textDecoder = new TextDecoder('utf-8');

function u64(dv, pos) {
  return dv.getUint32(pos, true) + dv.getUint32(pos + 4, true) * 0x100000000;
}

/** Remove extra-field records with the given header id. */
function stripExtra(extra, headerId) {
  if (!extra.length) return extra;
  const parts = [];
  const dv = new DataView(extra.buffer, extra.byteOffset, extra.byteLength);
  let p = 0;
  while (p + 4 <= extra.length) {
    const id = dv.getUint16(p, true);
    const len = dv.getUint16(p + 2, true);
    if (p + 4 + len > extra.length) break; // malformed tail: drop it
    if (id !== headerId) parts.push(extra.subarray(p, p + 4 + len));
    p += 4 + len;
  }
  return concatBytes(parts);
}

function findExtra(extra, headerId) {
  const dv = new DataView(extra.buffer, extra.byteOffset, extra.byteLength);
  let p = 0;
  while (p + 4 <= extra.length) {
    const id = dv.getUint16(p, true);
    const len = dv.getUint16(p + 2, true);
    if (id === headerId) return extra.subarray(p + 4, Math.min(extra.length, p + 4 + len));
    p += 4 + len;
  }
  return null;
}

function concatBytes(parts) {
  const total = parts.reduce((n, p) => n + p.length, 0);
  const out = new Uint8Array(total);
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

/**
 * Parse a ZIP archive's central directory.
 * @param {Uint8Array} bytes
 */
export function readZip(bytes) {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const len = bytes.length;
  if (len < 22) throw new Error('This file is too small to be a valid .ipa (ZIP) archive.');

  // Locate End Of Central Directory record (scan back over a possible comment)
  let eocd = -1;
  for (let p = len - 22; p >= Math.max(0, len - 22 - 0xffff); p--) {
    if (dv.getUint32(p, true) === SIG_EOCD && p + 22 + dv.getUint16(p + 20, true) <= len) {
      eocd = p;
      break;
    }
  }
  if (eocd < 0) throw new Error('Not a valid .ipa: ZIP central directory not found.');

  let count = dv.getUint16(eocd + 10, true);
  let cdSize = dv.getUint32(eocd + 12, true);
  let cdOffset = dv.getUint32(eocd + 16, true);
  const commentLen = dv.getUint16(eocd + 20, true);
  const comment = bytes.slice(eocd + 22, eocd + 22 + commentLen);

  // ZIP64
  if (eocd >= 20 && dv.getUint32(eocd - 20, true) === SIG_ZIP64_LOCATOR) {
    const z64 = u64(dv, eocd - 20 + 8);
    if (z64 + 56 <= len && dv.getUint32(z64, true) === SIG_ZIP64_EOCD) {
      count = u64(dv, z64 + 32);
      cdSize = u64(dv, z64 + 40);
      cdOffset = u64(dv, z64 + 48);
    }
  }
  if (cdOffset + cdSize > len) throw new Error('Not a valid .ipa: ZIP central directory is truncated.');

  const entries = [];
  let p = cdOffset;
  for (let i = 0; i < count; i++) {
    if (p + 46 > len || dv.getUint32(p, true) !== SIG_CENTRAL) {
      throw new Error('Not a valid .ipa: corrupt ZIP central directory.');
    }
    const versionMadeBy = dv.getUint16(p + 4, true);
    const versionNeeded = dv.getUint16(p + 6, true);
    const flags = dv.getUint16(p + 8, true);
    const method = dv.getUint16(p + 10, true);
    const time = dv.getUint16(p + 12, true);
    const date = dv.getUint16(p + 14, true);
    const crc = dv.getUint32(p + 16, true);
    let csize = dv.getUint32(p + 20, true);
    let usize = dv.getUint32(p + 24, true);
    const nameLen = dv.getUint16(p + 28, true);
    const extraLen = dv.getUint16(p + 30, true);
    const cmtLen = dv.getUint16(p + 32, true);
    const internalAttr = dv.getUint16(p + 36, true);
    const externalAttr = dv.getUint32(p + 38, true);
    let localOffset = dv.getUint32(p + 42, true);
    const nameBytes = bytes.slice(p + 46, p + 46 + nameLen);
    const extra = bytes.slice(p + 46 + nameLen, p + 46 + nameLen + extraLen);
    const entryComment = bytes.slice(p + 46 + nameLen + extraLen, p + 46 + nameLen + extraLen + cmtLen);

    const z = findExtra(extra, 0x0001);
    if (z) {
      const zdv = new DataView(z.buffer, z.byteOffset, z.byteLength);
      let zp = 0;
      if (usize === MAX32 && zp + 8 <= z.length) {
        usize = u64(zdv, zp);
        zp += 8;
      }
      if (csize === MAX32 && zp + 8 <= z.length) {
        csize = u64(zdv, zp);
        zp += 8;
      }
      if (localOffset === MAX32 && zp + 8 <= z.length) {
        localOffset = u64(zdv, zp);
        zp += 8;
      }
    }

    // Names: UTF-8 (bit 11) or, in practice, ASCII/UTF-8 anyway
    const name = textDecoder.decode(nameBytes);

    entries.push({
      name,
      nameBytes,
      versionMadeBy,
      versionNeeded,
      flags,
      method,
      time,
      date,
      crc,
      csize,
      usize,
      internalAttr,
      externalAttr,
      localOffset,
      centralExtra: stripExtra(extra, 0x0001),
      comment: entryComment,
      _local: null,
    });
    p += 46 + nameLen + extraLen + cmtLen;
  }
  return { entries, comment };
}

/** Resolve the local header of an entry: data offset + local extra field. */
function localInfo(bytes, entry) {
  if (entry._local) return entry._local;
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const p = entry.localOffset;
  if (p + 30 > bytes.length || dv.getUint32(p, true) !== SIG_LOCAL) {
    throw new Error(`Corrupt ZIP: bad local header for "${entry.name}"`);
  }
  const nameLen = dv.getUint16(p + 26, true);
  const extraLen = dv.getUint16(p + 28, true);
  const dataOffset = p + 30 + nameLen + extraLen;
  if (dataOffset + entry.csize > bytes.length) {
    throw new Error(`Corrupt ZIP: data for "${entry.name}" is truncated`);
  }
  entry._local = {
    dataOffset,
    extra: stripExtra(bytes.subarray(p + 30 + nameLen, dataOffset), 0x0001),
  };
  return entry._local;
}

function rawData(bytes, entry) {
  const { dataOffset } = localInfo(bytes, entry);
  return bytes.subarray(dataOffset, dataOffset + entry.csize);
}

/** Decompress a single ZIP entry. */
function readEntry(bytes, entry, zipLib) {
  if (entry.flags & 0x0001) throw new Error(`"${entry.name}" is encrypted; encrypted IPAs are not supported.`);
  const raw = rawData(bytes, entry);
  if (entry.method === 0) return raw.slice();
  if (entry.method === 8) {
    const out = zipLib.inflateSync(raw);
    return out instanceof Uint8Array && out.constructor === Uint8Array ? out : new Uint8Array(out.buffer, out.byteOffset, out.byteLength);
  }
  throw new Error(`"${entry.name}" uses unsupported ZIP compression method ${entry.method}.`);
}

/* ------------------------------------------------------------------ */
/* ZIP writing                                                         */
/* ------------------------------------------------------------------ */

function dosDateTime(d = new Date()) {
  const year = Math.max(1980, d.getFullYear());
  return {
    time: (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1),
    date: ((year - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate(),
  };
}

/**
 * Assemble a ZIP archive.
 * @param {Array<{ nameBytes: Uint8Array, versionMadeBy: number, versionNeeded: number,
 *   flags: number, method: number, time: number, date: number, crc: number,
 *   usize: number, data: Uint8Array, internalAttr: number, externalAttr: number,
 *   localExtra: Uint8Array, centralExtra: Uint8Array, comment: Uint8Array }>} items
 * @param {Uint8Array} archiveComment
 * @param {(fraction: number) => void} [tick]
 */
async function writeZip(items, archiveComment, tick) {
  // Pass 1: layout
  let offset = 0;
  const layout = items.map((it) => {
    const csize = it.data.length;
    const sizes64 = csize >= MAX32 || it.usize >= MAX32;
    const localExtra = sizes64 ? concatBytes([zip64Extra([it.usize, csize]), it.localExtra]) : it.localExtra;
    const localSize = 30 + it.nameBytes.length + localExtra.length;
    const l = { localOffset: offset, localExtra, sizes64, csize };
    offset += localSize + csize;
    return l;
  });
  const cdOffset = offset;
  const centrals = items.map((it, i) => {
    const l = layout[i];
    const z = [];
    if (it.usize >= MAX32) z.push(it.usize);
    if (l.csize >= MAX32) z.push(l.csize);
    if (l.localOffset >= MAX32) z.push(l.localOffset);
    const extra = z.length ? concatBytes([zip64Extra(z), it.centralExtra]) : it.centralExtra;
    return { extra, zip64: z.length > 0 };
  });
  let cdSize = 0;
  items.forEach((it, i) => {
    cdSize += 46 + it.nameBytes.length + centrals[i].extra.length + it.comment.length;
  });
  const needZip64Eocd = items.length >= MAX16 || cdOffset >= MAX32 || cdSize >= MAX32;
  const total = cdOffset + cdSize + (needZip64Eocd ? 56 + 20 : 0) + 22 + archiveComment.length;

  const out = new Uint8Array(total);
  const dv = new DataView(out.buffer);

  // Pass 2: local headers + data
  let p = 0;
  let sinceYield = 0;
  for (let i = 0; i < items.length; i++) {
    const it = items[i];
    const l = layout[i];
    const zip64 = l.sizes64 || centrals[i].zip64;
    const needed = Math.max(it.versionNeeded || 20, zip64 ? 45 : 20);
    dv.setUint32(p, SIG_LOCAL, true);
    dv.setUint16(p + 4, needed, true);
    dv.setUint16(p + 6, it.flags, true);
    dv.setUint16(p + 8, it.method, true);
    dv.setUint16(p + 10, it.time, true);
    dv.setUint16(p + 12, it.date, true);
    dv.setUint32(p + 14, it.crc, true);
    dv.setUint32(p + 18, l.sizes64 ? MAX32 : l.csize, true);
    dv.setUint32(p + 22, l.sizes64 ? MAX32 : it.usize, true);
    dv.setUint16(p + 26, it.nameBytes.length, true);
    dv.setUint16(p + 28, l.localExtra.length, true);
    out.set(it.nameBytes, p + 30);
    out.set(l.localExtra, p + 30 + it.nameBytes.length);
    p += 30 + it.nameBytes.length + l.localExtra.length;
    out.set(it.data, p);
    p += it.data.length;
    sinceYield += it.data.length + 64;
    if (sinceYield >= 32 * 1024 * 1024) {
      // keep the page responsive (and progress visible) on big archives
      sinceYield = 0;
      if (tick) tick(p / total);
      await new Promise((r) => setTimeout(r, 0));
    }
  }

  // Pass 3: central directory
  items.forEach((it, i) => {
    const l = layout[i];
    const c = centrals[i];
    const needed = Math.max(it.versionNeeded || 20, c.zip64 || l.sizes64 ? 45 : 20);
    dv.setUint32(p, SIG_CENTRAL, true);
    dv.setUint16(p + 4, it.versionMadeBy, true);
    dv.setUint16(p + 6, needed, true);
    dv.setUint16(p + 8, it.flags, true);
    dv.setUint16(p + 10, it.method, true);
    dv.setUint16(p + 12, it.time, true);
    dv.setUint16(p + 14, it.date, true);
    dv.setUint32(p + 16, it.crc, true);
    dv.setUint32(p + 20, l.csize >= MAX32 ? MAX32 : l.csize, true);
    dv.setUint32(p + 24, it.usize >= MAX32 ? MAX32 : it.usize, true);
    dv.setUint16(p + 28, it.nameBytes.length, true);
    dv.setUint16(p + 30, c.extra.length, true);
    dv.setUint16(p + 32, it.comment.length, true);
    dv.setUint16(p + 34, 0, true); // disk number
    dv.setUint16(p + 36, it.internalAttr, true);
    dv.setUint32(p + 38, it.externalAttr >>> 0, true);
    dv.setUint32(p + 42, l.localOffset >= MAX32 ? MAX32 : l.localOffset, true);
    out.set(it.nameBytes, p + 46);
    out.set(c.extra, p + 46 + it.nameBytes.length);
    out.set(it.comment, p + 46 + it.nameBytes.length + c.extra.length);
    p += 46 + it.nameBytes.length + c.extra.length + it.comment.length;
  });

  if (needZip64Eocd) {
    const z64Offset = p;
    dv.setUint32(p, SIG_ZIP64_EOCD, true);
    setU64(dv, p + 4, 44);
    dv.setUint16(p + 12, (UNIX_HOST << 8) | 45, true);
    dv.setUint16(p + 14, 45, true);
    dv.setUint32(p + 16, 0, true);
    dv.setUint32(p + 20, 0, true);
    setU64(dv, p + 24, items.length);
    setU64(dv, p + 32, items.length);
    setU64(dv, p + 40, cdSize);
    setU64(dv, p + 48, cdOffset);
    p += 56;
    dv.setUint32(p, SIG_ZIP64_LOCATOR, true);
    dv.setUint32(p + 4, 0, true);
    setU64(dv, p + 8, z64Offset);
    dv.setUint32(p + 16, 1, true);
    p += 20;
  }

  dv.setUint32(p, SIG_EOCD, true);
  dv.setUint16(p + 4, 0, true);
  dv.setUint16(p + 6, 0, true);
  dv.setUint16(p + 8, Math.min(items.length, MAX16), true);
  dv.setUint16(p + 10, Math.min(items.length, MAX16), true);
  dv.setUint32(p + 12, Math.min(cdSize, MAX32), true);
  dv.setUint32(p + 16, Math.min(cdOffset, MAX32), true);
  dv.setUint16(p + 20, archiveComment.length, true);
  out.set(archiveComment, p + 22);
  return out;
}

function setU64(dv, pos, v) {
  dv.setUint32(pos, v % 0x100000000, true);
  dv.setUint32(pos + 4, Math.floor(v / 0x100000000), true);
}

function zip64Extra(values) {
  const out = new Uint8Array(4 + values.length * 8);
  const dv = new DataView(out.buffer);
  dv.setUint16(0, 0x0001, true);
  dv.setUint16(2, values.length * 8, true);
  values.forEach((v, i) => setU64(dv, 4 + i * 8, v));
  return out;
}

/* ------------------------------------------------------------------ */
/* Bundle helpers                                                      */
/* ------------------------------------------------------------------ */

async function toBytes(ipaData) {
  if (ipaData instanceof Uint8Array) {
    return ipaData.constructor === Uint8Array ? ipaData : new Uint8Array(ipaData.buffer, ipaData.byteOffset, ipaData.byteLength);
  }
  if (ipaData instanceof ArrayBuffer) return new Uint8Array(ipaData);
  if (ArrayBuffer.isView(ipaData)) return new Uint8Array(ipaData.buffer, ipaData.byteOffset, ipaData.byteLength);
  if (typeof Blob !== 'undefined' && ipaData instanceof Blob) return new Uint8Array(await ipaData.arrayBuffer());
  throw new TypeError('Expected the .ipa as an ArrayBuffer, Uint8Array or Blob');
}

const APP_INFO_RE = /^Payload\/([^/]+\.app)\/Info\.plist$/;

function locateApp(entries) {
  const candidates = entries.filter((e) => APP_INFO_RE.test(e.name));
  if (!candidates.length) {
    throw new Error('No valid Payload/<App>.app/Info.plist found. Is this a valid, decrypted .ipa file?');
  }
  const infoEntry = candidates[0];
  const appDir = infoEntry.name.slice(0, -'Info.plist'.length);
  return { appDir, infoEntry };
}

function str(v) {
  return typeof v === 'string' ? v : v === undefined || v === null ? '' : String(v);
}

function countBundles(entries, appDir, re) {
  const set = new Set();
  for (const e of entries) {
    if (!e.name.startsWith(appDir)) continue;
    const m = re.exec(e.name.slice(appDir.length));
    if (m) set.add(m[1]);
  }
  return set.size;
}

const PLUGIN_DIR_RE = /^PlugIns\/([^/]+\.appex)\//;
const WATCH_DIR_RE = /^Watch\/([^/]+\.app)\//;

const NESTED_PLIST_RES = [
  /^PlugIns\/([^/]+\.appex)\/Info\.plist$/,
  /^Watch\/([^/]+\.app)\/Info\.plist$/,
  /^Watch\/[^/]+\.app\/PlugIns\/([^/]+\.appex)\/Info\.plist$/,
];

/** "My Widget.appex" -> "My-Widget" (valid bundle identifier component) */
export function sanitizeBundleComponent(dirName) {
  const base = dirName.replace(/\.(appex|app)$/i, '');
  const s = base.replace(/[^A-Za-z0-9-]+/g, '-').replace(/^-+|-+$/g, '');
  return s || 'extension';
}

const BUNDLE_ID_RE = /^[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)*$/;

/**
 * Compute the new CFBundleIdentifier for a nested bundle (SPEC §2.4).
 * @param {string} current
 * @param {string} oldId
 * @param {string} newId
 * @param {string} dirName e.g. "Widget.appex"
 */
export function rebaseBundleId(current, oldId, newId, dirName) {
  if (oldId && typeof current === 'string' && current.startsWith(oldId + '.')) {
    return newId + '.' + current.slice(oldId.length + 1);
  }
  return `${newId}.${sanitizeBundleComponent(dirName)}`;
}

function iconAssetName(info) {
  return str(info.CFBundleIcons?.CFBundlePrimaryIcon?.CFBundleIconName ||
    info['CFBundleIcons~ipad']?.CFBundlePrimaryIcon?.CFBundleIconName || info.CFBundleIconName);
}

// Info.plist hints that describe the target's own flat icon. Known-good Icon Composer
// builds never carry them, and leaving them beside a copied layered catalog icon can
// make iOS render a flat image instead of the icon stack.
const FLAT_ICON_HINTS = ['CFBundleIconUsesAutomaticDarkModeVariant', 'UIPrerenderedIcon'];

/**
 * Make every primary-icon reference resolve to the copied catalog icon `name`.
 * Alternate icons and unrelated primary-icon keys are kept. Loose PNG fallbacks point at
 * the generated Cloak* files when there are any; otherwise the target's stale loose
 * references are removed so iOS falls back to the catalog's own flat rendition.
 */
function pointPrimaryIconAtCatalog(info, name, hasLooseIcons) {
  for (const [key, files] of [
    ['CFBundleIcons', ['CloakAppIcon60x60']],
    ['CFBundleIcons~ipad', ['CloakAppIcon60x60', 'CloakAppIcon76x76', 'CloakAppIcon83.5x83.5']],
  ]) {
    const icons = isPlistDict(info[key]) ? { ...info[key] } : {};
    const primary = isPlistDict(icons.CFBundlePrimaryIcon) ? { ...icons.CFBundlePrimaryIcon } : {};
    for (const hint of FLAT_ICON_HINTS) delete primary[hint];
    primary.CFBundleIconName = name;
    if (hasLooseIcons) primary.CFBundleIconFiles = files;
    else delete primary.CFBundleIconFiles;
    icons.CFBundlePrimaryIcon = primary;
    info[key] = icons;
  }
  for (const hint of FLAT_ICON_HINTS) delete info[hint];
  if (Object.hasOwn(info, 'CFBundleIconName')) info.CFBundleIconName = name;
  for (const [key, value] of [['CFBundleIconFile', 'CloakAppIcon60x60'], ['CFBundleIconFiles', ['CloakAppIcon60x60']]]) {
    if (!Object.hasOwn(info, key)) continue;
    if (hasLooseIcons) info[key] = value;
    else delete info[key];
  }
}

function findIconCandidates(entries, appDir, info) {
  const rootFiles = new Map();
  for (const e of entries) {
    if (!e.name.startsWith(appDir)) continue;
    const rel = e.name.slice(appDir.length);
    if (!rel.includes('/') && /\.png$/i.test(rel)) rootFiles.set(rel, e);
  }
  const bases = new Set();
  const addList = (list) => {
    if (Array.isArray(list)) list.forEach((n) => typeof n === 'string' && n && bases.add(n.replace(/\.png$/i, '')));
  };
  for (const key of ['CFBundleIcons', 'CFBundleIcons~ipad']) {
    const icons = info[key];
    if (isPlistDict(icons) && isPlistDict(icons.CFBundlePrimaryIcon)) addList(icons.CFBundlePrimaryIcon.CFBundleIconFiles);
  }
  addList(info.CFBundleIconFiles);
  if (typeof info.CFBundleIconFile === 'string' && info.CFBundleIconFile) bases.add(info.CFBundleIconFile.replace(/\.png$/i, ''));

  let matches = [];
  for (const [rel, e] of rootFiles) {
    for (const b of bases) {
      if (rel.startsWith(b)) {
        matches.push(e);
        break;
      }
    }
  }
  if (!matches.length) {
    matches = [...rootFiles].filter(([rel]) => /^(AppIcon|Icon)/i.test(rel)).map(([, e]) => e);
  }
  // Largest file ≈ highest resolution
  return matches.sort((a, b) => b.usize - a.usize);
}

/* ------------------------------------------------------------------ */
/* iTunesArtwork fallback                                              */
/* ------------------------------------------------------------------ */

/** ZIP-root artwork files written by iTunes / App Store downloads, in priority order. */
const ITUNES_ARTWORK_NAMES = ['itunesartwork@2x', 'itunesartwork', 'itunesartwork.png'];

/** ZIP-root iTunesArtwork entries (case-insensitive), best first. */
function findITunesArtwork(entries) {
  const found = [];
  for (const e of entries) {
    if (e.name.includes('/')) continue;
    const idx = ITUNES_ARTWORK_NAMES.indexOf(e.name.toLowerCase());
    if (idx >= 0) found.push([idx, e]);
  }
  return found.sort((a, b) => a[0] - b[0]).map(([, e]) => e);
}

/** 'png' | 'jpeg' | null from magic bytes. */
export function sniffImageKind(bytes) {
  if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return 'png';
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'jpeg';
  return null;
}

/** Image bytes -> displayable data URL (PNG normalised from CgBI; JPEG as-is), or null. */
async function imageDataUrl(bytes, zipLib) {
  const kind = sniffImageKind(bytes);
  if (kind === 'png') {
    const png = await normalizePng(bytes, zipLib);
    return png ? 'data:image/png;base64,' + bytesToBase64(png) : null;
  }
  if (kind === 'jpeg') return 'data:image/jpeg;base64,' + bytesToBase64(bytes);
  return null;
}

/* ------------------------------------------------------------------ */
/* FairPlay encryption detection                                       */
/* ------------------------------------------------------------------ */

const MH_MAGIC = 0xfeedface;
const MH_MAGIC_64 = 0xfeedfacf;
const FAT_MAGIC = 0xcafebabe;
const FAT_MAGIC_64 = 0xcafebabf;
const LC_ENCRYPTION_INFO = 0x21;
const LC_ENCRYPTION_INFO_64 = 0x2c;
const MAX_FAT_ARCHS = 64;
const MAX_SIZEOFCMDS = 16 * 1024 * 1024;

const dview = (b) => new DataView(b.buffer, b.byteOffset, b.byteLength);

/**
 * Returns a function giving (at least, if available) the first n bytes of an
 * entry's uncompressed data. Deflated entries are inflated incrementally when the
 * zipLib offers fflate's streaming `Inflate`, so only the Mach-O header region of
 * a (possibly huge) executable is decompressed.
 */
function makePrefixReader(bytes, entry, zipLib) {
  if (entry.flags & 0x0001) return null;
  const raw = rawData(bytes, entry);
  if (entry.method === 0) return (n) => raw.subarray(0, Math.min(n, raw.length));
  if (entry.method !== 8) return null;
  if (typeof zipLib.Inflate !== 'function') {
    let full = null;
    return (n) => {
      if (!full) full = readEntry(bytes, entry, zipLib);
      return full.subarray(0, Math.min(n, full.length));
    };
  }
  const chunks = [];
  let have = 0;
  let pos = 0;
  let done = false;
  let joined = new Uint8Array(0);
  const inflater = new zipLib.Inflate();
  inflater.ondata = (chunk, final) => {
    if (chunk && chunk.length) {
      chunks.push(chunk.slice());
      have += chunk.length;
    }
    if (final) done = true;
  };
  const STEP = 64 * 1024;
  return (n) => {
    while (have < n && !done && pos < raw.length) {
      const end = Math.min(raw.length, pos + STEP);
      inflater.push(raw.subarray(pos, end), end === raw.length);
      pos = end;
    }
    if (joined.length !== have) {
      joined = concatBytes(chunks);
      chunks.length = 0;
      chunks.push(joined);
    }
    return joined.subarray(0, Math.min(n, joined.length));
  };
}

function u64be(dv, pos, little) {
  const a = dv.getUint32(pos, little);
  const b = dv.getUint32(pos + 4, little);
  return little ? a + b * 0x100000000 : a * 0x100000000 + b;
}

function machSliceEncrypted(get, base) {
  const head = get(base + 32);
  if (head.length < base + 28) return false;
  const dv = dview(head);
  let little;
  let is64;
  const mLe = dv.getUint32(base, true);
  const mBe = dv.getUint32(base, false);
  if (mLe === MH_MAGIC || mLe === MH_MAGIC_64) {
    little = true;
    is64 = mLe === MH_MAGIC_64;
  } else if (mBe === MH_MAGIC || mBe === MH_MAGIC_64) {
    little = false;
    is64 = mBe === MH_MAGIC_64;
  } else {
    return false;
  }
  const ncmds = dv.getUint32(base + 16, little);
  const sizeofcmds = dv.getUint32(base + 20, little);
  if (sizeofcmds > MAX_SIZEOFCMDS) return false;
  const hsize = is64 ? 32 : 28;
  const all = get(base + hsize + sizeofcmds);
  const av = dview(all);
  const end = Math.min(all.length, base + hsize + sizeofcmds);
  let p = base + hsize;
  for (let i = 0; i < ncmds && p + 8 <= end; i++) {
    const cmd = av.getUint32(p, little);
    const size = av.getUint32(p + 4, little);
    if ((cmd === LC_ENCRYPTION_INFO || cmd === LC_ENCRYPTION_INFO_64) && p + 20 <= end) {
      // encryption_info_command: cmd, cmdsize, cryptoff, cryptsize, cryptid
      if (av.getUint32(p + 16, little) !== 0) return true;
    }
    if (size < 8) break;
    p += size;
  }
  return false;
}

/**
 * True if a Mach-O (thin or Fat/Universal) has a non-zero `cryptid` in an
 * LC_ENCRYPTION_INFO(_64) load command, i.e. it is FairPlay-encrypted.
 * @param {Uint8Array | ((n: number) => Uint8Array)} source the binary, or a prefix getter
 */
export function isMachOEncrypted(source) {
  const get = typeof source === 'function' ? source : (n) => source.subarray(0, Math.min(n, source.length));
  const head = get(8);
  if (head.length < 8) return false;
  const dv = dview(head);
  const be = dv.getUint32(0, false);
  const le = dv.getUint32(0, true);
  const fatBe = be === FAT_MAGIC || be === FAT_MAGIC_64;
  const fatLe = le === FAT_MAGIC || le === FAT_MAGIC_64; // 0xBEBAFECA byte order
  if (fatBe || fatLe) {
    const little = !fatBe;
    const is64 = (little ? le : be) === FAT_MAGIC_64;
    const n = dv.getUint32(4, little);
    if (n === 0 || n > MAX_FAT_ARCHS) return false;
    const entSize = is64 ? 32 : 20;
    const table = get(8 + n * entSize);
    if (table.length < 8 + n * entSize) return false;
    const tv = dview(table);
    for (let i = 0; i < n; i++) {
      const off = 8 + i * entSize;
      const sliceOffset = is64 ? u64be(tv, off + 8, little) : tv.getUint32(off + 8, little);
      if (machSliceEncrypted(get, sliceOffset)) return true;
    }
    return false;
  }
  return machSliceEncrypted(get, 0);
}

/** SC_Info/*.sinf present, or the main executable has cryptid != 0. */
function detectEncryption(bytes, entries, appDir, info, zipLib) {
  const sinfRe = /^SC_Info\/[^/]+\.sinf$/i;
  if (entries.some((e) => e.name.startsWith(appDir) && sinfRe.test(e.name.slice(appDir.length)))) return true;
  const exe = str(info.CFBundleExecutable);
  if (!exe) return false;
  const entry = entries.find((e) => e.name === appDir + exe);
  if (!entry) return false;
  try {
    const reader = makePrefixReader(bytes, entry, zipLib);
    return reader ? isMachOEncrypted(reader) : false;
  } catch {
    return false;
  }
}

/* ------------------------------------------------------------------ */
/* Public API: inspectIpa                                              */
/* ------------------------------------------------------------------ */

/**
 * Inspect an .ipa ArrayBuffer without modifying it.
 *
 * Besides the SPEC §3 fields, returns `isEncrypted` (FairPlay: SC_Info/*.sinf or a
 * non-zero Mach-O cryptid). `iconDataUrl` falls back to the ZIP-root
 * iTunesArtwork(@2x) image (PNG or JPEG) when the bundle has no loose PNG icon.
 * @param {ArrayBuffer | Uint8Array | Blob} ipaData
 * @param {{ zipLib?: any }} [deps]
 */
export async function inspectIpa(ipaData, deps = {}) {
  const zipLib = await getZipLib(deps && deps.zipLib);
  const bytes = await toBytes(ipaData);
  const { entries } = readZip(bytes);
  const { appDir, infoEntry } = locateApp(entries);
  const { value: info } = readPlist(readEntry(bytes, infoEntry, zipLib));
  if (!isPlistDict(info)) throw new Error(`${infoEntry.name} is not a dictionary plist.`);

  let iconDataUrl = null;
  try {
    for (const entry of findIconCandidates(entries, appDir, info).slice(0, 3)) {
      const png = await normalizePng(readEntry(bytes, entry, zipLib), zipLib);
      if (png) {
        iconDataUrl = 'data:image/png;base64,' + bytesToBase64(png);
        break;
      }
    }
  } catch {
    iconDataUrl = null;
  }
  if (!iconDataUrl) {
    // App Store / iTunes downloads keep the store artwork at the ZIP root
    for (const entry of findITunesArtwork(entries)) {
      try {
        iconDataUrl = await imageDataUrl(readEntry(bytes, entry, zipLib), zipLib);
      } catch {
        iconDataUrl = null;
      }
      if (iconDataUrl) break;
    }
  }

  return {
    appDir,
    appName: str(info.CFBundleDisplayName) || str(info.CFBundleName) || '',
    bundleId: str(info.CFBundleIdentifier),
    version: str(info.CFBundleShortVersionString),
    buildNumber: str(info.CFBundleVersion),
    minimumOsVersion: str(info.MinimumOSVersion),
    executableName: str(info.CFBundleExecutable),
    pluginsCount: countBundles(entries, appDir, PLUGIN_DIR_RE),
    watchCount: countBundles(entries, appDir, WATCH_DIR_RE),
    hasAssetsCar: entries.some((e) => e.name === appDir + 'Assets.car'),
    fileSharingEnabled: info.UIFileSharingEnabled === true,
    hasSupportedDevices: Object.prototype.hasOwnProperty.call(info, 'UISupportedDevices'),
    iconDataUrl,
    isEncrypted: detectEncryption(bytes, entries, appDir, info, zipLib),
  };
}

/** Prepare a native icon for a specific target IPA, including encrypted templates. */
export async function prepareTemplateIcon(template, target, deps = {}) {
  const zipLib = await getZipLib(deps.zipLib);
  const source = await readIconCatalog(template, zipLib);
  if (!source.name || !source.car) return null;
  const native = await preparePresetIcon({ data: source.car, name: source.name }, target, { zipLib });
  if (!native) return null;
  // Keep the existing template merge usable if the source cannot be isolated.
  try {
    const isolated = copyCatalogIcon(source.car, null, source.name, '');
    native.portable = { data: isolated.data, name: isolated.name };
  } catch { /* the merged icon can still be used for this IPA */ }
  return native;
}

async function readIconCatalog(archive, zipLib) {
  const bytes = await toBytes(archive);
  const { entries } = readZip(bytes);
  const { appDir, infoEntry } = locateApp(entries);
  const { value: info } = readPlist(readEntry(bytes, infoEntry, zipLib));
  const car = entries.find((entry) => entry.name === appDir + 'Assets.car');
  return { name: iconAssetName(info), car: car && readEntry(bytes, car, zipLib) };
}

/** Merge a stored icon catalog into the current IPA. */
export async function preparePresetIcon(portable, target, deps = {}) {
  const dest = await readIconCatalog(target, await getZipLib(deps.zipLib));
  return copyCatalogIcon(portable.data, dest.car, portable.name, dest.name);
}

/* ------------------------------------------------------------------ */
/* Public API: patchIpa                                                */
/* ------------------------------------------------------------------ */

function trimOpt(v) {
  return typeof v === 'string' ? v.trim() : '';
}

function safeFilename(s) {
  // eslint-disable-next-line no-control-regex
  return s.replace(/[\\/:*?"<>|\x00-\x1f]+/g, '_').replace(/\s+/g, ' ').trim().slice(0, 100);
}

/**
 * Patch an .ipa ArrayBuffer with user-specified options.
 * @param {ArrayBuffer | Uint8Array | Blob} ipaData
 * @param {{
 *   appName?: string,
 *   bundleId?: string,
 *   version?: string,
 *   buildNumber?: string,
 *   minimumOsVersion?: string,
 *   iconFile?: File | Blob | null,
 *   stripExtensions?: boolean,
 *   enableFileSharing?: boolean,
 *   removeSupportedDevices?: boolean,
 *   stripCodeSignature?: boolean,
 *   zipLib?: any
 * }} [options]
 * @param {(percent: number, message: string) => void} [onProgress]
 * @returns {Promise<{ blob: Blob, bytes: Uint8Array, suggestedFilename: string, summary: string[] }>}
 */
export async function patchIpa(ipaData, options = {}, onProgress) {
  options = options || {};
  let lastPct = 0;
  const progress = (pct, msg) => {
    lastPct = Math.max(lastPct, Math.min(100, Math.round(pct)));
    if (typeof onProgress === 'function') {
      try {
        onProgress(lastPct, msg);
      } catch {
        /* never let UI callbacks break patching */
      }
    }
  };
  // Let the UI repaint between heavy steps
  const yieldToUi = () => new Promise((r) => setTimeout(r, 0));

  const appName = trimOpt(options.appName);
  const bundleId = trimOpt(options.bundleId);
  const version = trimOpt(options.version);
  const buildNumber = trimOpt(options.buildNumber);
  const minimumOsVersion = trimOpt(options.minimumOsVersion);
  const stripExtensions = options.stripExtensions === true;
  const enableFileSharing = options.enableFileSharing === true;
  const removeSupportedDevices = options.removeSupportedDevices === true;
  const stripCodeSignature = options.stripCodeSignature !== false;
  const iconFile = options.iconFile || null;
  const nativeIcon = options.nativeIcon || null;

  if (bundleId && !BUNDLE_ID_RE.test(bundleId)) {
    throw new Error(`Invalid bundle identifier "${bundleId}". Use letters, digits, hyphens and dots (e.g. com.example.app).`);
  }

  progress(1, 'Loading compression library…');
  const zipLib = await getZipLib(options.zipLib);

  progress(3, 'Reading archive…');
  const bytes = await toBytes(ipaData);
  const zip = readZip(bytes);
  const entries = zip.entries;
  const { appDir, infoEntry } = locateApp(entries);
  progress(8, `Found ${appDir.slice('Payload/'.length, -1)}`);

  const summary = [];
  const warnings = [];
  /** @type {Map<string, Uint8Array>} entry name -> new uncompressed content */
  const replaced = new Map();
  /** @type {Set<string>} */
  const removed = new Set();
  /** @type {Array<{ name: string, data: Uint8Array }>} */
  const added = [];

  const { value: info, format: infoFormat } = readPlist(readEntry(bytes, infoEntry, zipLib));
  if (!isPlistDict(info)) throw new Error(`${infoEntry.name} is not a dictionary plist.`);

  const oldName = str(info.CFBundleDisplayName) || str(info.CFBundleName);
  const oldBundleId = str(info.CFBundleIdentifier);
  if (detectEncryption(bytes, entries, appDir, info, zipLib)) {
    warnings.push('Warning: this app is FairPlay-encrypted (an App Store copy). It will not launch when sideloaded; use a decrypted .ipa.');
  }

  // --- §2.3 Rename -------------------------------------------------------
  if (appName) {
    progress(10, 'Renaming app…');
    info.CFBundleDisplayName = appName;
    info.CFBundleName = appName;
    summary.push(oldName && oldName !== appName ? `App name: "${oldName}" → "${appName}"` : `App name set to "${appName}"`);

    const stringsRe = /^[^/]+\.lproj\/InfoPlist\.strings$/;
    let localized = 0;
    for (const e of entries) {
      if (!e.name.startsWith(appDir) || !stringsRe.test(e.name.slice(appDir.length))) continue;
      try {
        const res = patchStringsFile(readEntry(bytes, e, zipLib), {
          CFBundleDisplayName: appName,
          CFBundleName: appName,
        });
        if (res.changedKeys.length) {
          replaced.set(e.name, res.bytes);
          localized++;
        }
      } catch (err) {
        warnings.push(`Warning: could not update ${e.name.slice(appDir.length)} (${err.message}); left unchanged`);
      }
    }
    if (localized) summary.push(`Updated localized name in ${localized} InfoPlist.strings file${localized === 1 ? '' : 's'}`);
  }

  // --- §2.4 Bundle identifier -------------------------------------------
  const bundleIdChanged = !!bundleId && bundleId !== oldBundleId;
  if (bundleIdChanged) {
    progress(14, 'Changing bundle identifier…');
    info.CFBundleIdentifier = bundleId;
    summary.push(`Bundle ID: ${oldBundleId || '(none)'} → ${bundleId}`);
  }

  // --- §2.6 Extensions (strip or re-prefix) -------------------------------
  const pluginsPrefix = appDir + 'PlugIns/';
  const watchPrefix = appDir + 'Watch/';
  if (stripExtensions) {
    const plugins = countBundles(entries, appDir, PLUGIN_DIR_RE);
    const watch = countBundles(entries, appDir, WATCH_DIR_RE);
    let n = 0;
    for (const e of entries) {
      if (e.name.startsWith(pluginsPrefix) || e.name.startsWith(watchPrefix) || e.name === appDir + 'PlugIns' || e.name === appDir + 'Watch') {
        removed.add(e.name);
        n++;
      }
    }
    if (n) summary.push(`Stripped ${plugins} app extension${plugins === 1 ? '' : 's'} (PlugIns/) and ${watch} Watch app${watch === 1 ? '' : 's'} (Watch/)`);
    else summary.push('No app extensions or Watch apps to strip');
  } else if (bundleIdChanged) {
    progress(18, 'Re-prefixing app extensions…');
    for (const e of entries) {
      if (!e.name.startsWith(appDir)) continue;
      const rel = e.name.slice(appDir.length);
      let dirName = null;
      for (const re of NESTED_PLIST_RES) {
        const m = re.exec(rel);
        if (m) {
          dirName = m[1];
          break;
        }
      }
      if (!dirName) continue;
      try {
        const { value: nested, format } = readPlist(readEntry(bytes, e, zipLib));
        if (!isPlistDict(nested)) throw new Error('not a dictionary');
        const before = str(nested.CFBundleIdentifier);
        const after = rebaseBundleId(before, oldBundleId, bundleId, dirName);
        nested.CFBundleIdentifier = after;
        if (oldBundleId && nested.WKCompanionAppBundleIdentifier === oldBundleId) {
          nested.WKCompanionAppBundleIdentifier = bundleId;
        }
        const rebaseWk = (holder) => {
          if (isPlistDict(holder) && oldBundleId && typeof holder.WKAppBundleIdentifier === 'string' && holder.WKAppBundleIdentifier.startsWith(oldBundleId + '.')) {
            holder.WKAppBundleIdentifier = bundleId + '.' + holder.WKAppBundleIdentifier.slice(oldBundleId.length + 1);
          }
        };
        rebaseWk(nested);
        if (isPlistDict(nested.NSExtension)) rebaseWk(nested.NSExtension.NSExtensionAttributes);
        replaced.set(e.name, serializePlist(nested, format));
        summary.push(`${rel.slice(0, -'/Info.plist'.length)}: ${before || '(none)'} → ${after}`);
      } catch (err) {
        warnings.push(`Warning: could not update ${rel} (${err.message}); left unchanged`);
      }
    }
  }

  // --- §2.6 Custom options --------------------------------------------------
  if (version) {
    summary.push(`Version: ${str(info.CFBundleShortVersionString) || '(none)'} → ${version}`);
    info.CFBundleShortVersionString = version;
  }
  if (buildNumber) {
    summary.push(`Build: ${str(info.CFBundleVersion) || '(none)'} → ${buildNumber}`);
    info.CFBundleVersion = buildNumber;
  }
  if (minimumOsVersion) {
    summary.push(`Minimum iOS: ${str(info.MinimumOSVersion) || '(none)'} → ${minimumOsVersion}`);
    info.MinimumOSVersion = minimumOsVersion;
  }
  if (enableFileSharing) {
    info.UIFileSharingEnabled = true;
    info.LSSupportsOpeningDocumentsInPlace = true;
    summary.push('Enabled Files app sharing (UIFileSharingEnabled, LSSupportsOpeningDocumentsInPlace)');
  }
  if (removeSupportedDevices) {
    if (Object.prototype.hasOwnProperty.call(info, 'UISupportedDevices')) {
      delete info.UISupportedDevices;
      summary.push('Removed UISupportedDevices restriction');
    } else {
      summary.push('UISupportedDevices not present (nothing to remove)');
    }
  }

  // --- §2.5 Icon ---------------------------------------------------------------
  if (nativeIcon) {
    const name = appDir + 'Assets.car';
    if (entries.some((entry) => entry.name === name)) replaced.set(name, nativeIcon.data);
    else added.push({ name, data: nativeIcon.data });
    pointPrimaryIconAtCatalog(info, nativeIcon.name, Boolean(iconFile));
    summary.push(nativeIcon.layered ? 'Copied layered template icon' : 'Copied template icon appearances');
  }
  if (iconFile) {
    progress(22, 'Generating app icons…');
    await yieldToUi();
    const icons = await generateIcons(iconFile, { codec: zipLib });
    for (const icon of icons) {
      const name = appDir + (nativeIcon ? 'Cloak' + icon.name : icon.name);
      for (const e of entries) if (e.name === name) removed.add(name);
      added.push({ name, data: icon.bytes });
    }
    if (!nativeIcon) {
      for (const k of ['CFBundleIconName', 'CFBundleIconFile', 'CFBundleIconFiles']) delete info[k];
      info.CFBundleIcons = {
        CFBundlePrimaryIcon: {
          CFBundleIconFiles: ['AppIcon60x60'],
          UIPrerenderedIcon: true,
        },
      };
      info['CFBundleIcons~ipad'] = {
        CFBundlePrimaryIcon: {
          CFBundleIconFiles: ['AppIcon60x60', 'AppIcon76x76', 'AppIcon83.5x83.5'],
          UIPrerenderedIcon: true,
        },
      };
      const hasCar = entries.some((e) => e.name === appDir + 'Assets.car');
      summary.push(`Replaced app icon (${icons.map((i) => `${i.size}px`).join(', ')})${hasCar ? '; Assets.car preserved' : ''}`);
    }
    progress(40, 'Icons generated');
  }

  replaced.set(infoEntry.name, serializePlist(info, infoFormat));

  // --- §2.6 _CodeSignature ------------------------------------------------------
  if (stripCodeSignature) {
    const dirs = new Set();
    for (const e of entries) {
      if (!e.name.startsWith(appDir) || removed.has(e.name)) continue;
      const rel = '/' + e.name.slice(appDir.length);
      const idx = rel.indexOf('/_CodeSignature/');
      if (idx >= 0) {
        removed.add(e.name);
        dirs.add(rel.slice(0, idx + '/_CodeSignature/'.length));
      }
    }
    if (dirs.size) summary.push(`Removed ${dirs.size} _CodeSignature director${dirs.size === 1 ? 'y' : 'ies'}`);
  }

  // --- Main executable permissions (§2.7) ----------------------------------
  const execName = str(info.CFBundleExecutable);
  const execEntry = execName ? entries.find((e) => e.name === appDir + execName) : null;

  // --- Assemble -----------------------------------------------------------------
  progress(45, 'Building patched .ipa…');
  await yieldToUi();
  const now = dosDateTime();
  const items = [];
  const kept = entries.filter((e) => !removed.has(e.name));
  for (const e of kept) {
    const local = localInfo(bytes, e);
    let { versionMadeBy, externalAttr } = e;
    if (e === execEntry) {
      const mode = externalAttr >>> 16;
      if (versionMadeBy >> 8 !== UNIX_HOST || (mode & S_IFMT) === 0) {
        // No Unix permissions recorded: make sure the Mach-O stays executable
        versionMadeBy = (UNIX_HOST << 8) | (versionMadeBy & 0xff || 20);
        externalAttr = ((S_IFREG | 0o755) << 16) >>> 0;
      }
    }
    const base = {
      nameBytes: e.nameBytes,
      versionMadeBy,
      versionNeeded: e.versionNeeded,
      internalAttr: e.internalAttr,
      externalAttr,
      localExtra: local.extra,
      centralExtra: e.centralExtra,
      comment: e.comment,
    };
    const newContent = replaced.get(e.name);
    if (newContent) {
      const data = zipLib.deflateSync(newContent, { level: 6 });
      items.push({
        ...base,
        flags: (e.flags & 0x0800) | 0, // keep UTF-8 flag only
        method: 8,
        time: e.time,
        date: e.date,
        crc: crc32(newContent),
        usize: newContent.length,
        versionNeeded: 20,
        data,
      });
    } else {
      if (e.flags & 0x0001) throw new Error(`"${e.name}" is encrypted; encrypted IPAs are not supported.`);
      items.push({
        ...base,
        flags: e.flags & ~0x0008, // sizes are in the local header now (no data descriptor)
        method: e.method,
        time: e.time,
        date: e.date,
        crc: e.crc,
        usize: e.usize,
        data: rawData(bytes, e),
      });
    }
  }
  const unixMadeBy = (UNIX_HOST << 8) | 20;
  for (const a of added) {
    const nameBytes = new TextEncoder().encode(a.name);
    items.push({
      nameBytes,
      versionMadeBy: unixMadeBy,
      versionNeeded: 20,
      flags: /[^\x00-\x7f]/.test(a.name) ? 0x0800 : 0,
      method: 8,
      time: now.time,
      date: now.date,
      crc: crc32(a.data),
      usize: a.data.length,
      internalAttr: 0,
      externalAttr: ((S_IFREG | 0o644) << 16) >>> 0,
      localExtra: new Uint8Array(0),
      centralExtra: new Uint8Array(0),
      comment: new Uint8Array(0),
      data: zipLib.deflateSync(a.data, { level: 6 }),
    });
  }

  const out = await writeZip(items, zip.comment, (f) => progress(45 + f * 50, 'Writing archive…'));
  progress(97, 'Finalizing…');

  if (stripCodeSignature && !summary.some((s) => s.includes('_CodeSignature'))) {
    summary.push('No _CodeSignature directories found');
  }
  summary.push(...warnings);
  summary.push('Output is unsigned: sign/install it with AltStore, SideStore, Sideloadly, etc.');

  const finalName = appName || oldName || appDir.slice('Payload/'.length, -'.app/'.length) || 'App';
  const finalVersion = version || str(info.CFBundleShortVersionString);
  const suggestedFilename = `${safeFilename(finalName) || 'App'}${finalVersion ? '_' + safeFilename(finalVersion) : ''}_cloaked.ipa`;

  const blob = new Blob([out], { type: 'application/octet-stream' });
  progress(100, 'Done');
  return { blob, bytes: out, suggestedFilename, summary };
}

/* Exposed for tests and advanced callers */
export const __internals = { readZip, writeZip, readEntry, localInfo, makePrefixReader, ICON_SPECS };
