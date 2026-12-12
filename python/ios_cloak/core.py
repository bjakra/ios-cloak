"""Core ``.ipa`` inspection and patching logic for iOS Cloak.

Implements SPEC.md Section 2 (patching rules) and Section 4 (Python API).

Only the standard library plus Pillow is used:

* ``zipfile`` reads and writes the archive. Unix permissions (``external_attr``)
  are preserved, so Mach-O executables stay executable.
* ``plistlib`` reads binary (``bplist00``) and XML plists and writes
  ``Info.plist`` back as binary.
* ``Pillow`` builds opaque, center-cropped app icons. Optional plugins are
  registered when installed: ``pillow-heif`` (HEIC/HEIF, plus AVIF on
  versions that provide it) and ``pillow-jxl-plugin`` (JPEG XL).
"""

from __future__ import annotations

import codecs
import copy
import io
import os
import plistlib
import re
import shutil
import stat
import struct
import tempfile
import time
import zipfile
import zlib
from dataclasses import dataclass, field, replace
from pathlib import Path
from typing import Any, Callable

from .asset_catalog import IconCatalog, NativeIcon, copy_catalog_icon

__all__ = [
    "ICON_SPECS",
    "IpaError",
    "IpaMetadata",
    "PatchOptions",
    "PatchResult",
    "inspect_ipa",
    "macho_is_encrypted",
    "register_optional_image_plugins",
    "supported_icon_extensions",
    "patch_ipa",
    "parse_strings",
    "update_strings_file",
]


# --------------------------------------------------------------------------- #
# Public data types (SPEC.md Section 4)
# --------------------------------------------------------------------------- #


class IpaError(ValueError):
    """Raised when an ``.ipa`` (or an option) cannot be processed."""


@dataclass
class IpaMetadata:
    app_dir: str
    app_name: str
    bundle_id: str
    version: str
    build_number: str
    minimum_os_version: str
    executable_name: str
    plugins_count: int
    watch_count: int
    has_assets_car: bool
    file_sharing_enabled: bool
    has_supported_devices: bool
    icon_bytes: bytes | None = None
    is_encrypted: bool = False


@dataclass
class PatchOptions:
    app_name: str | None = None
    bundle_id: str | None = None
    version: str | None = None
    build_number: str | None = None
    minimum_os_version: str | None = None
    icon_path: str | Path | None = None
    strip_extensions: bool = False
    enable_file_sharing: bool = False
    remove_supported_devices: bool = False
    strip_code_signature: bool = True
    native_icon: NativeIcon | None = None


@dataclass
class PatchResult:
    output_path: Path
    summary: list[str] = field(default_factory=list)


ProgressCallback = Callable[[int, str], None]

# (file name inside the .app, pixel size) -- SPEC.md Section 2.5
ICON_SPECS: tuple[tuple[str, int], ...] = (
    ("AppIcon60x60@2x.png", 120),
    ("AppIcon60x60@3x.png", 180),
    ("AppIcon76x76@2x~ipad.png", 152),
    ("AppIcon83.5x83.5@2x~ipad.png", 167),
    ("AppIcon1024x1024.png", 1024),
)

_ICONS_IPHONE = {
    "CFBundlePrimaryIcon": {
        "CFBundleIconFiles": ["AppIcon60x60"],
        "UIPrerenderedIcon": True,
    }
}
_ICONS_IPAD = {
    "CFBundlePrimaryIcon": {
        "CFBundleIconFiles": ["AppIcon60x60", "AppIcon76x76", "AppIcon83.5x83.5"],
        "UIPrerenderedIcon": True,
    }
}

_APP_INFO_RE = re.compile(r"^Payload/([^/]+\.app)/Info\.plist$")
_BUNDLE_ID_RE = re.compile(r"^[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*$")
_NAME_KEYS = ("CFBundleDisplayName", "CFBundleName")

_S_IFMT_DIR = stat.S_IFDIR | 0o755
_S_IFMT_FILE = stat.S_IFREG | 0o644


# --------------------------------------------------------------------------- #
# Optional Pillow plugins (HEIC/HEIF/AVIF, JPEG XL)
# --------------------------------------------------------------------------- #

_optional_plugins: tuple[str, ...] | None = None


def register_optional_image_plugins() -> tuple[str, ...]:
    """Register optional Pillow image plugins if they are installed.

    * ``pillow_heif``: HEIC/HEIF (and AVIF on pillow-heif versions that still
      ship ``register_avif_opener``; recent Pillow decodes AVIF natively).
    * ``pillow_jxl``: JPEG XL (registers itself on import).

    Missing or broken plugins are skipped silently. Safe to call repeatedly;
    returns the names of the plugins that are active.
    """
    global _optional_plugins
    if _optional_plugins is not None:
        return _optional_plugins
    active: list[str] = []
    try:
        import pillow_heif
    except ImportError:
        pass
    else:
        try:
            pillow_heif.register_heif_opener()
            active.append("heif")
            register_avif = getattr(pillow_heif, "register_avif_opener", None)
            if register_avif is not None:
                register_avif()
                active.append("avif")
        except Exception:  # a broken native libheif must never break patching
            pass
    try:
        import pillow_jxl  # noqa: F401  (importing registers the JXL plugin)
    except ImportError:
        pass
    else:
        active.append("jxl")
    _optional_plugins = tuple(active)
    return _optional_plugins


def supported_icon_extensions() -> list[str]:
    """File extensions (e.g. ``".png"``, ``".heic"``) Pillow can open as icons."""
    try:
        from PIL import Image
    except ImportError:  # pragma: no cover - dependency missing
        return []
    register_optional_image_plugins()
    Image.init()
    return sorted(ext for ext, fmt in Image.registered_extensions().items() if fmt in Image.OPEN)


