"""Regression tests for copying a template's catalog icon (layered / appearance icons).

These are archive-level checks: they prove what the exported IPA contains, not what
SpringBoard renders. On-device behaviour still has to be confirmed by installing.
"""

from __future__ import annotations

import tempfile
import unittest
import zipfile
from pathlib import Path

import ipa_fixtures as fx

from ios_cloak import PatchOptions, patch_ipa
from ios_cloak.asset_catalog import NativeIcon

APP = fx.APP
CATALOG = b"merged-catalog-bytes"
LOOSE_ICON = fx.png_bytes((120, 120), (1, 2, 3, 255))
ALTERNATES = {"AppIconGrey": {"CFBundleIconName": "AppIconGrey"}}


def target_info() -> dict:
    """Mirror the icon keys of a target like LiveContainer, which ships a flat icon."""
    return fx.main_info(
        CFBundleIconName="AppIcon",
        CFBundleIconFile="AppIcon60x60",
        CFBundleIconUsesAutomaticDarkModeVariant=True,
        UIPrerenderedIcon=True,
        CFBundleIcons={
            "CFBundleAlternateIcons": ALTERNATES,
            "CFBundlePrimaryIcon": {
                "CFBundleIconName": "AppIcon",
                "CFBundleIconFiles": ["AppIcon60x60"],
                "UIPrerenderedIcon": True,
                "NSAppIconComplementingColorNames": ["Accent"],
            },
        },
        **{"CFBundleIcons~ipad": {
            "CFBundleAlternateIcons": ALTERNATES,
            "CFBundlePrimaryIcon": {
                "CFBundleIconName": "AppIcon",
                "CFBundleIconFiles": ["AppIcon60x60", "AppIcon76x76"],
            },
        }},
    )


class NativeIconPatchTests(unittest.TestCase):
    def setUp(self) -> None:
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.tmp = Path(tmp.name)
        self.src = fx.build_ipa(self.tmp / "in.ipa", info=target_info(), loose_icon=LOOSE_ICON)
        self.icon = NativeIcon(CATALOG, "AppIcon", True)

    def patch(self, **opts) -> tuple[zipfile.ZipFile, dict, list[str]]:
        result = patch_ipa(self.src, self.tmp / "out.ipa", PatchOptions(native_icon=self.icon, **opts))
        zf = zipfile.ZipFile(result.output_path)
        self.addCleanup(zf.close)
        return zf, fx.read_plist(zf, APP + "Info.plist"), result.summary

    def assert_points_at_catalog(self, info: dict) -> None:
        for hint in ("CFBundleIconUsesAutomaticDarkModeVariant", "UIPrerenderedIcon"):
            self.assertNotIn(hint, info)
        self.assertEqual(info["CFBundleIconName"], "AppIcon")
        for key in ("CFBundleIcons", "CFBundleIcons~ipad"):
            primary = info[key]["CFBundlePrimaryIcon"]
            self.assertEqual(primary["CFBundleIconName"], "AppIcon")
            self.assertNotIn("UIPrerenderedIcon", primary)
            self.assertNotIn("CFBundleIconUsesAutomaticDarkModeVariant", primary)
            self.assertEqual(info[key]["CFBundleAlternateIcons"], ALTERNATES)
        self.assertEqual(info["CFBundleIcons"]["CFBundlePrimaryIcon"]["NSAppIconComplementingColorNames"], ["Accent"])

    def test_catalog_only_drops_flat_hints_and_stale_loose_references(self) -> None:
        zf, info, summary = self.patch()
        self.assertEqual(zf.read(APP + "Assets.car"), CATALOG)
        self.assert_points_at_catalog(info)
        # The target's own loose PNGs show the old app's art, so nothing may point at them.
        self.assertNotIn("CFBundleIconFile", info)
        for key in ("CFBundleIcons", "CFBundleIcons~ipad"):
            self.assertNotIn("CFBundleIconFiles", info[key]["CFBundlePrimaryIcon"])
        # The files themselves are unrelated assets and stay untouched.
        self.assertEqual(zf.read(APP + "AppIcon60x60@2x.png"), LOOSE_ICON)
        self.assertFalse([n for n in zf.namelist() if "/Cloak" in n])
        self.assertIn("Copied layered template icon", summary)
        self.assertEqual(info["CustomNested"], {"Inner": [1, "two", {"three": True}]})

    def test_catalog_with_preview_points_loose_fallbacks_at_generated_pngs(self) -> None:
        icon_path = self.tmp / "preview.png"
        icon_path.write_bytes(fx.png_bytes((256, 256)))
        zf, info, _ = self.patch(icon_path=icon_path)
        self.assertEqual(zf.read(APP + "Assets.car"), CATALOG)
        self.assert_points_at_catalog(info)
        self.assertEqual(info["CFBundleIconFile"], "CloakAppIcon60x60")
        self.assertEqual(info["CFBundleIcons"]["CFBundlePrimaryIcon"]["CFBundleIconFiles"], ["CloakAppIcon60x60"])
        self.assertEqual(
            info["CFBundleIcons~ipad"]["CFBundlePrimaryIcon"]["CFBundleIconFiles"],
            ["CloakAppIcon60x60", "CloakAppIcon76x76", "CloakAppIcon83.5x83.5"],
        )
        names = set(zf.namelist())
        for file in ("CloakAppIcon60x60@2x.png", "CloakAppIcon76x76@2x~ipad.png", "CloakAppIcon1024x1024.png"):
            self.assertIn(APP + file, names)
        self.assertEqual(zf.read(APP + "AppIcon60x60@2x.png"), LOOSE_ICON)


if __name__ == "__main__":
    unittest.main()
