/**
 * Copy native icon renditions between CoreUI BOM stores without decoding them.
 * The BOM index is big-endian. CoreUI keys and rendition data are little-endian.
 */

const ascii = new TextDecoder();
const encoder = new TextEncoder();
const view = (bytes) => new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
const text = (bytes) => ascii.decode(bytes).replace(/\0.*$/s, '');
const u32 = (bytes, pos = 0) => view(bytes).getUint32(pos);
const le32 = (bytes, pos = 0) => view(bytes).getUint32(pos, true);
const le16 = (bytes, pos = 0) => view(bytes).getUint16(pos, true);
const requireCar = (condition) => {
  if (!condition) throw new Error('Unsupported asset catalog structure');
};
const ICON_LAYOUTS = new Set([12, 1010, 1019]);
const LAYER_LAYOUTS = new Set([0, 9, 1000, 1009, 1020, 1021]);
const STORES = new Set(['CARHEADER', 'KEYFORMAT', 'EXTENDED_METADATA', 'FACETKEYS',
  'APPEARANCEKEYS', 'RENDITIONS', 'BITMAPKEYS']);

function compareBytes(a, b) {
  for (let i = 0; i < Math.min(a.length, b.length); i++) {
    if (a[i] !== b[i]) return a[i] - b[i];
  }
  return a.length - b.length;
}

function readStore(data) {
  requireCar(text(data.subarray(0, 8)) === 'BOMStore' && u32(data, 8) === 1);
  const index = u32(data, 16);
  const count = u32(data, index);
  requireCar(count <= (u32(data, 20) - 4) / 8 && index + 4 + count * 8 <= data.length);
  const blocks = Array.from({ length: count }, (_, i) => {
    const offset = u32(data, index + 4 + i * 8);
    const length = u32(data, index + 8 + i * 8);
    requireCar(!length || (offset >= 32 && offset + length <= data.length));
    return data.subarray(offset, offset + length);
  });
  const start = u32(data, 24);
  const variables = data.subarray(start, start + u32(data, 28));
  const names = new Map();
  let pos = 4;
  for (let i = 0, count = u32(variables); i < count; i++) {
    const id = u32(variables, pos);
    const length = variables[pos + 4];
    requireCar(length && pos + 5 + length <= variables.length && blocks[id]?.length);
    names.set(text(variables.subarray(pos + 5, pos + 5 + length)), id);
    pos += 5 + length;
  }
  return { blocks, names, variables };
}

const named = (store, name) => store.blocks[store.names.get(name)];

function readTree(store, name) {
  const header = named(store, name);
  requireCar(text(header.subarray(0, 4)) === 'tree' && u32(header, 4) === 1);
  const seen = new Set();
  const node = (id) => {
    const block = store.blocks[id];
    requireCar(!seen.has(id) && block?.length >= 12);
    seen.add(id);
    return block;
  };
  let block = node(u32(header, 8));
  while (view(block).getUint16(0) === 0) block = node(u32(block, 12));
  const rows = [];
  for (;;) {
    const count = view(block).getUint16(2);
    requireCar(view(block).getUint16(0) === 1 && count * 8 + 12 <= block.length);
    for (let i = 0; i < count; i++) {
      const value = store.blocks[u32(block, 12 + i * 8)];
      const key = name === 'BITMAPKEYS' ? u32(block, 16 + i * 8) : store.blocks[u32(block, 16 + i * 8)];
      requireCar(value?.length && (typeof key === 'number' || key?.length));
      rows.push([key, value]);
    }
    const next = u32(block, 4);
    if (!next) break;
    block = node(next);
  }
  requireCar(rows.length === u32(header, 16));
  return rows;
}

function tokenId(bytes, start, end) {
  for (let i = start; i < end; i += 4) if (le16(bytes, i) === 17) return le16(bytes, i + 2);
  return -1;
}

function readCatalog(data) {
  const store = readStore(data);
  const format = named(store, 'KEYFORMAT');
  const header = named(store, 'CARHEADER');
  requireCar(text(format.subarray(0, 4)) === 'tmfk' && le32(format, 4) === 0 &&
    le32(format, 8) * 4 + 12 === format.length && text(header.subarray(0, 4)) === 'RATC');
  requireCar(header.length === 436 && le32(header, 8) === 17);
  const attrs = Array.from({ length: le32(format, 8) }, (_, i) => le32(format, 12 + i * 4));
  requireCar(attrs.includes(17) && attrs.length === new Set(attrs).size);
  const facets = readTree(store, 'FACETKEYS').map(([key, data]) => {
    requireCar(data.length >= 6 && 6 + le16(data, 4) * 4 === data.length);
    return { key, data, name: text(key), id: tokenId(data, 6, data.length) };
  });
  const renditions = readTree(store, 'RENDITIONS').map(([key, data]) => {
    requireCar(key.length === attrs.length * 2 && data.length >= 184 &&
      text(data.subarray(0, 4)) === 'ISTC');
    const tokens = new Map(attrs.map((a, i) => [a, le16(key, i * 2)]));
    return { tokens, data, id: tokens.get(17), layout: le16(data, 36) };
  });
  return { store, header, attrs, facets, renditions, bitmap: readTree(store, 'BITMAPKEYS'),
    appearances: readTree(store, 'APPEARANCEKEYS') };
}

