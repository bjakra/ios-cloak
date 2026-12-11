import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  parseBinaryPlist,
  serializeBinaryPlist,
  parseXmlPlist,
  serializeXmlPlist,
  parsePlist,
  readPlist,
  detectPlistFormat,
  PlistReal,
  PlistUid,
  bytesToBase64,
  base64ToBytes,
} from '../../web/js/bplist.js';

// Generated with CPython's plistlib.dumps(..., fmt=FMT_BINARY) — an independent bplist00 writer.
const PY_BPLIST =
  'YnBsaXN0MDDfEA8BAgMEBQYHCAkKCwwNDg8QFhcYGRobHB0eHyAhIiNTQXJyU0JpZ18QEkNGQnVuZGxlSWRlbnRpZmllclxDRkJ1bmRsZU5hbWVURGF0YVREYXRlVUVtcHR5VEZsYWdTSW50VExvbmdTTmVnUk5vUlBpVFJlYWxXVW5pY29kZaMREhNRYRAB0RQVUXhReRMAAAEAAAAAAF8QEWNvbS5leGFtcGxlLmNoZXNzVUNoZXNzRAAB/v8zQcI4svqAAADQCRAqXxAoeHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eBP/////////+QgjQAoAAAAAAAAjP/AAAAAAAABoAFMAYwBoAOQAYwBoACAmXgAIACkALQAxAEYAUwBYAF0AYwBoAGwAcQB1AHgAewCAAIgAjACOAJAAkwCVAJcAoAC0ALoAvwDIAMkAygDMAPcBAAEBAQoBEwAAAAAAAAIBAAAAAAAAACQAAAAAAAAAAAAAAAAAAAEk';

const pyBytes = () => new Uint8Array(Buffer.from(PY_BPLIST, 'base64'));

