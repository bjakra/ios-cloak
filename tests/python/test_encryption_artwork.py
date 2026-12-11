"""Tests for FairPlay encryption detection and iTunesArtwork icon fallback."""

from __future__ import annotations

import io
import tempfile
import unittest
from pathlib import Path

import ipa_fixtures as fx
from PIL import Image

from ios_cloak import PatchOptions, inspect_ipa, patch_ipa
from ios_cloak.core import macho_is_encrypted

APP = fx.APP


def _image_bytes(fmt: str, size=(512, 512), color=(10, 120, 240), mode="RGB", **save) -> bytes:
    buf = io.BytesIO()
    Image.new(mode, size, color).save(buf, format=fmt, **save)
    return buf.getvalue()


class MachOEncryptionTests(unittest.TestCase):
    def check(self, data: bytes) -> bool:
        return macho_is_encrypted(io.BytesIO(data))

    def test_thin_variants(self):
        cases = [
            (fx.make_macho(), False),
            (fx.make_macho(cryptid=0), False),
            (fx.make_macho(cryptid=1), True),
            (fx.make_macho(cryptid=1, is64=False), True),
            (fx.make_macho(cryptid=0, is64=False), False),
            (fx.make_macho(cryptid=1, big_endian=True), True),
            (fx.make_macho(cryptid=1, is64=False, big_endian=True), True),
        ]
        for data, expected in cases:
            with self.subTest(expected=expected, head=data[:4].hex()):
                self.assertIs(self.check(data), expected)

    def test_fat_variants(self):
        plain, enc = fx.make_macho(cryptid=0), fx.make_macho(cryptid=1)
        enc32 = fx.make_macho(cryptid=1, is64=False)
        for fat64 in (False, True):
            with self.subTest(fat64=fat64):
                self.assertFalse(self.check(fx.make_fat([plain, plain], fat64=fat64)))
                self.assertTrue(self.check(fx.make_fat([plain, enc], fat64=fat64)))
                self.assertTrue(self.check(fx.make_fat([enc32, plain], fat64=fat64)))

    def test_garbage_and_truncated(self):
        for data in (b"", b"\x00" * 3, b"not a mach-o at all", fx.make_macho(cryptid=1)[:30],
                     b"\xca\xfe\xba\xbe\x00\x00\x00\x00", b"\xca\xfe\xba\xbe\xff\xff\xff\xff"):
            with self.subTest(data=data[:8]):
                self.assertFalse(self.check(data))


class IpaEncryptionTests(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.tmp = Path(self._tmp.name)

    def tearDown(self) -> None:
        self._tmp.cleanup()

    def build(self, name: str = "a.ipa", **kw) -> Path:
        return fx.build_ipa(self.tmp / name, **kw)

    def test_decrypted_by_default(self):
        self.assertFalse(inspect_ipa(self.build()).is_encrypted)

    def test_sinf_marks_encrypted(self):
        src = self.build(extra={APP + "SC_Info/Chess.sinf": b"\x00sinf"})
        self.assertTrue(inspect_ipa(src).is_encrypted)

    def test_nested_sinf_elsewhere_is_ignored(self):
        src = self.build(extra={APP + "Resources/SC_Info/Chess.sinf": b"x"})
        self.assertFalse(inspect_ipa(src).is_encrypted)

    def test_encrypted_thin_and_fat_executables(self):
        for label, exe in (
            ("thin", fx.make_macho(cryptid=1)),
            ("fat", fx.make_fat([fx.make_macho(cryptid=0), fx.make_macho(cryptid=1)])),
        ):
            with self.subTest(label):
                self.assertTrue(inspect_ipa(self.build(f"{label}.ipa", executable=exe)).is_encrypted)

    def test_cryptid_zero_is_decrypted(self):
        exe = fx.make_fat([fx.make_macho(cryptid=0), fx.make_macho(cryptid=0, is64=False)], fat64=True)
        self.assertFalse(inspect_ipa(self.build(executable=exe)).is_encrypted)

    def test_patch_warns_but_still_patches_encrypted(self):
        src = self.build(executable=fx.make_macho(cryptid=1))
        result = patch_ipa(src, self.tmp / "out.ipa", PatchOptions(app_name="Enc"))
        self.assertTrue(any("FairPlay-encrypted" in line for line in result.summary))
        meta = inspect_ipa(result.output_path)
        self.assertEqual(meta.app_name, "Enc")
        self.assertTrue(meta.is_encrypted)

    def test_decrypted_patch_has_no_warning(self):
        result = patch_ipa(self.build(), self.tmp / "out.ipa", PatchOptions(app_name="Plain"))
        self.assertFalse(any("encrypted" in line for line in result.summary))


class ITunesArtworkTests(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.tmp = Path(self._tmp.name)

    def tearDown(self) -> None:
        self._tmp.cleanup()

    def icon_of(self, **kw) -> bytes | None:
        return inspect_ipa(fx.build_ipa(self.tmp / "a.ipa", **kw)).icon_bytes

    def assert_png(self, data: bytes | None, size, pixel=None):
        self.assertIsNotNone(data)
        self.assertTrue(data.startswith(b"\x89PNG\r\n\x1a\n"))
        with Image.open(io.BytesIO(data)) as im:
            self.assertEqual(im.format, "PNG")
            self.assertEqual(im.size, size)
            if pixel is not None:
                r, g, b = im.convert("RGB").getpixel((size[0] // 2, size[1] // 2))
                for got, want in zip((r, g, b), pixel):
                    self.assertAlmostEqual(got, want, delta=3)

    def test_jpeg_artwork_without_extension_converted(self):
        art = _image_bytes("JPEG", (512, 512), (10, 120, 240))
        self.assert_png(self.icon_of(extra={"iTunesArtwork": art}), (512, 512), (10, 120, 240))

    def test_priority_2x_first(self):
        extra = {
            "iTunesArtwork": _image_bytes("JPEG", (512, 512)),
            "iTunesArtwork@2x": _image_bytes("PNG", (1024, 1024)),
        }
        self.assert_png(self.icon_of(extra=extra), (1024, 1024))

    def test_png_extension_variant(self):
        art = _image_bytes("PNG", (300, 300), (200, 30, 30))
        self.assertEqual(self.icon_of(extra={"iTunesArtwork.png": art}), art)

    def test_cgbi_artwork_normalized(self):
        from test_core import _make_cgbi_png

        art = _make_cgbi_png(8, 8, (20, 200, 60, 255))
        self.assert_png(self.icon_of(extra={"iTunesArtwork": art}), (8, 8), (20, 200, 60))

    def test_palette_artwork(self):
        art = _image_bytes("GIF", (64, 64), 0, mode="P")
        self.assert_png(self.icon_of(extra={"iTunesArtwork": art}), (64, 64))

    def test_loose_app_icon_takes_precedence(self):
        loose = fx.png_bytes((120, 120))
        art = _image_bytes("JPEG", (512, 512))
        self.assertEqual(self.icon_of(loose_icon=loose, extra={"iTunesArtwork": art}), loose)

    def test_garbage_artwork_skipped(self):
        extra = {"iTunesArtwork@2x": b"garbage", "iTunesArtwork": _image_bytes("JPEG", (100, 100))}
        self.assert_png(self.icon_of(extra=extra), (100, 100))
        self.assertIsNone(self.icon_of(extra={"iTunesArtwork": b"garbage"}))

    def test_artwork_inside_payload_ignored(self):
        self.assertIsNone(self.icon_of(extra={APP + "iTunesArtwork": _image_bytes("PNG", (64, 64))}))


if __name__ == "__main__":
    unittest.main()