try:  # Register at import so every Image.open in ios_cloak (and the GUI) benefits.
    register_optional_image_plugins()
except Exception:  # pragma: no cover - defensive; registration already swallows errors
    pass


# --------------------------------------------------------------------------- #
# Small helpers
# --------------------------------------------------------------------------- #


def _clean(value: Any) -> str:
    """Normalise an optional string option: ``None``/blank -> ``""``."""
    if value is None:
        return ""
    return str(value).strip()


def _as_str(value: Any) -> str:
    if value is None:
        return ""
    return value if isinstance(value, str) else str(value)


def _report(cb: ProgressCallback | None, percent: int, message: str) -> None:
    if cb is not None:
        cb(max(0, min(100, int(percent))), message)


def _load_plist(data: bytes, name: str) -> dict:
    try:
        value = plistlib.loads(data)
    except Exception as exc:  # plistlib raises several exception types
        raise IpaError(f"Could not parse {name}: {exc}") from exc
    if not isinstance(value, dict):
        raise IpaError(f"{name} is not a dictionary plist")
    return value


def _dump_binary_plist(value: dict) -> bytes:
    return plistlib.dumps(value, fmt=plistlib.FMT_BINARY, sort_keys=False)


def _open_zip(ipa_path: Path) -> zipfile.ZipFile:
    if not ipa_path.is_file():
        raise IpaError(f"Input file not found: {ipa_path}")
    try:
        return zipfile.ZipFile(ipa_path, "r")
    except zipfile.BadZipFile as exc:
        raise IpaError(f"{ipa_path.name} is not a valid .ipa (ZIP) archive") from exc


def _find_app_dir(names: list[str]) -> str:
    """Return ``"Payload/<App>.app/"`` for the main bundle (SPEC 2.1)."""
    candidates = sorted({m.group(1) for n in names if (m := _APP_INFO_RE.match(n))})
    if not candidates:
        raise IpaError(
            "No app bundle found: expected Payload/<AppName>.app/Info.plist inside the .ipa"
        )
    return f"Payload/{candidates[0]}/"


def _bundle_dirs(names: list[str], prefix: str, suffix: str) -> set[str]:
    """Distinct ``<prefix><X><suffix>/`` bundle directories present in ``names``."""
    found: set[str] = set()
    for n in names:
        if not n.startswith(prefix):
            continue
        first = n[len(prefix):].split("/", 1)[0]
        if first.endswith(suffix) and len(first) > len(suffix):
            found.add(first)
    return found


def _unix_mode(info: zipfile.ZipInfo) -> int:
    return (info.external_attr >> 16) & 0xFFFF


# --------------------------------------------------------------------------- #
# .strings handling (SPEC 2.3)
# --------------------------------------------------------------------------- #


class _StringsSyntaxError(ValueError):
    pass


_BARE_WORD_RE = re.compile(r"[A-Za-z0-9_.$:/\-]+")
_SIMPLE_ESCAPES = {
    "n": "\n", "t": "\t", "r": "\r", "a": "\a", "b": "\b", "f": "\f",
    "v": "\v", '"': '"', "'": "'", "\\": "\\", "\n": "\n",
}


def _unescape_strings_literal(body: str) -> str:
    out: list[str] = []
    i, n = 0, len(body)
    while i < n:
        c = body[i]
        if c != "\\" or i + 1 >= n:
            out.append(c)
            i += 1
            continue
        e = body[i + 1]
        if e in _SIMPLE_ESCAPES:
            out.append(_SIMPLE_ESCAPES[e])
            i += 2
        elif e in "uU":
            hexdigits = body[i + 2:i + 6]
            if len(hexdigits) == 4 and all(h in "0123456789abcdefABCDEF" for h in hexdigits):
                out.append(chr(int(hexdigits, 16)))
                i += 6
            else:
                out.append(e)
                i += 2
        elif e in "01234567":
            j = i + 1
            while j < n and j < i + 4 and body[j] in "01234567":
                j += 1
            out.append(chr(int(body[i + 1:j], 8)))
            i = j
        else:
            out.append(e)
            i += 2
    return "".join(out)


def _escape_strings_literal(value: str) -> str:
    return (
        value.replace("\\", "\\\\")
        .replace('"', '\\"')
        .replace("\n", "\\n")
        .replace("\r", "\\r")
        .replace("\t", "\\t")
    )


def _tokenize_strings(text: str) -> list[tuple[str, str, int, int]]:
    """Tokenise an old-style ``.strings`` file.

    Returns ``(kind, value, start, end)`` tuples where ``kind`` is ``"str"`` for
    quoted/bare strings or the punctuation character itself.
    """
    tokens: list[tuple[str, str, int, int]] = []
    i, n = 0, len(text)
    while i < n:
        c = text[i]
        if c.isspace() or c == "﻿":
            i += 1
        elif text.startswith("//", i):
            j = text.find("\n", i)
            i = n if j < 0 else j + 1
        elif text.startswith("/*", i):
            j = text.find("*/", i + 2)
            if j < 0:
                raise _StringsSyntaxError("unterminated /* comment")
            i = j + 2
        elif c == '"':
            j = i + 1
            while j < n and text[j] != '"':
                j += 2 if text[j] == "\\" else 1
            if j >= n:
                raise _StringsSyntaxError("unterminated string literal")
            tokens.append(("str", _unescape_strings_literal(text[i + 1:j]), i, j + 1))
            i = j + 1
        elif c in "=;{}":
            tokens.append((c, c, i, i + 1))
            i += 1
        else:
            m = _BARE_WORD_RE.match(text, i)
            if not m:
                raise _StringsSyntaxError(f"unexpected character {c!r} at offset {i}")
            tokens.append(("str", m.group(), i, m.end()))
            i = m.end()
    return tokens


