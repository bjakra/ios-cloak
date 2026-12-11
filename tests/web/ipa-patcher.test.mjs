import { test } from 'node:test';
import assert from 'node:assert/strict';
import { inspectIpa, patchIpa, setZipLib, rebaseBundleId, sanitizeBundleComponent } from '../../web/js/ipa-patcher.js';
import { readPlist, parseStringsFile, parseBinaryPlist } from '../../web/js/bplist.js';
import { decodePng } from '../../web/js/icon.js';
import { nodeZipLib, buildFixtureIpa, unzip, pythonValidateZip, makePng, makeZip, pngHeader, enc, OLD_ID, APP } from './helpers.mjs';

// Offline: never touch the CDN in tests
setZipLib(nodeZipLib);

const plistOf = (files, name) => readPlist(files.get(name).data);

async function patch(options, fixtureOpts) {
  const { bytes } = buildFixtureIpa(fixtureOpts);
  const progress = [];
  const res = await patchIpa(bytes, options, (p, m) => progress.push([p, m]));
  const files = unzip(res.bytes);
  return { res, files, progress, input: bytes };
}

test('inspectIpa reports bundle metadata', async () => {
  const { bytes } = buildFixtureIpa();
  const meta = await inspectIpa(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength));
  assert.equal(meta.appDir, APP);
  assert.equal(meta.appName, 'Chess');
  assert.equal(meta.bundleId, OLD_ID);
  assert.equal(meta.version, '1.2.3');
  assert.equal(meta.buildNumber, '45');
  assert.equal(meta.minimumOsVersion, '14.0');
  assert.equal(meta.executableName, 'Chess');
  assert.equal(meta.pluginsCount, 2);
  assert.equal(meta.watchCount, 1);
  assert.equal(meta.hasAssetsCar, true);
  assert.equal(meta.fileSharingEnabled, false);
  assert.equal(meta.hasSupportedDevices, true);
  assert.match(meta.iconDataUrl, /^data:image\/png;base64,/);
  const png = new Uint8Array(Buffer.from(meta.iconDataUrl.split(',')[1], 'base64'));
  assert.equal(pngHeader(png).width, 8);
});

test('inspectIpa works with XML Info.plist, CgBI icons and accepts an injected zipLib', async () => {
  const cgbi = makePng(4, 4, () => [0, 0, 255, 255], { cgbi: true });
  const { bytes } = buildFixtureIpa({
    infoFormat: 'xml',
    infoOverrides: { CFBundleDisplayName: undefined, CFBundleName: 'Fallback', UIFileSharingEnabled: true, UISupportedDevices: undefined },
    extraFiles: [{ name: APP + 'AppIcon60x60@3x.png', data: cgbi.length > 0 ? new Uint8Array([...cgbi, ...new Uint8Array(200)]) : cgbi }],
  });
  const meta = await inspectIpa(bytes, { zipLib: nodeZipLib });
  assert.equal(meta.appName, 'Fallback');
  assert.equal(meta.fileSharingEnabled, true);
  assert.equal(meta.hasSupportedDevices, false);
  // the larger CgBI icon is picked and converted to a displayable PNG
  const png = new Uint8Array(Buffer.from(meta.iconDataUrl.split(',')[1], 'base64'));
  assert.ok(!pngHeader(png).chunks.includes('CgBI'));
  assert.deepEqual([...decodePng(png, nodeZipLib).data.subarray(0, 4)], [0, 0, 255, 255]);
});

test('missing Payload/*.app/Info.plist throws a clear error', async () => {
  const zip = makeZip([{ name: 'Payload/Thing/Info.plist', data: 'x' }, { name: 'readme.txt', data: 'hi' }]);
  await assert.rejects(inspectIpa(zip), /Payload\/<App>\.app\/Info\.plist/);
  await assert.rejects(patchIpa(zip, {}), /Payload\/<App>\.app\/Info\.plist/);
  await assert.rejects(inspectIpa(new Uint8Array(100)), /ZIP|ipa/i);
});