function checkLayerReferences(data, ids) {
  const end = 184 + le32(data, 168);
  requireCar(end <= data.length);
  let found = false;
  for (let i = 184; i < end;) {
    const kind = le32(data, i);
    const size = le32(data, i + 4);
    i += 8;
    requireCar(i + size <= end);
    if (kind === 1012) {
      requireCar(size >= 4);
      const count = le32(data, i);
      let offset = i + 4;
      for (let k = 0; k < count; k++) {
        requireCar(offset + 36 <= i + size);
        const length = le32(data, offset + 32);
        requireCar(length >= 8 && length % 4 === 0 && offset + 32 + length <= i + size);
        requireCar(ids.has(tokenId(data, offset + 36, offset + 32 + length)));
        offset += 32 + length;
      }
      requireCar(offset + 4 === i + size && le32(data, offset) === 0);
      found = true;
    }
    i += size;
  }
  requireCar(found);
}

function iconAssets(source, name) {
  const main = source.facets.find((f) => f.name === name);
  if (!main || main.id < 1) return null;
  const primary = source.renditions.filter((r) => r.id === main.id);
  if (!primary.length || !primary.every((r) => ICON_LAYOUTS.has(r.layout))) return null;
  const layered = primary.some((r) => r.layout === 1019);
  if (!layered && !primary.some((r) => r.tokens.get(7))) return null;
  // Icon Composer uses these two namespaces for layer groups and their artwork.
  const facets = layered ? source.facets.filter((f) => f === main ||
    f.name.startsWith(name + '/') || f.name.startsWith(name + '_Assets/')) : [main];
  const ids = new Set(facets.map((f) => f.id));
  const renditions = source.renditions.filter((r) => ids.has(r.id));
  requireCar(ids.size === facets.length && ids.size === new Set(renditions.map((r) => r.id)).size && !ids.has(-1));
  requireCar(source.facets.filter((f) => ids.has(f.id)).length === facets.length);
  for (const r of renditions) {
    requireCar((r.id === main.id ? ICON_LAYOUTS : LAYER_LAYOUTS).has(r.layout));
    // Localized and deployment-specific keys can depend on extra catalog tables.
    requireCar(!r.tokens.get(13) && !r.tokens.get(25));
    if (r.layout === 1019 || r.layout === 1020) checkLayerReferences(r.data, ids);
  }
  return { main, facets, ids, renditions, layered };
}

function mergeKeyFormat(before, extra) {
  const attrs = before.slice();
  let pos = 0;
  for (const attribute of extra) {
    const present = attrs.indexOf(attribute);
    if (present !== -1) {
      requireCar(present >= pos);
      pos = present + 1;
    } else {
      attrs.splice(pos++, 0, attribute);
    }
  }
  return attrs;
}

/** Split `items` into the fewest runs of at most `most`, as evenly as possible. */
function evenChunks(items, most) {
  const parts = Math.ceil(items.length / most);
  const size = Math.floor(items.length / parts);
  const extra = items.length % parts;
  const chunks = [];
  for (let i = 0, start = 0; i < parts; i++) {
    const end = start + size + (i < extra ? 1 : 0);
    chunks.push(items.slice(start, end));
    start = end;
  }
  return chunks;
}

/**
 * Write `rows` as a new B+ tree laid out the way actool writes it.
 * Every node is (isLeaf u16, count u16, forward u32, backward u32), then `count`
 * (value, key) block pairs and one more u32: zero in leaves, and in index nodes the
 * last child, which has no separator key. Index nodes therefore hold count + 1
 * children, keyed by the last key of each child but the last. Trees with a fixed
 * `keySize` (RENDITIONS) also store a copy of every node key after that u32, and
 * CoreUI looks renditions up through those inline copies.
 */
