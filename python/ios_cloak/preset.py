"""Portable ``.cloakpreset`` (schema v1) presets, interchangeable with the Web App.

A preset is a UTF-8 JSON document::

    {
      "schemaVersion": 1,
      "id": "0b7c4c1e-6f0a-4f43-9a55-6c1d2b0f7e21",
      "presetName": "Chess duplicate",
      "createdAt": "2026-12-11T17:00:00.000Z",
      "fields": {
        "appName": "Chess 2",
        "bundleId": null,
        "bundleIdSuffix": ".dup",
        "version": null,
        "buildNumber": null,
        "minimumOsVersion": null
      },
      "options": {
        "stripExtensions": true,
        "enableFileSharing": null,
        "removeSupportedDevices": null,
        "stripCodeSignature": null
      },
      "iconPngBase64": "iVBORw0KGgo..."
    }

Rules:

* ``null``, a missing key and (for ``fields``) an empty string all mean "not
  set": the preset leaves that setting alone.
* ``bundleIdSuffix`` is appended to the template's bundle identifier
  (``com.example.app`` + ``.dup`` gives ``com.example.app.dup``) unless the ID
  already ends with it. It only applies when ``bundleId`` is not set.
* ``iconPngBase64`` is plain base64 (standard alphabet, padded) of a PNG file
  of at most 8 MB. When reading, a ``data:...;base64,`` prefix is accepted.
* Optional ``iconCatalog`` holds the asset ``name`` and ``carBase64`` for an
  isolated iOS icon catalog of at most 64 MB. The PNG can serve as its preview
  and fallback.
* Writers emit every key above, in this order, normalised exactly like
  ``web/js/preset.js`` (trimmed text, collapsed name whitespace,
  ``createdAt`` re-emitted in ``toISOString()`` form, canonical base64).
  Readers ignore unknown keys and reject a ``schemaVersion`` other than ``1``.
"""

from __future__ import annotations

import base64
import binascii
import io
import json
import math
import os
import re
import sys
import tempfile
import uuid
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from .asset_catalog import IconCatalog
from .core import IpaError, IpaMetadata, PatchOptions, prepare_preset_icon

__all__ = [
    "PRESET_EXTENSION",
    "SCHEMA_VERSION",
    "Preset",
    "PresetError",
    "default_presets_dir",
    "delete_named_preset",
    "icon_file_to_png",
    "list_saved_presets",
    "load_preset",
    "new_preset",
    "preset_from_dict",
    "preset_to_dict",
    "preset_to_patch_options",
    "resolve_bundle_id",
    "save_named_preset",
    "save_preset",
]

# Limits and patterns deliberately mirror web/js/preset.js.
SCHEMA_VERSION = 1
PRESET_EXTENSION = ".cloakpreset"
MAX_ICON_BYTES = 8 * 1024 * 1024
MAX_CATALOG_BYTES = 64 * 1024 * 1024
MAX_PRESET_BYTES = (MAX_ICON_BYTES + MAX_CATALOG_BYTES) * 4 // 3 + 32 * 1024
MAX_NAME_LENGTH = 120
MAX_FIELD_LENGTH = 255
MAX_STORED_ICON_SIDE = 2048

# (dataclass attribute, JSON key) -- order is the serialisation order.
_FIELD_KEYS = (
    ("app_name", "appName"),
    ("bundle_id", "bundleId"),
    ("bundle_id_suffix", "bundleIdSuffix"),
    ("version", "version"),
    ("build_number", "buildNumber"),
    ("minimum_os_version", "minimumOsVersion"),
)
_OPTION_KEYS = (
    ("strip_extensions", "stripExtensions"),
    ("enable_file_sharing", "enableFileSharing"),
    ("remove_supported_devices", "removeSupportedDevices"),
    ("strip_code_signature", "stripCodeSignature"),
)

_NUMERIC_OK = {"version", "buildNumber", "minimumOsVersion"}
_PNG_SIGNATURE = b"\x89PNG\r\n\x1a\n"
_BUNDLE_ID_RE = re.compile(r"^[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)*$")
_SUFFIX_RE = re.compile(r"^\.?[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)*$")
_ID_RE = re.compile(r"^[\w.:-]+$", re.ASCII)
_BASE64_RE = re.compile(r"^[A-Za-z0-9+/]*={0,2}$")
_DATA_URL_RE = re.compile(r"^data:([^;,]*)(;[^,]*)?,", re.IGNORECASE)
_DATE_ONLY_RE = re.compile(r"^\d{4}-\d{2}(-\d{2})?$")


