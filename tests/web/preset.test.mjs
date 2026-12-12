import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  PRESET_SCHEMA_VERSION,
  PRESET_STORAGE_KEY,
  MAX_ICON_BYTES,
  PresetError,
  createPreset,
  serializePreset,
  parsePreset,
  presetIconCatalog,
  presetIconToFile,
  presetFilename,
  readPresetFile,
  resolvePresetForMeta,
  listSavedPresets,
  saveLocalPreset,
  deleteLocalPreset,
} from '../../web/js/preset.js';
import { makePng } from './helpers.mjs';

const PNG = makePng(4, 4, (x, y) => [x * 40, y * 40, 200, 255]);
const b64 = (u8) => Buffer.from(u8).toString('base64');

/** Minimal Web Storage implementation; `quota` = max total characters. */
class MemoryStorage {
  constructor({ quota = Infinity, legacyQuotaError = false } = {}) {
    this.map = new Map();
    this.quota = quota;
    this.legacyQuotaError = legacyQuotaError;
  }
  getItem(k) {
    return this.map.has(k) ? this.map.get(k) : null;
  }
  setItem(k, v) {
    v = String(v);
    if (v.length > this.quota) {
      const err = new Error('The quota has been exceeded.');
      if (this.legacyQuotaError) err.code = 22;
      else err.name = 'QuotaExceededError';
      throw err;
    }
    this.map.set(k, v);
  }
  removeItem(k) {
    this.map.delete(k);
  }
}

const baseInput = () => ({
  presetName: '  Chess   clone ',
  fields: { appName: 'Chess 2', bundleIdSuffix: '.clone', version: '2.0', buildNumber: 7, minimumOsVersion: '' },
  options: { stripExtensions: true, enableFileSharing: false },
});

/* ---------------- creation ---------------- */

test('createPreset fills the v1 schema with null defaults', async () => {
  const p = await createPreset(baseInput());
  assert.equal(PRESET_SCHEMA_VERSION, 1);
  assert.deepEqual(Object.keys(p), ['schemaVersion', 'id', 'presetName', 'createdAt', 'fields', 'options', 'iconPngBase64']);
  assert.equal(p.schemaVersion, 1);
  assert.match(p.id, /^[0-9a-f-]{36}$/);
  assert.equal(p.presetName, 'Chess clone');
  assert.ok(!Number.isNaN(Date.parse(p.createdAt)));
  assert.deepEqual(p.fields, {
    appName: 'Chess 2',
    bundleId: null,
    bundleIdSuffix: '.clone',
    version: '2.0',
    buildNumber: '7', // numbers are stored as strings
    minimumOsVersion: null, // "" means "do not change"
  });
  assert.deepEqual(p.options, { stripExtensions: true, enableFileSharing: false, removeSupportedDevices: null, stripCodeSignature: null });
  assert.equal(p.iconPngBase64, null);

  const empty = await createPreset();
  assert.equal(empty.presetName, 'Untitled preset');
  assert.ok(Object.values(empty.fields).every((v) => v === null));
  assert.ok(Object.values(empty.options).every((v) => v === null));
  assert.notEqual(empty.id, p.id);
});

test('createPreset stores the icon as base64 PNG and presetIconToFile restores it', async () => {
  const p = await createPreset({ presetName: 'Icon', iconFile: new File([PNG], 'icon.png', { type: 'image/png' }) });
  assert.equal(p.iconPngBase64, b64(PNG));
  const file = presetIconToFile(p);
  assert.ok(file instanceof File);
  assert.equal(file.name, 'preset-icon.png');
  assert.equal(file.type, 'image/png');
  assert.deepEqual(new Uint8Array(await file.arrayBuffer()), PNG);
  assert.equal(presetIconToFile(await createPreset()), null);
  // Blob and raw bytes are accepted too
  assert.equal((await createPreset({ iconFile: new Blob([PNG]) })).iconPngBase64, b64(PNG));
});

