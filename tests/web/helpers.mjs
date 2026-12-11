// Shared helpers for the web engine tests (Node.js, offline).
import zlib from 'node:zlib';
import { execFileSync } from 'node:child_process';
import { serializeBinaryPlist, serializeXmlPlist } from '../../web/js/bplist.js';

const u8 = (buf) => new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);

/** fflate-compatible codec backed by node:zlib (so tests never hit the CDN). */
export const nodeZipLib = {
  inflateSync: (d) => u8(zlib.inflateRawSync(d)),
  deflateSync: (d, o) => u8(zlib.deflateRawSync(d, { level: o?.level ?? 6 })),
  zlibSync: (d, o) => u8(zlib.deflateSync(d, { level: o?.level ?? 6 })),
  unzlibSync: (d) => u8(zlib.inflateSync(d)),
};

/**
 * Streaming variant: adds an fflate-style `Inflate` class (push(chunk, final) / ondata) emulated with
 * node:zlib's Z_SYNC_FLUSH partial decompression. `stats.pushed` counts compressed bytes consumed.
 */
export function makeStreamingZipLib() {
  const stats = { pushed: 0, instances: 0 };
  class Inflate {
    constructor() {
      stats.instances++;
      this.input = Buffer.alloc(0);
      this.emitted = 0;
      this.ondata = () => {};
    }
    push(chunk, final = false) {
      stats.pushed += chunk.length;
      this.input = Buffer.concat([this.input, Buffer.from(chunk)]);
      const out = zlib.inflateRawSync(this.input, { finishFlush: zlib.constants.Z_SYNC_FLUSH });
      if (out.length > this.emitted || final) {
        this.ondata(u8(out.subarray(this.emitted)), final);
        this.emitted = out.length;
      }
    }
  }
  return { lib: { ...nodeZipLib, Inflate }, stats };
}

export const enc = (s) => new TextEncoder().encode(s);

/**
 * Build a thin Mach-O with an optional LC_ENCRYPTION_INFO(_64) command.
 * @param {{ is64?: boolean, little?: boolean, cryptid?: number | null, pad?: number }} [o]
 *   cryptid null => no encryption command at all.
 */
export function makeMachO({ is64 = true, little = true, cryptid = 0, pad = 256 } = {}) {
  const cmds = [];
  const uuid = Buffer.alloc(24); // LC_UUID
  uuid.writeUInt32LE(0x1b, 0);
  uuid.writeUInt32LE(24, 4);
  cmds.push(uuid);
  if (cryptid !== null) {
    const size = is64 ? 24 : 20;
    const c = Buffer.alloc(size);
    c.writeUInt32LE(is64 ? 0x2c : 0x21, 0);
    c.writeUInt32LE(size, 4);
    c.writeUInt32LE(0x4000, 8); // cryptoff
    c.writeUInt32LE(0x10000, 12); // cryptsize
    c.writeUInt32LE(cryptid, 16);
    cmds.push(c);
  }
  const body = Buffer.concat(cmds);
  const hsize = is64 ? 32 : 28;
  const h = Buffer.alloc(hsize);
  h.writeUInt32LE(is64 ? 0xfeedfacf : 0xfeedface, 0);
  h.writeUInt32LE(is64 ? 0x0100000c : 12, 4); // CPU_TYPE_ARM64 / ARM
  h.writeUInt32LE(2, 12); // MH_EXECUTE
  h.writeUInt32LE(cmds.length, 16);
  h.writeUInt32LE(body.length, 20);
  let out = Buffer.concat([h, body, Buffer.alloc(pad, 0xab)]);
  if (!little) {
    // big-endian Mach-O: swap every 32-bit word of header + load commands
    out = Buffer.from(out);
    for (let i = 0; i + 4 <= hsize + body.length; i += 4) out.writeUInt32BE(out.readUInt32LE(i), i);
  }
  return u8(out);
}

/**
 * Wrap Mach-O slices in a Fat/Universal container.
 * @param {Uint8Array[]} slices
 * @param {{ swapped?: boolean, fat64?: boolean, align?: number }} [o] swapped => 0xBEBAFECA byte order
 */
