"""Icon patching from many source formats (WebP, BMP, TIFF, GIF, ICO, JPEG, HEIC, AVIF, JXL)."""

from __future__ import annotations

import builtins
import importlib.util
import io
import tempfile
import unittest
import zipfile
from pathlib import Path
from unittest import mock

import ipa_fixtures as fx
from PIL import Image, features

from ios_cloak import ICON_SPECS, IpaError, PatchOptions, inspect_ipa, patch_ipa
from ios_cloak import core

APP = fx.APP
BLUE = (20, 90, 230)
HAS_HEIF = importlib.util.find_spec("pillow_heif") is not None
HAS_JXL = importlib.util.find_spec("pillow_jxl") is not None


def _pattern(size=(240, 160), alpha=False) -> Image.Image:
    """Wide image: red side bars, BLUE centre square (what a cover crop keeps)."""
    w, h = size
    img = Image.new("RGBA" if alpha else "RGB", size, (255, 0, 0, 255) if alpha else (255, 0, 0))
    box = ((w - h) // 2, 0, (w + h) // 2, h)
    img.paste(BLUE + ((255,) if alpha else ()), box)
    if alpha:  # transparent top-left corner of the centre square -> must become white
        img.paste((0, 0, 0, 0), (box[0], 0, box[0] + h // 4, h // 4))
    return img


def _can_save(fmt: str) -> bool:
    try:
        Image.new("RGB", (16, 16)).save(io.BytesIO(), format=fmt)
        return True
    except Exception:
        return False


class IconFormatTests(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.tmp = Path(self._tmp.name)
        self.src = fx.build_ipa(self.tmp / "Chess.ipa")

    def tearDown(self) -> None:
        self._tmp.cleanup()

    def patch_with(self, icon: Path) -> zipfile.ZipFile:
        out = self.tmp / f"out-{icon.suffix.lstrip('.')}.ipa"
        patch_ipa(self.src, out, PatchOptions(icon_path=icon))
        zf = zipfile.ZipFile(out)
        self.addCleanup(zf.close)
        return zf

    def assert_icons(self, zf: zipfile.ZipFile, *, delta: int = 12, white_corner: bool = False):
        for name, size in ICON_SPECS:
            with self.subTest(icon=name), Image.open(io.BytesIO(zf.read(APP + name))) as im:
                self.assertEqual((im.format, im.mode, im.size), ("PNG", "RGB", (size, size)))
                centre = im.getpixel((size // 2, size // 2))
                for got, want in zip(centre, BLUE):
                    self.assertAlmostEqual(got, want, delta=delta)
                # The red side bars must have been cropped away. (Probe a little
                # inside the border: resampling legitimately blends the edge row.)
                edge = im.getpixel((size - size // 10, size // 2))
                self.assertLess(edge[0], 120, f"red bar survived in {name}: {edge}")
                if white_corner:  # transparent top-left quarter -> flattened onto white
                    self.assertEqual(im.getpixel((size // 8, size // 8)), (255, 255, 255))
        self.assertEqual(zf.read(APP + "Assets.car"), fx.ASSETS_CAR)
        info = fx.read_plist(zf, APP + "Info.plist")
        self.assertNotIn("CFBundleIconName", info)

    def save(self, img: Image.Image, name: str, **kw) -> Path:
        path = self.tmp / name
        img.save(path, **kw)
        return path

    # -- core Pillow formats ------------------------------------------------- #

    def test_webp_lossless_with_alpha(self):
        path = self.save(_pattern(alpha=True), "icon.webp", lossless=True)
        self.assert_icons(self.patch_with(path), delta=2, white_corner=True)

    def test_webp_lossy(self):
        path = self.save(_pattern(), "icon-lossy.webp", quality=90)
        self.assert_icons(self.patch_with(path), delta=20)

    def test_bmp(self):
        self.assert_icons(self.patch_with(self.save(_pattern(), "icon.bmp")), delta=0)

    def test_tiff_with_alpha(self):
        path = self.save(_pattern(alpha=True), "icon.tiff", compression="tiff_lzw")
        self.assert_icons(self.patch_with(path), delta=2, white_corner=True)

    def test_gif_palette_with_transparency(self):
        img = _pattern(alpha=True).convert("RGB").quantize(colors=8)
        # Make the palette entry of the (formerly transparent, now black) corner transparent.
        idx = img.getpixel((40 + 1, 1))
        path = self.tmp / "icon.gif"
        img.save(path, transparency=idx)
        self.assert_icons(self.patch_with(path), delta=6, white_corner=True)

    def test_animated_gif_uses_first_frame(self):
        first = _pattern().quantize(colors=8)
        second = Image.new("RGB", (240, 160), (0, 255, 0)).quantize(colors=8)
        path = self.tmp / "anim.gif"
        first.save(path, save_all=True, append_images=[second], duration=100, loop=0)
        self.assert_icons(self.patch_with(path), delta=6)

    def test_ico_uses_largest_image(self):
        square = _pattern(size=(256, 256))
        square.paste(BLUE, (0, 0, 256, 256))
        path = self.save(square, "icon.ico", sizes=[(16, 16), (64, 64), (256, 256)])
        zf = self.patch_with(path)
        with Image.open(io.BytesIO(zf.read(APP + "AppIcon1024x1024.png"))) as im:
            self.assertEqual(im.getpixel((512, 512)), BLUE)

    def test_jpeg_and_cmyk_jpeg(self):
        self.assert_icons(self.patch_with(self.save(_pattern(), "icon.jpg", quality=95)), delta=12)
        cmyk = self.save(_pattern().convert("CMYK"), "icon-cmyk.jpg", quality=95)
        self.assert_icons(self.patch_with(cmyk), delta=25)

    def test_sixteen_bit_png(self):
        img = Image.new("I;16", (120, 80), 40000)
        path = self.save(img, "gray16.png")
        zf = self.patch_with(path)
        with Image.open(io.BytesIO(zf.read(APP + "AppIcon60x60@2x.png"))) as im:
            self.assertEqual(im.mode, "RGB")

    def test_webp_itunes_artwork_fallback(self):
        buf = io.BytesIO()
        Image.new("RGB", (64, 64), BLUE).save(buf, format="WEBP", lossless=True)
        src = fx.build_ipa(self.tmp / "art.ipa", extra={"iTunesArtwork": buf.getvalue()})
        with Image.open(io.BytesIO(inspect_ipa(src).icon_bytes)) as im:
            self.assertEqual((im.format, im.getpixel((32, 32))), ("PNG", BLUE))

    def test_unknown_format_raises_ipa_error(self):
        path = self.tmp / "icon.heic"
        path.write_bytes(b"\x00\x00\x00\x18ftypheic" + b"\x00" * 64)
        with self.assertRaisesRegex(IpaError, "Could not read icon image icon.heic"):
            patch_ipa(self.src, self.tmp / "o.ipa", PatchOptions(icon_path=path))
        self.assertFalse((self.tmp / "o.ipa").exists())

    def test_supported_extensions(self):
        exts = core.supported_icon_extensions()
        for ext in (".png", ".jpg", ".jpeg", ".webp", ".bmp", ".gif", ".tif", ".tiff", ".ico"):
            self.assertIn(ext, exts)
        if HAS_HEIF:
            self.assertIn(".heic", exts)
        if HAS_JXL:
            self.assertIn(".jxl", exts)

    # -- optional plugins ---------------------------------------------------- #

    @unittest.skipUnless(HAS_HEIF, "pillow-heif not installed")
    def test_heic(self):
        if not _can_save("HEIF"):
            self.skipTest("pillow-heif was built without a HEIF encoder")
        path = self.save(_pattern(alpha=True), "icon.heic", format="HEIF", quality=95)
        self.assertIn("heif", core.register_optional_image_plugins())
        self.assert_icons(self.patch_with(path), delta=25)

    @unittest.skipUnless(HAS_HEIF or features.check("avif"), "no AVIF support")
    def test_avif(self):
        if not _can_save("AVIF"):
            self.skipTest("no AVIF encoder available")
        path = self.save(_pattern(), "icon.avif", format="AVIF", quality=95)
        self.assert_icons(self.patch_with(path), delta=25)

    @unittest.skipUnless(HAS_JXL, "pillow-jxl-plugin not installed")
    def test_jxl(self):
        if not _can_save("JXL"):
            self.skipTest("no JPEG XL encoder available")
        path = self.save(_pattern(), "icon.jxl", format="JXL", lossless=True)
        self.assert_icons(self.patch_with(path), delta=2)


class OptionalPluginRegistrationTests(unittest.TestCase):
    def setUp(self) -> None:
        self._saved = core._optional_plugins
        core._optional_plugins = None
        self.addCleanup(setattr, core, "_optional_plugins", self._saved)

    def test_missing_plugins_are_ignored(self):
        real_import = builtins.__import__

        def no_plugins(name, *args, **kwargs):
            if name in ("pillow_heif", "pillow_jxl"):
                raise ImportError(f"No module named {name!r}")
            return real_import(name, *args, **kwargs)

        with mock.patch("builtins.__import__", no_plugins):
            self.assertEqual(core.register_optional_image_plugins(), ())

    def test_broken_heif_registration_is_ignored(self):
        broken = mock.Mock()
        broken.register_heif_opener.side_effect = OSError("libheif.so: cannot open shared object")
        with mock.patch.dict("sys.modules", {"pillow_heif": broken, "pillow_jxl": None}):
            self.assertEqual(core.register_optional_image_plugins(), ())

    def test_registers_heif_and_legacy_avif(self):
        fake = mock.Mock(spec=["register_heif_opener", "register_avif_opener"])
        with mock.patch.dict("sys.modules", {"pillow_heif": fake, "pillow_jxl": None}):
            self.assertEqual(core.register_optional_image_plugins(), ("heif", "avif"))
            self.assertEqual(core.register_optional_image_plugins(), ("heif", "avif"))  # cached
        fake.register_heif_opener.assert_called_once_with()
        fake.register_avif_opener.assert_called_once_with()

    def test_modern_heif_without_avif_and_jxl(self):
        fake_heif = mock.Mock(spec=["register_heif_opener"])
        with mock.patch.dict("sys.modules", {"pillow_heif": fake_heif, "pillow_jxl": mock.Mock()}):
            self.assertEqual(core.register_optional_image_plugins(), ("heif", "jxl"))

    def test_missing_plugin_hint_in_error(self):
        core._optional_plugins = ()
        with tempfile.TemporaryDirectory() as tmp:
            src = fx.build_ipa(Path(tmp) / "a.ipa")
            for name, hint in (("x.heic", "pillow-heif"), ("x.jxl", "pillow-jxl-plugin")):
                icon = Path(tmp) / name
                icon.write_bytes(b"not decodable")
                with self.subTest(name), self.assertRaisesRegex(IpaError, hint):
                    with mock.patch.object(core, "register_optional_image_plugins", return_value=()):
                        patch_ipa(src, Path(tmp) / "o.ipa", PatchOptions(icon_path=icon))


if __name__ == "__main__":
    unittest.main()
