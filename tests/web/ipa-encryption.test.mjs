import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { inspectIpa, patchIpa, isMachOEncrypted, sniffImageKind, setZipLib, __internals } from '../../web/js/ipa-patcher.js';
import { decodePng } from '../../web/js/icon.js';
import { nodeZipLib, makeStreamingZipLib, buildFixtureIpa, makeMachO, makeFat, makePng, pngHeader, makeZip, APP } from './helpers.mjs';

setZipLib(nodeZipLib);

const NO_ICON = { omit: [APP + 'AppIcon60x60@2x.png'] };
const dataUrlBytes = (url) => new Uint8Array(Buffer.from(url.split(',')[1], 'base64'));
const FAKE_JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 1, 2, 3, 4, 0xff, 0xd9]);

/* ---------------- Mach-O cryptid ---------------- */

test('thin Mach-O: LC_ENCRYPTION_INFO_64 / LC_ENCRYPTION_INFO cryptid', () => {
  assert.equal(isMachOEncrypted(makeMachO({ cryptid: 1 })), true);
  assert.equal(isMachOEncrypted(makeMachO({ cryptid: 0 })), false);
  assert.equal(isMachOEncrypted(makeMachO({ cryptid: null })), false, 'no encryption command');
  assert.equal(isMachOEncrypted(makeMachO({ is64: false, cryptid: 1 })), true, '32-bit LC_ENCRYPTION_INFO');
  assert.equal(isMachOEncrypted(makeMachO({ is64: false, cryptid: 0 })), false);
  assert.equal(isMachOEncrypted(makeMachO({ little: false, cryptid: 1 })), true, 'big-endian Mach-O');
});

test('Fat / Universal Mach-O (0xCAFEBABE, 0xBEBAFECA, FAT_MAGIC_64)', () => {
  const plain = makeMachO({ is64: false, cryptid: 0 });
  const enc = makeMachO({ cryptid: 1 });
  const clean = makeMachO({ cryptid: 0 });
  assert.equal(isMachOEncrypted(makeFat([plain, enc])), true, 'encrypted arm64 slice after armv7');
  assert.equal(isMachOEncrypted(makeFat([plain, clean])), false);
  assert.equal(isMachOEncrypted(makeFat([plain, enc], { swapped: true })), true, 'byte-swapped fat header');
  assert.equal(isMachOEncrypted(makeFat([clean, enc], { swapped: true })), true);
  assert.equal(isMachOEncrypted(makeFat([plain, clean], { swapped: true })), false);
  assert.equal(isMachOEncrypted(makeFat([plain, enc], { fat64: true })), true, 'FAT_MAGIC_64');
  assert.equal(isMachOEncrypted(makeFat([plain, clean], { fat64: true })), false);
});

test('non-Mach-O and truncated input is reported as not encrypted', () => {
  assert.equal(isMachOEncrypted(new Uint8Array(0)), false);
  assert.equal(isMachOEncrypted(new TextEncoder().encode('#!/bin/sh\necho hi\n')), false);
  const enc = makeMachO({ cryptid: 1 });
  assert.equal(isMachOEncrypted(enc.subarray(0, 40)), false, 'load commands cut off');
  // fat header claiming an absurd number of slices (e.g. a Java class file)
  assert.equal(isMachOEncrypted(new Uint8Array([0xca, 0xfe, 0xba, 0xbe, 0, 0, 0, 52, 0, 0])), false);
  // slice offset beyond the end of the file
  const fat = makeFat([enc]);
  assert.equal(isMachOEncrypted(fat.subarray(0, 0x4000)), false);
});

test('prefix getter: only the requested header bytes are read', () => {
  const big = makeFat([makeMachO({ is64: false, cryptid: 0 }), makeMachO({ cryptid: 1 })], { align: 1 << 20 });
  let maxRequested = 0;
  const get = (n) => {
    maxRequested = Math.max(maxRequested, n);
    return big.subarray(0, Math.min(n, big.length));
  };
  assert.equal(isMachOEncrypted(get), true);
  assert.ok(maxRequested < (2 << 20) + 4096, `read ${maxRequested} of ${big.length} bytes`);
});

/* ---------------- inspectIpa isEncrypted ---------------- */