class PresetError(ValueError):
    """Raised for unreadable, invalid or unsupported presets."""


@dataclass
class Preset:
    preset_name: str
    id: str
    created_at: str
    app_name: str | None = None
    bundle_id: str | None = None
    bundle_id_suffix: str | None = None
    version: str | None = None
    build_number: str | None = None
    minimum_os_version: str | None = None
    strip_extensions: bool | None = None
    enable_file_sharing: bool | None = None
    remove_supported_devices: bool | None = None
    strip_code_signature: bool | None = None
    icon_bytes: bytes | None = None
    icon_catalog: IconCatalog | None = None


# --------------------------------------------------------------------------- #
# Construction helpers
# --------------------------------------------------------------------------- #


def _now_iso() -> str:
    """UTC timestamp in the same shape as JavaScript's ``Date#toISOString()``."""
    return datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def new_preset(preset_name: str, **settings: Any) -> Preset:
    """Create a preset with a fresh UUID ``id`` and the current ``created_at``."""
    return Preset(preset_name=preset_name, id=str(uuid.uuid4()), created_at=_now_iso(), **settings)


def icon_file_to_png(path: str | Path) -> bytes:
    """Read any Pillow-supported image and return PNG bytes for ``icon_bytes``.

    Images larger than 2048 px on a side are scaled down to keep presets small;
    patching crops and resizes to at most 1024 px anyway.
    """
    from PIL import Image, ImageOps

    src_path = Path(path)
    try:
        with Image.open(src_path) as src:
            src.load()
            img = ImageOps.exif_transpose(src) or src
            if img.mode not in ("RGB", "RGBA"):
                has_alpha = "A" in img.getbands() or "transparency" in img.info
                img = img.convert("RGBA" if has_alpha else "RGB")
            if max(img.size) > MAX_STORED_ICON_SIDE:
                img = img.copy()
                img.thumbnail((MAX_STORED_ICON_SIDE, MAX_STORED_ICON_SIDE), Image.Resampling.LANCZOS)
            buf = io.BytesIO()
            img.save(buf, format="PNG")
            return buf.getvalue()
    except FileNotFoundError as exc:
        raise PresetError(f"Icon file not found: {src_path}") from exc
    except Exception as exc:
        raise PresetError(f"Could not read icon image {src_path.name}: {exc}") from exc


# --------------------------------------------------------------------------- #
# dict <-> Preset (one normaliser, mirroring web/js/preset.js parsePreset)
# --------------------------------------------------------------------------- #


def _utf16_len(text: str) -> int:
    """String length as JavaScript counts it (UTF-16 code units)."""
    return len(text.encode("utf-16-le")) // 2


def _js_number_to_str(value: float | int) -> str:
    """``String(n)`` for the plain numbers people write in hand-edited JSON."""
    if isinstance(value, float) and value.is_integer() and abs(value) < 1e21:
        return str(int(value))
    return repr(value) if isinstance(value, float) else str(value)


def _norm_name(value: Any) -> str:
    if value is None:
        return "Untitled preset"
    if not isinstance(value, str):
        raise PresetError("Preset name must be text")
    name = re.sub(r"\s+", " ", value).strip()
    if not name:
        return "Untitled preset"
    return name[:MAX_NAME_LENGTH].strip() if len(name) > MAX_NAME_LENGTH else name


def _norm_id(value: Any) -> str:
    if value is None or value == "":
        return str(uuid.uuid4())
    if not isinstance(value, str) or len(value) > 200 or not _ID_RE.match(value):
        raise PresetError("'id' must be a short identifier string")
    return value


def _norm_created_at(value: Any) -> str:
    if value is None or value == "":
        return _now_iso()
    if not isinstance(value, str):
        raise PresetError("'createdAt' must be an ISO 8601 date string")
    text = value.strip()
    if text[-1:] in ("Z", "z"):
        text = text[:-1] + "+00:00"
    try:
        if _DATE_ONLY_RE.match(text):  # JS treats date-only strings as UTC
            parsed = datetime.fromisoformat(text).replace(tzinfo=timezone.utc)
        else:
            parsed = datetime.fromisoformat(text)
            if parsed.tzinfo is None:  # ...and date-times without offset as local time
                parsed = parsed.astimezone()
    except ValueError as exc:
        raise PresetError("'createdAt' must be an ISO 8601 date string") from exc
    utc = parsed.astimezone(timezone.utc)
    return utc.isoformat(timespec="milliseconds").replace("+00:00", "Z")