def _parse_strings_entries(text: str) -> list[tuple[str, str, tuple[int, int], bool]]:
    """Parse into ``(key, value, replace_span, is_shorthand)`` entries."""
    tokens = _tokenize_strings(text)
    if tokens and tokens[0][0] == "{":
        if tokens[-1][0] != "}":
            raise _StringsSyntaxError("unbalanced braces")
        tokens = tokens[1:-1]
    entries: list[tuple[str, str, tuple[int, int], bool]] = []
    i, n = 0, len(tokens)
    while i < n:
        kind, key, kstart, kend = tokens[i]
        if kind != "str":
            raise _StringsSyntaxError(f"expected key at offset {kstart}")
        if i + 1 < n and tokens[i + 1][0] == ";":
            # `"key";` shorthand means key = key
            entries.append((key, key, (kstart, kend), True))
            i += 2
            continue
        if i + 2 >= n or tokens[i + 1][0] != "=" or tokens[i + 2][0] != "str":
            raise _StringsSyntaxError(f"expected '= value' after key {key!r}")
        _, value, vstart, vend = tokens[i + 2]
        entries.append((key, value, (vstart, vend), False))
        i += 3
        if i < n and tokens[i][0] == ";":
            i += 1
        elif i < n:
            raise _StringsSyntaxError(f"expected ';' after value for {key!r}")
    return entries


def parse_strings(text: str) -> dict[str, str]:
    """Parse old-style ``.strings`` text into a dict (last key wins)."""
    return {key: value for key, value, _, _ in _parse_strings_entries(text)}


def _decode_text(data: bytes) -> tuple[str, str, bytes]:
    """Decode ``.strings`` bytes -> ``(text, encoding, bom)``."""
    for bom, enc in (
        (codecs.BOM_UTF8, "utf-8"),
        (codecs.BOM_UTF16_LE, "utf-16-le"),
        (codecs.BOM_UTF16_BE, "utf-16-be"),
    ):
        if data.startswith(bom):
            return data[len(bom):].decode(enc), enc, bom
    if b"\x00" in data and len(data) % 2 == 0:
        # BOM-less UTF-16: ASCII-range text leaves NULs in every other byte.
        odd_nuls = data[1::2].count(0)
        even_nuls = data[0::2].count(0)
        enc = "utf-16-le" if odd_nuls >= even_nuls else "utf-16-be"
        return data.decode(enc), enc, b""
    return data.decode("utf-8"), "utf-8", b""


def update_strings_file(data: bytes, updates: dict[str, str]) -> tuple[bytes, list[str]]:
    """Update existing keys of an ``InfoPlist.strings`` payload.

    Supports binary plist, XML plist and UTF-8 / UTF-16 text ``.strings``.
    Only keys already present are changed; everything else (other keys,
    comments, formatting, encoding, BOM) is preserved.

    Returns ``(new_bytes, changed_keys)``. Raises ``ValueError`` if the file
    cannot be parsed.
    """
    if data.startswith(b"bplist"):
        return _update_plist_strings(data, updates, plistlib.FMT_BINARY)

    text, encoding, bom = _decode_text(data)
    head = text.lstrip("﻿ \t\r\n")
    if head.startswith(("<?xml", "<!DOCTYPE plist", "<plist")):
        return _update_plist_strings(data, updates, plistlib.FMT_XML)

    entries = _parse_strings_entries(text)
    replacements: list[tuple[int, int, str]] = []
    changed: list[str] = []
    for key, _value, (start, end), shorthand in entries:
        if key not in updates:
            continue
        literal = f'"{_escape_strings_literal(updates[key])}"'
        if shorthand:
            literal = f'"{_escape_strings_literal(key)}" = {literal}'
        replacements.append((start, end, literal))
        if key not in changed:
            changed.append(key)
    if not replacements:
        return data, []
    for start, end, literal in sorted(replacements, reverse=True):
        text = text[:start] + literal + text[end:]
    return bom + text.encode(encoding), changed


def _update_plist_strings(data: bytes, updates: dict[str, str], fmt: Any) -> tuple[bytes, list[str]]:
    table = plistlib.loads(data)
    if not isinstance(table, dict):
        raise ValueError("strings plist is not a dictionary")
    changed = [k for k in updates if k in table]
    if not changed:
        return data, []
    for k in changed:
        table[k] = updates[k]
    return plistlib.dumps(table, fmt=fmt, sort_keys=False), changed


# --------------------------------------------------------------------------- #
# Icons (SPEC 2.5)
# --------------------------------------------------------------------------- #


def _render_icons(icon_path: Path) -> dict[str, bytes]:
    """Center-crop to square, flatten onto white, and render every size."""
    try:
        from PIL import Image, ImageOps
    except ImportError as exc:  # pragma: no cover - dependency missing
        raise IpaError("Pillow is required for icon replacement (pip install Pillow)") from exc

    if not icon_path.is_file():
        raise IpaError(f"Icon file not found: {icon_path}")
    register_optional_image_plugins()
    try:
        with Image.open(icon_path) as src:
            src.seek(0)  # animated GIF/WebP/APNG, multi-page TIFF: use the first frame
            src.load()
            img = ImageOps.exif_transpose(src) or src
            rgba = img.convert("RGBA")
    except Exception as exc:
        hint = ""
        if icon_path.suffix.lower() in (".heic", ".heif", ".avif") and "heif" not in _optional_plugins_or_empty():
            hint = " (install pillow-heif for HEIC/HEIF/AVIF support)"
        elif icon_path.suffix.lower() == ".jxl" and "jxl" not in _optional_plugins_or_empty():
            hint = " (install pillow-jxl-plugin for JPEG XL support)"
        raise IpaError(f"Could not read icon image {icon_path.name}: {exc}{hint}") from exc

    # Flatten transparency onto opaque white -- iOS rejects transparent icons.
    background = Image.new("RGBA", rgba.size, (255, 255, 255, 255))
    background.alpha_composite(rgba)
    flat = background.convert("RGB")

    resample = Image.Resampling.LANCZOS
    rendered: dict[str, bytes] = {}
    for filename, size in ICON_SPECS:
        square = ImageOps.fit(flat, (size, size), method=resample, centering=(0.5, 0.5))
        buf = io.BytesIO()
        square.save(buf, format="PNG")
        rendered[filename] = buf.getvalue()
    return rendered


