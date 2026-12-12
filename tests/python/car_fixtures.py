"""Synthetic CoreUI asset catalogs and a strict BOM tree checker for tests.

The builder writes each tree as one hand-made leaf, independently of the writer under
test. ``check_trees`` resolves every key the way a B+ tree lookup does (descending
through index nodes by separator key) and checks the layout actool uses, including the
inline key copies that CoreUI reads in RENDITIONS nodes.
"""

from __future__ import annotations

import sys
from pathlib import Path
from struct import pack, unpack_from

PYTHON_DIR = Path(__file__).resolve().parents[2] / "python"
if str(PYTHON_DIR) not in sys.path:
    sys.path.insert(0, str(PYTHON_DIR))

ATTRS = (7, 12, 17, 1, 2)  # appearance, scale, identifier, element, part
ICON_ID = 6849
APPEARANCES = {b"UIAppearanceAny": 0, b"UIAppearanceDark": 1}


def rendition(name: str, layout: int = 12, size: int = 200) -> bytes:
    data = bytearray(size)
    data[0:4] = b"ISTC"
    data[36:38] = pack("<H", layout)
    encoded = name.encode()[:127]
    data[40:40 + len(encoded)] = encoded
    return bytes(data)


def _facet(identifier: int) -> bytes:
    tokens = ((1, 85), (2, 220), (17, identifier))
    return pack("<HHH", 0, 0, len(tokens)) + b"".join(pack("<HH", *t) for t in tokens)


def _key(tokens: dict[int, int]) -> bytes:
    return pack(f"<{len(ATTRS)}H", *(tokens.get(a, 0) for a in ATTRS))


def build_catalog(icon_tag: str, fillers: int = 0, *, prefix: str = "Image", id_base: int = 100,
                  atlas: str | None = None, icon_id: int = ICON_ID) -> bytes:
    """A catalog with an ``AppIcon`` (default and dark appearance) and ``fillers`` images.

    ``atlas`` adds a packed image atlas: identifier 0, element 9, scale 2, like actool's
    ``ZZZZPackedAsset`` renditions, so two catalogs built with it clash on that key.
    """
    facets = {b"AppIcon": _facet(icon_id)}
    renditions = {}
    bitmaps = {}
    for appearance in (0, 1):
        renditions[_key({7: appearance, 12: 1, 17: icon_id, 1: 85, 2: 220})] = rendition(
            f"{icon_tag}-{appearance}.png")
    bitmaps[icon_id] = (0b11, 0b10)
    for i in range(fillers):
        identifier = id_base + i
        identifier += id_base <= icon_id <= identifier  # never reuse this catalog's icon identifier
        facets[f"{prefix}-{i:04}".encode()] = _facet(identifier)
        renditions[_key({12: 2, 17: identifier, 1: 85, 2: 181})] = rendition(
            f"{icon_tag}-{prefix.lower()}-{i}.png", layout=0)
        bitmaps[identifier] = (0b1, 0b100)
    if atlas is not None:
        renditions[_key({12: 2, 1: 9, 2: 181})] = rendition(f"ZZZZPackedAsset-{atlas}", layout=1004)
        bitmaps[0] = (0b1, 0b100)
    bitmap_rows = {
        identifier: pack(f"<{4 + len(ATTRS)}I", 1, 0, 4 + 4 * len(ATTRS), len(ATTRS), appearance, scale, 1, 1, 1)
        for identifier, (appearance, scale) in bitmaps.items()
    }
    header = bytearray(436)
    header[0:4] = b"RATC"
    header[4:16] = pack("<III", 1011, 17, 0)
    header[16:20] = pack("<I", len(renditions))
    metadata = bytearray(1024)
    metadata[516:519] = b"ios"
    trees = {
        "FACETKEYS": (4096, 0, sorted(facets.items())),
        "APPEARANCEKEYS": (4096, 0, sorted((k, pack("<H", v)) for k, v in APPEARANCES.items())),
        "RENDITIONS": (4096, 2 * len(ATTRS), sorted(renditions.items())),
        "BITMAPKEYS": (1024, 0, sorted(bitmap_rows.items())),
    }
    return _encode({
        "CARHEADER": bytes(header),
        "KEYFORMAT": pack(f"<4sII{len(ATTRS)}I", b"tmfk", 0, len(ATTRS), *ATTRS),
        "EXTENDED_METADATA": bytes(metadata),
    }, trees)