function writeTree(store, name, rows, keySize = 0) {
  const header = named(store, name).slice();
  const bufferSize = u32(header, 12);
  requireCar(bufferSize >= 64 && bufferSize <= 65536 && rows.length);
  const limit = Math.min(256, Math.floor((bufferSize - 16) / 8));
  const add = (data) => store.blocks.push(data) - 1;
  const node = (leaf, entries, trailing = 0) => {
    const block = new Uint8Array(bufferSize + entries.length * keySize);
    const dv = view(block);
    dv.setUint16(0, leaf);
    dv.setUint16(2, entries.length);
    entries.forEach(([value, key], j) => {
      dv.setUint32(12 + j * 8, value);
      dv.setUint32(16 + j * 8, key);
    });
    const tail = 12 + entries.length * 8;
    dv.setUint32(tail, trailing);
    if (keySize) entries.forEach(([, , keyBytes], j) => block.set(keyBytes, tail + 4 + j * keySize));
    return add(block);
  };
  const entries = rows.map(([key, data]) => {
    if (typeof key === 'number') return [add(data), key, null];
    requireCar(!keySize || key.length === keySize);
    return [add(data), add(key), key];
  });
  let level = [];
  let previous = 0;
  for (const part of evenChunks(entries, limit)) {
    const id = node(1, part);
    if (previous) {
      view(store.blocks[previous]).setUint32(4, id);
      view(store.blocks[id]).setUint32(8, previous);
    }
    previous = id;
    level.push([id, ...part.at(-1).slice(1)]);
  }
  while (level.length > 1) {
    level = evenChunks(level, limit + 1).map((group) =>
      [node(0, group.slice(0, -1), group.at(-1)[0]), ...group.at(-1).slice(1)]);
  }
  view(header).setUint32(8, level[0][0]);
  view(header).setUint32(16, rows.length);
  if (keySize) view(header).setUint32(21, keySize);
  store.blocks[store.names.get(name)] = header;
}

function writeStore(store) {
  let pos = 512; // actool leaves the first 512 bytes for the header
  const padd = (n) => Math.ceil(n / 16) * 16;
  const offsets = store.blocks.map((block) => {
    if (!block.length) return 0;
    const offset = pos;
    pos += padd(block.length);
    return offset;
  });
  const variablesOffset = pos;
  const index = variablesOffset + padd(store.variables.length);
  const indexLength = 4 + store.blocks.length * 8 + 20;
  const out = new Uint8Array(index + indexLength);
  const dv = view(out);
  out.set(encoder.encode('BOMStore'));
  [1, offsets.filter(Boolean).length, index, indexLength, variablesOffset, store.variables.length]
    .forEach((value, i) => dv.setUint32(8 + i * 4, value));
  out.set(store.variables, variablesOffset);
  dv.setUint32(index, offsets.length);
  store.blocks.forEach((block, i) => {
    if (offsets[i]) out.set(block, offsets[i]);
    dv.setUint32(index + 4 + i * 8, offsets[i]);
    dv.setUint32(index + 8 + i * 8, block.length);
  });
  return out;
}

function mergeAppearances(source, target) {
  const rows = new Map(source.appearances.map(([key, value]) => [text(key), [key, value]]));
  const byId = new Map(source.appearances.map(([key, value]) => [le16(value), text(key)]));
  for (const [key, value] of target.appearances) {
    const id = le16(value);
    const name = text(key);
    requireCar(!byId.has(id) || byId.get(id) === name);
    requireCar(!rows.has(name) || le16(rows.get(name)[1]) === id);
    rows.set(name, [key, value]);
  }
  return [...rows.values()].sort(([a], [b]) => compareBytes(a, b));
}

/** Combine two per-identifier attribute masks written with the same key format. */
function bitmapUnion(a, b) {
  requireCar(a.length === b.length && compareBytes(a.subarray(0, 16), b.subarray(0, 16)) === 0);
  const out = a.slice();
  for (let i = 16; i < a.length; i += 4) view(out).setUint32(i, (le32(a, i) | le32(b, i)) >>> 0, true);
  return out;
}

function packKey(tokens, attrs) {
  const key = new Uint8Array(attrs.length * 2);
  attrs.forEach((attribute, i) => view(key).setUint16(i * 2, tokens.get(attribute) || 0, true));
  return key;
}

function remapBitmap(data, before, attrs) {
  requireCar(le32(data) === 1 && le32(data, 4) === 0 &&
    le32(data, 8) === data.length - 12 && le32(data, 12) === before.length &&
    data.length === 16 + before.length * 4);
  const output = new Uint8Array(16 + attrs.length * 4);
  const dv = view(output);
  dv.setUint32(0, 1, true);
  dv.setUint32(8, output.length - 12, true);
  dv.setUint32(12, attrs.length, true);
  attrs.forEach((attr, i) => {
    const old = before.indexOf(attr);
    dv.setUint32(16 + i * 4, old < 0 ? 1 : le32(data, 16 + old * 4), true);
  });
  return output;
}