def _optional_plugins_or_empty() -> tuple[str, ...]:
    return _optional_plugins or ()


def _png_chunks(data: bytes):
    pos = 8
    while pos + 8 <= len(data):
        length, ctype = struct.unpack(">I4s", data[pos:pos + 8])
        body = data[pos + 8:pos + 8 + length]
        yield ctype, body
        pos += 12 + length
        if ctype == b"IEND":
            break


def _png_chunk(ctype: bytes, body: bytes) -> bytes:
    crc = zlib.crc32(ctype + body) & 0xFFFFFFFF
    return struct.pack(">I", len(body)) + ctype + body + struct.pack(">I", crc)


def _normalize_cgbi_png(data: bytes) -> bytes | None:
    """Convert an Xcode-"crushed" (CgBI) PNG into a standard PNG.

    CgBI PNGs use raw deflate and BGRA byte order. PNG filters work per byte at
    a fixed pixel stride, so swapping B/R inside the filtered scanlines is
    equivalent to swapping them after unfiltering. Returns ``None`` if the
    file uses a layout this helper does not support.
    """
    chunks = list(_png_chunks(data))
    ihdr = next((body for ctype, body in chunks if ctype == b"IHDR"), None)
    if ihdr is None or len(ihdr) != 13:
        return None
    width, height, depth, color, _comp, _filt, interlace = struct.unpack(">IIBBBBB", ihdr)
    if depth != 8 or color != 6 or interlace != 0:
        return None
    try:
        raw = bytearray(zlib.decompress(b"".join(b for c, b in chunks if c == b"IDAT"), -15))
    except zlib.error:
        return None
    stride = width * 4 + 1
    if len(raw) < stride * height:
        return None
    for row in range(height):
        base = row * stride + 1
        b_ch = raw[base:base + width * 4:4]
        raw[base:base + width * 4:4] = raw[base + 2:base + width * 4:4]
        raw[base + 2:base + width * 4:4] = b_ch
    out = [b"\x89PNG\r\n\x1a\n", _png_chunk(b"IHDR", ihdr)]
    out.append(_png_chunk(b"IDAT", zlib.compress(bytes(raw))))
    out.append(_png_chunk(b"IEND", b""))
    return b"".join(out)


def _find_icon_bytes(zf: zipfile.ZipFile, names: list[str], app_dir: str, info: dict) -> bytes | None:
    """Best-effort: return the largest loose PNG app icon in the bundle."""
    base_names: list[str] = []

    def add(value: Any) -> None:
        if isinstance(value, str) and value:
            base_names.append(value[:-4] if value.lower().endswith(".png") else value)
        elif isinstance(value, list):
            for v in value:
                add(v)

    for key in ("CFBundleIcons", "CFBundleIcons~ipad"):
        icons = info.get(key)
        if isinstance(icons, dict) and isinstance(icons.get("CFBundlePrimaryIcon"), dict):
            add(icons["CFBundlePrimaryIcon"].get("CFBundleIconFiles"))
    add(info.get("CFBundleIconFiles"))
    add(info.get("CFBundleIconFile"))

    top_level_pngs = [
        n for n in names
        if n.startswith(app_dir) and "/" not in n[len(app_dir):] and n.lower().endswith(".png")
    ]

    def matching(prefixes: list[str]) -> list[zipfile.ZipInfo]:
        return [zf.getinfo(n) for n in top_level_pngs
                if any(n[len(app_dir):].startswith(p) for p in prefixes)]

    # Declared icon names first; fall back to conventional names.
    candidates = matching(base_names) or matching(["AppIcon", "Icon"])
    for item in sorted(candidates, key=lambda z: z.file_size, reverse=True):
        try:
            data = zf.read(item)
        except Exception:
            continue
        if not data.startswith(_PNG_SIGNATURE):
            continue
        png = _to_standard_png(data)
        if png is not None:
            return png

    # App Store IPAs carry the marketing artwork at the ZIP root (often a
    # JPEG or PNG without an extension).
    root_files = {n.lower(): n for n in names if "/" not in n}
    for artwork in _ITUNES_ARTWORK_NAMES:
        name = root_files.get(artwork.lower())
        if name is None:
            continue
        try:
            png = _to_standard_png(zf.read(name))
        except Exception:
            continue
        if png is not None:
            return png
    return None


_PNG_SIGNATURE = b"\x89PNG\r\n\x1a\n"
_ITUNES_ARTWORK_NAMES = ("iTunesArtwork@2x", "iTunesArtwork", "iTunesArtwork.png")