export function makeFat(slices, { swapped = false, fat64 = false, align = 0x4000 } = {}) {
  const entSize = fat64 ? 32 : 20;
  const header = Buffer.alloc(8 + slices.length * entSize);
  const w32 = (v, off) => (swapped ? header.writeUInt32LE(v >>> 0, off) : header.writeUInt32BE(v >>> 0, off));
  w32(fat64 ? 0xcafebabf : 0xcafebabe, 0);
  w32(slices.length, 4);
  const parts = [];
  let offset = align;
  slices.forEach((sl, i) => {
    const o = 8 + i * entSize;
    w32(i === 0 ? 12 : 0x0100000c, o);
    w32(0, o + 4);
    if (fat64) {
      // 64-bit offset/size as two 32-bit words in the header's byte order
      const hiLo = (v) => [Math.floor(v / 2 ** 32), v >>> 0];
      const [oh, ol] = hiLo(offset);
      const [sh, sl2] = hiLo(sl.length);
      if (swapped) {
        w32(ol, o + 8); w32(oh, o + 12); w32(sl2, o + 16); w32(sh, o + 20);
      } else {
        w32(oh, o + 8); w32(ol, o + 12); w32(sh, o + 16); w32(sl2, o + 20);
      }
      w32(14, o + 24);
    } else {
      w32(offset, o + 8);
      w32(sl.length, o + 12);
      w32(14, o + 16);
    }
    parts.push({ offset, sl });
    offset = Math.ceil((offset + sl.length) / align) * align;
  });
  const out = new Uint8Array(offset);
  out.set(header, 0);
  for (const { offset: off, sl } of parts) out.set(sl, off);
  return out;
}
export const dec = (b) => new TextDecoder().decode(b);

/**
 * Independent minimal ZIP writer (uses node:zlib for CRC/deflate) to build fixtures.
 * files: [{ name, data?, mode?, method?: 0|8, dir?: boolean, unix?: boolean, descriptor?: boolean }]
 */
export function makeZip(files) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const f of files) {
    const name = Buffer.from(f.name, 'utf8');
    const data = Buffer.from(f.dir ? new Uint8Array(0) : typeof f.data === 'string' ? enc(f.data) : f.data);
    const method = f.dir ? 0 : (f.method ?? 8);
    const comp = method === 8 ? zlib.deflateRawSync(data) : data;
    const crc = zlib.crc32(data) >>> 0;
    const descriptor = !!f.descriptor;
    const flags = (descriptor ? 0x8 : 0) | 0x800;
    const unix = f.unix !== false;
    const mode = f.mode ?? (f.dir ? 0o40755 : 0o100644);
    const madeBy = unix ? (3 << 8) | 20 : 20;
    const ext = unix ? ((mode << 16) | (f.dir ? 0x10 : 0)) >>> 0 : f.dir ? 0x10 : 0;

    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0);
    lh.writeUInt16LE(20, 4);
    lh.writeUInt16LE(flags, 6);
    lh.writeUInt16LE(method, 8);
    lh.writeUInt16LE(0x6000, 10);
    lh.writeUInt16LE(0x5a21, 12);
    lh.writeUInt32LE(descriptor ? 0 : crc, 14);
    lh.writeUInt32LE(descriptor ? 0 : comp.length, 18);
    lh.writeUInt32LE(descriptor ? 0 : data.length, 22);
    lh.writeUInt16LE(name.length, 26);
    lh.writeUInt16LE(0, 28);
    const parts = [lh, name, comp];
    if (descriptor) {
      const dd = Buffer.alloc(16);
      dd.writeUInt32LE(0x08074b50, 0);
      dd.writeUInt32LE(crc, 4);
      dd.writeUInt32LE(comp.length, 8);
      dd.writeUInt32LE(data.length, 12);
      parts.push(dd);
    }
    const local = Buffer.concat(parts);
    locals.push(local);

    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0);
    ch.writeUInt16LE(madeBy, 4);
    ch.writeUInt16LE(20, 6);
    ch.writeUInt16LE(flags, 8);
    ch.writeUInt16LE(method, 10);
    ch.writeUInt16LE(0x6000, 12);
    ch.writeUInt16LE(0x5a21, 14);
    ch.writeUInt32LE(crc, 16);
    ch.writeUInt32LE(comp.length, 20);
    ch.writeUInt32LE(data.length, 24);
    ch.writeUInt16LE(name.length, 28);
    ch.writeUInt32LE(ext, 38);
    ch.writeUInt32LE(offset, 42);
    centrals.push(Buffer.concat([ch, name]));
    offset += local.length;
  }
  const cd = Buffer.concat(centrals);
  const tail = [];
  const zip64 = files.length >= 0xffff;
  if (zip64) {
    const z = Buffer.alloc(56 + 20);
    z.writeUInt32LE(0x06064b50, 0);
    z.writeBigUInt64LE(44n, 4);
    z.writeUInt16LE(45, 12);
    z.writeUInt16LE(45, 14);
    z.writeBigUInt64LE(BigInt(files.length), 24);
    z.writeBigUInt64LE(BigInt(files.length), 32);
    z.writeBigUInt64LE(BigInt(cd.length), 40);
    z.writeBigUInt64LE(BigInt(offset), 48);
    z.writeUInt32LE(0x07064b50, 56);
    z.writeBigUInt64LE(BigInt(offset + cd.length), 64);
    z.writeUInt32LE(1, 72);
    tail.push(z);
  }
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(Math.min(files.length, 0xffff), 8);
  eocd.writeUInt16LE(Math.min(files.length, 0xffff), 10);
  eocd.writeUInt32LE(cd.length, 12);
  eocd.writeUInt32LE(offset, 16);
  tail.push(eocd);
  return u8(Buffer.concat([...locals, cd, ...tail]));
}