test('renames the app in Info.plist and every InfoPlist.strings format', async () => {
  const { res, files } = await patch({ appName: 'Chess 2' });
  const { value: info, format } = plistOf(files, APP + 'Info.plist');
  assert.equal(format, 'binary', 'binary Info.plist stays binary');
  assert.equal(info.CFBundleDisplayName, 'Chess 2');
  assert.equal(info.CFBundleName, 'Chess 2');
  // untouched keys and types preserved
  assert.equal(info.LSRequiresIPhoneOS, true);
  assert.deepEqual(info.UIDeviceFamily, [1, 2]);
  assert.equal(info.CFBundleIdentifier, OLD_ID);

  const en = parseStringsFile(files.get(APP + 'en.lproj/InfoPlist.strings').data);
  assert.equal(en.format, 'text');
  assert.equal(en.encoding, 'utf-16le');
  assert.equal(en.bom, true);
  assert.deepEqual(en.dict, { CFBundleDisplayName: 'Chess 2', CFBundleName: 'Chess 2', NSCameraUsageDescription: 'Scan "boards" with the camera' });
  assert.ok(Buffer.from(files.get(APP + 'en.lproj/InfoPlist.strings').data).toString('utf16le').includes('/* Localized versions'));

  const de = parseStringsFile(files.get(APP + 'de.lproj/InfoPlist.strings').data);
  assert.equal(de.format, 'binary');
  assert.deepEqual(de.dict, { CFBundleDisplayName: 'Chess 2', NSCameraUsageDescription: 'Kamera für Bretter' });

  const fr = parseStringsFile(files.get(APP + 'fr.lproj/InfoPlist.strings').data);
  assert.equal(fr.format, 'xml');
  assert.deepEqual(fr.dict, { CFBundleName: 'Chess 2', NSCameraUsageDescription: 'Caméra' });

  // no name keys => untouched, no keys added
  assert.equal(Buffer.from(files.get(APP + 'ja.lproj/InfoPlist.strings').data).toString(), '"NSCameraUsageDescription" = "カメラ";\n');

  assert.ok(res.summary.some((s) => s.includes('"Chess" → "Chess 2"')));
  assert.ok(res.summary.some((s) => /3 InfoPlist\.strings/.test(s)));
  assert.equal(res.suggestedFilename, 'Chess 2_1.2.3_cloaked.ipa');
});

test('re-prefixes PlugIns/*.appex and Watch/*.app bundle IDs', async () => {
  const { res, files } = await patch({ bundleId: 'org.me.chess2' });
  assert.equal(plistOf(files, APP + 'Info.plist').value.CFBundleIdentifier, 'org.me.chess2');

  const widget = plistOf(files, APP + 'PlugIns/Widget.appex/Info.plist');
  assert.equal(widget.format, 'binary');
  assert.equal(widget.value.CFBundleIdentifier, 'org.me.chess2.widget');
  assert.equal(widget.value.NSExtension.NSExtensionPointIdentifier, 'com.apple.widgetkit-extension');

  // ID not under the old prefix => ${bundleId}.${sanitizedDirName}
  const share = plistOf(files, APP + 'PlugIns/Share Ext.appex/Info.plist');
  assert.equal(share.format, 'xml');
  assert.equal(share.value.CFBundleIdentifier, 'org.me.chess2.Share-Ext');

  const watch = plistOf(files, APP + 'Watch/ChessWatch.app/Info.plist').value;
  assert.equal(watch.CFBundleIdentifier, 'org.me.chess2.watchkitapp');
  assert.equal(watch.WKCompanionAppBundleIdentifier, 'org.me.chess2');
  assert.equal(watch.WKWatchKitApp, true);

  const watchExt = plistOf(files, APP + 'Watch/ChessWatch.app/PlugIns/ChessWatch Extension.appex/Info.plist').value;
  assert.equal(watchExt.CFBundleIdentifier, 'org.me.chess2.watchkitapp.watchkitextension');
  assert.equal(watchExt.NSExtension.NSExtensionAttributes.WKAppBundleIdentifier, 'org.me.chess2.watchkitapp');

  assert.ok(res.summary.some((s) => s === `Bundle ID: ${OLD_ID} → org.me.chess2`));
});

test('bundle ID helpers', () => {
  assert.equal(rebaseBundleId('a.b.ext', 'a.b', 'x.y', 'Ext.appex'), 'x.y.ext');
  assert.equal(rebaseBundleId('a.bc', 'a.b', 'x.y', 'My Ext!.appex'), 'x.y.My-Ext');
  assert.equal(rebaseBundleId(undefined, 'a.b', 'x.y', 'W.app'), 'x.y.W');
  assert.equal(sanitizeBundleComponent('Today_Widget.appex'), 'Today-Widget');
  assert.equal(sanitizeBundleComponent('***.appex'), 'extension');
});