test('portable catalog and PNG survive preset export and import together', async () => {
  // Only the format header is needed to exercise preset serialization.
  const data = new Uint8Array(32);
  data.set(new TextEncoder().encode('BOMStore'));
  const iconCatalog = { name: 'AppIcon', data };
  const preset = await createPreset({ iconCatalog, iconFile: new File([PNG], 'icon.png', { type: 'image/png' }) });
  const restored = await readPresetFile(new Blob([serializePreset(preset)]));
  assert.deepEqual(restored.iconCatalog, { name: 'AppIcon', carBase64: b64(data) });
  assert.deepEqual(presetIconCatalog(restored), iconCatalog);
  assert.equal(restored.iconPngBase64, b64(PNG));
  assert.throws(() => parsePreset({ ...preset, iconCatalog: { name: 'AppIcon', carBase64: b64(PNG) } }), /unreadable/);
});

test('createPreset enforces the 8 MB icon cap and PNG format', async () => {
  const huge = new Blob([new Uint8Array(MAX_ICON_BYTES + 1)]);
  await assert.rejects(createPreset({ iconFile: huge }), (e) => e instanceof PresetError && /too large \(8\.0 MB\).*up to 8\.0 MB/.test(e.message));
  // non-PNG cannot be converted without Canvas (Node)
  await assert.rejects(createPreset({ iconFile: new Blob([new Uint8Array([0xff, 0xd8, 0xff, 0xe0])]) }), /must be a PNG/);
  await assert.rejects(createPreset({ iconFile: new Blob([]) }), /empty/);
});

test('createPreset validates fields and options', async () => {
  await assert.rejects(createPreset({ fields: { bundleId: 'bad id!' } }), /Bundle ID "bad id!" is invalid/);
  await assert.rejects(createPreset({ fields: { bundleIdSuffix: '..x' } }), /suffix "\.\.x" is invalid/);
  await assert.rejects(createPreset({ fields: { appName: 5 } }), /App name .* must be text/);
  await assert.rejects(createPreset({ options: { stripExtensions: 'yes' } }), /"stripExtensions" must be true, false or null/);
  await assert.rejects(createPreset({ fields: [] }), /"fields" must be an object/);
});

/* ---------------- serialization ---------------- */

test('serializePreset / parsePreset round-trip (with icon)', async () => {
  const p = await createPreset({ ...baseInput(), iconFile: new Blob([PNG]) });
  const json = serializePreset(p);
  assert.ok(json.startsWith('{\n  "schemaVersion": 1,\n  "id": '), 'pretty-printed with schemaVersion first');
  assert.ok(json.endsWith('}\n'));
  const back = parsePreset(json);
  assert.deepEqual(back, p);
  assert.equal(serializePreset(back), json, 'stable output');
  // object input works too
  assert.deepEqual(parsePreset(JSON.parse(json)), p);
});

test('parsePreset tolerates hand-edited files', () => {
  const p = parsePreset(
    '﻿' +
      JSON.stringify({
        schemaVersion: 1,
        presetName: 'Hand made',
        fields: { version: 3, appName: '  Spaced  ' },
        options: { stripCodeSignature: false },
        iconPngBase64: `data:image/png;base64,${b64(PNG).replace(/(.{8})/g, '$1\n')}`,
        extraKey: 'ignored',
      }),
  );
  assert.match(p.id, /^[0-9a-f-]{36}$/, 'missing id is generated');
  assert.ok(p.createdAt, 'missing createdAt defaults to now');
  assert.equal(p.fields.version, '3');
  assert.equal(p.fields.appName, 'Spaced');
  assert.equal(p.options.stripCodeSignature, false);
  assert.equal(p.iconPngBase64, b64(PNG), 'data URL prefix and whitespace removed');
  assert.ok(!('extraKey' in p));
});