/**
 * Independent ZIP reader for verifying outputs: returns Map(name -> { data, mode, madeBy, method, crc }).
 * Supports ZIP64 EOCD. With strict=true (default) it also asserts that local headers carry the real
 * sizes (no data descriptors), which is what the patcher must write.
 */
export function unzip(bytes, { strict = true } = {}) {
  const buf = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let eocd = buf.length - 22;
  while (eocd >= 0 && buf.readUInt32LE(eocd) !== 0x06054b50) eocd--;
  if (eocd < 0) throw new Error('no EOCD');
  let count = buf.readUInt16LE(eocd + 10);
  let cdOff = buf.readUInt32LE(eocd + 16);
  if (buf.readUInt32LE(eocd - 20) === 0x07064b50) {
    const z = Number(buf.readBigUInt64LE(eocd - 12));
    count = Number(buf.readBigUInt64LE(z + 32));
    cdOff = Number(buf.readBigUInt64LE(z + 48));
  }
  const out = new Map();
  let p = cdOff;
  for (let i = 0; i < count; i++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) throw new Error('bad central header');
    const madeBy = buf.readUInt16LE(p + 4);
    const flags = buf.readUInt16LE(p + 8);
    const method = buf.readUInt16LE(p + 10);
    const crc = buf.readUInt32LE(p + 16);
    const csize = buf.readUInt32LE(p + 20);
    const usize = buf.readUInt32LE(p + 24);
    const nl = buf.readUInt16LE(p + 28);
    const xl = buf.readUInt16LE(p + 30);
    const cl = buf.readUInt16LE(p + 32);
    const ext = buf.readUInt32LE(p + 38);
    const lo = buf.readUInt32LE(p + 42);
    const name = buf.subarray(p + 46, p + 46 + nl).toString('utf8');
    if (buf.readUInt32LE(lo) !== 0x04034b50) throw new Error('bad local header for ' + name);
    const lnl = buf.readUInt16LE(lo + 26);
    const lxl = buf.readUInt16LE(lo + 28);
    // local header must carry real sizes (no data descriptor)
    if (strict && flags & 0x8) throw new Error('unexpected data descriptor flag on ' + name);
    if (strict && (buf.readUInt32LE(lo + 18) !== csize || buf.readUInt32LE(lo + 22) !== usize)) throw new Error('local/central size mismatch for ' + name);
    const start = lo + 30 + lnl + lxl;
    const comp = buf.subarray(start, start + csize);
    const data = method === 8 ? zlib.inflateRawSync(comp) : Buffer.from(comp);
    if (data.length !== usize) throw new Error('size mismatch for ' + name);
    if ((zlib.crc32(data) >>> 0) !== crc) throw new Error('CRC mismatch for ' + name);
    out.set(name, { data: u8(data), mode: ext >>> 16, madeBy, method, crc, flags });
    p += 46 + nl + xl + cl;
  }
  return out;
}