def _to_standard_png(data: bytes) -> bytes | None:
    """Return ``data`` as a standard PNG (CgBI fixed, other formats re-encoded)."""
    if data.startswith(_PNG_SIGNATURE):
        if data[12:16] == b"CgBI":
            return _normalize_cgbi_png(data)
        return data
    try:
        from PIL import Image
    except ImportError:  # pragma: no cover - dependency missing
        return None
    try:
        with Image.open(io.BytesIO(data)) as src:
            src.load()
            has_alpha = "A" in src.getbands() or "transparency" in src.info
            img = src if src.mode in ("RGB", "RGBA") else src.convert("RGBA" if has_alpha else "RGB")
            buf = io.BytesIO()
            img.save(buf, format="PNG")
            return buf.getvalue()
    except Exception:
        return None


# --------------------------------------------------------------------------- #
# FairPlay encryption detection
# --------------------------------------------------------------------------- #

_LC_ENCRYPTION_INFO = 0x21
_LC_ENCRYPTION_INFO_64 = 0x2C
_FAT_MAGIC = 0xCAFEBABE
_FAT_MAGIC_64 = 0xCAFEBABF
_MACHO_MAGICS = {  # little-endian read of the first 4 bytes -> (endianness, is_64)
    0xFEEDFACE: ("<", False),
    0xFEEDFACF: ("<", True),
    0xCEFAEDFE: (">", False),
    0xCFFAEDFE: (">", True),
}
_MAX_LOAD_COMMANDS = 16 * 1024 * 1024
_MAX_FAT_ARCHS = 32


def _thin_macho_encrypted(f: Any, base: int) -> bool:
    f.seek(base)
    header = f.read(28)
    if len(header) < 28:
        return False
    magic = struct.unpack("<I", header[:4])[0]
    if magic not in _MACHO_MAGICS:
        return False
    endian, is64 = _MACHO_MAGICS[magic]
    ncmds, sizeofcmds = struct.unpack(endian + "II", header[16:24])
    f.seek(base + (32 if is64 else 28))
    cmds = f.read(min(sizeofcmds, _MAX_LOAD_COMMANDS))
    offset = 0
    for _ in range(ncmds):
        if offset + 8 > len(cmds):
            break
        cmd, cmdsize = struct.unpack(endian + "II", cmds[offset:offset + 8])
        if cmd in (_LC_ENCRYPTION_INFO, _LC_ENCRYPTION_INFO_64) and offset + 20 <= len(cmds):
            # struct encryption_info_command { cmd, cmdsize, cryptoff, cryptsize, cryptid }
            cryptid = struct.unpack(endian + "I", cmds[offset + 16:offset + 20])[0]
            if cryptid != 0:
                return True
        if cmdsize < 8:
            break
        offset += cmdsize
    return False