function hasPython() {
  try {
    execFileSync('python3', ['--version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

test('parses a bplist00 produced by Python plistlib with all value types', () => {
  const v = parseBinaryPlist(pyBytes());
  assert.equal(v.CFBundleIdentifier, 'com.example.chess');
  assert.equal(v.CFBundleName, 'Chess');
  assert.equal(v.Unicode, 'Schäch ♞'); // UTF-16BE string object
  assert.equal(v.Long, 'x'.repeat(40)); // length > 14 uses an int length marker
  assert.equal(v.Flag, true);
  assert.equal(v.No, false);
  assert.equal(v.Int, 42);
  assert.equal(v.Neg, -7); // 8-byte signed integer
  assert.equal(v.Big, 2 ** 40);
  assert.ok(v.Real instanceof PlistReal);
  assert.equal(v.Real.value, 1);
  assert.equal(v.Pi.value, 3.25);
  assert.ok(v.Date instanceof Date);
  assert.equal(v.Date.toISOString(), '2020-05-17T12:30:45.000Z');
  assert.deepEqual([...v.Data], [0, 1, 0xfe, 0xff]);
  assert.deepEqual(v.Arr, ['a', 1, { x: 'y' }]);
  assert.deepEqual(v.Empty, {});
});

test('binary plist round-trip preserves every type (incl. real vs integer)', () => {
  const v = parseBinaryPlist(pyBytes());
  const again = parseBinaryPlist(serializeBinaryPlist(v));
  assert.deepEqual(again, v);
  assert.ok(again.Real instanceof PlistReal, '1.0 must stay a <real>');
  assert.equal(typeof again.Int, 'number');
});

test('binary plist writer output is readable by Python plistlib', { skip: !hasPython() }, () => {
  const v = parseBinaryPlist(pyBytes());
  const out = serializeBinaryPlist(v);
  const script =
    'import sys,plistlib,datetime\n' +
    'd=plistlib.loads(sys.stdin.buffer.read())\n' +
    'assert d["Unicode"]=="Sch\\u00e4ch \\u265e"\n' +
    'assert d["Real"]==1.0 and isinstance(d["Real"],float)\n' +
    'assert d["Int"]==42 and isinstance(d["Int"],int)\n' +
    'assert d["Neg"]==-7 and d["Big"]==2**40\n' +
    'assert d["Data"]==b"\\x00\\x01\\xfe\\xff"\n' +
    'assert d["Date"]==datetime.datetime(2020,5,17,12,30,45)\n' +
    'assert d["Arr"]==["a",1,{"x":"y"}] and d["Empty"]=={}\n' +
    'print("ok")\n';
  assert.equal(execFileSync('python3', ['-I', '-c', script], { input: Buffer.from(out) }).toString().trim(), 'ok');
});

test('XML serializer produces a plist that Python plistlib reads identically', { skip: !hasPython() }, () => {
  const v = parseBinaryPlist(pyBytes());
  const xml = serializeXmlPlist(v);
  const script =
    'import sys,plistlib\n' +
    'a=plistlib.loads(sys.stdin.buffer.read())\n' +
    'print(a["Unicode"]==\"Sch\\u00e4ch \\u265e\" and isinstance(a["Real"],float) and a["Neg"]==-7 and a["No"] is False)\n';
  assert.equal(execFileSync('python3', ['-I', '-c', script], { input: Buffer.from(xml) }).toString().trim(), 'True');
});

test('XML serialization format and round-trip', () => {
  const value = {
    CFBundleName: 'A & B <C>',
    Flag: true,
    Off: false,
    Count: 3,
    Ratio: 0.5,
    Whole: new PlistReal(2),
    Huge: 9007199254740993n,
    When: new Date('2021-01-02T03:04:05Z'),
    Blob: new Uint8Array([1, 2, 3, 250]),
    List: ['x', ['nested'], {}],
    Empty: [],
  };
  const xml = serializeXmlPlist(value);
  assert.match(xml, /^<\?xml version="1\.0" encoding="UTF-8"\?>\n<!DOCTYPE plist PUBLIC/);
  assert.match(xml, /<plist version="1\.0">/);
  assert.match(xml, /<string>A &amp; B &lt;C&gt;<\/string>/);
  assert.match(xml, /<true\/>/);
  assert.match(xml, /<integer>3<\/integer>/);
  assert.match(xml, /<real>0\.5<\/real>/);
  assert.match(xml, /<real>2<\/real>/);
  assert.match(xml, /<integer>9007199254740993<\/integer>/);
  assert.match(xml, /<date>2021-01-02T03:04:05Z<\/date>/);
  assert.match(xml, /<data>\n\tAQID\+g==\n\t<\/data>/);
  assert.match(xml, /<array\/>/);
  const back = parseXmlPlist(xml);
  // plain JS non-integers are written as <real> and read back as PlistReal
  assert.deepEqual(back, { ...value, Ratio: new PlistReal(0.5) });
});

test('XML parser handles comments, CDATA, entities, self-closing tags and BOM', () => {
  const xml = `\uFEFF<?xml version="1.0" encoding="UTF-8"?>
<!-- leading comment -->
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>a</key><string>x &amp; y &#x263A; &#65;</string>
  <!-- inline comment -->
  <key>b</key><string><![CDATA[<raw & text>]]></string>
  <key>c</key><string/>
  <key>d</key><dict/>
  <key>e</key><integer>-12</integer>
  <key>f</key><real>1e3</real>
  <key>g</key><data>
    AAEC
    Aw==
  </data>
  <key>uid</key><dict><key>CF$UID</key><integer>7</integer></dict>
</dict>
</plist>`;
  const v = parseXmlPlist(xml);
  assert.equal(v.a, 'x & y ☺ A');
  assert.equal(v.b, '<raw & text>');
  assert.equal(v.c, '');
  assert.deepEqual(v.d, {});
  assert.equal(v.e, -12);
  assert.equal(v.f.value, 1000);
  assert.deepEqual([...v.g], [0, 1, 2, 3]);
  assert.ok(v.uid instanceof PlistUid);
  assert.equal(v.uid.value, 7);
});

test('XML parser rejects malformed documents with a clear error', () => {
  assert.throws(() => parseXmlPlist('<plist><dict><key>a</key></dict></plist>'), /missing value/);
  assert.throws(() => parseXmlPlist('<plist><dict><key>a</key><string>x</dict></plist>'), /mismatched|parse error/);
});

test('binary writer handles >255 objects (2-byte refs), large ints, UIDs and unicode keys', () => {
  const big = {};
  for (let i = 0; i < 400; i++) big[`key${i}`] = `value ${i} ü`;
  big.neg = -123456789012;
  big.u32 = 0xfffffff0;
  big.huge = 2n ** 63n + 5n; // needs 128-bit encoding
  big.uid = new PlistUid(300);
  big['ключ'] = 'значение';
  const bin = serializeBinaryPlist(big);
  const back = parseBinaryPlist(bin);
  assert.deepEqual(back, big);
});

test('format detection and generic parse helpers', () => {
  const bin = serializeBinaryPlist({ a: 1 });
  const xml = new TextEncoder().encode(serializeXmlPlist({ a: 1 }));
  assert.equal(detectPlistFormat(bin), 'binary');
  assert.equal(detectPlistFormat(xml), 'xml');
  assert.equal(detectPlistFormat(new TextEncoder().encode('"a" = "b";')), 'unknown');
  assert.deepEqual(parsePlist(bin), { a: 1 });
  assert.deepEqual(parsePlist(xml), { a: 1 });
  assert.equal(readPlist(bin).format, 'binary');
  assert.equal(readPlist(xml).format, 'xml');
});

test('corrupt binary plists throw instead of hanging', () => {
  const bin = serializeBinaryPlist({ a: [1, 2, 3] });
  const broken = bin.slice(0, bin.length - 10);
  assert.throws(() => parseBinaryPlist(broken));
  assert.throws(() => parseBinaryPlist(new TextEncoder().encode('bplist00')));
});

test('base64 helpers round-trip all byte values', () => {
  const bytes = new Uint8Array(1000).map((_, i) => (i * 37) & 0xff);
  for (const n of [0, 1, 2, 3, 4, 999, 1000]) {
    const slice = bytes.subarray(0, n);
    const b64 = bytesToBase64(slice);
    assert.equal(b64, Buffer.from(slice).toString('base64'));
    assert.deepEqual([...base64ToBytes(b64)], [...slice]);
  }
});