test('parsePreset rejects malformed presets with readable errors', () => {
  const ok = { schemaVersion: 1, presetName: 'x', fields: {}, options: {} };
  const cases = [
    ['', /empty/],
    ['{ not json', /not JSON/],
    ['[1,2]', /expected a JSON object/],
    [JSON.stringify({ presetName: 'x' }), /missing "schemaVersion"/],
    [{ ...ok, schemaVersion: 2 }, /format version 2.*newer version/],
    [{ ...ok, schemaVersion: '1' }, /Unsupported preset format version: "1"/],
    [{ ...ok, fields: { bundleId: 42 } }, /Bundle ID \("fields\.bundleId"\) must be text or null/],
    [{ ...ok, fields: { bundleIdSuffix: true } }, /suffix .* must be text/],
    [{ ...ok, fields: { appName: { a: 1 } } }, /App name/],
    [{ ...ok, options: { enableFileSharing: 1 } }, /"enableFileSharing" must be true, false or null/],
    [{ ...ok, options: 'all' }, /"options" must be an object/],
    [{ ...ok, iconPngBase64: 'not*base64!' }, /invalid base64/],
    [{ ...ok, iconPngBase64: 'AAAAA' }, /invalid base64/],
    [{ ...ok, iconPngBase64: b64(new TextEncoder().encode('GIF89a......')) }, /not a PNG/],
    [{ ...ok, iconPngBase64: 123 }, /must be a base64 string/],
    [{ ...ok, iconPngBase64: 'data:image/png,abc' }, /not base64-encoded/],
    [{ ...ok, createdAt: 'yesterday' }, /createdAt/],
    [{ ...ok, id: 'has spaces and / slashes' }, /"id"/],
    [{ ...ok, presetName: 7 }, /name must be text/],
  ];
  for (const [input, re] of cases) {
    assert.throws(() => parsePreset(input), (e) => e instanceof PresetError && re.test(e.message), `case ${JSON.stringify(input).slice(0, 60)}`);
  }
});

test('oversized base64 icons are rejected before decoding', () => {
  const tooBig = 'A'.repeat(Math.ceil((MAX_ICON_BYTES * 4) / 3) + 16);
  assert.throws(() => parsePreset({ schemaVersion: 1, iconPngBase64: tooBig }), /too large/);
});

test('presetFilename and readPresetFile', async () => {
  const p = await createPreset({ presetName: 'My: "Best"/preset' });
  assert.equal(presetFilename(p), 'My_ _Best_preset.cloakpreset');
  assert.equal(presetFilename({}), 'preset.cloakpreset');
  const file = new File([serializePreset(p)], presetFilename(p), { type: 'application/json' });
  assert.deepEqual(await readPresetFile(file), p);
  await assert.rejects(readPresetFile(new File(['nope'], 'x.cloakpreset')), /not JSON/);
  await assert.rejects(readPresetFile(null), /choose a \.cloakpreset/);
});

/* ---------------- bundleIdSuffix resolution ---------------- */

test('resolvePresetForMeta appends bundleIdSuffix to the loaded bundle ID', async () => {
  const p = await createPreset(baseInput());
  const r = resolvePresetForMeta(p, { bundleId: 'com.example.chess', appName: 'Chess' });
  assert.equal(r.fields.bundleId, 'com.example.chess.clone');
  assert.equal(r.fields.bundleIdSuffix, null);
  assert.equal(r.fields.appName, 'Chess 2');
  assert.deepEqual(r.options, p.options);
  assert.equal(p.fields.bundleId, null, 'input preset is not mutated');
  assert.ok(!('iconPngBase64' in r));
});

test('resolvePresetForMeta: explicit bundleId wins; no meta leaves it null; idempotent suffix', async () => {
  const explicit = await createPreset({ fields: { bundleId: 'org.me.app', bundleIdSuffix: '.clone' } });
  assert.equal(resolvePresetForMeta(explicit, { bundleId: 'com.x' }).fields.bundleId, 'org.me.app');

  const suffix = await createPreset({ fields: { bundleIdSuffix: '.clone' } });
  assert.equal(resolvePresetForMeta(suffix, null).fields.bundleId, null);
  assert.equal(resolvePresetForMeta(suffix, undefined).fields.bundleId, null);
  assert.equal(resolvePresetForMeta(suffix, { bundleId: '' }).fields.bundleId, null);
  assert.equal(resolvePresetForMeta(suffix, {}).fields.bundleId, null);
  // already suffixed (re-applying to a cloned app) -> unchanged
  assert.equal(resolvePresetForMeta(suffix, { bundleId: 'com.x.clone' }).fields.bundleId, 'com.x.clone');
  // suffix without a leading dot is appended literally
  const raw = await createPreset({ fields: { bundleIdSuffix: '2' } });
  assert.equal(resolvePresetForMeta(raw, { bundleId: 'com.x.app' }).fields.bundleId, 'com.x.app2');

  const none = await createPreset();
  const r = resolvePresetForMeta(none, { bundleId: 'com.x' });
  assert.ok(Object.values(r.fields).every((v) => v === null));
});

test('resolvePresetForMeta rejects results that are not valid bundle IDs', async () => {
  const p = await createPreset({ fields: { bundleIdSuffix: '.clone' } });
  assert.throws(() => resolvePresetForMeta(p, { bundleId: 'com.x.' }), /invalid bundle ID/);
});