def _encode(named: dict[str, bytes], trees: dict) -> bytes:
    blocks: list[bytes] = [b""]

    def add(block: bytes) -> int:
        blocks.append(block)
        return len(blocks) - 1

    names = {name: add(data) for name, data in named.items()}
    for name, (block_size, key_size, rows) in trees.items():
        pairs = []
        for key, value in rows:
            value_id = add(value)
            pairs.append((value_id, key if isinstance(key, int) else add(key)))
        leaf = bytearray(max(block_size, 16 + 8 * len(pairs)) + len(pairs) * key_size)
        leaf[0:4] = pack(">HH", 1, len(pairs))
        for j, pair in enumerate(pairs):
            leaf[12 + 8 * j:20 + 8 * j] = pack(">II", *pair)
        for j, (key, _) in enumerate(rows if key_size else ()):
            start = 16 + 8 * len(pairs) + j * key_size
            leaf[start:start + key_size] = key
        root = add(bytes(leaf))
        tail = pack(">BI", 1, 0) if name == "BITMAPKEYS" else pack(">BI", 0, key_size or 0xFFFFFFFF)
        names[name] = add(b"tree" + pack(">IIII", 1, root, block_size, len(rows)) + tail + bytes(4))
    variables = pack(">I", len(names)) + b"".join(
        pack(">IB", block, len(name)) + name.encode() for name, block in names.items())
    out = bytearray(512)
    offsets = []
    for block in blocks:
        offsets.append(len(out) if block else 0)
        out += block + bytes(-len(block) % 16)
    var_offset = len(out)
    out += variables + bytes(-len(variables) % 16)
    index_offset = len(out)
    index = pack(">I", len(blocks)) + b"".join(pack(">II", o, len(b)) for o, b in zip(offsets, blocks)) + bytes(20)
    out += index
    out[0:32] = pack(">8s6I", b"BOMStore", 1, sum(map(bool, blocks)), index_offset, len(index), var_offset,
                     len(variables))
    return bytes(out)


def check_trees(data: bytes) -> dict[str, int]:
    """Return the index-node depth of each tree; raise AssertionError on any layout fault."""
    var_offset, var_length = unpack_from(">II", data, 24)
    index_offset = unpack_from(">I", data, 16)[0]
    count = unpack_from(">I", data, index_offset)[0]
    blocks = []
    for i in range(count):
        offset, size = unpack_from(">II", data, index_offset + 4 + 8 * i)
        blocks.append(data[offset:offset + size])
    assert min(o for o, _ in (unpack_from(">II", data, index_offset + 4 + 8 * i) for i in range(count)) if o) >= 512
    names, pos = {}, var_offset + 4
    for _ in range(unpack_from(">I", data, var_offset)[0]):
        block, length = unpack_from(">IB", data, pos)
        names[data[pos + 5:pos + 5 + length].decode()] = block
        pos += 5 + length
    depths = {}
    for name in ("FACETKEYS", "APPEARANCEKEYS", "RENDITIONS", "BITMAPKEYS"):
        header = blocks[names[name]]
        root, block_size, rows = unpack_from(">III", header, 8)
        key_size = unpack_from(">I", header, 21)[0] if name == "RENDITIONS" else 0
        int_keys = name == "BITMAPKEYS"
        key_of = (lambda k: k) if int_keys else (lambda k: blocks[k])

        def node(index):
            block = blocks[index]
            leaf, n = unpack_from(">HH", block)
            pairs = [unpack_from(">II", block, 12 + 8 * j) for j in range(n)]
            assert len(block) == block_size + n * key_size, f"{name}: node {index} size"
            for j, (_, key) in enumerate(pairs if key_size else ()):
                start = 16 + 8 * n + j * key_size
                assert block[start:start + key_size] == key_of(key), f"{name}: inline key {j} of node {index}"
            return leaf, pairs, unpack_from(">I", block, 12 + 8 * n)[0], unpack_from(">I", block, 4)[0]

        leaf, pairs, trailing, _ = node(root)
        depth, index = 0, root
        while not leaf:
            assert trailing, f"{name}: index node {index} lacks its last child"
            depth, index = depth + 1, pairs[0][0] if pairs else trailing
            leaf, pairs, trailing, _ = node(index)
        keys = []
        while True:
            assert trailing == 0, f"{name}: leaf {index} has a trailing child"
            keys += [key_of(k) for _, k in pairs]
            forward = node(index)[3]
            if not forward:
                break
            index = forward
            leaf, pairs, trailing, _ = node(index)
            assert leaf, f"{name}: leaf chain reaches index node {index}"
        assert len(keys) == rows and keys == sorted(keys), f"{name}: leaf chain order or count"
        for key in keys:  # every key must be reachable by descent
            leaf, pairs, trailing, _ = node(root)
            while not leaf:
                child = next((c for c, k in pairs if key <= key_of(k)), trailing)
                leaf, pairs, trailing, _ = node(child)
            assert any(key_of(k) == key for _, k in pairs), f"{name}: {key!r} unreachable by descent"
        depths[name] = depth
    return depths