/** Validate with Python's zipfile module if python3 is available. Returns false if skipped. */
export function pythonValidateZip(bytes) {
  try {
    execFileSync('python3', ['--version'], { stdio: 'ignore' });
  } catch {
    return false;
  }
  const script =
    'import sys,io,zipfile\n' +
    'z=zipfile.ZipFile(io.BytesIO(sys.stdin.buffer.read()))\n' +
    'bad=z.testzip()\n' +
    'assert bad is None, bad\n' +
    'print(len(z.infolist()))\n';
  return execFileSync('python3', ['-I', '-c', script], { input: Buffer.from(bytes), maxBuffer: 1 << 26 }).toString().trim();
}

/** Build a minimal RGBA PNG (independent encoder via node:zlib). */
export function makePng(width, height, pixelFn, { colorType = 6, cgbi = false } = {}) {
  const ch = colorType === 6 ? 4 : 3;
  const raw = Buffer.alloc((width * ch + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (width * ch + 1)] = 0;
    for (let x = 0; x < width; x++) {
      let [r, g, b, a] = pixelFn(x, y);
      if (cgbi) {
        // premultiply + BGRA
        r = Math.round((r * a) / 255);
        g = Math.round((g * a) / 255);
        b = Math.round((b * a) / 255);
        [r, b] = [b, r];
      }
      const o = y * (width * ch + 1) + 1 + x * ch;
      raw[o] = r;
      raw[o + 1] = g;
      raw[o + 2] = b;
      if (ch === 4) raw[o + 3] = a;
    }
  }
  const chunk = (type, data) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type, 'latin1'), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(zlib.crc32(td) >>> 0);
    return Buffer.concat([len, td, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = colorType;
  const parts = [Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])];
  if (cgbi) parts.push(chunk('CgBI', Buffer.from([0x50, 0x00, 0x20, 0x02])));
  parts.push(chunk('IHDR', ihdr));
  parts.push(chunk('IDAT', cgbi ? zlib.deflateRawSync(raw) : zlib.deflateSync(raw)));
  parts.push(chunk('IEND', Buffer.alloc(0)));
  return u8(Buffer.concat(parts));
}

/** Parse PNG header + verify chunk CRCs (independent of web/js/icon.js). */
export function pngHeader(bytes) {
  const buf = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (buf.readUInt32BE(0) !== 0x89504e47) throw new Error('not a PNG');
  let p = 8;
  const chunks = [];
  let ihdr = null;
  const idat = [];
  while (p < buf.length) {
    const len = buf.readUInt32BE(p);
    const type = buf.subarray(p + 4, p + 8).toString('latin1');
    const crc = buf.readUInt32BE(p + 8 + len);
    if ((zlib.crc32(buf.subarray(p + 4, p + 8 + len)) >>> 0) !== crc) throw new Error('bad CRC in ' + type);
    chunks.push(type);
    if (type === 'IHDR') ihdr = buf.subarray(p + 8, p + 8 + len);
    if (type === 'IDAT') idat.push(buf.subarray(p + 8, p + 8 + len));
    p += 12 + len;
  }
  // also ensure the zlib stream inflates
  zlib.inflateSync(Buffer.concat(idat));
  return {
    width: ihdr.readUInt32BE(0),
    height: ihdr.readUInt32BE(4),
    bitDepth: ihdr[8],
    colorType: ihdr[9],
    chunks,
  };
}

export const OLD_ID = 'com.example.chess';
export const APP = 'Payload/Chess.app/';

