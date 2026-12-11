"""Synthetic ``.ipa`` builders shared by the Python test suite.

Importing this module also puts ``python/`` on ``sys.path`` so the tests can
``import ios_cloak`` without installing the package.
"""

from __future__ import annotations

import codecs
import datetime as _dt
import io
import plistlib
import stat
import struct
import sys
import zipfile
from pathlib import Path

PYTHON_DIR = Path(__file__).resolve().parents[2] / "python"
if str(PYTHON_DIR) not in sys.path:
    sys.path.insert(0, str(PYTHON_DIR))

from PIL import Image  # noqa: E402

APP = "Payload/Chess.app/"
OLD_ID = "com.example.chess"
EXEC_MODE = stat.S_IFREG | 0o755
FILE_MODE = stat.S_IFREG | 0o644
DIR_MODE = stat.S_IFDIR | 0o755

LC_SEGMENT_64 = 0x19
LC_ENCRYPTION_INFO = 0x21
LC_ENCRYPTION_INFO_64 = 0x2C


def make_macho(cryptid: int | None = None, *, is64: bool = True, big_endian: bool = False) -> bytes:
    """Minimal Mach-O executable, optionally with an LC_ENCRYPTION_INFO(_64) command."""
    e = ">" if big_endian else "<"
    commands = [struct.pack(e + "II", LC_SEGMENT_64, 72) + b"\x00" * 64]
    if cryptid is not None:
        if is64:
            commands.append(struct.pack(e + "IIIIII", LC_ENCRYPTION_INFO_64, 24, 0x4000, 0x8000, cryptid, 0))
        else:
            commands.append(struct.pack(e + "IIIII", LC_ENCRYPTION_INFO, 20, 0x1000, 0x2000, cryptid))
    body = b"".join(commands)
    magic = 0xFEEDFACF if is64 else 0xFEEDFACE
    header = struct.pack(e + "IiiIIII", magic, 0x0100000C, 0, 2, len(commands), len(body), 0)
    if is64:
        header += b"\x00" * 4
    return header + body + bytes(range(256)) * 8


def make_fat(slices: list[bytes], *, fat64: bool = False, align: int = 0x4000) -> bytes:
    """Fat/universal Mach-O wrapping ``slices`` at ``align``-aligned offsets."""
    header = struct.pack(">II", 0xCAFEBABF if fat64 else 0xCAFEBABE, len(slices))
    arch_size = 32 if fat64 else 20
    offset = align
    archs, payload = b"", b""
    for data in slices:
        if fat64:
            archs += struct.pack(">iiQQII", 0x0100000C, 0, offset, len(data), 14, 0)
        else:
            archs += struct.pack(">iiIII", 0x0100000C, 0, offset, len(data), 14)
        padded = data + b"\x00" * (-len(data) % align)
        payload += padded
        offset += len(padded)
    head = header + archs
    assert len(head) <= align and len(archs) == arch_size * len(slices)
    return head + b"\x00" * (align - len(head)) + payload


MACHO = make_macho()
ASSETS_CAR = b"BOMStore" + bytes(reversed(range(256))) * 16

FR_STRINGS = (
    "/* Localized versions of Info.plist keys */\n"
    '"CFBundleDisplayName" = "Échecs";\n'
    "// camera usage\n"
    'NSCameraUsageDescription = "La caméra \\"scanne\\" le plateau";\n'
)
JA_STRINGS = (
    '"CFBundleDisplayName" = "チェス";\n'
    '"CFBundleName" = "チェス";\n'
    '"NSCameraUsageDescription" = "カメラ";\n'
)
ES_STRINGS = '"CFBundleName" = "Ajedrez";\n"NSCameraUsageDescription" = "Cámara";\n'
IT_STRINGS = '"NSCameraUsageDescription" = "Fotocamera";\n'


def png_bytes(size=(60, 60), color=(255, 0, 0, 255), mode="RGBA") -> bytes:
    buf = io.BytesIO()
    Image.new(mode, size, color).save(buf, format="PNG")
    return buf.getvalue()


def main_info(**overrides) -> dict:
    info = {
        "CFBundleIdentifier": OLD_ID,
        "CFBundleDisplayName": "Chess",
        "CFBundleName": "Chess",
        "CFBundleExecutable": "Chess",
        "CFBundleShortVersionString": "1.2.3",
        "CFBundleVersion": "45",
        "MinimumOSVersion": "14.0",
        "CFBundleIconName": "AppIcon",
        "CFBundleIcons": {
            "CFBundlePrimaryIcon": {
                "CFBundleIconName": "AppIcon",
                "CFBundleIconFiles": ["AppIcon60x60"],
            }
        },
        "UISupportedDevices": ["iPhone14,2", "iPhone14,3"],
        "UIDeviceFamily": [1, 2],
        "UIRequiredDeviceCapabilities": ["arm64"],
        "LSRequiresIPhoneOS": True,
        "UIStatusBarHidden": False,
        "CustomInteger": 42,
        "CustomFloat": 1.5,
        "CustomData": b"\x00\x01\x02\xff",
        "CustomDate": _dt.datetime(2021, 3, 4, 5, 6, 7),
        "CustomNested": {"Inner": [1, "two", {"three": True}]},
    }
    info.update(overrides)
    return info


def default_lproj() -> dict[str, bytes]:
    return {
        "en.lproj": plistlib.dumps(
            {"CFBundleDisplayName": "Chess", "NSCameraUsageDescription": "Scan the board"},
            fmt=plistlib.FMT_BINARY,
        ),
        "de.lproj": plistlib.dumps(
            {"CFBundleName": "Schach", "NSCameraUsageDescription": "Kamera"},
            fmt=plistlib.FMT_XML,
        ),
        "fr.lproj": FR_STRINGS.encode("utf-8"),
        "ja.lproj": codecs.BOM_UTF16_LE + JA_STRINGS.encode("utf-16-le"),
        "es.lproj": ES_STRINGS.encode("utf-16-be"),  # BOM-less UTF-16
        "it.lproj": IT_STRINGS.encode("utf-8"),
    }