test('inspectIpa: isEncrypted from the main executable (stored and deflated)', async () => {
  for (const execMethod of [0, 8]) {
    const enc = buildFixtureIpa({ exec: makeMachO({ cryptid: 1 }), execMethod });
    assert.equal((await inspectIpa(enc.bytes)).isEncrypted, true, `method ${execMethod}`);
    const dec = buildFixtureIpa({ exec: makeMachO({ cryptid: 0 }), execMethod });
    assert.equal((await inspectIpa(dec.bytes)).isEncrypted, false, `method ${execMethod}`);
  }
  // fat binary with the encrypted slice second
  const fat = buildFixtureIpa({ exec: makeFat([makeMachO({ is64: false, cryptid: 0 }), makeMachO({ cryptid: 1 })]), execMethod: 8 });
  assert.equal((await inspectIpa(fat.bytes)).isEncrypted, true);
  // default fixture executable is not a parseable/encrypted Mach-O
  assert.equal((await inspectIpa(buildFixtureIpa().bytes)).isEncrypted, false);
});

test('inspectIpa: SC_Info/*.sinf marks the app as encrypted', async () => {
  const { bytes } = buildFixtureIpa({
    exec: makeMachO({ cryptid: 0 }),
    extraFiles: [{ name: APP + 'SC_Info/Chess.sinf', data: new Uint8Array(64) }, { name: APP + 'SC_Info/Chess.supp', data: 'x' }],
  });
  assert.equal((await inspectIpa(bytes)).isEncrypted, true);
  // a .sinf elsewhere (e.g. inside a plugin) does not count for the main app
  const other = buildFixtureIpa({ exec: makeMachO({ cryptid: 0 }), extraFiles: [{ name: APP + 'Other/SC_Info/x.sinf', data: 'x' }] });
  assert.equal((await inspectIpa(other.bytes)).isEncrypted, false);
});

test('missing executable entry => not encrypted', async () => {
  const { bytes } = buildFixtureIpa({ omit: [APP + 'Chess'] });
  assert.equal((await inspectIpa(bytes)).isEncrypted, false);
});

test('streaming inflate stops after the Mach-O header of a large deflated executable', async () => {
  // header + 2 MiB of incompressible data
  const exec = new Uint8Array([...makeMachO({ cryptid: 1, pad: 0 }), ...randomBytes(2 << 20)]);
  const { bytes } = buildFixtureIpa({ exec, execMethod: 8 });
  const { lib, stats } = makeStreamingZipLib();
  const meta = await inspectIpa(bytes, { zipLib: lib });
  assert.equal(meta.isEncrypted, true);
  assert.ok(stats.instances >= 1, 'streaming Inflate used');
  assert.ok(stats.pushed <= 128 * 1024, `only ${stats.pushed} compressed bytes inflated`);

  // the prefix reader returns correct bytes across chunk boundaries
  const { readZip } = __internals;
  const entry = readZip(bytes).entries.find((e) => e.name === APP + 'Chess');
  const read = __internals.makePrefixReader(bytes, entry, lib);
  const first = read(300 * 1024);
  assert.equal(first.length, 300 * 1024);
  assert.deepEqual(first.subarray(0, 300 * 1024), exec.subarray(0, 300 * 1024));
  assert.equal(read(1e9).length, exec.length, 'reads to the end when asked');
});

test('patchIpa warns when the app binary is FairPlay-encrypted', async () => {
  const res = await patchIpa(buildFixtureIpa({ exec: makeMachO({ cryptid: 1 }) }).bytes, { appName: 'X' });
  assert.ok(res.summary.some((s) => /FairPlay-encrypted/.test(s)));
  const ok = await patchIpa(buildFixtureIpa({ exec: makeMachO({ cryptid: 0 }) }).bytes, { appName: 'X' });
  assert.ok(!ok.summary.some((s) => /FairPlay/.test(s)));
});

/* ---------------- iTunesArtwork fallback ---------------- */

test('sniffImageKind', () => {
  assert.equal(sniffImageKind(makePng(1, 1, () => [0, 0, 0, 255])), 'png');
  assert.equal(sniffImageKind(FAKE_JPEG), 'jpeg');
  assert.equal(sniffImageKind(new Uint8Array([1, 2, 3])), null);
});

