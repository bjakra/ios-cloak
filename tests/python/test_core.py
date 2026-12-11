"""Tests for ios_cloak.core: inspect_ipa / patch_ipa against SPEC.md Section 2."""

from __future__ import annotations

import codecs
import datetime as dt
import io
import plistlib
import stat
import struct
import tempfile
import unittest
import zipfile
import zlib
from pathlib import Path

import ipa_fixtures as fx
from PIL import Image

from ios_cloak import ICON_SPECS, IpaError, IpaMetadata, PatchOptions, PatchResult, inspect_ipa, patch_ipa
from ios_cloak.core import parse_strings

APP = fx.APP
NEW_ID = "com.custom.chess2"


class IpaTestCase(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.tmp = Path(self._tmp.name)
        self.src = fx.build_ipa(self.tmp / "Chess.ipa")
        self.out = self.tmp / "out.ipa"

    def tearDown(self) -> None:
        self._tmp.cleanup()

    def patch(self, src: Path | None = None, **opts) -> tuple[PatchResult, zipfile.ZipFile]:
        result = patch_ipa(src or self.src, self.out, PatchOptions(**opts))
        zf = zipfile.ZipFile(result.output_path)
        self.addCleanup(zf.close)
        self.assertIsNone(zf.testzip())
        return result, zf

    def icon_file(self, size=(300, 200), color=(0, 0, 255, 255), name="icon.png") -> Path:
        path = self.tmp / name
        Image.new("RGBA", size, color).save(path)
        return path


# --------------------------------------------------------------------------- #
class InspectTests(IpaTestCase):
    def test_metadata_fields(self):
        meta = inspect_ipa(self.src)
        self.assertIsInstance(meta, IpaMetadata)
        self.assertEqual(meta.app_dir, APP)
        self.assertEqual(meta.app_name, "Chess")
        self.assertEqual(meta.bundle_id, fx.OLD_ID)
        self.assertEqual(meta.version, "1.2.3")
        self.assertEqual(meta.build_number, "45")
        self.assertEqual(meta.minimum_os_version, "14.0")
        self.assertEqual(meta.executable_name, "Chess")
        self.assertEqual(meta.plugins_count, 2)
        self.assertEqual(meta.watch_count, 1)
        self.assertTrue(meta.has_assets_car)
        self.assertFalse(meta.file_sharing_enabled)
        self.assertTrue(meta.has_supported_devices)
        self.assertIsNone(meta.icon_bytes)

    def test_counts_without_directory_entries(self):
        src = fx.build_ipa(self.tmp / "nodirs.ipa", dir_entries=False)
        meta = inspect_ipa(src)
        self.assertEqual((meta.plugins_count, meta.watch_count), (2, 1))

    def test_name_falls_back_to_bundle_name(self):
        info = fx.main_info()
        del info["CFBundleDisplayName"]
        src = fx.build_ipa(self.tmp / "a.ipa", info=info, info_format=plistlib.FMT_XML)
        self.assertEqual(inspect_ipa(src).app_name, "Chess")

    def test_loose_png_icon_is_returned(self):
        icon = fx.png_bytes((120, 120), (10, 200, 30, 255))
        src = fx.build_ipa(self.tmp / "icon.ipa", loose_icon=icon)
        self.assertEqual(inspect_ipa(src).icon_bytes, icon)

    def test_cgbi_icon_is_normalized(self):
        cgbi = _make_cgbi_png(4, 3, (200, 40, 10, 255))
        src = fx.build_ipa(self.tmp / "cgbi.ipa", loose_icon=cgbi)
        data = inspect_ipa(src).icon_bytes
        self.assertIsNotNone(data)
        with Image.open(io.BytesIO(data)) as im:
            self.assertEqual(im.size, (4, 3))
            self.assertEqual(im.convert("RGBA").getpixel((2, 1)), (200, 40, 10, 255))

    def test_missing_payload_raises(self):
        bad = self.tmp / "bad.ipa"
        with zipfile.ZipFile(bad, "w") as zf:
            zf.writestr("Payload/readme.txt", "nope")
            zf.writestr("Payload/Chess.app/Nested/Other.app/Info.plist", b"x")
        with self.assertRaisesRegex(IpaError, "Payload/<AppName>.app/Info.plist"):
            inspect_ipa(bad)

    def test_not_a_zip_raises(self):
        bad = self.tmp / "bad.ipa"
        bad.write_bytes(b"definitely not a zip")
        with self.assertRaisesRegex(IpaError, "not a valid .ipa"):
            inspect_ipa(bad)

    def test_missing_file_raises(self):
        with self.assertRaises(IpaError):
            inspect_ipa(self.tmp / "missing.ipa")


# --------------------------------------------------------------------------- #
class RenameTests(IpaTestCase):
    def test_info_plist_names_and_binary_output(self):
        _, zf = self.patch(app_name="Chess 2")
        raw = zf.read(APP + "Info.plist")
        self.assertTrue(raw.startswith(b"bplist00"))
        info = plistlib.loads(raw)
        self.assertEqual(info["CFBundleDisplayName"], "Chess 2")
        self.assertEqual(info["CFBundleName"], "Chess 2")

    def test_binary_plist_strings(self):
        _, zf = self.patch(app_name="Chess 2")
        raw = zf.read(APP + "en.lproj/InfoPlist.strings")
        self.assertTrue(raw.startswith(b"bplist00"))
        self.assertEqual(plistlib.loads(raw), {
            "CFBundleDisplayName": "Chess 2",
            "NSCameraUsageDescription": "Scan the board",
        })

    def test_xml_plist_strings(self):
        _, zf = self.patch(app_name="Chess 2")
        raw = zf.read(APP + "de.lproj/InfoPlist.strings")
        self.assertTrue(raw.lstrip().startswith(b"<?xml"))
        self.assertEqual(plistlib.loads(raw), {
            "CFBundleName": "Chess 2",
            "NSCameraUsageDescription": "Kamera",
        })

    def test_utf8_text_strings_preserves_comments_and_other_keys(self):
        _, zf = self.patch(app_name='Chess "2"')
        text = zf.read(APP + "fr.lproj/InfoPlist.strings").decode("utf-8")
        self.assertEqual(
            text, fx.FR_STRINGS.replace('"Échecs"', '"Chess \\"2\\""')
        )
        self.assertEqual(parse_strings(text), {
            "CFBundleDisplayName": 'Chess "2"',
            "NSCameraUsageDescription": 'La caméra "scanne" le plateau',
        })

    def test_utf16_le_with_bom(self):
        _, zf = self.patch(app_name="Schach Zwei")
        raw = zf.read(APP + "ja.lproj/InfoPlist.strings")
        self.assertTrue(raw.startswith(codecs.BOM_UTF16_LE))
        self.assertEqual(parse_strings(raw[2:].decode("utf-16-le")), {
            "CFBundleDisplayName": "Schach Zwei",
            "CFBundleName": "Schach Zwei",
            "NSCameraUsageDescription": "カメラ",
        })

    def test_utf16_be_without_bom(self):
        _, zf = self.patch(app_name="Ajedrez 2")
        raw = zf.read(APP + "es.lproj/InfoPlist.strings")
        self.assertEqual(raw, fx.ES_STRINGS.replace("Ajedrez", "Ajedrez 2").encode("utf-16-be"))

    def test_strings_without_name_keys_untouched(self):
        _, zf = self.patch(app_name="Chess 2")
        self.assertEqual(zf.read(APP + "it.lproj/InfoPlist.strings"), fx.IT_STRINGS.encode())

    def test_unparseable_strings_left_alone_with_warning(self):
        lproj = {"xx.lproj": b'"CFBundleName" = "unterminated'}
        src = fx.build_ipa(self.tmp / "w.ipa", lproj=lproj)
        result, zf = self.patch(src, app_name="X")
        self.assertEqual(zf.read(APP + "xx.lproj/InfoPlist.strings"), lproj["xx.lproj"])
        self.assertTrue(any(s.startswith("Warning") for s in result.summary))

    def test_xml_info_plist_input(self):
        src = fx.build_ipa(self.tmp / "xml.ipa", info_format=plistlib.FMT_XML)
        _, zf = self.patch(src, app_name="Chess XML")
        info = fx.read_plist(zf, APP + "Info.plist")
        self.assertEqual(info["CFBundleDisplayName"], "Chess XML")


# --------------------------------------------------------------------------- #
class BundleIdTests(IpaTestCase):
    def test_main_and_nested_identifiers(self):
        _, zf = self.patch(bundle_id=NEW_ID)
        main = fx.read_plist(zf, APP + "Info.plist")
        self.assertEqual(main["CFBundleIdentifier"], NEW_ID)

        widget = fx.read_plist(zf, APP + "PlugIns/ChessWidget.appex/Info.plist")
        self.assertEqual(widget["CFBundleIdentifier"], NEW_ID + ".widget")
        self.assertEqual(widget["NSExtension"]["NSExtensionPointIdentifier"],
                         "com.apple.widgetkit-extension")

        share = fx.read_plist(zf, APP + "PlugIns/Share Ext.appex/Info.plist")
        self.assertEqual(share["CFBundleIdentifier"], NEW_ID + ".Share-Ext")

        wapp = fx.read_plist(zf, APP + "Watch/ChessWatch.app/Info.plist")
        self.assertEqual(wapp["CFBundleIdentifier"], NEW_ID + ".watchkitapp")
        self.assertEqual(wapp["WKCompanionAppBundleIdentifier"], NEW_ID)
        self.assertIs(wapp["WKWatchKitApp"], True)

        wext = fx.read_plist(
            zf, APP + "Watch/ChessWatch.app/PlugIns/ChessWatchExt.appex/Info.plist")
        self.assertEqual(wext["CFBundleIdentifier"], NEW_ID + ".watchkitapp.watchkitextension")
        self.assertEqual(wext["NSExtension"]["NSExtensionAttributes"]["WKAppBundleIdentifier"],
                         NEW_ID + ".watchkitapp")

    def test_top_level_wk_app_bundle_identifier(self):
        extra_plist = plistlib.dumps({
            "CFBundleIdentifier": fx.OLD_ID + ".watchkitapp.ext",
            "WKAppBundleIdentifier": fx.OLD_ID + ".watchkitapp",
        }, fmt=plistlib.FMT_BINARY)
        src = fx.build_ipa(self.tmp / "wk.ipa", extra={
            APP + "Watch/Legacy.app/PlugIns/Legacy.appex/Info.plist": extra_plist,
        })
        _, zf = self.patch(src, bundle_id=NEW_ID)
        p = fx.read_plist(zf, APP + "Watch/Legacy.app/PlugIns/Legacy.appex/Info.plist")
        self.assertEqual(p["WKAppBundleIdentifier"], NEW_ID + ".watchkitapp")

    def test_prefix_requires_dot_boundary(self):
        extra_plist = plistlib.dumps({"CFBundleIdentifier": fx.OLD_ID + "extra"})
        src = fx.build_ipa(self.tmp / "b.ipa", extra={
            APP + "PlugIns/Tricky.appex/Info.plist": extra_plist,
        })
        _, zf = self.patch(src, bundle_id=NEW_ID)
        p = fx.read_plist(zf, APP + "PlugIns/Tricky.appex/Info.plist")
        self.assertEqual(p["CFBundleIdentifier"], NEW_ID + ".Tricky")

    def test_frameworks_are_not_touched(self):
        _, zf = self.patch(bundle_id=NEW_ID)
        fw = fx.read_plist(zf, APP + "Frameworks/Engine.framework/Info.plist")
        self.assertEqual(fw["CFBundleIdentifier"], "org.engine")

    def test_same_bundle_id_leaves_extensions_alone(self):
        with zipfile.ZipFile(self.src) as zin:
            before = zin.read(APP + "PlugIns/Share Ext.appex/Info.plist")
        _, zf = self.patch(bundle_id=fx.OLD_ID)
        self.assertEqual(zf.read(APP + "PlugIns/Share Ext.appex/Info.plist"), before)

    def test_invalid_bundle_id_rejected(self):
        for bad in ("com..example", "com example", ".com.x", "com.x.", "ünï.code"):
            with self.subTest(bad=bad), self.assertRaises(IpaError):
                patch_ipa(self.src, self.out, PatchOptions(bundle_id=bad))
        self.assertFalse(self.out.exists())

    def test_strip_extensions_removes_plugins_and_watch(self):
        result, zf = self.patch(bundle_id=NEW_ID, strip_extensions=True)
        names = zf.namelist()
        self.assertFalse([n for n in names if n.startswith((APP + "PlugIns/", APP + "Watch/"))])
        self.assertEqual(fx.read_plist(zf, APP + "Info.plist")["CFBundleIdentifier"], NEW_ID)
        self.assertIn(APP + "Frameworks/Engine.framework/Engine", names)
        self.assertTrue(any("Stripped 2 app extension(s) and 1 Watch app(s)" in s
                            for s in result.summary))

    def test_strip_extensions_without_bundle_change(self):
        _, zf = self.patch(strip_extensions=True)
        self.assertFalse([n for n in zf.namelist() if "/PlugIns/" in n or "/Watch/" in n])
        meta = inspect_ipa(self.out)
        self.assertEqual((meta.plugins_count, meta.watch_count), (0, 0))


# --------------------------------------------------------------------------- #
class IconTests(IpaTestCase):
    def test_icon_files_sizes_and_opaque(self):
        _, zf = self.patch(icon_path=self.icon_file())
        for filename, size in ICON_SPECS:
            with self.subTest(filename=filename):
                data = zf.read(APP + filename)
                with Image.open(io.BytesIO(data)) as im:
                    self.assertEqual(im.format, "PNG")
                    self.assertEqual(im.size, (size, size))
                    self.assertEqual(im.mode, "RGB")
                self.assertEqual(fx.unix_mode(zf, APP + filename), fx.FILE_MODE)
        self.assertEqual(
            [n for n in zf.namelist() if n.startswith(APP + "AppIcon")],
            [APP + f for f, _ in ICON_SPECS],
        )

    def test_info_plist_icon_keys(self):
        info = fx.main_info(CFBundleIconFile="Icon.png", CFBundleIconFiles=["Icon"])
        src = fx.build_ipa(self.tmp / "keys.ipa", info=info)
        _, zf = self.patch(src, icon_path=self.icon_file())
        info = fx.read_plist(zf, APP + "Info.plist")
        for key in ("CFBundleIconName", "CFBundleIconFile", "CFBundleIconFiles"):
            self.assertNotIn(key, info)
        self.assertEqual(info["CFBundleIcons"], {
            "CFBundlePrimaryIcon": {
                "CFBundleIconFiles": ["AppIcon60x60"],
                "UIPrerenderedIcon": True,
            }
        })
        self.assertEqual(info["CFBundleIcons~ipad"], {
            "CFBundlePrimaryIcon": {
                "CFBundleIconFiles": ["AppIcon60x60", "AppIcon76x76", "AppIcon83.5x83.5"],
                "UIPrerenderedIcon": True,
            }
        })

    def test_assets_car_preserved(self):
        _, zf = self.patch(icon_path=self.icon_file())
        self.assertEqual(zf.read(APP + "Assets.car"), fx.ASSETS_CAR)

    def test_transparency_flattened_to_white(self):
        path = self.tmp / "transparent.png"
        im = Image.new("RGBA", (100, 100), (0, 0, 0, 0))
        im.paste((255, 0, 0, 255), (40, 40, 60, 60))
        im.save(path)
        _, zf = self.patch(icon_path=path)
        with Image.open(io.BytesIO(zf.read(APP + "AppIcon1024x1024.png"))) as out:
            self.assertEqual(out.getpixel((5, 5)), (255, 255, 255))
            self.assertEqual(out.getpixel((512, 512)), (255, 0, 0))

    def test_center_crop_cover_fit(self):
        # 300x100: blue | red | green thirds. Cover-fit center crop keeps only red.
        path = self.tmp / "wide.png"
        im = Image.new("RGB", (300, 100), (0, 0, 255))
        im.paste((255, 0, 0), (100, 0, 200, 100))
        im.paste((0, 255, 0), (200, 0, 300, 100))
        im.save(path)
        _, zf = self.patch(icon_path=path)
        with Image.open(io.BytesIO(zf.read(APP + "AppIcon60x60@2x.png"))) as out:
            for xy in ((3, 3), (116, 60), (60, 116), (60, 60)):
                r, g, b = out.getpixel(xy)
                self.assertGreater(r, 240, xy)
                self.assertLess(max(g, b), 15, xy)

    def test_jpeg_and_palette_sources(self):
        jpg = self.tmp / "icon.jpg"
        Image.new("RGB", (64, 64), (10, 20, 30)).save(jpg)
        pal = self.tmp / "pal.png"
        Image.new("P", (64, 64), 0).save(pal, transparency=0)
        for path in (jpg, pal):
            with self.subTest(path=path.name):
                _, zf = self.patch(icon_path=path)
                with Image.open(io.BytesIO(zf.read(APP + "AppIcon60x60@3x.png"))) as out:
                    self.assertEqual(out.mode, "RGB")

    def test_existing_icon_files_replaced_not_duplicated(self):
        src = fx.build_ipa(self.tmp / "dup.ipa", loose_icon=fx.png_bytes())
        _, zf = self.patch(src, icon_path=self.icon_file())
        names = zf.namelist()
        self.assertEqual(names.count(APP + "AppIcon60x60@2x.png"), 1)
        with Image.open(io.BytesIO(zf.read(APP + "AppIcon60x60@2x.png"))) as im:
            self.assertEqual(im.size, (120, 120))

    def test_bad_icon_raises_and_writes_nothing(self):
        bad = self.tmp / "bad.png"
        bad.write_bytes(b"not an image")
        with self.assertRaisesRegex(IpaError, "icon"):
            patch_ipa(self.src, self.out, PatchOptions(icon_path=bad))
        with self.assertRaisesRegex(IpaError, "not found"):
            patch_ipa(self.src, self.out, PatchOptions(icon_path=self.tmp / "nope.png"))
        self.assertFalse(self.out.exists())


# --------------------------------------------------------------------------- #
class OptionTests(IpaTestCase):
    def test_versions_and_flags(self):
        _, zf = self.patch(
            version="2.0", build_number="100", minimum_os_version="15.0",
            enable_file_sharing=True, remove_supported_devices=True,
        )
        info = fx.read_plist(zf, APP + "Info.plist")
        self.assertEqual(info["CFBundleShortVersionString"], "2.0")
        self.assertEqual(info["CFBundleVersion"], "100")
        self.assertEqual(info["MinimumOSVersion"], "15.0")
        self.assertIs(info["UIFileSharingEnabled"], True)
        self.assertIs(info["LSSupportsOpeningDocumentsInPlace"], True)
        self.assertNotIn("UISupportedDevices", info)
        meta = inspect_ipa(self.out)
        self.assertTrue(meta.file_sharing_enabled)
        self.assertFalse(meta.has_supported_devices)

    def test_blank_options_are_ignored(self):
        _, zf = self.patch(app_name="  ", bundle_id="", version=None, build_number="")
        info = fx.read_plist(zf, APP + "Info.plist")
        self.assertEqual(info["CFBundleDisplayName"], "Chess")
        self.assertEqual(info["CFBundleIdentifier"], fx.OLD_ID)
        self.assertEqual(info["CFBundleVersion"], "45")

    def test_value_types_preserved(self):
        _, zf = self.patch(app_name="Typed")
        info = fx.read_plist(zf, APP + "Info.plist")
        expected = fx.main_info()
        for key in ("UIDeviceFamily", "UIRequiredDeviceCapabilities", "CustomNested",
                    "CustomData", "CustomFloat", "UISupportedDevices"):
            self.assertEqual(info[key], expected[key], key)
        self.assertIs(info["LSRequiresIPhoneOS"], True)
        self.assertIs(info["UIStatusBarHidden"], False)
        self.assertIs(type(info["CustomInteger"]), int)
        self.assertIsInstance(info["CustomFloat"], float)
        self.assertIsInstance(info["CustomData"], bytes)
        self.assertEqual(info["CustomDate"], dt.datetime(2021, 3, 4, 5, 6, 7))

    def test_code_signature_stripped_everywhere(self):
        result, zf = self.patch()
        self.assertFalse([n for n in zf.namelist() if "_CodeSignature" in n])
        self.assertIn(APP + "embedded.mobileprovision", zf.namelist())
        self.assertTrue(any("Removed 4 _CodeSignature folder(s)" in s for s in result.summary))

    def test_keep_signature(self):
        _, zf = self.patch(strip_code_signature=False)
        sig = [n for n in zf.namelist() if "_CodeSignature" in n]
        self.assertIn(APP + "_CodeSignature/CodeResources", sig)
        self.assertIn(APP + "PlugIns/ChessWidget.appex/_CodeSignature/CodeResources", sig)

    def test_progress_reported(self):
        calls: list[tuple[int, str]] = []
        patch_ipa(self.src, self.out, PatchOptions(app_name="P"),
                  on_progress=lambda p, m: calls.append((p, m)))
        percents = [p for p, _ in calls]
        self.assertEqual(percents[0], 0)
        self.assertEqual(percents[-1], 100)
        self.assertEqual(percents, sorted(percents))
        self.assertTrue(all(isinstance(m, str) and m for _, m in calls))


# --------------------------------------------------------------------------- #
class ArchiveTests(IpaTestCase):
    def test_permissions_preserved(self):
        _, zf = self.patch(app_name="Perm", bundle_id=NEW_ID)
        for exe in ("Chess", "Frameworks/Engine.framework/Engine",
                    "PlugIns/ChessWidget.appex/ChessWidget",
                    "Watch/ChessWatch.app/ChessWatch"):
            self.assertEqual(fx.unix_mode(zf, APP + exe), fx.EXEC_MODE, exe)
        self.assertEqual(fx.unix_mode(zf, APP + "Info.plist"), fx.FILE_MODE)
        self.assertEqual(fx.unix_mode(zf, APP + "PkgInfo"), fx.FILE_MODE)
        self.assertEqual(fx.unix_mode(zf, APP), fx.DIR_MODE)
        for info in zf.infolist():
            self.assertEqual(info.create_system, 3, info.filename)

    def test_extracted_executable_is_executable(self):
        self.patch()
        dest = self.tmp / "x"
        with zipfile.ZipFile(self.out) as zf:
            for info in zf.infolist():
                path = Path(zf.extract(info, dest))
                mode = info.external_attr >> 16
                if not info.is_dir() and mode:
                    path.chmod(stat.S_IMODE(mode))
        self.assertTrue((dest / APP / "Chess").stat().st_mode & stat.S_IXUSR)

    def test_dos_created_archive_gets_unix_modes(self):
        src = fx.build_ipa(self.tmp / "dos.ipa", create_system=0)
        _, zf = self.patch(src)
        self.assertEqual(fx.unix_mode(zf, APP + "Chess"), fx.EXEC_MODE)
        self.assertEqual(fx.unix_mode(zf, APP + "Info.plist"), fx.FILE_MODE)
        self.assertEqual(fx.unix_mode(zf, APP), fx.DIR_MODE)

    def test_untouched_entries_identical_and_order_kept(self):
        _, zf = self.patch(app_name="Same")
        with zipfile.ZipFile(self.src) as zin:
            src_names = [n for n in zin.namelist() if "_CodeSignature" not in n]
            self.assertEqual(zf.namelist(), src_names)
            for name in (APP + "Chess", APP + "Assets.car", "iTunesMetadata.plist",
                         APP + "embedded.mobileprovision"):
                self.assertEqual(zf.read(name), zin.read(name), name)
                self.assertEqual(zf.getinfo(name).date_time, zin.getinfo(name).date_time)

    def test_in_place_overwrite(self):
        result = patch_ipa(self.src, self.src, PatchOptions(app_name="Inplace"))
        self.assertEqual(result.output_path, self.src)
        self.assertEqual(inspect_ipa(self.src).app_name, "Inplace")
        self.assertEqual(sorted(p.name for p in self.tmp.iterdir()), ["Chess.ipa"])

    def test_output_directory_created(self):
        out = self.tmp / "nested" / "dir" / "o.ipa"
        result = patch_ipa(self.src, out, PatchOptions())
        self.assertEqual(result.output_path, out)
        self.assertTrue(zipfile.is_zipfile(out))
        self.assertTrue(result.summary)

    def test_failed_patch_leaves_no_temp_files(self):
        def boom(percent, message):
            if percent >= 50:
                raise RuntimeError("cancelled")
        with self.assertRaises(RuntimeError):
            patch_ipa(self.src, self.out, PatchOptions(), on_progress=boom)
        self.assertEqual(sorted(p.name for p in self.tmp.iterdir()), ["Chess.ipa"])

    def test_full_roundtrip_matches_inspect(self):
        patch_ipa(self.src, self.out, PatchOptions(
            app_name="Chess 2", bundle_id=NEW_ID, version="9.9", build_number="99",
            minimum_os_version="16.0", icon_path=self.icon_file(),
            enable_file_sharing=True, remove_supported_devices=True,
        ))
        meta = inspect_ipa(self.out)
        self.assertEqual(
            (meta.app_name, meta.bundle_id, meta.version, meta.build_number,
             meta.minimum_os_version, meta.executable_name),
            ("Chess 2", NEW_ID, "9.9", "99", "16.0", "Chess"),
        )
        self.assertTrue(meta.has_assets_car)
        self.assertIsNotNone(meta.icon_bytes)
        with Image.open(io.BytesIO(meta.icon_bytes)) as im:
            # largest PNG matching the declared CFBundleIconFiles (83.5@2x / 60@3x)
            self.assertIn(im.size, [(180, 180), (167, 167)])
            self.assertEqual(im.getpixel((10, 10)), (0, 0, 255))


# --------------------------------------------------------------------------- #
def _make_cgbi_png(width: int, height: int, rgba: tuple[int, int, int, int]) -> bytes:
    """Build an Apple CgBI PNG (BGRA, raw deflate, CgBI chunk) for tests."""
    def chunk(ctype: bytes, body: bytes) -> bytes:
        return (struct.pack(">I", len(body)) + ctype + body
                + struct.pack(">I", zlib.crc32(ctype + body) & 0xFFFFFFFF))

    r, g, b, a = rgba
    row = b"\x00" + bytes([b, g, r, a]) * width
    comp = zlib.compressobj(9, zlib.DEFLATED, -15)
    idat = comp.compress(row * height) + comp.flush()
    ihdr = struct.pack(">IIBBBBB", width, height, 8, 6, 0, 0, 0)
    return (b"\x89PNG\r\n\x1a\n" + chunk(b"CgBI", b"\x50\x00\x20\x06")
            + chunk(b"IHDR", ihdr) + chunk(b"IDAT", idat) + chunk(b"IEND", b""))


if __name__ == "__main__":
    unittest.main()