def build_ipa(
    path: Path,
    *,
    info: dict | None = None,
    info_format=plistlib.FMT_BINARY,
    lproj: dict[str, bytes] | None = None,
    plugins: bool = True,
    watch: bool = True,
    assets_car: bool = True,
    code_signature: bool = True,
    loose_icon: bytes | None = None,
    executable: bytes = MACHO,
    create_system: int = 3,
    dir_entries: bool = True,
    extra: dict[str, bytes] | None = None,
) -> Path:
    """Write a realistic-looking synthetic ``.ipa`` to ``path``."""
    entries: list[tuple[str, bytes, int]] = []

    def d(name: str) -> None:
        if dir_entries:
            entries.append((name, b"", DIR_MODE))

    def f(name: str, data: bytes, mode: int = FILE_MODE) -> None:
        entries.append((name, data, mode))

    def bplist(value: dict) -> bytes:
        return plistlib.dumps(value, fmt=plistlib.FMT_BINARY)

    d("Payload/")
    d(APP)
    f(APP + "Info.plist", plistlib.dumps(info or main_info(), fmt=info_format))
    f(APP + "Chess", executable, EXEC_MODE)
    f(APP + "PkgInfo", b"APPL????")
    f(APP + "embedded.mobileprovision", b"fake-provision")
    if assets_car:
        f(APP + "Assets.car", ASSETS_CAR)
    if loose_icon is not None:
        f(APP + "AppIcon60x60@2x.png", loose_icon)
    for lang, data in (default_lproj() if lproj is None else lproj).items():
        d(APP + lang + "/")
        f(APP + lang + "/InfoPlist.strings", data)
    d(APP + "Frameworks/")
    d(APP + "Frameworks/Engine.framework/")
    f(APP + "Frameworks/Engine.framework/Engine", MACHO, EXEC_MODE)
    f(APP + "Frameworks/Engine.framework/Info.plist", bplist({"CFBundleIdentifier": "org.engine"}))
    if code_signature:
        d(APP + "_CodeSignature/")
        f(APP + "_CodeSignature/CodeResources", b"<plist>sig</plist>")
        f(APP + "Frameworks/Engine.framework/_CodeSignature/CodeResources", b"sig")

    if plugins:
        widget = APP + "PlugIns/ChessWidget.appex/"
        d(APP + "PlugIns/")
        d(widget)
        f(widget + "Info.plist", bplist({
            "CFBundleIdentifier": OLD_ID + ".widget",
            "CFBundleExecutable": "ChessWidget",
            "NSExtension": {"NSExtensionPointIdentifier": "com.apple.widgetkit-extension"},
        }))
        f(widget + "ChessWidget", MACHO, EXEC_MODE)
        if code_signature:
            f(widget + "_CodeSignature/CodeResources", b"sig")
        share = APP + "PlugIns/Share Ext.appex/"
        d(share)
        f(share + "Info.plist", bplist({
            "CFBundleIdentifier": "com.thirdparty.share",
            "CFBundleExecutable": "Share Ext",
        }))
        f(share + "Share Ext", MACHO, EXEC_MODE)

    if watch:
        wapp = APP + "Watch/ChessWatch.app/"
        wext = wapp + "PlugIns/ChessWatchExt.appex/"
        d(APP + "Watch/")
        d(wapp)
        f(wapp + "Info.plist", bplist({
            "CFBundleIdentifier": OLD_ID + ".watchkitapp",
            "CFBundleExecutable": "ChessWatch",
            "WKCompanionAppBundleIdentifier": OLD_ID,
            "WKWatchKitApp": True,
        }))
        f(wapp + "ChessWatch", MACHO, EXEC_MODE)
        if code_signature:
            f(wapp + "_CodeSignature/CodeResources", b"sig")
        d(wapp + "PlugIns/")
        d(wext)
        f(wext + "Info.plist", bplist({
            "CFBundleIdentifier": OLD_ID + ".watchkitapp.watchkitextension",
            "CFBundleExecutable": "ChessWatchExt",
            "NSExtension": {
                "NSExtensionPointIdentifier": "com.apple.watchkit",
                "NSExtensionAttributes": {"WKAppBundleIdentifier": OLD_ID + ".watchkitapp"},
            },
        }))
        f(wext + "ChessWatchExt", MACHO, EXEC_MODE)

    for name, data in (extra or {}).items():
        f(name, data)
    f("iTunesMetadata.plist", plistlib.dumps({"itemName": "Chess"}))

    with zipfile.ZipFile(path, "w", zipfile.ZIP_DEFLATED) as zf:
        for name, data, mode in entries:
            zi = zipfile.ZipInfo(name, date_time=(2022, 1, 2, 3, 4, 6))
            zi.create_system = create_system
            zi.external_attr = (mode << 16) if create_system == 3 else 0
            if name.endswith("/"):
                zi.external_attr |= 0x10
                zi.compress_type = zipfile.ZIP_STORED
            else:
                zi.compress_type = zipfile.ZIP_DEFLATED
            zf.writestr(zi, data)
    return path


def read_plist(zf: zipfile.ZipFile, name: str) -> dict:
    return plistlib.loads(zf.read(name))


def unix_mode(zf: zipfile.ZipFile, name: str) -> int:
    return zf.getinfo(name).external_attr >> 16