def _norm_fields(raw: Any) -> dict[str, str | None]:
    fields = {} if raw is None else raw
    if not isinstance(fields, dict):
        raise PresetError("'fields' must be an object")
    out: dict[str, str | None] = {}
    for _attr, key in _FIELD_KEYS:
        value = fields.get(key)
        if value is None:
            out[key] = None
            continue
        # Hand-edited files may write version-like values as JSON numbers.
        if (key in _NUMERIC_OK and isinstance(value, (int, float)) and not isinstance(value, bool)
                and math.isfinite(value)):
            value = _js_number_to_str(value)
        if not isinstance(value, str):
            raise PresetError(f"'fields.{key}' must be text or null")
        value = value.strip()
        if not value:
            out[key] = None
            continue
        if _utf16_len(value) > MAX_FIELD_LENGTH:
            raise PresetError(f"'fields.{key}' is too long (max {MAX_FIELD_LENGTH} characters)")
        if key == "bundleId" and not _BUNDLE_ID_RE.match(value):
            raise PresetError(
                f"Bundle ID {value!r} is invalid. Use letters, digits, hyphens and dots "
                "(e.g. com.example.app)"
            )
        if key == "bundleIdSuffix" and not _SUFFIX_RE.match(value):
            raise PresetError(
                f"Bundle ID suffix {value!r} is invalid (bundleIdSuffix). Use letters, digits, "
                "hyphens and dots (e.g. .clone)"
            )
        out[key] = value
    return out


def _norm_options(raw: Any) -> dict[str, bool | None]:
    options = {} if raw is None else raw
    if not isinstance(options, dict):
        raise PresetError("'options' must be an object")
    out: dict[str, bool | None] = {}
    for _attr, key in _OPTION_KEYS:
        value = options.get(key)
        if value is not None and not isinstance(value, bool):
            raise PresetError(f"'options.{key}' must be true, false or null")
        out[key] = value
    return out


def _norm_icon(value: Any) -> str | None:
    """Validate base64 PNG data; return canonical base64 (padded, no whitespace) or None."""
    if value is None or value == "":
        return None
    if not isinstance(value, str):
        raise PresetError("'iconPngBase64' must be a base64 string or null")
    text = value.strip()
    match = _DATA_URL_RE.match(text)
    if match:
        if not re.search(r";base64", match.group(2) or "", re.IGNORECASE):
            raise PresetError("The preset icon data URL is not base64-encoded")
        text = text[match.end():]
    text = re.sub(r"\s+", "", text)
    if not text:
        return None
    if not _BASE64_RE.match(text) or len(text) % 4 == 1:
        raise PresetError("The preset icon is corrupted (invalid base64 data)")
    if len(text) * 3 / 4 > MAX_ICON_BYTES + 3:
        raise PresetError("The preset icon is too large (over 8 MB)")
    try:
        data = base64.b64decode(text.rstrip("=") + "=" * (-len(text.rstrip("=")) % 4))
    except (binascii.Error, ValueError) as exc:
        raise PresetError("The preset icon is corrupted (invalid base64 data)") from exc
    if len(data) > MAX_ICON_BYTES:
        raise PresetError("The preset icon is too large (over 8 MB)")
    if not data.startswith(_PNG_SIGNATURE):
        raise PresetError("The preset icon is not a PNG image")
    return base64.b64encode(data).decode("ascii")