/** Build a realistic fixture .ipa. */
export function buildFixtureIpa({ infoFormat = 'binary', infoOverrides = {}, extraFiles = [], execUnix = true, exec: execOverride, execMethod = 0, omit = [] } = {}) {
  const info = {
    CFBundleDevelopmentRegion: 'en',
    CFBundleDisplayName: 'Chess',
    CFBundleExecutable: 'Chess',
    CFBundleIdentifier: OLD_ID,
    CFBundleName: 'Chess',
    CFBundleShortVersionString: '1.2.3',
    CFBundleVersion: '45',
    MinimumOSVersion: '14.0',
    CFBundleIconName: 'AppIcon',
    CFBundleIcons: {
      CFBundlePrimaryIcon: { CFBundleIconFiles: ['AppIcon60x60'], CFBundleIconName: 'AppIcon' },
    },
    UISupportedDevices: ['iPhone14,2', 'iPhone14,3'],
    UIRequiredDeviceCapabilities: ['arm64'],
    LSRequiresIPhoneOS: true,
    UIDeviceFamily: [1, 2],
    DTPlatformBuild: '21A326',
    BuildMachineOSBuild: '23A344',
    ...infoOverrides,
  };
  const plist = (v, fmt = infoFormat) => (fmt === 'binary' ? serializeBinaryPlist(v) : enc(serializeXmlPlist(v)));

  const enStrings = u8(Buffer.from(
    '\ufeff/* Localized versions of Info.plist keys */\n\n"CFBundleDisplayName" = "Chess";\n"CFBundleName" = "Chess";\n"NSCameraUsageDescription" = "Scan \\"boards\\" with the camera";\n',
    'utf16le',
  ));
  const deStrings = serializeBinaryPlist({ CFBundleDisplayName: 'Schach', NSCameraUsageDescription: 'Kamera für Bretter' });
  const frStrings = enc(serializeXmlPlist({ CFBundleName: 'Échecs', NSCameraUsageDescription: 'Caméra' }));
  const jaStrings = enc('"NSCameraUsageDescription" = "カメラ";\n');

  const exec = new Uint8Array(4096);
  exec.set([0xcf, 0xfa, 0xed, 0xfe]); // Mach-O 64 magic
  for (let i = 4; i < exec.length; i++) exec[i] = (i * 31) & 0xff;

  const assetsCar = new Uint8Array(2048);
  for (let i = 0; i < assetsCar.length; i++) assetsCar[i] = (i * 7 + 3) & 0xff;

  const oldIcon = makePng(8, 8, () => [10, 200, 30, 255]);

  const files = [
    { name: 'Payload/', dir: true },
    { name: APP, dir: true },
    { name: APP + 'Info.plist', data: plist(info) },
    { name: APP + 'Chess', data: execOverride || exec, mode: 0o100755, method: execMethod, unix: execUnix },
    { name: APP + 'Assets.car', data: assetsCar, descriptor: true },
    { name: APP + 'AppIcon60x60@2x.png', data: oldIcon, method: 0 },
    { name: APP + 'en.lproj/InfoPlist.strings', data: enStrings },
    { name: APP + 'de.lproj/InfoPlist.strings', data: deStrings },
    { name: APP + 'fr.lproj/InfoPlist.strings', data: frStrings },
    { name: APP + 'ja.lproj/InfoPlist.strings', data: jaStrings },
    { name: APP + '_CodeSignature/', dir: true },
    { name: APP + '_CodeSignature/CodeResources', data: '<plist/>' },
    { name: APP + 'embedded.mobileprovision', data: 'provision' },
    { name: APP + 'Frameworks/Lib.framework/Lib', data: exec, mode: 0o100755 },
    { name: APP + 'Frameworks/Lib.framework/_CodeSignature/CodeResources', data: 'sig' },
    { name: APP + 'PlugIns/Widget.appex/Info.plist', data: plist({ CFBundleIdentifier: OLD_ID + '.widget', CFBundleExecutable: 'Widget', NSExtension: { NSExtensionPointIdentifier: 'com.apple.widgetkit-extension' } }) },
    { name: APP + 'PlugIns/Widget.appex/Widget', data: exec, mode: 0o100755 },
    { name: APP + 'PlugIns/Widget.appex/_CodeSignature/CodeResources', data: 'sig' },
    { name: APP + 'PlugIns/Share Ext.appex/Info.plist', data: plist({ CFBundleIdentifier: 'com.thirdparty.share', CFBundleExecutable: 'Share' }, 'xml') },
    { name: APP + 'Watch/ChessWatch.app/Info.plist', data: plist({ CFBundleIdentifier: OLD_ID + '.watchkitapp', WKCompanionAppBundleIdentifier: OLD_ID, WKWatchKitApp: true }) },
    { name: APP + 'Watch/ChessWatch.app/PlugIns/ChessWatch Extension.appex/Info.plist', data: plist({ CFBundleIdentifier: OLD_ID + '.watchkitapp.watchkitextension', NSExtension: { NSExtensionAttributes: { WKAppBundleIdentifier: OLD_ID + '.watchkitapp' }, NSExtensionPointIdentifier: 'com.apple.watchkit' } }) },
    ...extraFiles,
  ].filter((f) => !omit.includes(f.name));
  return { bytes: makeZip(files), info, files };
}
