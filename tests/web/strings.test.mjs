import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  parseStringsFile,
  parseStringsText,
  patchStringsFile,
  serializeBinaryPlist,
  serializeXmlPlist,
  parseBinaryPlist,
  parseXmlPlist,
} from '../../web/js/bplist.js';

const NAMES = { CFBundleDisplayName: 'Chess 2', CFBundleName: 'Chess 2' };
const utf8 = (s) => new Uint8Array(Buffer.from(s, 'utf8'));
const utf16le = (s, bom = true) => new Uint8Array(Buffer.from((bom ? '﻿' : '') + s, 'utf16le'));
const utf16be = (s, bom = true) => {
  const le = Buffer.from((bom ? '﻿' : '') + s, 'utf16le');
  return new Uint8Array(le.swap16());
};

const SAMPLE = `/* Localized versions of Info.plist keys */

"CFBundleDisplayName" = "Chess";
// line comment
CFBundleName = Chess;
"NSCameraUsageDescription" = "Scan \\"boards\\"\\nwith the camera";
`;

test('.strings text parser handles comments, unquoted tokens and escapes', () => {
  const d = parseStringsText(SAMPLE);
  assert.deepEqual(d, {
    CFBundleDisplayName: 'Chess',
    CFBundleName: 'Chess',
    NSCameraUsageDescription: 'Scan "boards"\nwith the camera',
  });
  assert.deepEqual(parseStringsText('{ "a" = "\\U00e9\\u263a"; "b"; }'), { a: 'é☺', b: 'b' });
  assert.throws(() => parseStringsText('"a" = "b"'), /expected ";"/);
});

test('patches UTF-8 .strings text in place, preserving comments and other keys', () => {
  const res = patchStringsFile(utf8(SAMPLE), NAMES);
  assert.equal(res.format, 'text');
  assert.deepEqual(res.changedKeys.sort(), ['CFBundleDisplayName', 'CFBundleName']);
  const text = Buffer.from(res.bytes).toString('utf8');
  assert.equal(
    text,
    SAMPLE.replace('"CFBundleDisplayName" = "Chess"', '"CFBundleDisplayName" = "Chess 2"').replace('CFBundleName = Chess;', 'CFBundleName = "Chess 2";'),
  );
});

test('patches UTF-16LE (with BOM) .strings and keeps the encoding', () => {
  const res = patchStringsFile(utf16le(SAMPLE), NAMES);
  assert.equal(res.bytes[0], 0xff);
  assert.equal(res.bytes[1], 0xfe);
  const parsed = parseStringsFile(res.bytes);
  assert.equal(parsed.encoding, 'utf-16le');
  assert.equal(parsed.bom, true);
  assert.equal(parsed.dict.CFBundleDisplayName, 'Chess 2');
  assert.equal(parsed.dict.CFBundleName, 'Chess 2');
  assert.equal(parsed.dict.NSCameraUsageDescription, 'Scan "boards"\nwith the camera');
  assert.ok(Buffer.from(res.bytes).toString('utf16le').includes('/* Localized versions'));
});

test('patches UTF-16BE .strings with and without BOM', () => {
  for (const bom of [true, false]) {
    const res = patchStringsFile(utf16be(SAMPLE, bom), NAMES);
    const parsed = parseStringsFile(res.bytes);
    assert.equal(parsed.encoding, 'utf-16be');
    assert.equal(parsed.bom, bom);
    assert.equal(parsed.dict.CFBundleName, 'Chess 2');
    assert.equal(parsed.dict.NSCameraUsageDescription, 'Scan "boards"\nwith the camera');
  }
});

test('UTF-16LE without BOM is detected', () => {
  const parsed = parseStringsFile(utf16le('"CFBundleName" = "Ünïcode";', false));
  assert.equal(parsed.encoding, 'utf-16le');
  assert.equal(parsed.dict.CFBundleName, 'Ünïcode');
});

test('escapes special characters in the new name', () => {
  const res = patchStringsFile(utf8('"CFBundleName" = "x";'), { CFBundleName: 'A "quoted" \\ name' });
  assert.equal(Buffer.from(res.bytes).toString(), '"CFBundleName" = "A \\"quoted\\" \\\\ name";');
  assert.equal(parseStringsFile(res.bytes).dict.CFBundleName, 'A "quoted" \\ name');
});

test('only keys already present are updated; untouched files are returned byte-identical', () => {
  const input = utf8('"NSCameraUsageDescription" = "カメラ";\n');
  const res = patchStringsFile(input, NAMES);
  assert.deepEqual(res.changedKeys, []);
  assert.equal(res.bytes, input);

  const only = patchStringsFile(utf8('"CFBundleDisplayName" = "Old";'), NAMES);
  const d = parseStringsFile(only.bytes).dict;
  assert.deepEqual(d, { CFBundleDisplayName: 'Chess 2' });
});

test('patches binary plist InfoPlist.strings and keeps it binary', () => {
  const input = serializeBinaryPlist({ CFBundleDisplayName: 'Schach', NSCameraUsageDescription: 'Kamera' });
  const res = patchStringsFile(input, NAMES);
  assert.equal(res.format, 'binary');
  assert.deepEqual(res.changedKeys, ['CFBundleDisplayName']);
  assert.deepEqual(parseBinaryPlist(res.bytes), { CFBundleDisplayName: 'Chess 2', NSCameraUsageDescription: 'Kamera' });
});

test('patches XML plist InfoPlist.strings and keeps it XML', () => {
  const input = new TextEncoder().encode(serializeXmlPlist({ CFBundleName: 'Échecs', NSCameraUsageDescription: 'Caméra' }));
  const res = patchStringsFile(input, NAMES);
  assert.equal(res.format, 'xml');
  assert.deepEqual(parseXmlPlist(res.bytes), { CFBundleName: 'Chess 2', NSCameraUsageDescription: 'Caméra' });
});

test('UTF-16 encoded XML plist .strings is understood', () => {
  const xml = serializeXmlPlist({ CFBundleDisplayName: 'Old', Other: 'keep' });
  const res = patchStringsFile(utf16le(xml), NAMES);
  assert.equal(res.format, 'xml');
  assert.deepEqual(parseXmlPlist(res.bytes), { CFBundleDisplayName: 'Chess 2', Other: 'keep' });
});