/* ---------------- storage CRUD ---------------- */

test('local library: save, list, update, delete', async () => {
  const storage = new MemoryStorage();
  assert.deepEqual(listSavedPresets(storage), []);

  const a = await createPreset({ presetName: 'A' });
  const b = await createPreset({ presetName: 'B', iconFile: new Blob([PNG]) });
  assert.deepEqual(saveLocalPreset(a, storage).map((p) => p.presetName), ['A']);
  assert.deepEqual(saveLocalPreset(b, storage).map((p) => p.presetName), ['B', 'A'], 'newest first');
  assert.deepEqual(listSavedPresets(storage), [b, a]);

  // saving an existing id updates it in place and moves it to the front
  const a2 = { ...a, presetName: 'A (renamed)', fields: { ...a.fields, appName: 'New' } };
  const list = saveLocalPreset(a2, storage);
  assert.deepEqual(list.map((p) => p.presetName), ['A (renamed)', 'B']);
  assert.equal(listSavedPresets(storage).length, 2);
  assert.equal(listSavedPresets(storage)[0].fields.appName, 'New');

  assert.deepEqual(deleteLocalPreset(b.id, storage).map((p) => p.id), [a.id]);
  assert.deepEqual(deleteLocalPreset('missing-id', storage).map((p) => p.id), [a.id]);
  assert.deepEqual(deleteLocalPreset(a.id, storage), []);
  assert.deepEqual(JSON.parse(storage.getItem(PRESET_STORAGE_KEY)), []);
});

test('saveLocalPreset validates the preset before storing it', async () => {
  const storage = new MemoryStorage();
  assert.throws(() => saveLocalPreset({ schemaVersion: 9 }, storage), /newer version/);
  assert.equal(storage.getItem(PRESET_STORAGE_KEY), null);
});

test('QuotaExceededError gives a clear message and keeps the existing library', async () => {
  for (const legacyQuotaError of [false, true]) {
    const small = await createPreset({ presetName: 'small' });
    const storage = new MemoryStorage({ quota: JSON.stringify([small]).length + 50, legacyQuotaError });
    saveLocalPreset(small, storage);
    const big = await createPreset({ presetName: 'big', iconFile: new Blob([PNG]) });
    assert.throws(
      () => saveLocalPreset(big, storage),
      (e) => e instanceof PresetError && /Not enough browser storage/.test(e.message) && /\.cloakpreset file/.test(e.message),
    );
    assert.deepEqual(listSavedPresets(storage).map((p) => p.presetName), ['small']);
  }
});

test('corrupted storage is handled gracefully', async () => {
  const storage = new MemoryStorage();
  storage.setItem(PRESET_STORAGE_KEY, '{oops');
  assert.deepEqual(listSavedPresets(storage), []);

  const good = await createPreset({ presetName: 'good' });
  storage.setItem(PRESET_STORAGE_KEY, JSON.stringify([good, { schemaVersion: 1, options: { stripExtensions: 'x' } }, 42, good]));
  assert.deepEqual(listSavedPresets(storage).map((p) => p.presetName), ['good'], 'invalid and duplicate entries skipped');

  // a later save rewrites a clean library
  saveLocalPreset(await createPreset({ presetName: 'new' }), storage);
  assert.equal(JSON.parse(storage.getItem(PRESET_STORAGE_KEY)).length, 2);

  // throwing storage (e.g. blocked by privacy settings)
  const blocked = {
    getItem() {
      throw new Error('SecurityError');
    },
    setItem() {
      throw new Error('SecurityError');
    },
  };
  assert.deepEqual(listSavedPresets(blocked), []);
  assert.throws(() => saveLocalPreset(good, blocked), /Could not save presets/);
});

test('without any storage the library is empty and saving explains why', async () => {
  // Node has no globalThis.localStorage by default (unless --localstorage-file is set)
  const hadLocalStorage = 'localStorage' in globalThis && globalThis.localStorage;
  if (hadLocalStorage) return;
  assert.deepEqual(listSavedPresets(), []);
  assert.deepEqual(deleteLocalPreset('x'), []);
  const p = await createPreset();
  assert.throws(() => saveLocalPreset(p), /storage is disabled/);
});