/** Return a catalog that preserves target assets and adds the named template icon. */
/**
 * Give `targetBytes` the template's icon `name` by building on the template's catalog.
 *
 * On device, iOS only rendered the layered icon when the template's complete catalog
 * came along: a correctly written catalog holding just the icon's renditions stayed
 * flat. So the result is the template's catalog plus every asset of the target except
 * its old primary icon. The target's assets win any name, identifier or rendition key
 * clash (such as packed image atlases), so the app keeps working; the template's icon
 * may never be displaced. Without a target, the template's catalog is returned
 * unchanged as the portable form that presets store.
 */
export function copyCatalogIcon(sourceBytes, targetBytes, name, currentName) {
  const source = readCatalog(sourceBytes);
  const icon = iconAssets(source, name);
  if (!icon) return null;
  const platform = (catalog) => text(named(catalog.store, 'EXTENDED_METADATA').subarray(516, 772));
  requireCar(platform(source) === 'ios');
  if (!targetBytes) return { data: sourceBytes.slice(), name, layered: icon.layered };
  const target = readCatalog(targetBytes);
  requireCar(platform(target) === 'ios' && [...target.store.names.keys()].every((n) => STORES.has(n)));

  const replaced = new Set();
  for (const old of new Set([name, currentName].filter(Boolean))) {
    const facet = target.facets.find((f) => f.name === old);
    if (!facet) continue;
    requireCar(target.renditions.filter((r) => r.id === facet.id).every((r) => ICON_LAYOUTS.has(r.layout)));
    for (const id of iconAssets(target, old)?.ids ?? [facet.id]) replaced.add(id);
  }
  const added = target.facets.filter((f) => !replaced.has(f.id));
  const addedNames = new Set(added.map((f) => f.name));
  const addedIds = new Set(added.map((f) => f.id));
  const iconNames = new Set(icon.facets.map((f) => f.name));
  requireCar(added.every((f) => !iconNames.has(f.name) && !icon.ids.has(f.id)));
  const dropped = new Set(source.facets.filter((f) => addedNames.has(f.name) || addedIds.has(f.id)).map((f) => f.id));
  const facets = [...source.facets.filter((f) => !dropped.has(f.id)), ...added]
    .map((f) => [f.key, f.data]).sort(([a], [b]) => compareBytes(a, b));

  const attrs = mergeKeyFormat(source.attrs, target.attrs);
  requireCar(attrs.length === source.attrs.length || [...source.store.names.keys()].every((n) => STORES.has(n)));
  const renditions = new Map();
  const slot = (key) => String.fromCharCode(...key);
  for (const r of source.renditions) {
    if (dropped.has(r.id)) continue;
    const key = packKey(r.tokens, attrs);
    renditions.set(slot(key), [key, r]);
  }
  for (const r of target.renditions) {
    if (replaced.has(r.id)) continue;
    const key = packKey(r.tokens, attrs);
    requireCar(!icon.ids.has(renditions.get(slot(key))?.[1].id));
    renditions.set(slot(key), [key, r]);
  }
  const rows = [...renditions.values()].map(([key, r]) => [key, r.data]).sort(([a], [b]) => compareBytes(a, b));

  const bitmap = new Map(source.bitmap.filter(([id]) => !dropped.has(id))
    .map(([id, data]) => [id, remapBitmap(data, source.attrs, attrs)]));
  for (const [id, data] of target.bitmap) {
    if (replaced.has(id)) continue;
    const remapped = remapBitmap(data, target.attrs, attrs);
    bitmap.set(id, bitmap.has(id) ? bitmapUnion(bitmap.get(id), remapped) : remapped);
  }

  const store = { ...source.store, blocks: source.store.blocks.slice() };
  writeTree(store, 'FACETKEYS', facets);
  writeTree(store, 'APPEARANCEKEYS', mergeAppearances(source, target));
  writeTree(store, 'RENDITIONS', rows, attrs.length * 2);
  writeTree(store, 'BITMAPKEYS', [...bitmap].sort(([a], [b]) => a - b));
  const format = new Uint8Array(12 + attrs.length * 4);
  format.set(encoder.encode('tmfk'));
  view(format).setUint32(8, attrs.length, true);
  attrs.forEach((a, i) => view(format).setUint32(12 + i * 4, a, true));
  store.blocks[store.names.get('KEYFORMAT')] = format;
  const header = source.header.slice();
  view(header).setUint32(4, Math.max(le32(source.header, 4), le32(target.header, 4)), true);
  view(header).setUint32(16, rows.length, true);
  store.blocks[store.names.get('CARHEADER')] = header;
  return { data: writeStore(store), name, layered: icon.layered };
}