test('unchanged bundle ID leaves extensions alone; invalid bundle IDs are rejected', async () => {
  const { files, input } = await patch({ bundleId: OLD_ID });
  const before = unzip(input, { strict: false });
  const name = APP + 'PlugIns/Widget.appex/Info.plist';
  assert.deepEqual(files.get(name).data, before.get(name).data);
  await assert.rejects(patch({ bundleId: 'bad id!' }), /Invalid bundle identifier/);
});

test('stripExtensions removes PlugIns/ and Watch/ entirely', async () => {
  const { res, files } = await patch({ bundleId: 'org.me.chess2', stripExtensions: true });
  const left = [...files.keys()].filter((n) => n.startsWith(APP + 'PlugIns') || n.startsWith(APP + 'Watch'));
  assert.deepEqual(left, []);
  assert.equal(plistOf(files, APP + 'Info.plist').value.CFBundleIdentifier, 'org.me.chess2');
  assert.ok(res.summary.some((s) => /Stripped 2 app extensions .* 1 Watch app/.test(s)));
  const meta = await inspectIpa(res.bytes);
  assert.equal(meta.pluginsCount, 0);
  assert.equal(meta.watchCount, 0);
});

test('icon replacement writes PNGs, updates Info.plist and preserves Assets.car', async () => {
  const icon = new Blob([makePng(64, 48, (x) => (x < 32 ? [0, 0, 0, 0] : [0, 120, 255, 255]))]);
  const { res, files, input } = await patch({ iconFile: icon });
  const sizes = {
    'AppIcon60x60@2x.png': 120,
    'AppIcon60x60@3x.png': 180,
    'AppIcon76x76@2x~ipad.png': 152,
    'AppIcon83.5x83.5@2x~ipad.png': 167,
    'AppIcon1024x1024.png': 1024,
  };
  for (const [name, size] of Object.entries(sizes)) {
    const f = files.get(APP + name);
    assert.ok(f, `${name} present`);
    const hdr = pngHeader(f.data);
    assert.deepEqual([hdr.width, hdr.height, hdr.colorType], [size, size, 2], `${name} is ${size}px opaque RGB`);
    assert.equal(f.mode, 0o100644);
  }
  // Existing AppIcon60x60@2x.png replaced (only one entry with that name)
  assert.equal(pngHeader(files.get(APP + 'AppIcon60x60@2x.png').data).width, 120);

  const info = plistOf(files, APP + 'Info.plist').value;
  assert.equal(info.CFBundleIconName, undefined);
  assert.equal(info.CFBundleIconFile, undefined);
  assert.equal(info.CFBundleIconFiles, undefined);
  assert.deepEqual(info.CFBundleIcons, { CFBundlePrimaryIcon: { CFBundleIconFiles: ['AppIcon60x60'], UIPrerenderedIcon: true } });
  assert.deepEqual(info['CFBundleIcons~ipad'], {
    CFBundlePrimaryIcon: { CFBundleIconFiles: ['AppIcon60x60', 'AppIcon76x76', 'AppIcon83.5x83.5'], UIPrerenderedIcon: true },
  });

  // Assets.car is preserved byte-for-byte
  const before = unzip(input, { strict: false });
  assert.deepEqual(files.get(APP + 'Assets.car').data, before.get(APP + 'Assets.car').data);
  assert.ok(res.summary.some((s) => /Replaced app icon.*Assets\.car preserved/.test(s)));
});

test('custom iOS options are applied', async () => {
  const { res, files } = await patch({
    version: ' 2.0.0 ',
    buildNumber: '100',
    minimumOsVersion: '15.0',
    enableFileSharing: true,
    removeSupportedDevices: true,
  });
  const info = plistOf(files, APP + 'Info.plist').value;
  assert.equal(info.CFBundleShortVersionString, '2.0.0');
  assert.equal(info.CFBundleVersion, '100');
  assert.equal(info.MinimumOSVersion, '15.0');
  assert.equal(info.UIFileSharingEnabled, true);
  assert.equal(info.LSSupportsOpeningDocumentsInPlace, true);
  assert.ok(!('UISupportedDevices' in info));
  assert.deepEqual(info.UIRequiredDeviceCapabilities, ['arm64']);
  for (const re of [/Version: 1\.2\.3 → 2\.0\.0/, /Build: 45 → 100/, /Minimum iOS: 14\.0 → 15\.0/, /Files app sharing/, /UISupportedDevices/]) {
    assert.ok(res.summary.some((s) => re.test(s)), `summary matches ${re}`);
  }
  assert.equal(res.suggestedFilename, 'Chess_2.0.0_cloaked.ipa');
});

