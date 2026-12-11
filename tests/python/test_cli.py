"""Tests for the ios-cloak command-line interface."""

from __future__ import annotations

import contextlib
import io
import json
import plistlib
import subprocess
import sys
import tempfile
import unittest
import zipfile
from pathlib import Path

import ipa_fixtures as fx
from PIL import Image

from ios_cloak import cli

APP = fx.APP


class CliTests(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.tmp = Path(self._tmp.name)
        self.src = fx.build_ipa(self.tmp / "Chess.ipa")

    def tearDown(self) -> None:
        self._tmp.cleanup()

    def run_cli(self, *args: str) -> tuple[int, str, str]:
        out, err = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            try:
                code = cli.main([str(a) for a in args])
            except SystemExit as exc:  # argparse errors / --help
                code = exc.code
        return code, out.getvalue(), err.getvalue()

    def info(self, path: Path) -> dict:
        with zipfile.ZipFile(path) as zf:
            return plistlib.loads(zf.read(APP + "Info.plist"))

    def test_inspect_text(self):
        code, out, _ = self.run_cli(self.src, "--inspect")
        self.assertEqual(code, 0)
        self.assertIn("com.example.chess", out)
        self.assertIn("1.2.3 (45)", out)
        self.assertRegex(out, r"App extensions:\s+2")
        self.assertRegex(out, r"Watch apps:\s+1")
        self.assertRegex(out, r"Encrypted:\s+no")

    def test_inspect_json(self):
        code, out, _ = self.run_cli(self.src, "--inspect", "--json")
        self.assertEqual(code, 0)
        data = json.loads(out)
        self.assertEqual(data["bundle_id"], "com.example.chess")
        self.assertEqual(data["plugins_count"], 2)
        self.assertIs(data["has_assets_car"], True)
        self.assertIs(data["has_icon"], False)
        self.assertIs(data["is_encrypted"], False)

    def test_inspect_reports_encrypted(self):
        enc = fx.build_ipa(self.tmp / "Enc.ipa", executable=fx.make_macho(cryptid=1))
        code, out, _ = self.run_cli(enc, "--inspect")
        self.assertEqual(code, 0)
        self.assertRegex(out, r"Encrypted:\s+yes")
        code, out, _ = self.run_cli(enc, "--inspect", "--json")
        self.assertIs(json.loads(out)["is_encrypted"], True)

    def test_inspect_with_patch_options_is_error(self):
        code, _, err = self.run_cli(self.src, "--inspect", "--name", "X")
        self.assertEqual(code, 2)
        self.assertIn("--name", err)

    def test_full_patch(self):
        icon = self.tmp / "icon.png"
        Image.new("RGB", (50, 80), (1, 2, 3)).save(icon)
        out_path = self.tmp / "Chess2.ipa"
        code, out, err = self.run_cli(
            self.src, "-o", out_path,
            "--name", "Chess 2", "--bundle-id", "com.custom.chess2",
            "--version", "2.0", "--build", "200", "--min-ios", "15.0",
            "--icon", icon, "--enable-file-sharing", "--remove-supported-devices",
        )
        self.assertEqual(code, 0, err)
        self.assertIn(f"Saved: {out_path}", out)
        info = self.info(out_path)
        self.assertEqual(info["CFBundleDisplayName"], "Chess 2")
        self.assertEqual(info["CFBundleIdentifier"], "com.custom.chess2")
        self.assertEqual(info["CFBundleShortVersionString"], "2.0")
        self.assertEqual(info["CFBundleVersion"], "200")
        self.assertEqual(info["MinimumOSVersion"], "15.0")
        self.assertTrue(info["UIFileSharingEnabled"])
        self.assertNotIn("UISupportedDevices", info)
        self.assertNotIn("CFBundleIconName", info)
        with zipfile.ZipFile(out_path) as zf:
            names = zf.namelist()
        self.assertIn(APP + "AppIcon1024x1024.png", names)
        self.assertIn(APP + "PlugIns/ChessWidget.appex/Info.plist", names)
        self.assertFalse([n for n in names if "_CodeSignature" in n])

    def test_default_output_and_switches(self):
        code, _, err = self.run_cli(self.src, "--strip-extensions", "--keep-signature", "-q")
        self.assertEqual(code, 0, err)
        out_path = self.tmp / "Chess-patched.ipa"
        with zipfile.ZipFile(out_path) as zf:
            names = zf.namelist()
        self.assertFalse([n for n in names if "/PlugIns/" in n or "/Watch/" in n])
        self.assertIn(APP + "_CodeSignature/CodeResources", names)

    def test_quiet_prints_nothing(self):
        code, out, err = self.run_cli(self.src, "-q", "--name", "Q")
        self.assertEqual((code, out, err), (0, "", ""))

    def test_errors_exit_nonzero(self):
        code, _, err = self.run_cli(self.tmp / "missing.ipa", "--inspect")
        self.assertEqual(code, 1)
        self.assertIn("error:", err)
        code, _, err = self.run_cli(self.src, "--bundle-id", "bad id")
        self.assertEqual(code, 1)
        self.assertIn("Invalid bundle identifier", err)

    def test_module_entry_point(self):
        proc = subprocess.run(
            [sys.executable, "-m", "ios_cloak.cli", str(self.src), "--inspect", "--json"],
            cwd=fx.PYTHON_DIR, capture_output=True, text=True, check=False,
        )
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertEqual(json.loads(proc.stdout)["app_name"], "Chess")


if __name__ == "__main__":
    unittest.main()
