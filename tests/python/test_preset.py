"""Tests for ios_cloak.preset (.cloakpreset v1) and the CLI --preset / --save-preset flags."""

from __future__ import annotations

import base64
import contextlib
import io
import json
import os
import plistlib
import shutil
import subprocess
import tempfile
import unittest
import zipfile
from datetime import datetime
from pathlib import Path
from unittest import mock

import ipa_fixtures as fx
from PIL import Image

import ios_cloak
from ios_cloak import cli, preset as preset_mod
from ios_cloak.asset_catalog import IconCatalog
from ios_cloak.core import IpaMetadata, PatchOptions
from ios_cloak.preset import (
    Preset,
    PresetError,
    default_presets_dir,
    delete_named_preset,
    icon_file_to_png,
    list_saved_presets,
    load_preset,
    new_preset,
    preset_from_dict,
    preset_to_dict,
    preset_to_patch_options,
    save_named_preset,
    save_preset,
)

APP = fx.APP
ICON_PNG = fx.png_bytes((64, 64), (12, 34, 56, 255))
ICON_B64 = base64.b64encode(ICON_PNG).decode()
UUID = "0b7c4c1e-6f0a-4f43-9a55-6c1d2b0f7e21"
CREATED = "2026-12-11T17:00:00.000Z"

# A preset exactly as the Web App writes it (camelCase, every key present).
WEB_PRESET = {
    "schemaVersion": 1,
    "id": UUID,
    "presetName": "Chess duplicate",
    "createdAt": CREATED,
    "fields": {
        "appName": "Chess 2",
        "bundleId": None,
        "bundleIdSuffix": ".dup",
        "version": "2.0",
        "buildNumber": None,
        "minimumOsVersion": "15.0",
    },
    "options": {
        "stripExtensions": True,
        "enableFileSharing": False,
        "removeSupportedDevices": None,
        "stripCodeSignature": None,
    },
    "iconPngBase64": ICON_B64,
}


def metadata(bundle_id: str = fx.OLD_ID) -> IpaMetadata:
    return IpaMetadata(
        app_dir=APP, app_name="Chess", bundle_id=bundle_id, version="1", build_number="1",
        minimum_os_version="14.0", executable_name="Chess", plugins_count=0, watch_count=0,
        has_assets_car=False, file_sharing_enabled=False, has_supported_devices=False,
    )


