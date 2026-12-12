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
const EMPTY = new Uint8Array();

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

function writeTree(store, name, rows, keySize) {
  const header = named(store, name).slice();
  const bufferSize = u32(header, 12);
  requireCar(bufferSize >= 64 && bufferSize <= 65536 && rows.length);
  const limit = Math.min(256, Math.floor((bufferSize - 12) / 8));
  const add = (data) => store.blocks.push(data) - 1;
  let pairs = rows.map(([key, data]) => [add(data), typeof key === 'number' ? key : add(key)]);
  let leaves = true;
  do {
    const nodes = [];
    let prior = 0;
    for (let i = 0; i < pairs.length; i += limit) {
      const part = pairs.slice(i, i + limit);
      const block = new Uint8Array(bufferSize);
      const dv = view(block);
      dv.setUint16(0, Number(leaves));
      dv.setUint16(2, part.length);
      const id = add(block);
      if (leaves && prior) {
        view(store.blocks[prior]).setUint32(4, id);
        dv.setUint32(8, prior);
      }
      prior = id;
      part.forEach(([value, key], j) => {
        dv.setUint32(12 + j * 8, value);
        dv.setUint32(16 + j * 8, key);
      });
      nodes.push([id, part.at(-1)[1]]);
    }
    pairs = nodes;
    leaves = false;
  } while (pairs.length > 1);
  view(header).setUint32(8, pairs[0][0]);
  view(header).setUint32(16, rows.length);
  if (keySize) view(header).setUint32(21, keySize);
  store.blocks[store.names.get(name)] = header;
}

function writeStore(store) {
  let pos = 128;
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

function copyAppearances(target, source, icon) {
  const appearanceIds = new Set(icon.renditions.map((r) => r.tokens.get(7) || 0));
  const rows = new Map(target.appearances.map(([key, value]) => [text(key), [key, value]]));
  const byId = new Map(target.appearances.map(([key, value]) => [le16(value), text(key)]));
  for (const [key, value] of source.appearances) {
    const id = le16(value);
    if (!appearanceIds.has(id)) continue;
    const name = text(key);
    requireCar(!byId.has(id) || byId.get(id) === name);
    requireCar(!rows.has(name) || le16(rows.get(name)[1]) === id);
    rows.set(name, [key, value]);
  }
  return [...rows.values()].sort(([a], [b]) => compareBytes(a, b));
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
export function copyCatalogIcon(sourceBytes, targetBytes, name, currentName) {
  const source = readCatalog(sourceBytes);
  const icon = iconAssets(source, name);
  if (!icon) return null;
  const target = targetBytes ? readCatalog(targetBytes) : { ...source, facets: [], renditions: [], bitmap: [], appearances: [] };
  const platform = (catalog) => text(named(catalog.store, 'EXTENDED_METADATA').subarray(516, 772));
  requireCar(platform(source) === 'ios' && platform(target) === 'ios');
  const attrs = mergeKeyFormat(target.attrs, source.attrs);
  requireCar(attrs.length === target.attrs.length || [...target.store.names.keys()].every((n) => STORES.has(n)));
  requireCar(targetBytes || [...source.store.names.keys()].every((n) => STORES.has(n)));
  const replaceable = target.facets.find((f) => f.name === name && f.id === icon.main.id);
  let replacedIds = new Set();
  if (replaceable) {
    requireCar((!currentName || name === currentName) &&
      target.renditions.filter((r) => r.id === replaceable.id).every((r) => ICON_LAYOUTS.has(r.layout)));
    replacedIds = iconAssets(target, name)?.ids ?? new Set([replaceable.id]);
  }
  const kept = target.facets.filter((f) => !replacedIds.has(f.id));
  const keptNames = new Set(kept.map((f) => f.name));
  requireCar(icon.facets.every((f) => !keptNames.has(f.name)) &&
    target.renditions.every((r) => replacedIds.has(r.id) || !icon.ids.has(r.id)));
  const store = { ...target.store, blocks: target.store.blocks.slice() };
  if (!targetBytes) {
    // Drop donor resources that aren't needed by the extracted icon.
    const namedBlocks = new Set(store.names.values());
    store.blocks = store.blocks.map((block, index) => namedBlocks.has(index) ? block : EMPTY);
  }
  const facets = [...kept, ...icon.facets].map((f) => [f.key, f.data]).sort(([a], [b]) => compareBytes(a, b));
  const renditions = [...target.renditions.filter((r) => !replacedIds.has(r.id)), ...icon.renditions]
    .map((r) => [packKey(r.tokens, attrs), r.data]).sort(([a], [b]) => compareBytes(a, b));
  const bitmap = [
    ...target.bitmap.filter(([id]) => !replacedIds.has(id))
      .map(([id, data]) => [id, remapBitmap(data, target.attrs, attrs)]),
    ...source.bitmap.filter(([id]) => icon.ids.has(id))
      .map(([id, data]) => [id, remapBitmap(data, source.attrs, attrs)]),
  ].sort(([a], [b]) => a - b);
  writeTree(store, 'FACETKEYS', facets);
  writeTree(store, 'APPEARANCEKEYS', copyAppearances(target, source, icon));
  writeTree(store, 'RENDITIONS', renditions, attrs.length * 2);
  writeTree(store, 'BITMAPKEYS', bitmap);
  const format = new Uint8Array(12 + attrs.length * 4);
  format.set(encoder.encode('tmfk'));
  view(format).setUint32(8, attrs.length, true);
  attrs.forEach((a, i) => view(format).setUint32(12 + i * 4, a, true));
  store.blocks[store.names.get('KEYFORMAT')] = format;
  const header = target.header.slice();
  view(header).setUint32(4, Math.max(le32(target.header, 4), le32(source.header, 4)), true);
  view(header).setUint32(16, renditions.length, true);
  store.blocks[store.names.get('CARHEADER')] = header;
  return { data: writeStore(store), name, layered: icon.layered };
}
