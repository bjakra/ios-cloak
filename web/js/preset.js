/**
 * preset.js — portable `.cloakpreset` (v1) files and a localStorage preset
 * library for iOS Cloak (zero-build ES module).
 *
 * A preset captures "how to cloak an app" independently of any particular .ipa:
 *
 *   {
 *     "schemaVersion": 1,
 *     "id": "…",
 *     "presetName": "Chess clone",
 *     "createdAt": "2026-12-11T12:00:00.000Z",
 *     "fields": {
 *       "appName": "Chess 2", "bundleId": null, "bundleIdSuffix": ".clone",
 *       "version": null, "buildNumber": null, "minimumOsVersion": null
 *     },
 *     "options": {
 *       "stripExtensions": true, "enableFileSharing": null,
 *       "removeSupportedDevices": null, "stripCodeSignature": null
 *     },
 *     "iconPngBase64": "iVBORw0KGgo…" | null,
 *     "iconCatalog": { "name": "AppIcon", "carBase64": "Qk9NU3RvcmU…" } (optional)
 *   }
 *
 * Every optional value defaults to `null`, meaning "do not change".
 */

import { bytesToBase64, base64ToBytes } from './bplist.js';

export const PRESET_SCHEMA_VERSION = 1;
export const PRESET_FILE_EXTENSION = '.cloakpreset';
export const PRESET_MIME_TYPE = 'application/json';
/** localStorage key of the saved preset library */
export const PRESET_STORAGE_KEY = 'ios-cloak.presets.v1';
/** Maximum decoded icon size */
export const MAX_ICON_BYTES = 8 * 1024 * 1024;
const MAX_CATALOG_BYTES = 64 * 1024 * 1024;

export const FIELD_KEYS = Object.freeze(['appName', 'bundleId', 'bundleIdSuffix', 'version', 'buildNumber', 'minimumOsVersion']);
export const OPTION_KEYS = Object.freeze(['stripExtensions', 'enableFileSharing', 'removeSupportedDevices', 'stripCodeSignature']);

const MAX_NAME_LENGTH = 120;
const MAX_FIELD_LENGTH = 255;
// Include room for both the icon catalog and its optional PNG preview.
const MAX_INPUT_CHARS = (MAX_ICON_BYTES + MAX_CATALOG_BYTES) * 4 / 3 + 32 * 1024;

const BUNDLE_ID_RE = /^[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)*$/;
const BUNDLE_SUFFIX_RE = /^\.?[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)*$/;
const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

const NUMERIC_OK = new Set(['version', 'buildNumber', 'minimumOsVersion']);

const FIELD_LABELS = {
  appName: 'App name',
  bundleId: 'Bundle ID',
  bundleIdSuffix: 'Bundle ID suffix',
  version: 'Version',
  buildNumber: 'Build number',
  minimumOsVersion: 'Minimum iOS version',
};

/** Error type for invalid presets (message is user-facing). */
export class PresetError extends Error {
  constructor(message) {
    super(message);
    this.name = 'PresetError';
  }
}

/* ------------------------------------------------------------------ */
/* Helpers                                                             */
/* ------------------------------------------------------------------ */

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function isPng(bytes) {
  return bytes.length >= 8 && PNG_SIGNATURE.every((b, i) => bytes[i] === b);
}