class TempDirCase(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.tmp = Path(self._tmp.name)

    def tearDown(self) -> None:
        self._tmp.cleanup()


# --------------------------------------------------------------------------- #
class SchemaTests(unittest.TestCase):
    def test_portable_catalog_and_png_round_trip(self):
        # Only the format header is needed to exercise preset serialization.
        catalog = IconCatalog(b"BOMStore" + bytes(24), "AppIcon")
        payload = dict(WEB_PRESET, iconCatalog={
            "name": catalog.name, "carBase64": base64.b64encode(catalog.data).decode(),
        })
        preset = preset_from_dict(payload)
        self.assertEqual(preset.icon_catalog, catalog)
        self.assertEqual(preset.icon_bytes, ICON_PNG)
        self.assertEqual(preset_to_dict(preset), payload)
        with self.assertRaisesRegex(PresetError, "unreadable"):
            preset_from_dict(dict(payload, iconCatalog={"name": "AppIcon", "carBase64": ICON_B64}))

    def test_web_preset_parses(self):
        p = preset_from_dict(WEB_PRESET)
        self.assertEqual(p, Preset(
            preset_name="Chess duplicate", id=UUID, created_at=CREATED,
            app_name="Chess 2", bundle_id=None, bundle_id_suffix=".dup", version="2.0",
            build_number=None, minimum_os_version="15.0", strip_extensions=True,
            enable_file_sharing=False, remove_supported_devices=None,
            strip_code_signature=None, icon_bytes=ICON_PNG,
        ))

    def test_round_trip_is_byte_for_byte_schema(self):
        out = preset_to_dict(preset_from_dict(WEB_PRESET))
        self.assertEqual(out, WEB_PRESET)
        self.assertEqual(list(out), ["schemaVersion", "id", "presetName", "createdAt",
                                     "fields", "options", "iconPngBase64"])
        self.assertEqual(list(out["fields"]), list(WEB_PRESET["fields"]))
        self.assertEqual(list(out["options"]), list(WEB_PRESET["options"]))

    def test_empty_preset_writes_every_key_as_null(self):
        out = preset_to_dict(Preset(preset_name="Empty", id=UUID, created_at=CREATED))
        self.assertEqual(out["schemaVersion"], 1)
        self.assertTrue(all(v is None for v in out["fields"].values()))
        self.assertTrue(all(v is None for v in out["options"].values()))
        self.assertIsNone(out["iconPngBase64"])
        self.assertEqual(len(out["fields"]), 6)
        self.assertEqual(len(out["options"]), 4)

    def test_output_is_plain_json_types(self):
        text = json.dumps(preset_to_dict(preset_from_dict(WEB_PRESET)))
        self.assertEqual(json.loads(text), WEB_PRESET)

    def test_icon_base64_round_trip(self):
        out = preset_to_dict(Preset(preset_name="i", id=UUID, created_at=CREATED, icon_bytes=ICON_PNG))
        self.assertEqual(base64.b64decode(out["iconPngBase64"], validate=True), ICON_PNG)
        self.assertEqual(preset_from_dict(out).icon_bytes, ICON_PNG)

    def test_lenient_reading(self):
        minimal = preset_from_dict({"schemaVersion": 1})
        self.assertEqual(minimal.preset_name, "Untitled preset")
        self.assertRegex(minimal.id, r"^[0-9a-f-]{36}$")
        self.assertRegex(minimal.created_at, r"^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$")
        self.assertIsNone(minimal.app_name)

        data = json.loads(json.dumps(WEB_PRESET))
        data["futureKey"] = {"x": 1}
        data["fields"]["futureField"] = "ignored"
        data["fields"]["appName"] = "   "
        data["fields"]["version"] = ""
        data["iconPngBase64"] = "data:image/png;base64," + ICON_B64[:40] + "\n" + ICON_B64[40:]
        p = preset_from_dict(data)
        self.assertIsNone(p.app_name)
        self.assertIsNone(p.version)
        self.assertEqual(p.icon_bytes, ICON_PNG)
        self.assertIsNone(preset_from_dict({"schemaVersion": 1, "iconPngBase64": ""}).icon_bytes)

    def test_invalid_documents(self):
        def with_(path: str, value):
            data = json.loads(json.dumps(WEB_PRESET))
            target = data
            *parents, leaf = path.split(".")
            for key in parents:
                target = target[key]
            target[leaf] = value
            return data

        cases = {
            "not an object": [WEB_PRESET],
            "missing schemaVersion": {k: v for k, v in WEB_PRESET.items() if k != "schemaVersion"},
            "future schema": with_("schemaVersion", 2),
            "string schema": with_("schemaVersion", "1"),
            "bool schema": with_("schemaVersion", True),
            "name type": with_("presetName", 5),
            "fields type": with_("fields", ["x"]),
            "options type": with_("options", "yes"),
            "field type": with_("fields.appName", 3),
            "option type": with_("options.stripExtensions", "true"),
            "option int": with_("options.enableFileSharing", 1),
            "bad bundle id": with_("fields.bundleId", "com..x"),
            "bad suffix": with_("fields.bundleIdSuffix", " /evil"),
            "bad base64": with_("iconPngBase64", "!!!notbase64"),
            "not png": with_("iconPngBase64", base64.b64encode(b"GIF89a....").decode()),
            "icon type": with_("iconPngBase64", 12),
        }
        for label, doc in cases.items():
            with self.subTest(label), self.assertRaises(PresetError):
                preset_from_dict(doc)

    def test_future_schema_message(self):
        with self.assertRaisesRegex(PresetError, "Unsupported preset schemaVersion 2"):
            preset_from_dict({"schemaVersion": 2})

    def test_to_dict_validation(self):
        base = dict(preset_name="x", id=UUID, created_at=CREATED)
        for label, kw in {
            "non-png icon": {"icon_bytes": b"\xff\xd8\xff jpeg"},
            "bool type": {"strip_extensions": "yes"},
            "bundle id": {"bundle_id": "bad id"},
            "suffix": {"bundle_id_suffix": "x y"},
        }.items():
            with self.subTest(label), self.assertRaises(PresetError):
                preset_to_dict(Preset(**base, **kw))
        with self.assertRaises(PresetError):
            preset_to_dict(Preset(preset_name=5, id=UUID, created_at=CREATED))  # type: ignore[arg-type]
        unnamed = preset_to_dict(Preset(preset_name=None, id=UUID, created_at=CREATED))  # type: ignore[arg-type]
        self.assertEqual(unnamed["presetName"], "Untitled preset")

    def test_web_normalisation_rules(self):
        doc = json.loads(json.dumps(WEB_PRESET))
        doc.update(presetName="  Chess \t\n  clone  ", createdAt="2026-12-11T18:30:00.123456+01:30")
        doc["schemaVersion"] = 1.0
        doc["fields"].update(version=2, buildNumber=45.0, minimumOsVersion=15.5,
                             appName="  padded  ")
        doc["iconPngBase64"] = "data:application/octet-stream;base64," + ICON_B64.rstrip("=")
        out = preset_to_dict(preset_from_dict(doc))
        self.assertEqual(out["presetName"], "Chess clone")
        self.assertEqual(out["createdAt"], "2026-12-11T17:00:00.123Z")
        self.assertEqual(out["schemaVersion"], 1)
        self.assertEqual(
            (out["fields"]["version"], out["fields"]["buildNumber"],
             out["fields"]["minimumOsVersion"], out["fields"]["appName"]),
            ("2", "45", "15.5", "padded"),
        )
        self.assertEqual(out["iconPngBase64"], ICON_B64)
        self.assertEqual(preset_from_dict({"schemaVersion": 1, "createdAt": "2026-01-02"}).created_at,
                         "2026-01-02T00:00:00.000Z")
        long_name = preset_from_dict({"schemaVersion": 1, "presetName": "n" * 130 + " x"})
        self.assertEqual(long_name.preset_name, "n" * 120)

    def test_web_rejection_rules(self):
        base = {"schemaVersion": 1}
        for label, doc in {
            "appName number": {**base, "fields": {"appName": 5}},
            "bool version": {**base, "fields": {"version": True}},
            "too long": {**base, "fields": {"appName": "x" * 256}},
            "double-dot suffix": {**base, "fields": {"bundleIdSuffix": "..x"}},
            "trailing-dot suffix": {**base, "fields": {"bundleIdSuffix": ".x."}},
            "bad date": {**base, "createdAt": "yesterday"},
            "date type": {**base, "createdAt": 5},
            "bad id": {**base, "id": "has space"},
            "long id": {**base, "id": "x" * 201},
            "data url not base64": {**base, "iconPngBase64": "data:image/png," + ICON_B64},
            "base64 len%4==1": {**base, "iconPngBase64": "AAAAA"},
        }.items():
            with self.subTest(label), self.assertRaises(PresetError):
                preset_from_dict(doc)
        self.assertEqual(preset_from_dict({**base, "fields": {"appName": "x" * 255}}).app_name, "x" * 255)
        self.assertEqual(preset_from_dict({**base, "id": "x" * 200}).id, "x" * 200)
        self.assertEqual(preset_from_dict({**base, "fields": {"bundleIdSuffix": "clone"}}).bundle_id_suffix,
                         "clone")

    def test_new_preset_identity(self):
        a, b = new_preset("A", app_name="X"), new_preset("B")
        self.assertNotEqual(a.id, b.id)
        self.assertEqual(a.app_name, "X")
        datetime.fromisoformat(a.created_at.replace("Z", "+00:00"))
        self.assertTrue(a.created_at.endswith("Z"))

    def test_package_reexports(self):
        for name in ("Preset", "PresetError", "load_preset", "save_preset",
                     "preset_to_patch_options", "default_presets_dir", "list_saved_presets",
                     "save_named_preset", "delete_named_preset"):
            with self.subTest(name):
                self.assertIs(getattr(ios_cloak, name), getattr(preset_mod, name))
                self.assertIn(name, ios_cloak.__all__)


# --------------------------------------------------------------------------- #
REPO_ROOT = Path(__file__).resolve().parents[2]
WEB_PRESET_JS = REPO_ROOT / "web" / "js" / "preset.js"

_NODE_PARITY_SCRIPT = """
import { parsePreset, serializePreset, resolvePresetForMeta } from %s;
let input = '';
for await (const chunk of process.stdin) input += chunk;
const { docs, metas } = JSON.parse(input);
const out = docs.map((doc) => {
  try {
    const text = serializePreset(parsePreset(doc));
    const resolved = metas.map((m) => {
      try { return resolvePresetForMeta(doc, m === null ? null : { bundleId: m }).fields.bundleId; }
      catch { return { error: true }; }
    });
    return { text, resolved };
  } catch (e) {
    return { error: String(e && e.name) };
  }
});
process.stdout.write(JSON.stringify(out));
"""


@unittest.skipUnless(shutil.which("node") and WEB_PRESET_JS.is_file(),
                     "needs Node.js and web/js/preset.js")
class WebParityTests(TempDirCase):
    """Runs the same documents through web/js/preset.js and ios_cloak.preset."""

    METAS = [None, "", "com.example.chess", "com.example.chess.dup", "com.example.chess."]

    def docs(self) -> list:
        def variant(**changes):
            doc = json.loads(json.dumps(WEB_PRESET))
            for key, value in changes.items():
                section, _, sub = key.partition("__")
                (doc[section] if sub else doc)[sub or section] = value
            return doc

        return [
            WEB_PRESET,
            variant(iconPngBase64=None, fields__bundleIdSuffix=None),
            variant(fields__bundleId="com.explicit.app"),
            variant(fields__bundleIdSuffix="clone"),
            variant(fields__bundleIdSuffix="..bad"),
            variant(fields__appName="  Spaces  ", fields__version=2, fields__buildNumber=45.0,
                    fields__minimumOsVersion=15.5),
            variant(presetName="  Many   \t spaces  ", createdAt="2026-12-11T18:30:00.5+01:00"),
            variant(presetName="n" * 130),
            variant(createdAt="2026-01-02"),
            variant(createdAt="not a date"),
            variant(id="has space"),
            variant(id="a.b:c-d_e"),
            variant(schemaVersion=2),
            variant(schemaVersion="1"),
            variant(schemaVersion=1.0),
            variant(options__stripExtensions="yes"),
            variant(fields__appName=3),
            variant(iconPngBase64="data:image/png;base64," + ICON_B64.rstrip("=")),
            variant(iconPngBase64="data:image/png," + ICON_B64),
            variant(iconPngBase64=base64.b64encode(b"GIF89a").decode()),
            variant(iconPngBase64="!!!"),
            variant(fields=["x"]),
            variant(extraKey={"ignored": True}),
            {"schemaVersion": 1, "id": UUID, "createdAt": CREATED},
            [1, 2, 3],
        ]

    def run_node(self, docs: list) -> list:
        script = self.tmp / "parity.mjs"
        script.write_text(_NODE_PARITY_SCRIPT % json.dumps(WEB_PRESET_JS.as_uri()))
        proc = subprocess.run(
            ["node", str(script)], input=json.dumps({"docs": docs, "metas": self.METAS}),
            capture_output=True, text=True, timeout=60, check=False,
        )
        self.assertEqual(proc.returncode, 0, proc.stderr)
        return json.loads(proc.stdout)

    def python_result(self, doc) -> dict:
        try:
            preset = preset_from_dict(doc)
            text = json.dumps(preset_to_dict(preset), indent=2, ensure_ascii=False) + "\n"
        except PresetError:
            return {"error": "PresetError"}
        resolved = []
        for meta in self.METAS:
            try:
                resolved.append(preset_mod.resolve_bundle_id(preset, meta))
            except PresetError:
                resolved.append({"error": True})
        return {"text": text, "resolved": resolved}

    def test_same_output_errors_and_resolution(self):
        docs = self.docs()
        for doc, web in zip(docs, self.run_node(docs)):
            with self.subTest(doc=json.dumps(doc)[:90]):
                py = self.python_result(doc)
                self.assertEqual("error" in py, "error" in web, f"web={web} py={py}")
                if "error" not in web:
                    self.assertEqual(py["text"], web["text"])  # byte-identical files
                    self.assertEqual(py["resolved"], web["resolved"])

    def test_python_file_is_read_by_web(self):
        preset = new_preset("Py → Web ♞", app_name="チェス", bundle_id_suffix=".py",
                            strip_extensions=True, icon_bytes=ICON_PNG)
        path = save_preset(preset, self.tmp / "py.cloakpreset")
        [web] = self.run_node([json.loads(path.read_text("utf-8"))])
        self.assertEqual(web["text"], path.read_text("utf-8"))


# --------------------------------------------------------------------------- #
class FileTests(TempDirCase):
    def test_save_and_load(self):
        p = preset_from_dict(WEB_PRESET)
        path = save_preset(p, self.tmp / "sub" / "chess.cloakpreset")
        self.assertEqual(path, self.tmp / "sub" / "chess.cloakpreset")
        self.assertEqual(load_preset(path), p)
        text = path.read_text("utf-8")
        self.assertTrue(text.endswith("\n"))
        self.assertEqual(json.loads(text), WEB_PRESET)
        self.assertEqual([f.name for f in path.parent.iterdir()], ["chess.cloakpreset"])

    def test_extension_added_only_when_missing(self):
        p = new_preset("x")
        self.assertEqual(save_preset(p, self.tmp / "noext").name, "noext.cloakpreset")
        self.assertEqual(save_preset(p, self.tmp / "other.json").name, "other.json")

    def test_unicode_kept_readable(self):
        p = new_preset("Schach ♞", app_name="チェス")
        path = save_preset(p, self.tmp / "u.cloakpreset")
        self.assertIn("チェス", path.read_text("utf-8"))
        self.assertEqual(load_preset(path).preset_name, "Schach ♞")

    def test_load_web_written_file_with_bom(self):
        path = self.tmp / "web.cloakpreset"
        path.write_bytes(b"\xef\xbb\xbf" + json.dumps(WEB_PRESET).encode())
        self.assertEqual(load_preset(path).bundle_id_suffix, ".dup")

    def test_load_errors(self):
        with self.assertRaisesRegex(PresetError, "not found"):
            load_preset(self.tmp / "missing.cloakpreset")
        bad = self.tmp / "bad.cloakpreset"
        bad.write_text("{not json")
        with self.assertRaisesRegex(PresetError, "not valid preset JSON"):
            load_preset(bad)
        nan = self.tmp / "nan.cloakpreset"
        nan.write_text('{"schemaVersion": 1, "fields": {"version": NaN}}')
        with self.assertRaisesRegex(PresetError, "not valid preset JSON"):
            load_preset(nan)
        binary = self.tmp / "bin.cloakpreset"
        binary.write_bytes(b"\xff\xfe\x00garbage")
        with self.assertRaises(PresetError):
            load_preset(binary)

    def test_icon_file_to_png(self):
        jpg = self.tmp / "i.jpg"
        Image.new("RGB", (40, 30), (1, 2, 3)).save(jpg)
        data = icon_file_to_png(jpg)
        with Image.open(io.BytesIO(data)) as im:
            self.assertEqual((im.format, im.size), ("PNG", (40, 30)))
        big = self.tmp / "big.png"
        Image.new("RGBA", (4096, 1024), (0, 0, 0, 0)).save(big)
        with Image.open(io.BytesIO(icon_file_to_png(big))) as im:
            self.assertEqual((im.size, im.mode), ((2048, 512), "RGBA"))
        with self.assertRaisesRegex(PresetError, "not found"):
            icon_file_to_png(self.tmp / "nope.png")
        (self.tmp / "junk.png").write_bytes(b"junk")
        with self.assertRaisesRegex(PresetError, "Could not read icon"):
            icon_file_to_png(self.tmp / "junk.png")


# --------------------------------------------------------------------------- #
class PatchOptionsTests(TempDirCase):
    def test_suffix_resolved_against_metadata(self):
        opts = preset_to_patch_options(preset_from_dict(WEB_PRESET), metadata("com.a.b"))
        self.assertEqual(opts.bundle_id, "com.a.b.dup")
        self.assertEqual(opts.app_name, "Chess 2")
        self.assertEqual(opts.version, "2.0")
        self.assertIsNone(opts.build_number)
        self.assertEqual(opts.minimum_os_version, "15.0")

    def test_explicit_bundle_id_wins_over_suffix(self):
        p = Preset(preset_name="p", id=UUID, created_at=CREATED,
                   bundle_id="com.explicit", bundle_id_suffix=".dup")
        self.assertEqual(preset_to_patch_options(p).bundle_id, "com.explicit")
        self.assertEqual(preset_to_patch_options(p, metadata()).bundle_id, "com.explicit")

    def test_suffix_without_template_id_keeps_bundle_id(self):
        # Same as the Web App: no known template ID -> bundle ID left unchanged.
        p = preset_from_dict(WEB_PRESET)
        self.assertIsNone(preset_to_patch_options(p).bundle_id)
        self.assertIsNone(preset_to_patch_options(p, metadata("")).bundle_id)

    def test_suffix_is_idempotent_and_validated(self):
        p = Preset(preset_name="p", id=UUID, created_at=CREATED, bundle_id_suffix=".dup")
        self.assertEqual(preset_to_patch_options(p, metadata("com.a.b.dup")).bundle_id, "com.a.b.dup")
        self.assertEqual(preset_to_patch_options(p, metadata(" com.a.b ")).bundle_id, "com.a.b.dup")
        no_dot = Preset(preset_name="p", id=UUID, created_at=CREATED, bundle_id_suffix="2")
        self.assertEqual(preset_to_patch_options(no_dot, metadata("com.a.b")).bundle_id, "com.a.b2")
        with self.assertRaisesRegex(PresetError, "invalid bundle ID"):
            preset_to_patch_options(p, metadata("com.a.b."))

    def test_option_defaults_and_overrides(self):
        empty = preset_to_patch_options(Preset(preset_name="e", id=UUID, created_at=CREATED))
        self.assertEqual(empty, PatchOptions())
        p = Preset(preset_name="o", id=UUID, created_at=CREATED, strip_extensions=True,
                   enable_file_sharing=True, remove_supported_devices=False,
                   strip_code_signature=False)
        opts = preset_to_patch_options(p)
        self.assertEqual(
            (opts.strip_extensions, opts.enable_file_sharing,
             opts.remove_supported_devices, opts.strip_code_signature),
            (True, True, False, False),
        )

    def test_icon_written_only_with_out_path(self):
        p = preset_from_dict(WEB_PRESET)
        self.assertIsNone(preset_to_patch_options(p, metadata()).icon_path)
        out = self.tmp / "nested" / "icon.png"
        opts = preset_to_patch_options(p, metadata(), icon_out_path=out)
        self.assertEqual(opts.icon_path, out)
        self.assertEqual(out.read_bytes(), ICON_PNG)
        no_icon = Preset(preset_name="n", id=UUID, created_at=CREATED)
        self.assertIsNone(preset_to_patch_options(no_icon, icon_out_path=self.tmp / "x.png").icon_path)
        self.assertFalse((self.tmp / "x.png").exists())

    def test_end_to_end_patch_with_preset(self):
        src = fx.build_ipa(self.tmp / "Chess.ipa")
        p = preset_from_dict(WEB_PRESET)
        opts = preset_to_patch_options(p, ios_cloak.inspect_ipa(src), self.tmp / "icon.png")
        ios_cloak.patch_ipa(src, self.tmp / "out.ipa", opts)
        meta = ios_cloak.inspect_ipa(self.tmp / "out.ipa")
        self.assertEqual((meta.app_name, meta.bundle_id, meta.version, meta.minimum_os_version),
                         ("Chess 2", fx.OLD_ID + ".dup", "2.0", "15.0"))
        self.assertEqual((meta.plugins_count, meta.watch_count), (0, 0))


# --------------------------------------------------------------------------- #
class LibraryTests(TempDirCase):
    def test_default_dir_posix(self):
        with mock.patch.object(preset_mod.sys, "platform", "linux"), \
                mock.patch.dict(os.environ, {"XDG_CONFIG_HOME": ""}), \
                mock.patch.object(Path, "home", return_value=Path("/home/u")):
            self.assertEqual(default_presets_dir(), Path("/home/u/.config/ios-cloak/presets"))
        with mock.patch.object(preset_mod.sys, "platform", "darwin"), \
                mock.patch.dict(os.environ, {"XDG_CONFIG_HOME": "/xdg"}):
            self.assertEqual(default_presets_dir(), Path("/xdg/ios-cloak/presets"))
        with mock.patch.object(preset_mod.sys, "platform", "linux"), \
                mock.patch.dict(os.environ, {"XDG_CONFIG_HOME": "relative/dir"}), \
                mock.patch.object(Path, "home", return_value=Path("/home/u")):
            self.assertEqual(default_presets_dir(), Path("/home/u/.config/ios-cloak/presets"))

    def test_default_dir_windows(self):
        with mock.patch.object(preset_mod.sys, "platform", "win32"), \
                mock.patch.dict(os.environ, {"APPDATA": "/appdata"}):
            self.assertEqual(default_presets_dir(), Path("/appdata/ios-cloak/presets"))
        env = {k: v for k, v in os.environ.items() if k != "APPDATA"}
        with mock.patch.object(preset_mod.sys, "platform", "win32"), \
                mock.patch.dict(os.environ, env, clear=True), \
                mock.patch.object(Path, "home", return_value=Path("/home/w")):
            self.assertEqual(default_presets_dir(), Path("/home/w/AppData/Roaming/ios-cloak/presets"))

    def test_library_uses_default_dir(self):
        with mock.patch.object(preset_mod, "default_presets_dir", return_value=self.tmp / "lib"):
            path = save_named_preset(new_preset("Default dir"))
            self.assertEqual(path.parent, self.tmp / "lib")
            self.assertEqual([p.preset_name for p in list_saved_presets()], ["Default dir"])

    def test_save_list_delete(self):
        lib = self.tmp / "lib"
        self.assertEqual(list_saved_presets(lib), [])
        b = new_preset("beta", app_name="B")
        a = new_preset("Alpha", icon_bytes=ICON_PNG)
        pb, pa = save_named_preset(b, lib), save_named_preset(a, lib)
        self.assertEqual(pb.name, b.id + ".cloakpreset")
        self.assertEqual([p.preset_name for p in list_saved_presets(lib)], ["Alpha", "beta"])
        self.assertEqual(list_saved_presets(lib)[0].icon_bytes, ICON_PNG)

        b.app_name = "B2"
        save_named_preset(b, lib)  # overwrite in place
        self.assertEqual(len(list_saved_presets(lib)), 2)
        self.assertEqual(list_saved_presets(lib)[1].app_name, "B2")

        self.assertTrue(delete_named_preset(a.id, lib))
        self.assertFalse(delete_named_preset(a.id, lib))
        self.assertFalse(pa.exists())
        self.assertEqual([p.id for p in list_saved_presets(lib)], [b.id])

    def test_invalid_and_foreign_files_skipped(self):
        lib = self.tmp / "lib"
        save_named_preset(new_preset("ok"), lib)
        (lib / "broken.cloakpreset").write_text("{")
        (lib / "future.cloakpreset").write_text(json.dumps({"schemaVersion": 9}))
        (lib / "notes.txt").write_text("hi")
        (lib / "dir.cloakpreset").mkdir()
        self.assertEqual([p.preset_name for p in list_saved_presets(lib)], ["ok"])

    def test_imported_copy_under_other_name(self):
        lib = self.tmp / "lib"
        lib.mkdir()
        p = preset_from_dict(WEB_PRESET)
        save_preset(p, lib / "imported.cloakpreset")
        save_named_preset(p, lib)
        self.assertEqual(len(list_saved_presets(lib)), 1)  # deduplicated by id
        self.assertTrue(delete_named_preset(p.id, lib))
        self.assertEqual(list(lib.iterdir()), [])

    def test_dotted_ids_get_distinct_safe_files(self):
        lib = self.tmp / "lib"
        ids = ["a.b", "a_b", "a:b", "..", "x" * 200]
        paths = [save_named_preset(Preset(preset_name=i, id=i, created_at=CREATED), lib) for i in ids]
        self.assertEqual(len(set(paths)), len(ids))
        self.assertTrue(all(p.parent == lib for p in paths))
        self.assertEqual(sorted(p.id for p in list_saved_presets(lib)), sorted(ids))
        self.assertTrue(delete_named_preset("..", lib))
        self.assertEqual(len(list_saved_presets(lib)), 4)

    def test_unsafe_ids_rejected(self):
        lib = self.tmp / "lib"
        for bad in ("../escape", "a/b", "", "x" * 201, "id with space", "ü"):
            with self.subTest(bad=bad):
                with self.assertRaises(PresetError):
                    save_named_preset(Preset(preset_name="x", id=bad, created_at=CREATED), lib)
                with self.assertRaises(PresetError):
                    delete_named_preset(bad, lib)
        self.assertFalse((self.tmp / "escape.cloakpreset").exists())


# --------------------------------------------------------------------------- #
class CliPresetTests(TempDirCase):
    def setUp(self) -> None:
        super().setUp()
        self.src = fx.build_ipa(self.tmp / "Chess.ipa")
        self.out = self.tmp / "out.ipa"

    def run_cli(self, *args) -> tuple[int, str, str]:
        out, err = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            try:
                code = cli.main([str(a) for a in args])
            except SystemExit as exc:
                code = exc.code
        return code, out.getvalue(), err.getvalue()

    def write_web_preset(self, **changes) -> Path:
        data = json.loads(json.dumps(WEB_PRESET))
        for path, value in changes.items():
            section, _, key = path.partition("__")
            (data[section] if key else data)[key or section] = value
        path = self.tmp / "web.cloakpreset"
        path.write_text(json.dumps(data))
        return path

    def info(self) -> dict:
        with zipfile.ZipFile(self.out) as zf:
            return plistlib.loads(zf.read(APP + "Info.plist"))

    def icon_pixel(self) -> tuple:
        with zipfile.ZipFile(self.out) as zf:
            with Image.open(io.BytesIO(zf.read(APP + "AppIcon60x60@2x.png"))) as im:
                return im.getpixel((60, 60))

    def test_apply_web_preset(self):
        code, out, err = self.run_cli(self.src, "-o", self.out, "--preset", self.write_web_preset())
        self.assertEqual(code, 0, err)
        self.assertIn("Applied preset 'Chess duplicate'", out)
        info = self.info()
        self.assertEqual(info["CFBundleDisplayName"], "Chess 2")
        self.assertEqual(info["CFBundleIdentifier"], fx.OLD_ID + ".dup")
        self.assertEqual(info["CFBundleShortVersionString"], "2.0")
        self.assertEqual(info["CFBundleVersion"], "45")  # buildNumber null -> unchanged
        self.assertNotIn("UIFileSharingEnabled", info)
        self.assertEqual(self.icon_pixel(), (12, 34, 56))
        with zipfile.ZipFile(self.out) as zf:
            names = zf.namelist()
        self.assertFalse([n for n in names if "/PlugIns/" in n or "/Watch/" in n])
        self.assertFalse([n for n in names if "_CodeSignature" in n])  # null -> default strip

    def test_explicit_flags_override_preset(self):
        icon = self.tmp / "red.png"
        Image.new("RGB", (80, 80), (250, 0, 0)).save(icon)
        code, _, err = self.run_cli(
            self.src, "-o", self.out, "--preset", self.write_web_preset(),
            "--name", "Override", "--bundle-id", "com.override.app", "--icon", icon,
            "--no-strip-extensions", "--enable-file-sharing", "--keep-signature", "-q",
        )
        self.assertEqual(code, 0, err)
        info = self.info()
        self.assertEqual(info["CFBundleDisplayName"], "Override")
        self.assertEqual(info["CFBundleIdentifier"], "com.override.app")
        self.assertEqual(info["CFBundleShortVersionString"], "2.0")  # still from preset
        self.assertTrue(info["UIFileSharingEnabled"])
        self.assertEqual(self.icon_pixel(), (250, 0, 0))
        with zipfile.ZipFile(self.out) as zf:
            names = zf.namelist()
        self.assertIn(APP + "PlugIns/ChessWidget.appex/Info.plist", names)
        self.assertIn(APP + "_CodeSignature/CodeResources", names)

    def test_cli_suffix_overrides_preset_bundle_id(self):
        preset = self.write_web_preset(fields__bundleId="com.from.preset")
        code, _, err = self.run_cli(self.src, "-o", self.out, "--preset", preset,
                                    "--bundle-id-suffix", ".cli", "-q")
        self.assertEqual(code, 0, err)
        self.assertEqual(self.info()["CFBundleIdentifier"], fx.OLD_ID + ".cli")

    def test_save_preset_without_input(self):
        icon = self.tmp / "icon.jpg"
        Image.new("RGB", (100, 50), (0, 200, 0)).save(icon)
        target = self.tmp / "saved.cloakpreset"
        code, out, err = self.run_cli(
            "--save-preset", target, "--preset-name", "My dup", "--name", "Dup",
            "--bundle-id-suffix", ".dup", "--version", "3.0", "--strip-extensions",
            "--no-enable-file-sharing", "--keep-signature", "--icon", icon,
        )
        self.assertEqual(code, 0, err)
        self.assertIn(f"Preset saved: {target}", out)
        data = json.loads(target.read_text("utf-8"))
        self.assertEqual(data["schemaVersion"], 1)
        self.assertEqual(data["presetName"], "My dup")
        self.assertRegex(data["id"], r"^[0-9a-f-]{36}$")
        self.assertRegex(data["createdAt"], r"Z$")
        self.assertEqual(data["fields"], {
            "appName": "Dup", "bundleId": None, "bundleIdSuffix": ".dup", "version": "3.0",
            "buildNumber": None, "minimumOsVersion": None,
        })
        self.assertEqual(data["options"], {
            "stripExtensions": True, "enableFileSharing": False,
            "removeSupportedDevices": None, "stripCodeSignature": False,
        })
        png = base64.b64decode(data["iconPngBase64"])
        with Image.open(io.BytesIO(png)) as im:
            self.assertEqual((im.format, im.size), ("PNG", (100, 50)))

        # ...and the saved preset applies the same settings, icon included.
        code, _, err = self.run_cli(self.src, "-o", self.out, "--preset", target, "-q")
        self.assertEqual(code, 0, err)
        info = self.info()
        self.assertEqual((info["CFBundleDisplayName"], info["CFBundleIdentifier"]),
                         ("Dup", fx.OLD_ID + ".dup"))
        self.assertEqual(self.icon_pixel(), (0, 200, 0))

    def test_load_override_and_resave(self):
        target = self.tmp / "derived"
        code, _, err = self.run_cli("--preset", self.write_web_preset(),
                                    "--save-preset", target, "--version", "9.9", "-q")
        self.assertEqual(code, 0, err)
        saved = load_preset(self.tmp / "derived.cloakpreset")
        self.assertEqual(saved.preset_name, "Chess duplicate")  # inherited name
        self.assertNotEqual(saved.id, UUID)  # a derived preset gets its own identity
        self.assertEqual((saved.version, saved.app_name), ("9.9", "Chess 2"))
        self.assertEqual(saved.icon_bytes, ICON_PNG)

    def test_patch_and_save_together(self):
        target = self.tmp / "both.cloakpreset"
        code, _, err = self.run_cli(self.src, "-o", self.out, "--name", "Both",
                                    "--save-preset", target, "-q")
        self.assertEqual(code, 0, err)
        self.assertEqual(self.info()["CFBundleDisplayName"], "Both")
        saved = load_preset(target)
        self.assertEqual((saved.preset_name, saved.app_name), ("both", "Both"))
        self.assertIsNone(saved.icon_bytes)

    def test_errors(self):
        bad = self.tmp / "bad.cloakpreset"
        bad.write_text(json.dumps({"schemaVersion": 2}))
        code, _, err = self.run_cli(self.src, "-o", self.out, "--preset", bad)
        self.assertEqual(code, 1)
        self.assertIn("Unsupported preset schemaVersion", err)
        self.assertFalse(self.out.exists())

        code, _, err = self.run_cli(self.src, "--preset", self.tmp / "missing.cloakpreset")
        self.assertEqual((code, "not found" in err), (1, True))

        code, _, err = self.run_cli("--save-preset", self.tmp / "x", "--bundle-id-suffix", "bad suffix")
        self.assertEqual(code, 1)
        self.assertIn("bundleIdSuffix", err)

        for argv, needle in (
            ((), "input .ipa is required"),
            (("--preset", bad), "input .ipa is required"),
            (("--save-preset", self.tmp / "y", "-o", self.out), "--output requires"),
            ((self.src, "--preset-name", "x"), "--preset-name can only"),
            ((self.src, "--inspect", "--preset", bad), "--preset"),
            ((self.src, "--inspect", "--no-strip-extensions"), "--strip-extensions"),
        ):
            with self.subTest(argv=argv):
                code, _, err = self.run_cli(*argv)
                self.assertEqual(code, 2)
                self.assertIn(needle, err)

    def test_suffix_needs_template_bundle_id(self):
        info = fx.main_info()
        del info["CFBundleIdentifier"]
        src = fx.build_ipa(self.tmp / "noid.ipa", info=info)
        code, _, err = self.run_cli(src, "-o", self.out, "--bundle-id-suffix", ".dup")
        self.assertEqual(code, 1)
        self.assertIn("suffix", err)


if __name__ == "__main__":
    unittest.main()