def macho_is_encrypted(f: Any) -> bool:
    """True if a (thin or fat/universal) Mach-O has an encryption command with ``cryptid != 0``.

    ``f`` must be a readable, seekable binary file object.
    """
    f.seek(0)
    head = f.read(8)
    if len(head) < 8:
        return False
    magic, nfat = struct.unpack(">II", head)
    if magic in (_FAT_MAGIC, _FAT_MAGIC_64):
        if not 0 < nfat <= _MAX_FAT_ARCHS:
            return False
        arch_fmt, arch_size = (">iiQQII", 32) if magic == _FAT_MAGIC_64 else (">iiIII", 20)
        table = f.read(nfat * arch_size)
        offsets = [
            struct.unpack(arch_fmt, table[i * arch_size:(i + 1) * arch_size])[2]
            for i in range(len(table) // arch_size)
        ]
        return any(_thin_macho_encrypted(f, off) for off in sorted(offsets))
    return _thin_macho_encrypted(f, 0)


def _detect_encryption(zf: zipfile.ZipFile, names: list[str], app_dir: str, info: dict) -> bool:
    """FairPlay check: ``SC_Info/*.sinf`` present, or the main binary has ``cryptid != 0``."""
    sinf_re = re.compile(re.escape(app_dir) + r"SC_Info/[^/]+\.sinf$", re.IGNORECASE)
    if any(sinf_re.match(n) for n in names):
        return True
    executable = _as_str(info.get("CFBundleExecutable"))
    if not executable or (app_dir + executable) not in names:
        return False
    try:
        with zf.open(app_dir + executable) as f:
            return macho_is_encrypted(f)
    except (OSError, struct.error, zipfile.BadZipFile, zlib.error, EOFError):
        return False


# --------------------------------------------------------------------------- #
# Nested bundle identifiers (SPEC 2.4)
# --------------------------------------------------------------------------- #


def _sanitize_bundle_component(dir_name: str) -> str:
    stem = re.sub(r"\.(appex|app)$", "", dir_name)
    cleaned = re.sub(r"[^A-Za-z0-9-]+", "-", stem).strip("-")
    return cleaned or "extension"


def _reprefix(value: Any, old: str, new: str) -> str | None:
    if isinstance(value, str) and value.startswith(old + "."):
        return new + "." + value[len(old) + 1:]
    return None


def _patch_nested_plist(plist: dict, dir_name: str, old_id: str, new_id: str) -> list[str]:
    changes: list[str] = []
    current = plist.get("CFBundleIdentifier")
    updated = _reprefix(current, old_id, new_id)
    if updated is None:
        updated = f"{new_id}.{_sanitize_bundle_component(dir_name)}"
    plist["CFBundleIdentifier"] = updated
    changes.append(f"CFBundleIdentifier {current or '(none)'} -> {updated}")

    if plist.get("WKCompanionAppBundleIdentifier") == old_id:
        plist["WKCompanionAppBundleIdentifier"] = new_id
        changes.append("WKCompanionAppBundleIdentifier")

    # WKAppBundleIdentifier lives at top level or under NSExtensionAttributes.
    holders: list[dict] = [plist]
    ext = plist.get("NSExtension")
    if isinstance(ext, dict) and isinstance(ext.get("NSExtensionAttributes"), dict):
        holders.append(ext["NSExtensionAttributes"])
    for holder in holders:
        fixed = _reprefix(holder.get("WKAppBundleIdentifier"), old_id, new_id)
        if fixed is not None:
            holder["WKAppBundleIdentifier"] = fixed
            changes.append("WKAppBundleIdentifier")
    return changes


# --------------------------------------------------------------------------- #
# Public API
# --------------------------------------------------------------------------- #


def inspect_ipa(ipa_path: str | Path) -> IpaMetadata:
    """Read metadata from an ``.ipa`` without modifying it."""
    path = Path(ipa_path)
    with _open_zip(path) as zf:
        names = zf.namelist()
        app_dir = _find_app_dir(names)
        info = _load_plist(zf.read(app_dir + "Info.plist"), app_dir + "Info.plist")
        icon = _find_icon_bytes(zf, names, app_dir, info)
        encrypted = _detect_encryption(zf, names, app_dir, info)

    return IpaMetadata(
        app_dir=app_dir,
        app_name=_as_str(info.get("CFBundleDisplayName") or info.get("CFBundleName") or ""),
        bundle_id=_as_str(info.get("CFBundleIdentifier")),
        version=_as_str(info.get("CFBundleShortVersionString")),
        build_number=_as_str(info.get("CFBundleVersion")),
        minimum_os_version=_as_str(info.get("MinimumOSVersion")),
        executable_name=_as_str(info.get("CFBundleExecutable")),
        plugins_count=len(_bundle_dirs(names, app_dir + "PlugIns/", ".appex")),
        watch_count=len(_bundle_dirs(names, app_dir + "Watch/", ".app")),
        has_assets_car=(app_dir + "Assets.car") in names,
        file_sharing_enabled=bool(info.get("UIFileSharingEnabled", False)),
        has_supported_devices="UISupportedDevices" in info,
        icon_bytes=icon,
        is_encrypted=encrypted,
    )


def _read_icon_catalog(path: Path) -> tuple[str, bytes | None]:
    with _open_zip(path) as archive:
        names = archive.namelist()
        app_dir = _find_app_dir(names)
        info_name = app_dir + "Info.plist"
        info = _load_plist(archive.read(info_name), info_name)
        icon_name = ""
        for key in ("CFBundleIcons", "CFBundleIcons~ipad"):
            icons = info.get(key)
            primary = icons.get("CFBundlePrimaryIcon") if isinstance(icons, dict) else None
            if isinstance(primary, dict):
                icon_name = _as_str(primary.get("CFBundleIconName"))
            if icon_name:
                break
        car = app_dir + "Assets.car"
        return icon_name or _as_str(info.get("CFBundleIconName")), archive.read(car) if car in names else None


# Info.plist hints that describe the target's own flat icon. Known-good Icon Composer
# builds never carry them, and leaving them beside a copied layered catalog icon can
# make iOS render a flat image instead of the icon stack.
_FLAT_ICON_HINTS = ("CFBundleIconUsesAutomaticDarkModeVariant", "UIPrerenderedIcon")


def _point_primary_icon_at_catalog(info: dict, name: str, *, has_loose_icons: bool) -> None:
    """Make every primary-icon reference resolve to the copied catalog icon ``name``.

    Alternate icons and unrelated primary-icon keys are kept. Loose PNG fallbacks point
    at the generated ``Cloak*`` files when there are any; otherwise the target's stale
    loose references are removed so iOS falls back to the catalog's own flat rendition.
    """
    for key, defaults in (("CFBundleIcons", _ICONS_IPHONE), ("CFBundleIcons~ipad", _ICONS_IPAD)):
        icons = info.get(key)
        icons = dict(icons) if isinstance(icons, dict) else {}
        primary = icons.get("CFBundlePrimaryIcon")
        primary = dict(primary) if isinstance(primary, dict) else {}
        for hint in _FLAT_ICON_HINTS:
            primary.pop(hint, None)
        primary["CFBundleIconName"] = name
        if has_loose_icons:
            files = defaults["CFBundlePrimaryIcon"]["CFBundleIconFiles"]
            primary["CFBundleIconFiles"] = ["Cloak" + file for file in files]
        else:
            primary.pop("CFBundleIconFiles", None)
        icons["CFBundlePrimaryIcon"] = primary
        info[key] = icons
    for hint in _FLAT_ICON_HINTS:
        info.pop(hint, None)
    if "CFBundleIconName" in info:
        info["CFBundleIconName"] = name
    for key, value in (("CFBundleIconFile", "CloakAppIcon60x60"), ("CFBundleIconFiles", ["CloakAppIcon60x60"])):
        if key in info:
            if has_loose_icons:
                info[key] = value
            else:
                del info[key]


def prepare_template_icon(template: Path, target: Path) -> NativeIcon | None:
    """Prepare a localized archive edit without reading template executable bytes."""
    name, donor = _read_icon_catalog(template)
    if not name or donor is None:
        return None
    native = prepare_preset_icon(IconCatalog(donor, name), target)
    if native is None:
        return None
    try:
        isolated = copy_catalog_icon(donor, None, name, "")
    except (ValueError, KeyError, IndexError, struct.error):
        return native
    return replace(native, portable=IconCatalog(isolated.data, isolated.name)) if isolated else native


def prepare_preset_icon(catalog: IconCatalog, target: Path) -> NativeIcon | None:
    """Merge a stored icon catalog into the current IPA."""
    current_name, destination = _read_icon_catalog(target)
    try:
        return copy_catalog_icon(catalog.data, destination, catalog.name, current_name)
    except (ValueError, KeyError, IndexError, struct.error) as exc:
        raise IpaError("The icon catalog could not be merged into this IPA.") from exc


def patch_ipa(
    ipa_path: str | Path,
    output_path: str | Path,
    options: PatchOptions,
    on_progress: Callable[[int, str], None] | None = None,
) -> PatchResult:
    """Apply ``options`` to ``ipa_path`` and write the result to ``output_path``.

    ``output_path`` may equal ``ipa_path``; the archive is written to a
    temporary file first and atomically moved into place.
    """
    src = Path(ipa_path)
    dst = Path(output_path)
    summary: list[str] = []

    app_name = _clean(options.app_name)
    new_bundle_id = _clean(options.bundle_id)
    version = _clean(options.version)
    build_number = _clean(options.build_number)
    min_os = _clean(options.minimum_os_version)

    if new_bundle_id and not _BUNDLE_ID_RE.match(new_bundle_id):
        raise IpaError(
            f"Invalid bundle identifier {new_bundle_id!r}: use letters, digits, '-' and '.' "
            "(e.g. com.example.app)"
        )

    _report(on_progress, 0, "Reading archive")
    icons: dict[str, bytes] = {}
    if options.icon_path:
        _report(on_progress, 2, "Rendering app icons")
        icons = _render_icons(Path(options.icon_path))

    with _open_zip(src) as zin:
        infos = zin.infolist()
        names = [i.filename for i in infos]
        app_dir = _find_app_dir(names)
        info_name = app_dir + "Info.plist"
        info = _load_plist(zin.read(info_name), info_name)
        old_bundle_id = _as_str(info.get("CFBundleIdentifier"))
        executable = _as_str(info.get("CFBundleExecutable"))
        _report(on_progress, 8, f"Found {app_dir}")
        if _detect_encryption(zin, names, app_dir, info):
            summary.append(
                "Warning: the app binary is FairPlay-encrypted; the patched .ipa will not "
                "launch until it is replaced with a decrypted build"
            )

        replacements: dict[str, bytes] = {}
        removed: set[str] = set()

        # --- Rename (2.3) -------------------------------------------------- #
        if app_name:
            for key in _NAME_KEYS:
                info[key] = app_name
            localized = 0
            updates = {k: app_name for k in _NAME_KEYS}
            strings_re = re.compile(re.escape(app_dir) + r"[^/]+\.lproj/InfoPlist\.strings$")
            for name in names:
                if not strings_re.match(name):
                    continue
                try:
                    new_data, changed = update_strings_file(zin.read(name), updates)
                except (ValueError, UnicodeError, plistlib.InvalidFileException) as exc:
                    summary.append(f"Warning: left {name[len(app_dir):]} unchanged ({exc})")
                    continue
                if changed:
                    replacements[name] = new_data
                    localized += 1
            summary.append(
                f"App name set to '{app_name}'"
                + (f" (Info.plist + {localized} localization(s))" if localized else "")
            )

        # --- Extensions (2.4 / 2.6) ---------------------------------------- #
        ext_prefixes = (app_dir + "PlugIns/", app_dir + "Watch/")
        if options.strip_extensions:
            n_plugins = len(_bundle_dirs(names, ext_prefixes[0], ".appex"))
            n_watch = len(_bundle_dirs(names, ext_prefixes[1], ".app"))
            removed.update(n for n in names if n.startswith(ext_prefixes))
            if n_plugins or n_watch:
                summary.append(
                    f"Stripped {n_plugins} app extension(s) and {n_watch} Watch app(s)"
                )
            else:
                summary.append("No app extensions or Watch apps to strip")

        # --- Bundle identifier (2.4) --------------------------------------- #
        if new_bundle_id and new_bundle_id != old_bundle_id:
            info["CFBundleIdentifier"] = new_bundle_id
            summary.append(f"Bundle ID changed: {old_bundle_id or '(none)'} -> {new_bundle_id}")
            if not options.strip_extensions:
                nested_re = re.compile(
                    re.escape(app_dir)
                    + r"(?:PlugIns/([^/]+\.appex)|Watch/([^/]+\.app)"
                    + r"|Watch/[^/]+\.app/PlugIns/([^/]+\.appex))/Info\.plist$"
                )
                for name in names:
                    m = nested_re.match(name)
                    if not m:
                        continue
                    dir_name = next(g for g in m.groups() if g)
                    nested = _load_plist(zin.read(name), name)
                    _patch_nested_plist(nested, dir_name, old_bundle_id, new_bundle_id)
                    replacements[name] = _dump_binary_plist(nested)
                    summary.append(
                        f"  {name[len(app_dir):-len('/Info.plist')]}: "
                        f"{nested['CFBundleIdentifier']}"
                    )
        elif new_bundle_id:
            summary.append("Bundle ID unchanged (same as original)")

        # --- Simple Info.plist options (2.6) ------------------------------- #
        if version:
            info["CFBundleShortVersionString"] = version
            summary.append(f"Version set to {version}")
        if build_number:
            info["CFBundleVersion"] = build_number
            summary.append(f"Build number set to {build_number}")
        if min_os:
            info["MinimumOSVersion"] = min_os
            summary.append(f"Minimum iOS version set to {min_os}")
        if options.enable_file_sharing:
            info["UIFileSharingEnabled"] = True
            info["LSSupportsOpeningDocumentsInPlace"] = True
            summary.append("Files app sharing enabled")
        if options.remove_supported_devices:
            if info.pop("UISupportedDevices", None) is not None:
                summary.append("Removed UISupportedDevices restriction")
            else:
                summary.append("UISupportedDevices not present")

        # --- Icon (2.5) ---------------------------------------------------- #
        native_icon = options.native_icon
        if native_icon is not None:
            replacements[app_dir + "Assets.car"] = native_icon.data
            _point_primary_icon_at_catalog(info, native_icon.name, has_loose_icons=bool(icons))
            for filename, data in icons.items():
                replacements[app_dir + "Cloak" + filename] = data
            summary.append("Copied layered template icon" if native_icon.layered else "Copied template icon appearances")
        elif icons:
            for key in ("CFBundleIconName", "CFBundleIconFile", "CFBundleIconFiles"):
                info.pop(key, None)
            info["CFBundleIcons"] = copy.deepcopy(_ICONS_IPHONE)
            info["CFBundleIcons~ipad"] = copy.deepcopy(_ICONS_IPAD)
            for filename, data in icons.items():
                replacements[app_dir + filename] = data
            summary.append(
                f"App icon replaced ({len(icons)} sizes"
                + ("; Assets.car kept" if (app_dir + "Assets.car") in names else "")
                + ")"
            )

        # --- Code signature (2.6) ------------------------------------------ #
        if options.strip_code_signature:
            # Any entry with a `_CodeSignature` directory component in its path.
            sig = [
                n for n in names
                if n.startswith(app_dir) and "_CodeSignature" in n[len(app_dir):].split("/")[:-1]
            ]
            sig_dirs = {n[: n.index("_CodeSignature/") + len("_CodeSignature/")]
                        for n in sig if n not in removed}
            removed.update(sig)
            if sig_dirs:
                summary.append(f"Removed {len(sig_dirs)} _CodeSignature folder(s)")

        replacements[info_name] = _dump_binary_plist(info)

        _report(on_progress, 12, "Writing patched archive")
        _write_archive(
            zin, infos, dst, replacements, removed,
            app_dir=app_dir, executable=executable, on_progress=on_progress,
        )

    _report(on_progress, 100, "Done")
    if not summary:
        summary.append("No changes requested; archive repackaged")
    return PatchResult(output_path=dst, summary=summary)


# --------------------------------------------------------------------------- #
# Archive writer (SPEC 2.7)
# --------------------------------------------------------------------------- #


def _clone_info(src: zipfile.ZipInfo, exec_path: str) -> zipfile.ZipInfo:
    """Copy name/date/permissions of ``src``; drop stale extra fields/sizes."""
    zi = zipfile.ZipInfo(src.filename, date_time=src.date_time)
    zi.comment = src.comment
    mode = _unix_mode(src) if src.create_system == 3 else 0
    if not stat.S_IFMT(mode):
        # Entry came from a non-Unix zipper: synthesise sensible permissions.
        if src.is_dir():
            mode = _S_IFMT_DIR
        else:
            mode = (mode & 0o7777 or 0o644) | stat.S_IFREG
    if src.filename == exec_path and stat.S_ISREG(mode):
        mode |= 0o111  # the Mach-O must stay executable
    zi.create_system = 3
    zi.external_attr = (mode << 16) | (src.external_attr & 0xFFFF)
    if src.is_dir():
        zi.external_attr |= 0x10  # MS-DOS directory flag
        zi.compress_type = zipfile.ZIP_STORED
    elif src.compress_type in (zipfile.ZIP_STORED, zipfile.ZIP_DEFLATED):
        zi.compress_type = src.compress_type
    else:
        zi.compress_type = zipfile.ZIP_DEFLATED
    return zi


def _new_file_info(name: str) -> zipfile.ZipInfo:
    zi = zipfile.ZipInfo(name, date_time=time.localtime(time.time())[:6])
    zi.create_system = 3
    zi.external_attr = _S_IFMT_FILE << 16
    zi.compress_type = zipfile.ZIP_DEFLATED
    return zi


def _write_archive(
    zin: zipfile.ZipFile,
    infos: list[zipfile.ZipInfo],
    dst: Path,
    replacements: dict[str, bytes],
    removed: set[str],
    *,
    app_dir: str,
    executable: str,
    on_progress: ProgressCallback | None,
) -> None:
    dst.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(prefix=f".{dst.name}.", suffix=".tmp", dir=dst.parent)
    os.close(fd)
    exec_path = app_dir + executable if executable else ""
    pending = dict(replacements)
    seen: set[str] = set()
    try:
        with zipfile.ZipFile(tmp_name, "w", zipfile.ZIP_DEFLATED, allowZip64=True) as zout:
            zout.comment = zin.comment
            total = max(1, len(infos))
            last_pct = -1
            for idx, src in enumerate(infos):
                name = src.filename
                if name in removed or name in seen:
                    continue
                seen.add(name)
                zi = _clone_info(src, exec_path)
                if name in pending:
                    zout.writestr(zi, pending.pop(name))
                elif src.is_dir():
                    zout.writestr(zi, b"")
                else:
                    zi.file_size = src.file_size  # lets zipfile pick zip64 up front
                    with zin.open(src) as fin, zout.open(zi, "w", force_zip64=src.file_size > 0x7FFFFFFF) as fout:
                        shutil.copyfileobj(fin, fout, 1024 * 1024)
                pct = 12 + int(83 * (idx + 1) / total)
                if pct != last_pct:
                    last_pct = pct
                    _report(on_progress, pct, f"Writing {name}")
            for name, data in pending.items():  # newly added files (icons)
                if name not in removed:
                    zout.writestr(_new_file_info(name), data)
        _report(on_progress, 98, "Finalizing")
        # mkstemp creates 0600 files; give the result normal file permissions.
        os.chmod(tmp_name, stat.S_IMODE(dst.stat().st_mode) if dst.exists() else 0o644)
        os.replace(tmp_name, dst)
    except BaseException:
        try:
            os.unlink(tmp_name)
        except OSError:
            pass
        raise