test('iTunesArtwork (JPEG, no extension) is used when the bundle has no loose PNG icon', async () => {
  const { bytes } = buildFixtureIpa({ ...NO_ICON, extraFiles: [{ name: 'iTunesArtwork', data: FAKE_JPEG }, { name: 'iTunesMetadata.plist', data: '<plist/>' }] });
  const meta = await inspectIpa(bytes);
  assert.match(meta.iconDataUrl, /^data:image\/jpeg;base64,/);
  assert.deepEqual([...dataUrlBytes(meta.iconDataUrl)], [...FAKE_JPEG]);
});

test('iTunesArtwork@2x is preferred over iTunesArtwork; names are case-insensitive', async () => {
  const png = makePng(4, 4, () => [0, 200, 0, 255]);
  const { bytes } = buildFixtureIpa({
    ...NO_ICON,
    extraFiles: [
      { name: 'itunesartwork', data: FAKE_JPEG },
      { name: 'ITUNESARTWORK@2X', data: png },
    ],
  });
  const meta = await inspectIpa(bytes);
  assert.match(meta.iconDataUrl, /^data:image\/png;base64,/);
  assert.equal(pngHeader(dataUrlBytes(meta.iconDataUrl)).width, 4);
});

test('iTunesArtwork.png in Xcode CgBI format is normalised to a standard PNG', async () => {
  const cgbi = makePng(3, 3, () => [255, 0, 0, 255], { cgbi: true });
  const { bytes } = buildFixtureIpa({ ...NO_ICON, extraFiles: [{ name: 'iTunesArtwork.png', data: cgbi }] });
  const meta = await inspectIpa(bytes);
  const png = dataUrlBytes(meta.iconDataUrl);
  assert.ok(!pngHeader(png).chunks.includes('CgBI'));
  assert.deepEqual([...decodePng(png, nodeZipLib).data.subarray(0, 4)], [255, 0, 0, 255]);
});

test('loose bundle PNG icons still win over iTunesArtwork; unusable artwork yields null', async () => {
  const withLoose = buildFixtureIpa({ extraFiles: [{ name: 'iTunesArtwork', data: FAKE_JPEG }] });
  assert.match((await inspectIpa(withLoose.bytes)).iconDataUrl, /^data:image\/png;base64,/);

  const junk = buildFixtureIpa({ ...NO_ICON, extraFiles: [{ name: 'iTunesArtwork', data: 'not an image' }] });
  assert.equal((await inspectIpa(junk.bytes)).iconDataUrl, null);

  // artwork inside a sub-folder is not the ZIP-root iTunesArtwork
  const nested = buildFixtureIpa({ ...NO_ICON, extraFiles: [{ name: 'Payload/iTunesArtwork', data: FAKE_JPEG }] });
  assert.equal((await inspectIpa(nested.bytes)).iconDataUrl, null);
});

test('template-style App Store IPA: encrypted, artwork icon, metadata intact', async () => {
  // Minimal App Store download layout
  const { serializeBinaryPlist } = await import('../../web/js/bplist.js');
  const zip = makeZip([
    { name: 'iTunesMetadata.plist', data: '<plist/>' },
    { name: 'iTunesArtwork', data: FAKE_JPEG },
    { name: 'Payload/Store.app/Info.plist', data: serializeBinaryPlist({ CFBundleIdentifier: 'com.store.app', CFBundleExecutable: 'Store', CFBundleDisplayName: 'Store App', CFBundleShortVersionString: '3.1' }) },
    { name: 'Payload/Store.app/Store', data: makeFat([makeMachO({ is64: false, cryptid: 1 }), makeMachO({ cryptid: 1 })]) },
    { name: 'Payload/Store.app/SC_Info/Store.sinf', data: new Uint8Array(32) },
  ]);
  const meta = await inspectIpa(zip);
  assert.equal(meta.isEncrypted, true);
  assert.equal(meta.appName, 'Store App');
  assert.equal(meta.bundleId, 'com.store.app');
  assert.equal(meta.version, '3.1');
  assert.match(meta.iconDataUrl, /^data:image\/jpeg;base64,/);
});