test('_CodeSignature directories are stripped by default and kept when disabled', async () => {
  const { res, files } = await patch({});
  const sig = [...files.keys()].filter((n) => n.includes('_CodeSignature'));
  assert.deepEqual(sig, []);
  assert.ok(files.has(APP + 'embedded.mobileprovision'));
  assert.ok(files.has(APP + 'Frameworks/Lib.framework/Lib'));
  assert.ok(res.summary.some((s) => /Removed 3 _CodeSignature directories/.test(s)));

  const kept = await patch({ stripCodeSignature: false });
  assert.ok(kept.files.has(APP + '_CodeSignature/CodeResources'));
  assert.ok(kept.files.has(APP + 'PlugIns/Widget.appex/_CodeSignature/CodeResources'));
});

test('ZIP output is valid, preserves permissions and copies untouched entries verbatim', async () => {
  const { res, files, input, progress } = await patch({ appName: 'X', bundleId: 'a.b.c' });
  const before = unzip(input, { strict: false });
  // executable bits preserved
  assert.equal(files.get(APP + 'Chess').mode, 0o100755);
  assert.equal(files.get(APP + 'Frameworks/Lib.framework/Lib').mode, 0o100755);
  assert.equal(files.get(APP + 'Chess').madeBy >> 8, 3);
  assert.equal(files.get(APP).mode, 0o40755);
  // untouched entries: same bytes, same compression method
  for (const name of [APP + 'Chess', APP + 'Assets.car', APP + 'embedded.mobileprovision']) {
    assert.deepEqual(files.get(name).data, before.get(name).data);
    assert.equal(files.get(name).method, before.get(name).method);
  }
  assert.ok(res.blob instanceof Blob);
  assert.equal(res.blob.size, res.bytes.length);
  // progress is monotonic and ends at 100
  const pcts = progress.map((p) => p[0]);
  assert.deepEqual(pcts, [...pcts].sort((a, b) => a - b));
  assert.equal(pcts.at(-1), 100);
  const count = pythonValidateZip(res.bytes);
  if (count !== false) assert.equal(Number(count), files.size);
});

test('main executable without Unix attributes is made executable', async () => {
  const { files } = await patch({}, { execUnix: false });
  assert.equal(files.get(APP + 'Chess').mode, 0o100755);
  assert.equal(files.get(APP + 'Chess').madeBy >> 8, 3);
});

test('handles archives with more than 65535 entries (ZIP64 end record)', async () => {
  const { serializeXmlPlist } = await import('../../web/js/bplist.js');
  const many = [{ name: 'Payload/Big.app/Info.plist', data: enc(serializeXmlPlist({ CFBundleIdentifier: 'big.app', CFBundleExecutable: 'Big' })) }];
  for (let i = 0; i < 66000; i++) many.push({ name: `Payload/Big.app/r/${i}`, data: '', method: 0 });
  const res = await patchIpa(makeZip(many), { appName: 'Big2' });
  const files = unzip(res.bytes);
  assert.equal(files.size, 66001);
  assert.equal(readPlist(files.get('Payload/Big.app/Info.plist').data).value.CFBundleName, 'Big2');
  const meta = await inspectIpa(res.bytes);
  assert.equal(meta.appName, 'Big2');
  const count = pythonValidateZip(res.bytes);
  if (count !== false) assert.equal(Number(count), 66001);
});

test('accepts Blob input and reports a summary even with no options', async () => {
  const { bytes } = buildFixtureIpa();
  const res = await patchIpa(new Blob([bytes]), {});
  assert.ok(Array.isArray(res.summary) && res.summary.length > 0);
  assert.match(res.suggestedFilename, /\.ipa$/);
  // binary plist is still binary and readable
  assert.equal(parseBinaryPlist(unzip(res.bytes).get(APP + 'Info.plist').data).CFBundleIdentifier, OLD_ID);
});