function formatMB(n) {
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

/** Random preset id (UUID v4 when available). */
export function generatePresetId() {
  const c = globalThis.crypto;
  if (c && typeof c.randomUUID === 'function') return c.randomUUID();
  const b = new Uint8Array(16);
  if (c && typeof c.getRandomValues === 'function') c.getRandomValues(b);
  else for (let i = 0; i < 16; i++) b[i] = Math.floor(Math.random() * 256);
  b[6] = (b[6] & 0x0f) | 0x40;
  b[8] = (b[8] & 0x3f) | 0x80;
  const h = [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

function normalizeName(name) {
  if (name === undefined || name === null) return 'Untitled preset';
  if (typeof name !== 'string') throw new PresetError('Preset name must be text.');
  const n = name.replace(/\s+/g, ' ').trim();
  if (!n) return 'Untitled preset';
  return n.length > MAX_NAME_LENGTH ? n.slice(0, MAX_NAME_LENGTH).trim() : n;
}

/** Validate + normalise the `fields` object ("" -> null, numbers -> strings). */
function normalizeFields(fields) {
  if (fields === undefined || fields === null) fields = {};
  if (!isPlainObject(fields)) throw new PresetError('"fields" must be an object.');
  const out = {};
  for (const key of FIELD_KEYS) {
    let v = fields[key];
    if (v === undefined || v === null) {
      out[key] = null;
      continue;
    }
    // hand-edited files may write version-like values as JSON numbers
    if (typeof v === 'number' && Number.isFinite(v) && NUMERIC_OK.has(key)) v = String(v);
    if (typeof v !== 'string') throw new PresetError(`${FIELD_LABELS[key]} ("fields.${key}") must be text or null.`);
    v = v.trim();
    if (!v) {
      out[key] = null;
      continue;
    }
    if (v.length > MAX_FIELD_LENGTH) throw new PresetError(`${FIELD_LABELS[key]} is too long (max ${MAX_FIELD_LENGTH} characters).`);
    if (key === 'bundleId' && !BUNDLE_ID_RE.test(v)) {
      throw new PresetError(`Bundle ID "${v}" is invalid. Use letters, digits, hyphens and dots (e.g. com.example.app).`);
    }
    if (key === 'bundleIdSuffix' && !BUNDLE_SUFFIX_RE.test(v)) {
      throw new PresetError(`Bundle ID suffix "${v}" is invalid. Use letters, digits, hyphens and dots (e.g. .clone).`);
    }
    out[key] = v;
  }
  return out;
}

/** Validate + normalise the `options` object (booleans or null). */
function normalizeOptions(options) {
  if (options === undefined || options === null) options = {};
  if (!isPlainObject(options)) throw new PresetError('"options" must be an object.');
  const out = {};
  for (const key of OPTION_KEYS) {
    const v = options[key];
    if (v === undefined || v === null) out[key] = null;
    else if (typeof v === 'boolean') out[key] = v;
    else throw new PresetError(`Option "${key}" must be true, false or null.`);
  }
  return out;
}

/** Validate a base64 PNG icon; returns the normalised base64 string or null. */
function normalizeIconBase64(value) {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string') throw new PresetError('"iconPngBase64" must be a base64 string or null.');
  let b64 = value.trim();
  const dataUrl = /^data:([^;,]*)(;[^,]*)?,/i.exec(b64);
  if (dataUrl) {
    if (!/;base64/i.test(dataUrl[2] || '')) throw new PresetError('The preset icon data URL is not base64-encoded.');
    b64 = b64.slice(dataUrl[0].length);
  }
  b64 = b64.replace(/\s+/g, '');
  if (!b64) return null;
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(b64) || b64.length % 4 === 1) {
    throw new PresetError('The preset icon is corrupted (invalid base64 data).');
  }
  if ((b64.length * 3) / 4 > MAX_ICON_BYTES + 3) {
    throw new PresetError(`The preset icon is too large (over ${formatMB(MAX_ICON_BYTES)}).`);
  }
  let bytes;
  try {
    bytes = base64ToBytes(b64);
  } catch {
    throw new PresetError('The preset icon is corrupted (invalid base64 data).');
  }
  if (bytes.length > MAX_ICON_BYTES) throw new PresetError(`The preset icon is too large (over ${formatMB(MAX_ICON_BYTES)}).`);
  if (!isPng(bytes)) throw new PresetError('The preset icon is not a PNG image.');
  // re-encode canonically (padding, no whitespace)
  return bytesToBase64(bytes);
}

function catalogName(name) {
  if (typeof name !== 'string' || name.length > MAX_FIELD_LENGTH || !name.trim() || /[\u0000-\u001f]/.test(name)) {
    throw new PresetError('The preset’s icon catalog needs a valid icon name.');
  }
  return name;
}

function requireCatalogBytes(data) {
  if (!(data instanceof Uint8Array) || data.length < 32 ||
      ![66, 79, 77, 83, 116, 111, 114, 101].every((byte, i) => data[i] === byte)) {
    throw new PresetError('The preset’s icon catalog is unreadable.');
  }
  if (data.length > MAX_CATALOG_BYTES) {
    throw new PresetError(`The preset’s icon catalog is too large (over ${formatMB(MAX_CATALOG_BYTES)}).`);
  }
  return data;
}

function decodeIconCatalog(catalog) {
  if (catalog === undefined || catalog === null) return null;
  if (!isPlainObject(catalog) || typeof catalog.carBase64 !== 'string') {
    throw new PresetError('"iconCatalog" must contain an icon name and base64 catalog data.');
  }
  const name = catalogName(catalog.name);
  const b64 = catalog.carBase64.replace(/\s+/g, '');
  if (b64.length > Math.ceil(MAX_CATALOG_BYTES / 3) * 4) {
    throw new PresetError(`The preset’s icon catalog is too large (over ${formatMB(MAX_CATALOG_BYTES)}).`);
  }
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(b64) || b64.length % 4 === 1 ||
      (b64.endsWith('=') && b64.length % 4 !== 0)) {
    throw new PresetError('The preset’s icon catalog contains invalid base64 data.');
  }
  let data;
  try {
    data = base64ToBytes(b64);
  } catch {
    throw new PresetError('The preset’s icon catalog contains invalid base64 data.');
  }
  return { name, data: requireCatalogBytes(data) };
}

function encodeIconCatalog(catalog) {
  return { name: catalogName(catalog.name), carBase64: bytesToBase64(requireCatalogBytes(catalog.data)) };
}

function normalizeCreatedAt(v) {
  if (v === undefined || v === null || v === '') return new Date().toISOString();
  if (typeof v !== 'string' || Number.isNaN(Date.parse(v))) throw new PresetError('"createdAt" must be an ISO 8601 date string.');
  return new Date(v).toISOString();
}

function normalizeId(v) {
  if (v === undefined || v === null || v === '') return generatePresetId();
  if (typeof v !== 'string' || v.length > 200 || !/^[\w.:-]+$/.test(v)) throw new PresetError('"id" must be a short identifier string.');
  return v;
}

/** Build the canonical object (fixed key order). */
function buildPreset({ id, presetName, createdAt, fields, options, iconPngBase64, iconCatalog }) {
  return {
    schemaVersion: PRESET_SCHEMA_VERSION,
    id,
    presetName,
    createdAt,
    fields,
    options,
    iconPngBase64,
    ...(iconCatalog ? { iconCatalog } : {}),
  };
}

/* ------------------------------------------------------------------ */
/* Icon conversion                                                     */
/* ------------------------------------------------------------------ */

async function transcodeToPng(blob) {
  const canDecode = typeof createImageBitmap === 'function';
  const canEncode = typeof OffscreenCanvas === 'function' || (typeof document !== 'undefined' && typeof document.createElement === 'function');
  if (!canDecode || !canEncode) return null;
  let bmp;
  try {
    bmp = await createImageBitmap(blob);
  } catch {
    return null;
  }
  try {
    let out;
    if (typeof OffscreenCanvas === 'function') {
      const c = new OffscreenCanvas(bmp.width, bmp.height);
      c.getContext('2d').drawImage(bmp, 0, 0);
      out = await c.convertToBlob({ type: 'image/png' });
    } else {
      const c = document.createElement('canvas');
      c.width = bmp.width;
      c.height = bmp.height;
      c.getContext('2d').drawImage(bmp, 0, 0);
      out = await new Promise((res) => c.toBlob(res, 'image/png'));
    }
    return out ? new Uint8Array(await out.arrayBuffer()) : null;
  } finally {
    if (typeof bmp.close === 'function') bmp.close();
  }
}

/**
 * Read an icon File/Blob into PNG bytes (transcoding other image formats in the
 * browser). Enforces the 8 MB limit.
 * @param {File | Blob | ArrayBuffer | Uint8Array} iconFile
 */
async function iconToPngBytes(iconFile) {
  const size = typeof iconFile.size === 'number' ? iconFile.size : iconFile.byteLength;
  if (size > MAX_ICON_BYTES) {
    throw new PresetError(`The icon image is too large (${formatMB(size)}). Presets can store icons up to ${formatMB(MAX_ICON_BYTES)}.`);
  }
  let bytes;
  if (iconFile instanceof Uint8Array) bytes = iconFile;
  else if (iconFile instanceof ArrayBuffer) bytes = new Uint8Array(iconFile);
  else if (iconFile && typeof iconFile.arrayBuffer === 'function') bytes = new Uint8Array(await iconFile.arrayBuffer());
  else throw new PresetError('The icon must be a File or Blob.');
  if (bytes.length === 0) throw new PresetError('The icon image is empty.');
  if (isPng(bytes)) return bytes;

  const png = await transcodeToPng(new Blob([bytes], { type: iconFile.type || '' }));
  if (!png || !isPng(png)) throw new PresetError('The preset icon must be a PNG image (this image could not be converted).');
  if (png.length > MAX_ICON_BYTES) {
    throw new PresetError(`The icon image is too large once converted to PNG (${formatMB(png.length)}). Use an image up to ${formatMB(MAX_ICON_BYTES)}.`);
  }
  return png;
}

/* ------------------------------------------------------------------ */
/* Public API                                                          */
/* ------------------------------------------------------------------ */

/**
 * @typedef {{
 *   schemaVersion: 1,
 *   id: string,
 *   presetName: string,
 *   createdAt: string,
 *   fields: { appName: string|null, bundleId: string|null, bundleIdSuffix: string|null,
 *             version: string|null, buildNumber: string|null, minimumOsVersion: string|null },
 *   options: { stripExtensions: boolean|null, enableFileSharing: boolean|null,
 *              removeSupportedDevices: boolean|null, stripCodeSignature: boolean|null },
 *   iconPngBase64: string|null,
 *   iconCatalog?: { name: string, carBase64: string }
 * }} Preset
 */

/**
 * Create a new preset.
 * @param {{ presetName?: string, fields?: object, options?: object, iconFile?: File | Blob | null,
 *           iconCatalog?: { name: string, data: Uint8Array } | null }} [input]
 * @returns {Promise<Preset>}
 */
export async function createPreset({ presetName, fields, options, iconFile, iconCatalog } = {}) {
  const preset = buildPreset({
    id: generatePresetId(),
    presetName: normalizeName(presetName),
    createdAt: new Date().toISOString(),
    fields: normalizeFields(fields),
    options: normalizeOptions(options),
    iconPngBase64: null,
    iconCatalog: iconCatalog ? encodeIconCatalog(iconCatalog) : null,
  });
  if (iconFile) preset.iconPngBase64 = bytesToBase64(await iconToPngBytes(iconFile));
  return preset;
}

/**
 * Validate and normalise a preset from JSON text or an object.
 * @param {string | object} input
 * @returns {Preset}
 */
export function parsePreset(input) {
  let obj = input;
  if (typeof input === 'string') {
    if (input.length > MAX_INPUT_CHARS) throw new PresetError('This preset file is too large.');
    const text = input.replace(/^﻿/, '').trim();
    if (!text) throw new PresetError('This preset file is empty.');
    try {
      obj = JSON.parse(text);
    } catch {
      throw new PresetError('This is not a valid .cloakpreset file (it is not JSON).');
    }
  }
  if (!isPlainObject(obj)) throw new PresetError('This is not a valid .cloakpreset file (expected a JSON object).');
  if (!('schemaVersion' in obj)) throw new PresetError('This is not an iOS Cloak preset (missing "schemaVersion").');
  if (obj.schemaVersion !== PRESET_SCHEMA_VERSION) {
    if (typeof obj.schemaVersion === 'number' && obj.schemaVersion > PRESET_SCHEMA_VERSION) {
      throw new PresetError(`This preset uses format version ${obj.schemaVersion}, which needs a newer version of iOS Cloak.`);
    }
    throw new PresetError(`Unsupported preset format version: ${JSON.stringify(obj.schemaVersion)}.`);
  }
  const catalog = decodeIconCatalog(obj.iconCatalog);
  return buildPreset({
    id: normalizeId(obj.id),
    presetName: normalizeName(obj.presetName),
    createdAt: normalizeCreatedAt(obj.createdAt),
    fields: normalizeFields(obj.fields),
    options: normalizeOptions(obj.options),
    iconPngBase64: normalizeIconBase64(obj.iconPngBase64),
    iconCatalog: catalog ? encodeIconCatalog(catalog) : null,
  });
}

/**
 * Serialise a preset as pretty-printed JSON (validated first).
 * @param {Preset} preset
 * @returns {string}
 */
export function serializePreset(preset) {
  return JSON.stringify(parsePreset(preset), null, 2) + '\n';
}

/** Suggested download filename, e.g. "Chess clone.cloakpreset". */
export function presetFilename(preset) {
  const base = String((preset && preset.presetName) || 'preset')
    // eslint-disable-next-line no-control-regex
    .replace(/[\\/:*?"<>|\x00-\x1f]+/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 80);
  return `${base || 'preset'}${PRESET_FILE_EXTENSION}`;
}

/**
 * Read and validate a `.cloakpreset` File/Blob.
 * @param {File | Blob} file
 */
export async function readPresetFile(file) {
  if (!file || typeof file.text !== 'function') throw new PresetError('Please choose a .cloakpreset file.');
  if (file.size > MAX_INPUT_CHARS) throw new PresetError('This preset file is too large.');
  return parsePreset(await file.text());
}

/**
 * Decode the preset's icon to a PNG File.
 * @param {Preset} preset
 * @returns {File | null}
 */
export function presetIconToFile(preset) {
  const b64 = normalizeIconBase64(preset && preset.iconPngBase64);
  if (!b64) return null;
  return new File([base64ToBytes(b64)], 'preset-icon.png', { type: 'image/png' });
}

/** Get the isolated template catalog so it can be merged into the current IPA. */
export function presetIconCatalog(preset) {
  return decodeIconCatalog(preset?.iconCatalog);
}

/**
 * Resolve a preset against a loaded .ipa's metadata (from inspectIpa()).
 *
 * `fields.bundleId` wins when set. Otherwise, with `fields.bundleIdSuffix` and a
 * known `meta.bundleId`, the bundle ID becomes `meta.bundleId + bundleIdSuffix`
 * (left unchanged if it already ends with the suffix, so re-applying a preset to
 * its own output is idempotent). `bundleIdSuffix` is always null in the result.
 *
 * @param {Preset} preset
 * @param {{ bundleId?: string } | null | undefined} meta
 * @returns {{ fields: Preset['fields'], options: Preset['options'] }}
 */
export function resolvePresetForMeta(preset, meta) {
  const p = parsePreset(preset);
  const fields = { ...p.fields };
  const options = { ...p.options };
  if (fields.bundleId === null && fields.bundleIdSuffix && meta && typeof meta.bundleId === 'string' && meta.bundleId.trim()) {
    const baseId = meta.bundleId.trim();
    const candidate = baseId.endsWith(fields.bundleIdSuffix) ? baseId : baseId + fields.bundleIdSuffix;
    if (!BUNDLE_ID_RE.test(candidate)) {
      throw new PresetError(`Applying the suffix "${fields.bundleIdSuffix}" to ${baseId} gives an invalid bundle ID (${candidate}).`);
    }
    fields.bundleId = candidate;
  }
  fields.bundleIdSuffix = null;
  return { fields, options };
}

/* ------------------------------------------------------------------ */
/* localStorage library                                                */
/* ------------------------------------------------------------------ */

function getStorage(storage) {
  if (storage) return storage;
  try {
    return globalThis.localStorage || null;
  } catch {
    return null; // e.g. access denied by privacy settings
  }
}

function isQuotaError(err) {
  return (
    !!err &&
    (err.name === 'QuotaExceededError' ||
      err.name === 'NS_ERROR_DOM_QUOTA_REACHED' ||
      err.code === 22 ||
      err.code === 1014)
  );
}

function readLibrary(storage) {
  let raw;
  try {
    raw = storage.getItem(PRESET_STORAGE_KEY);
  } catch {
    return [];
  }
  if (!raw) return [];
  let arr;
  try {
    arr = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!Array.isArray(arr)) return [];
  const out = [];
  const ids = new Set();
  for (const item of arr) {
    try {
      const p = parsePreset(item);
      if (ids.has(p.id)) continue;
      ids.add(p.id);
      out.push(p);
    } catch {
      /* skip corrupted entries */
    }
  }
  return out;
}

function writeLibrary(storage, list) {
  try {
    storage.setItem(PRESET_STORAGE_KEY, JSON.stringify(list));
  } catch (err) {
    if (isQuotaError(err)) {
      throw new PresetError(
        'Not enough browser storage to save this preset (custom icons take a lot of space). Delete some saved presets or download it as a .cloakpreset file instead.',
      );
    }
    throw new PresetError(`Could not save presets in this browser (${err && err.message ? err.message : err}).`);
  }
}

/**
 * Saved presets, most recently saved first. Corrupted entries are skipped.
 * @param {Storage} [storage]
 * @returns {Preset[]}
 */
export function listSavedPresets(storage) {
  const s = getStorage(storage);
  return s ? readLibrary(s) : [];
}

/**
 * Save (or update, matched by id) a preset in the local library.
 * @param {Preset} preset
 * @param {Storage} [storage]
 * @returns {Preset[]} the updated library
 */
export function saveLocalPreset(preset, storage) {
  const s = getStorage(storage);
  if (!s) throw new PresetError('This browser does not allow saving presets (storage is disabled). Download the preset as a file instead.');
  const p = parsePreset(preset);
  const list = [p, ...readLibrary(s).filter((x) => x.id !== p.id)];
  writeLibrary(s, list);
  return list;
}

/**
 * Remove a preset from the local library.
 * @param {string} id
 * @param {Storage} [storage]
 * @returns {Preset[]} the updated library
 */
export function deleteLocalPreset(id, storage) {
  const s = getStorage(storage);
  if (!s) return [];
  const before = readLibrary(s);
  const list = before.filter((x) => x.id !== id);
  if (list.length !== before.length) writeLibrary(s, list);
  return list;
}

// Keep large icon catalogs outside localStorage's small synchronous quota.
function presetTransaction(mode, operation) {
  return new Promise((resolve, reject) => {
    const opening = globalThis.indexedDB.open('ios-cloak-presets', 1);
    opening.onerror = () => reject(opening.error);
    opening.onupgradeneeded = () => opening.result.createObjectStore('presets', { keyPath: 'preset.id' });
    opening.onsuccess = () => {
      const db = opening.result;
      try {
        const tx = db.transaction('presets', mode);
        const request = operation(tx.objectStore('presets'));
        tx.oncomplete = () => {
          db.close();
          resolve(request.result);
        };
        tx.onabort = () => {
          db.close();
          reject(tx.error);
        };
      } catch (error) {
        db.close();
        reject(error);
      }
    };
  });
}

export async function listBrowserPresets() {
  const legacy = listSavedPresets();
  try {
    const rows = await presetTransaction('readonly', (store) => store.getAll());
    const saved = rows.sort((a, b) => b.savedAt - a.savedAt).map(({ preset }) => preset);
    const ids = new Set(saved.map((preset) => preset.id));
    return [...saved, ...legacy.filter((preset) => !ids.has(preset.id))];
  } catch {
    return legacy;
  }
}

export async function saveBrowserPreset(preset) {
  const normalized = parsePreset(preset);
  try {
    await presetTransaction('readwrite', (store) => store.put({ preset: normalized, savedAt: Date.now() }));
  } catch {
    if (normalized.iconCatalog) {
      throw new PresetError('Could not store the icon catalog in this browser. Download the preset to keep it.');
    }
    saveLocalPreset(normalized);
  }
}

export async function deleteBrowserPreset(id) {
  const legacy = listSavedPresets().some((preset) => preset.id === id);
  deleteLocalPreset(id);
  try {
    await presetTransaction('readwrite', (store) => store.delete(id));
  } catch (error) {
    if (!legacy) throw error;
  }
}