def _decode_catalog(raw: Any) -> IconCatalog | None:
    if raw is None:
        return None
    if not isinstance(raw, dict) or not isinstance(raw.get("carBase64"), str):
        raise PresetError("'iconCatalog' must contain an icon name and base64 catalog data")
    name = raw.get("name")
    if (not isinstance(name, str) or not name.strip()
            or len(name.encode("utf-16-le", "surrogatepass")) // 2 > MAX_FIELD_LENGTH
            or any(ord(char) < 32 for char in name)):
        raise PresetError("The preset’s icon catalog needs a valid icon name")
    text = re.sub(r"\s+", "", raw["carBase64"])
    if len(text) > ((MAX_CATALOG_BYTES + 2) // 3) * 4:
        raise PresetError("The preset’s icon catalog is too large (over 64 MB)")
    if not text or not _BASE64_RE.fullmatch(text) or ("=" in text and len(text) % 4):
        raise PresetError("The preset’s icon catalog contains invalid base64 data")
    try:
        padded = text if "=" in text else text + "=" * (-len(text) % 4)
        data = base64.b64decode(padded, validate=True)
    except binascii.Error as exc:
        raise PresetError("The preset’s icon catalog contains invalid base64 data") from exc
    if len(data) > MAX_CATALOG_BYTES:
        raise PresetError("The preset’s icon catalog is too large (over 64 MB)")
    if len(data) < 32 or not data.startswith(b"BOMStore"):
        raise PresetError("The preset’s icon catalog is unreadable")
    return IconCatalog(data, name)


def _encode_catalog(catalog: IconCatalog) -> dict[str, str]:
    return {"name": catalog.name, "carBase64": base64.b64encode(catalog.data).decode("ascii")}


def _normalize(data: Any) -> tuple[dict, IconCatalog | None]:
    """Validate a preset JSON value and return its canonical v1 form."""
    if not isinstance(data, dict):
        raise PresetError("Not a valid .cloakpreset file (expected a JSON object)")
    if "schemaVersion" not in data:
        raise PresetError("Not an iOS Cloak preset (missing 'schemaVersion')")
    version = data["schemaVersion"]
    is_number = isinstance(version, (int, float)) and not isinstance(version, bool)
    if not (is_number and version == SCHEMA_VERSION):
        if is_number and version > SCHEMA_VERSION:
            raise PresetError(
                f"Unsupported preset schemaVersion {_js_number_to_str(version)}: it needs a "
                "newer version of iOS Cloak"
            )
        raise PresetError(f"Unsupported preset schemaVersion: {json.dumps(version)}")
    canonical = {
        "schemaVersion": SCHEMA_VERSION,
        "id": _norm_id(data.get("id")),
        "presetName": _norm_name(data.get("presetName")),
        "createdAt": _norm_created_at(data.get("createdAt")),
        "fields": _norm_fields(data.get("fields")),
        "options": _norm_options(data.get("options")),
        "iconPngBase64": _norm_icon(data.get("iconPngBase64")),
    }
    return canonical, _decode_catalog(data.get("iconCatalog"))


def preset_to_dict(preset: Preset) -> dict:
    """Serialise ``preset`` to the canonical ``.cloakpreset`` v1 JSON structure.

    The result is validated and normalised exactly like a loaded file, so it
    equals what the Web App's ``serializePreset`` would produce.
    """
    icon = preset.icon_bytes
    if icon and not icon.startswith(_PNG_SIGNATURE):
        raise PresetError("icon_bytes must be a PNG image (see icon_file_to_png)")
    for attr, _key in _OPTION_KEYS:
        value = getattr(preset, attr)
        if value is not None and not isinstance(value, bool):
            raise PresetError(f"{attr} must be True, False or None")
    catalog = preset.icon_catalog
    if catalog and len(catalog.data) > MAX_CATALOG_BYTES:
        raise PresetError("The preset’s icon catalog is too large (over 64 MB)")
    canonical, catalog = _normalize({
        "schemaVersion": SCHEMA_VERSION,
        "id": preset.id,
        "presetName": preset.preset_name,
        "createdAt": preset.created_at,
        "fields": {key: getattr(preset, attr) for attr, key in _FIELD_KEYS},
        "options": {key: getattr(preset, attr) for attr, key in _OPTION_KEYS},
        "iconPngBase64": base64.b64encode(icon).decode("ascii") if icon else None,
        "iconCatalog": _encode_catalog(catalog) if catalog else None,
    })
    if catalog is not None:
        canonical["iconCatalog"] = _encode_catalog(catalog)
    return canonical


def preset_from_dict(data: Any) -> Preset:
    """Validate a parsed ``.cloakpreset`` JSON value and build a :class:`Preset`."""
    canon, catalog = _normalize(data)
    fields, options = canon["fields"], canon["options"]
    icon = canon["iconPngBase64"]
    return Preset(
        preset_name=canon["presetName"],
        id=canon["id"],
        created_at=canon["createdAt"],
        icon_bytes=base64.b64decode(icon) if icon else None,
        icon_catalog=catalog,
        **{attr: fields[key] for attr, key in _FIELD_KEYS},
        **{attr: options[key] for attr, key in _OPTION_KEYS},
    )


# --------------------------------------------------------------------------- #
# Files
# --------------------------------------------------------------------------- #


def _atomic_write(path: Path, payload: bytes) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp = tempfile.mkstemp(prefix=f".{path.name}.", suffix=".tmp", dir=path.parent)
    try:
        with os.fdopen(fd, "wb") as fh:
            fh.write(payload)
        os.chmod(tmp, 0o644)
        os.replace(tmp, path)
    except BaseException:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise


def _encode(preset: Preset) -> bytes:
    return (json.dumps(preset_to_dict(preset), indent=2, ensure_ascii=False) + "\n").encode("utf-8")


def _reject_constant(name: str) -> Any:
    raise ValueError(f"{name} is not valid JSON")


def load_preset(path: str | Path) -> Preset:
    """Read and validate a ``.cloakpreset`` file."""
    src = Path(path)
    try:
        if src.stat().st_size > MAX_PRESET_BYTES:
            raise PresetError(f"{src.name} is too large to be a preset")
        raw = src.read_bytes()
    except FileNotFoundError as exc:
        raise PresetError(f"Preset file not found: {src}") from exc
    except OSError as exc:
        raise PresetError(f"Could not read preset {src}: {exc}") from exc
    try:
        data = json.loads(raw.decode("utf-8-sig"), parse_constant=_reject_constant)
    except (UnicodeDecodeError, json.JSONDecodeError, ValueError) as exc:
        raise PresetError(f"{src.name} is not valid preset JSON: {exc}") from exc
    return preset_from_dict(data)


def save_preset(preset: Preset, path: str | Path) -> Path:
    """Write ``preset`` as JSON. ``.cloakpreset`` is appended if ``path`` has no suffix.

    Returns the path actually written. The write is atomic.
    """
    dst = Path(path)
    if not dst.suffix:
        dst = dst.with_name(dst.name + PRESET_EXTENSION)
    _atomic_write(dst, _encode(preset))
    return dst


# --------------------------------------------------------------------------- #
# Applying a preset
# --------------------------------------------------------------------------- #


def resolve_bundle_id(preset: Preset, template_bundle_id: str | None) -> str | None:
    """The bundle ID a preset asks for (same rules as the Web App).

    * ``bundle_id`` wins when set.
    * Otherwise ``template_bundle_id + bundle_id_suffix``, left unchanged if the
      template ID already ends with the suffix, so re-applying a preset to
      its own output does not stack suffixes.
    * Without a suffix or a known template ID: ``None`` (keep the bundle ID).
    """
    bundle_id = (preset.bundle_id or "").strip()
    if bundle_id:
        return bundle_id
    suffix = (preset.bundle_id_suffix or "").strip()
    base = (template_bundle_id or "").strip()
    if not suffix or not base:
        return None
    candidate = base if base.endswith(suffix) else base + suffix
    if not _BUNDLE_ID_RE.match(candidate):
        raise PresetError(
            f"Applying the suffix {suffix!r} to {base} gives an invalid bundle ID ({candidate})"
        )
    return candidate


def preset_to_patch_options(
    preset: Preset,
    metadata: IpaMetadata | None = None,
    icon_out_path: Path | None = None,
    *,
    target_ipa: Path | None = None,
) -> PatchOptions:
    """Turn ``preset`` into :class:`PatchOptions` for :func:`ios_cloak.patch_ipa`.

    * ``bundle_id_suffix`` is resolved against ``metadata.bundle_id`` when the
      preset has no explicit ``bundle_id`` (see :func:`resolve_bundle_id`).
      Without metadata the bundle ID is left unchanged, as in the Web App.
    * ``icon_bytes`` is written to ``icon_out_path`` (if given) and used as the
      icon. Without ``icon_out_path`` the preset's icon is not applied.
    * A stored icon catalog is merged into ``target_ipa`` when supplied.
    * Unset (``None``) options fall back to the :class:`PatchOptions` defaults.
    """
    template_id = metadata.bundle_id if metadata is not None else None
    options = PatchOptions(
        app_name=preset.app_name,
        bundle_id=resolve_bundle_id(preset, template_id),
        version=preset.version,
        build_number=preset.build_number,
        minimum_os_version=preset.minimum_os_version,
    )
    for attr, _key in _OPTION_KEYS:
        value = getattr(preset, attr)
        if value is not None:
            setattr(options, attr, value)
    if preset.icon_bytes and icon_out_path is not None:
        icon_path = Path(icon_out_path)
        icon_path.parent.mkdir(parents=True, exist_ok=True)
        icon_path.write_bytes(preset.icon_bytes)
        options.icon_path = icon_path
    if preset.icon_catalog is not None and target_ipa is not None:
        try:
            options.native_icon = prepare_preset_icon(preset.icon_catalog, target_ipa)
            if options.native_icon is None:
                raise IpaError("The saved catalog has no matching icon.")
        except IpaError as exc:
            if options.icon_path is None:
                raise PresetError(str(exc)) from exc
    return options


# --------------------------------------------------------------------------- #
# Local preset library
# --------------------------------------------------------------------------- #


def default_presets_dir() -> Path:
    """Per-user preset folder.

    * Windows: ``%APPDATA%\\ios-cloak\\presets``
    * Linux/macOS: ``$XDG_CONFIG_HOME/ios-cloak/presets`` (normally
      ``~/.config/ios-cloak/presets``)
    """
    if sys.platform == "win32":
        appdata = os.environ.get("APPDATA")
        base = Path(appdata) if appdata else Path.home() / "AppData" / "Roaming"
    else:
        xdg = os.environ.get("XDG_CONFIG_HOME")
        base = Path(xdg) if xdg and os.path.isabs(xdg) else Path.home() / ".config"
    return base / "ios-cloak" / "presets"


def _presets_dir(presets_dir: str | Path | None) -> Path:
    return Path(presets_dir) if presets_dir is not None else default_presets_dir()


def _check_id(preset_id: str) -> str:
    if not isinstance(preset_id, str) or not preset_id or len(preset_id) > 200 \
            or not _ID_RE.match(preset_id):
        raise PresetError(f"Invalid preset id {preset_id!r}")
    return preset_id


def _library_file(directory: Path, preset_id: str) -> Path:
    """``<id>.cloakpreset``; '.' and ':' are percent-encoded (injective, path-safe)."""
    safe = "".join(
        c if c.isascii() and (c.isalnum() or c in "_-") else f"%{ord(c):02X}"
        for c in _check_id(preset_id)
    )
    return directory / (safe + PRESET_EXTENSION)


def _iter_preset_files(directory: Path):
    if not directory.is_dir():
        return
    for path in sorted(directory.glob("*" + PRESET_EXTENSION)):
        if not path.is_file():
            continue
        try:
            yield path, load_preset(path)
        except PresetError:
            continue  # skip unreadable / foreign files


def list_saved_presets(presets_dir: str | Path | None = None) -> list[Preset]:
    """All valid presets in the library, sorted by name (invalid files are skipped).

    If several files share an ``id``, the most recently modified one wins.
    """
    by_id: dict[str, tuple[float, Preset]] = {}
    for path, preset in _iter_preset_files(_presets_dir(presets_dir)):
        mtime = path.stat().st_mtime
        if preset.id not in by_id or mtime > by_id[preset.id][0]:
            by_id[preset.id] = (mtime, preset)
    presets = [p for _, p in by_id.values()]
    presets.sort(key=lambda p: (p.preset_name.casefold(), p.created_at, p.id))
    return presets


def save_named_preset(preset: Preset, presets_dir: str | Path | None = None) -> Path:
    """Save ``preset`` into the library as ``<id>.cloakpreset`` (replacing any old copy)."""
    target = _library_file(_presets_dir(presets_dir), preset.id)
    _atomic_write(target, _encode(preset))
    return target


def delete_named_preset(preset_id: str, presets_dir: str | Path | None = None) -> bool:
    """Delete the library preset with ``preset_id``. Returns ``False`` if none existed."""
    directory = _presets_dir(presets_dir)
    deleted = False
    canonical = _library_file(directory, preset_id)
    if canonical.is_file():
        canonical.unlink()
        deleted = True
    # Also remove copies saved under other file names (e.g. imported files).
    for path, preset in list(_iter_preset_files(directory)):
        if preset.id == preset_id:
            path.unlink()
            deleted = True
    return deleted

