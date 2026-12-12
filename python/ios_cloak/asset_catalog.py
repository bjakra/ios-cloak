"""Give an app a template IPA's native icon by merging CoreUI asset catalogs (BOM stores)."""

from dataclasses import dataclass
from struct import iter_unpack, pack, pack_into, unpack_from


@dataclass(frozen=True)
class IconCatalog:
    data: bytes
    name: str


@dataclass(frozen=True)
class NativeIcon:
    data: bytes
    name: str
    layered: bool
    portable: IconCatalog | None = None


_ICON_LAYOUTS = {12, 1010, 1019}
_LAYER_LAYOUTS = {0, 9, 1000, 1009, 1020, 1021}
_STORES = {"CARHEADER", "KEYFORMAT", "EXTENDED_METADATA", "FACETKEYS",
           "APPEARANCEKEYS", "RENDITIONS", "BITMAPKEYS"}


def _require(condition: bool) -> None:
    if not condition:
        raise ValueError("Unsupported asset catalog structure")


def _number(data, offset=0, fmt=">I"):
    return unpack_from(fmt, data, offset)[0]


def _even_chunks(items, most):
    """Split ``items`` into the fewest runs of at most ``most``, as evenly as possible."""
    parts = -(-len(items) // most)
    size, extra = divmod(len(items), parts)
    start = 0
    for i in range(parts):
        end = start + size + (i < extra)
        yield items[start:end]
        start = end


def _identifier(tokens):
    return next((value for key, value in iter_unpack("<HH", tokens) if key == 17), -1)


class _Store:
    def __init__(self, data: bytes):
        magic, version, _, index, index_size, variables, variables_size = unpack_from(">8s6I", data)
        _require(magic == b"BOMStore" and version == 1)
        count = _number(data, index)
        _require(count <= (index_size - 4) // 8 and index + 4 + 8 * count <= len(data))
        self.blocks = []
        raw = memoryview(data)
        for offset, size in iter_unpack(">II", raw[index + 4:index + 4 + 8 * count]):
            _require(not size or (32 <= offset and offset + size <= len(data)))
            self.blocks.append(raw[offset:offset + size])
        self.variables = raw[variables:variables + variables_size]
        self.names = {}
        pos = 4
        for _ in range(_number(self.variables)):
            block, size = unpack_from(">IB", self.variables, pos)
            pos += 5
            _require(bool(size and pos + size <= len(self.variables) and self.blocks[block]))
            self.names[bytes(self.variables[pos:pos + size]).decode("utf-8")] = block
            pos += size

    def named(self, name):
        return self.blocks[self.names[name]]

    def tree(self, name):
        header = self.named(name)
        _require(header[:8] == b"tree\x00\x00\x00\x01")
        visited = set()

        def node(index):
            block = self.blocks[index]
            _require(index not in visited and len(block) >= 12)
            visited.add(index)
            return block

        block = node(_number(header, 8))
        while _number(block, fmt=">H") == 0:
            block = node(_number(block, 12))
        rows = []
        while True:
            leaf, count, forward, _ = unpack_from(">HHII", block)
            _require(leaf == 1 and count * 8 + 12 <= len(block))
            for value, key in iter_unpack(">II", block[12:12 + count * 8]):
                rows.append((key if name == "BITMAPKEYS" else bytes(self.blocks[key]), self.blocks[value]))
            if not forward:
                break
            block = node(forward)
        _require(len(rows) == _number(header, 16))
        return rows

    def write_tree(self, name, rows, key_size=0):
        """Write ``rows`` as a new B+ tree laid out the way actool writes it.

        Every node is ``(isLeaf u16, count u16, forward u32, backward u32)`` followed by
        ``count`` ``(value, key)`` block pairs and one more u32: zero in leaves, and in
        index nodes the last child, which has no separator key. Index nodes therefore
        hold ``count + 1`` children, keyed by the last key of each child but the last.
        Trees with a fixed ``key_size`` (RENDITIONS) also store a copy of every node key
        after that u32, and CoreUI looks renditions up through those inline copies.
        """
        header = bytearray(self.named(name))
        size = _number(header, 12)
        _require(64 <= size <= 65536 and bool(rows))
        limit = min(256, (size - 16) // 8)

        def add(block):
            self.blocks.append(block)
            return len(self.blocks) - 1

        def node(leaf, entries, trailing=0):
            count = len(entries)
            block = bytearray(size + count * key_size)
            pack_into(">HH", block, 0, leaf, count)
            for j, (value, key, _) in enumerate(entries):
                pack_into(">II", block, 12 + j * 8, value, key)
            tail = 12 + count * 8
            pack_into(">I", block, tail, trailing)
            for j, (_, _, key_bytes) in enumerate(entries if key_size else ()):
                block[tail + 4 + j * key_size:tail + 4 + (j + 1) * key_size] = key_bytes
            return add(block)

        entries = []
        for key, value in rows:
            if isinstance(key, int):
                entries.append((add(value), key, None))
            else:
                _require(not key_size or len(key) == key_size)
                entries.append((add(value), add(key), bytes(key)))
        level, previous = [], 0
        for part in _even_chunks(entries, limit):
            index = node(1, part)
            if previous:
                pack_into(">I", self.blocks[previous], 4, index)
                pack_into(">I", self.blocks[index], 8, previous)
            previous = index
            level.append((index,) + part[-1][1:])
        while len(level) > 1:
            level = [(node(0, group[:-1], group[-1][0]),) + group[-1][1:]
                     for group in _even_chunks(level, limit + 1)]
        pack_into(">I", header, 8, level[0][0])
        pack_into(">I", header, 16, len(rows))
        if key_size:
            pack_into(">I", header, 21, key_size)
        self.blocks[self.names[name]] = header

    def encode(self) -> bytes:
        output = bytearray(512)  # actool leaves the first 512 bytes for the header
        index = bytearray(pack(">I", len(self.blocks)))

        def append(block):
            offset = len(output)
            output.extend(block)
            output.extend(bytes(-len(block) % 16))
            return offset

        count = 0
        for block in self.blocks:
            offset = append(block) if block else 0
            count += bool(offset)
            index += pack(">II", offset, len(block))
        var_offset = append(self.variables)
        index_offset = len(output)
        index += bytes(20)
        output.extend(index)
        pack_into(">8s6I", output, 0, b"BOMStore", 1, count, index_offset,
                  len(index), var_offset, len(self.variables))
        return bytes(output)


@dataclass
class _Rendition:
    tokens: dict[int, int]
    data: memoryview
    layout: int

    @property
    def id(self):
        return self.tokens[17]


class _Catalog:
    def __init__(self, data):
        self.store = _Store(data)
        self.header = self.store.named("CARHEADER")
        fmt = self.store.named("KEYFORMAT")
        _require(fmt[:8] == b"tmfk\x00\x00\x00\x00" and len(fmt) == 12 + _number(fmt, 8, "<I") * 4)
        _require(len(self.header) == 436 and self.header[:4] == b"RATC" and
                 _number(self.header, 8, "<I") == 17)
        self.attrs = [value for (value,) in iter_unpack("<I", fmt[12:])]
        _require(17 in self.attrs and len(self.attrs) == len(set(self.attrs)))
        self.renditions = []
        for key, value in self.store.tree("RENDITIONS"):
            _require(len(key) == len(self.attrs) * 2 and len(value) >= 184 and value[:4] == b"ISTC")
            tokens = dict(zip(self.attrs, (token for (token,) in iter_unpack("<H", key))))
            self.renditions.append(_Rendition(tokens, value, _number(value, 36, "<H")))
        self.facets = {}
        for key, value in self.store.tree("FACETKEYS"):
            _require(len(value) == 6 + _number(value, 4, "<H") * 4)
            self.facets[key] = (value, _identifier(value[6:]))
        self.appearances = dict(self.store.tree("APPEARANCEKEYS"))
        self.bitmap = dict(self.store.tree("BITMAPKEYS"))
        _require(bytes(self.store.named("EXTENDED_METADATA")[516:772]).split(b"\0", 1)[0] == b"ios")


def _validate_references(data, identifiers):
    end = 184 + _number(data, 168, "<I")
    _require(end <= len(data))
    offset, found = 184, False
    while offset < end:
        kind, size = unpack_from("<II", data, offset)
        start = offset + 8
        offset = start + size
        _require(offset <= end)
        if kind != 1012:
            continue
        _require(size >= 4)
        entry = start + 4
        for _ in range(_number(data, start, "<I")):
            _require(entry + 36 <= offset)
            length = _number(data, entry + 32, "<I")
            _require(length >= 8 and length % 4 == 0 and entry + 32 + length <= offset)
            _require(_identifier(data[entry + 36:entry + 32 + length]) in identifiers)
            entry += 32 + length
        _require(entry + 4 == offset and _number(data, entry, "<I") == 0)
        found = True
    _require(found)


def _merge_attrs(current, incoming):
    result, next_position = list(current), 0
    for attr in incoming:
        if attr in result:
            position = result.index(attr)
            _require(position >= next_position)
            next_position = position + 1
        else:
            result.insert(next_position, attr)
            next_position += 1
    return result


def _remap_bitmap(data, old, attrs):
    _require(len(data) == 16 + len(old) * 4 and
             unpack_from("<4I", data) == (1, 0, len(data) - 12, len(old)))
    masks = dict(zip(old, (value for (value,) in iter_unpack("<I", data[16:]))))
    return pack(f"<{4 + len(attrs)}I", 1, 0, 4 + len(attrs) * 4, len(attrs),
                *(masks.get(attr, 1) for attr in attrs))


def _icon_assets(source, main):
    if main not in source.facets:
        return None
    primary_id = source.facets[main][1]
    primary = [r for r in source.renditions if r.id == primary_id]
    if primary_id < 1 or not primary or any(r.layout not in _ICON_LAYOUTS for r in primary):
        return None
    layered = any(r.layout == 1019 for r in primary)
    if not layered and not any(r.tokens.get(7) for r in primary):
        return None
    selected = {key: pair for key, pair in source.facets.items()
                if key == main or (layered and key.startswith((main + b"/", main + b"_Assets/")))}
    identifiers = {identifier for _, identifier in selected.values()}
    renditions = [r for r in source.renditions if r.id in identifiers]
    _require(len(identifiers) == len(selected) and {r.id for r in renditions} == identifiers and -1 not in identifiers)
    _require(sum(identifier in identifiers for _, identifier in source.facets.values()) == len(selected))
    for r in renditions:
        _require(r.layout in (_ICON_LAYOUTS if r.id == primary_id else _LAYER_LAYOUTS))
        _require(not r.tokens.get(13) and not r.tokens.get(25))
        if r.layout in (1019, 1020):
            _validate_references(r.data, identifiers)
    return primary_id, layered, selected, identifiers, renditions


def _bitmap_union(a, b) -> bytes:
    """Combine two per-identifier attribute masks written with the same key format."""
    _require(len(a) == len(b) and bytes(a[:16]) == bytes(b[:16]))
    masks = (x | y for (x,), (y,) in zip(iter_unpack("<I", a[16:]), iter_unpack("<I", b[16:])))
    return bytes(a[:16]) + b"".join(pack("<I", mask) for mask in masks)


def copy_catalog_icon(source_bytes: bytes, target_bytes: bytes | None, name: str,
                      current_name: str) -> NativeIcon | None:
    """Give ``target`` the template's icon ``name`` by building on the template's catalog.

    On device, iOS only rendered the layered icon when the template's complete catalog
    came along: a correctly written catalog holding just the icon's renditions stayed
    flat. So the result is the template's catalog plus every asset of the target except
    its old primary icon. The target's assets win any name, identifier or rendition key
    clash (such as packed image atlases), so the app keeps working; the template's icon
    may never be displaced. Without a target, the template's catalog is returned
    unchanged as the portable form that presets store.
    """
    source = _Catalog(source_bytes)
    icon = _icon_assets(source, name.encode("utf-8"))
    if icon is None:
        return None
    _, layered, selected, identifiers, _ = icon
    if target_bytes is None:
        return NativeIcon(bytes(source_bytes), name, layered)
    target = _Catalog(target_bytes)
    _require(set(target.store.names) <= _STORES)

    replaced = set()
    for old in {name, current_name} - {""}:
        key = old.encode("utf-8")
        if key in target.facets:
            old_id = target.facets[key][1]
            _require(all(r.layout in _ICON_LAYOUTS for r in target.renditions if r.id == old_id))
            old_icon = _icon_assets(target, key)
            replaced |= old_icon[3] if old_icon is not None else {old_id}
    added = {key: pair for key, pair in target.facets.items() if pair[1] not in replaced}
    added_ids = {identifier for _, identifier in added.values()}
    _require(not added.keys() & selected.keys() and not added_ids & identifiers)
    dropped = {identifier for key, (_, identifier) in source.facets.items()
               if key in added or identifier in added_ids}
    facets = {key: pair for key, pair in source.facets.items() if pair[1] not in dropped} | added

    attrs = _merge_attrs(source.attrs, target.attrs)
    if attrs != source.attrs:
        _require(set(source.store.names) <= _STORES)

    def rendition_key(r):
        return pack(f"<{len(attrs)}H", *(r.tokens.get(attr, 0) for attr in attrs))

    renditions = {rendition_key(r): r for r in source.renditions if r.id not in dropped}
    for r in target.renditions:
        if r.id in replaced:
            continue
        key = rendition_key(r)
        _require(key not in renditions or renditions[key].id not in identifiers)
        renditions[key] = r

    appearances = dict(source.appearances)
    names_by_id = {_number(value, fmt="<H"): key for key, value in appearances.items()}
    for key, value in target.appearances.items():
        aid = _number(value, fmt="<H")
        _require(names_by_id.get(aid, key) == key and _number(appearances.get(key, value), fmt="<H") == aid)
        appearances[key] = value

    bitmap = {key: _remap_bitmap(data, source.attrs, attrs)
              for key, data in source.bitmap.items() if key not in dropped}
    for key, data in target.bitmap.items():
        if key not in replaced:
            data = _remap_bitmap(data, target.attrs, attrs)
            bitmap[key] = _bitmap_union(bitmap[key], data) if key in bitmap else data

    store = source.store
    store.write_tree("FACETKEYS", sorted((key, value) for key, (value, _) in facets.items()))
    store.write_tree("APPEARANCEKEYS", sorted(appearances.items()))
    store.write_tree("RENDITIONS", sorted((key, r.data) for key, r in renditions.items()), len(attrs) * 2)
    store.write_tree("BITMAPKEYS", sorted(bitmap.items()))
    store.blocks[store.names["KEYFORMAT"]] = pack(f"<4s{2 + len(attrs)}I", b"tmfk", 0, len(attrs), *attrs)
    header = bytearray(source.header)
    pack_into("<I", header, 4, max(_number(source.header, 4, "<I"), _number(target.header, 4, "<I")))
    pack_into("<I", header, 16, len(renditions))
    store.blocks[store.names["CARHEADER"]] = header
    return NativeIcon(store.encode(), name, layered)
