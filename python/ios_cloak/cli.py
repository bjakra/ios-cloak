"""Command-line interface for iOS Cloak.

Examples::

    ios-cloak App.ipa --inspect
    ios-cloak App.ipa -o App2.ipa --name "App 2" --bundle-id com.me.app2 --icon icon.png
    python -m ios_cloak.cli App.ipa --strip-extensions --enable-file-sharing
    ios-cloak --save-preset dup.cloakpreset --name "Dup" --bundle-id-suffix .dup --icon icon.png
    ios-cloak App.ipa --preset dup.cloakpreset --name "Override"
"""

from __future__ import annotations

import argparse
import json
import sys
from dataclasses import replace
from pathlib import Path
from tempfile import TemporaryDirectory
from typing import Sequence

from . import __version__
from .core import IpaError, IpaMetadata, inspect_ipa, patch_ipa
from .preset import (
    Preset,
    PresetError,
    icon_file_to_png,
    load_preset,
    new_preset,
    preset_to_patch_options,
    save_preset,
)

_PATCH_FLAGS = (
    "name", "bundle_id", "bundle_id_suffix", "version", "build", "min_ios", "icon", "output",
    "preset", "save_preset", "preset_name",
)
_PATCH_SWITCHES = (
    "strip_extensions", "enable_file_sharing", "remove_supported_devices", "keep_signature",
)


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="ios-cloak",
        description=(
            "Patch a decrypted iOS .ipa: rename the app, change its bundle identifier, "
            "replace its icon and apply common Info.plist tweaks. The output is unsigned "
            "and ready to sign with AltStore, SideStore, Sideloadly, etc."
        ),
        epilog=(
            "examples:\n"
            "  ios-cloak Chess.ipa --inspect\n"
            "  ios-cloak Chess.ipa -o Chess2.ipa --name 'Chess 2' "
            "--bundle-id com.me.chess2 --icon icon.png\n"
            "  ios-cloak --save-preset dup.cloakpreset --bundle-id-suffix .dup --strip-extensions\n"
            "  ios-cloak Chess.ipa --preset dup.cloakpreset --name 'Chess Dup'\n"
            "\n"
            "Explicit flags override the values loaded with --preset."
        ),
        formatter_class=argparse.RawDescriptionHelpFormatter,
    )
    parser.add_argument(
        "input", type=Path, nargs="?",
        help="path to the input .ipa file (optional when only using --save-preset)",
    )
    parser.add_argument(
        "-o", "--output", type=Path,
        help="output .ipa path (default: <input>-patched.ipa next to the input)",
    )
    parser.add_argument(
        "--inspect", action="store_true",
        help="print the app's metadata and exit without modifying anything",
    )
    parser.add_argument(
        "--json", action="store_true",
        help="with --inspect: print metadata as JSON",
    )

    app = parser.add_argument_group("app identity")
    app.add_argument("--name", metavar="NAME", help="new display name (CFBundleDisplayName/CFBundleName)")
    app.add_argument("--bundle-id", metavar="ID", help="new bundle identifier, e.g. com.example.app2")
    app.add_argument(
        "--bundle-id-suffix", metavar="SUFFIX",
        help="append SUFFIX to the input's bundle ID, e.g. .dup (ignored if --bundle-id is set)",
    )
    app.add_argument("--icon", type=Path, metavar="IMAGE", help="new app icon (PNG/JPEG/...; cropped to square)")

    ver = parser.add_argument_group("version")
    ver.add_argument("--version", metavar="X.Y.Z", help="set CFBundleShortVersionString")
    ver.add_argument("--build", metavar="N", help="set CFBundleVersion")
    ver.add_argument("--min-ios", metavar="X.Y", help="set MinimumOSVersion")

    # Tri-state switches: unset (None) lets a --preset value through, while
    # --x / --no-x override it either way.
    tweaks = parser.add_argument_group("tweaks")
    tweaks.add_argument(
        "--strip-extensions", action=argparse.BooleanOptionalAction, default=None,
        help="remove PlugIns/ and Watch/ (saves App ID slots on free accounts)",
    )
    tweaks.add_argument(
        "--enable-file-sharing", action=argparse.BooleanOptionalAction, default=None,
        help="set UIFileSharingEnabled and LSSupportsOpeningDocumentsInPlace",
    )
    tweaks.add_argument(
        "--remove-supported-devices", action=argparse.BooleanOptionalAction, default=None,
        help="delete the UISupportedDevices restriction",
    )
    tweaks.add_argument(
        "--keep-signature", action=argparse.BooleanOptionalAction, default=None,
        help="keep existing _CodeSignature folders (stripped by default)",
    )

    presets = parser.add_argument_group("presets (.cloakpreset, shared with the web app)")
    presets.add_argument(
        "--preset", type=Path, metavar="FILE",
        help="load settings (and icon) from a .cloakpreset file; explicit flags override it",
    )
    presets.add_argument(
        "--save-preset", type=Path, metavar="FILE",
        help="save the effective settings (and icon) as a .cloakpreset file",
    )
    presets.add_argument(
        "--preset-name", metavar="NAME",
        help="name stored by --save-preset (default: the loaded preset's name or FILE's stem)",
    )
    parser.add_argument("-q", "--quiet", action="store_true", help="only print errors")
    parser.add_argument(
        "-V", "--tool-version", action="version", version=f"%(prog)s {__version__}",
        help="show the ios-cloak version and exit",
    )
    return parser


def default_output_path(input_path: Path) -> Path:
    return input_path.with_name(f"{input_path.stem}-patched.ipa")


def format_metadata(meta: IpaMetadata) -> str:
    def yn(flag: bool) -> str:
        return "yes" if flag else "no"

    version = meta.version or "-"
    if meta.build_number:
        version += f" ({meta.build_number})"
    rows = [
        ("App bundle", meta.app_dir),
        ("Name", meta.app_name or "-"),
        ("Bundle ID", meta.bundle_id or "-"),
        ("Version", version),
        ("Minimum iOS", meta.minimum_os_version or "-"),
        ("Executable", meta.executable_name or "-"),
        ("App extensions", str(meta.plugins_count)),
        ("Watch apps", str(meta.watch_count)),
        ("Assets.car", yn(meta.has_assets_car)),
        ("File sharing", yn(meta.file_sharing_enabled)),
        ("UISupportedDevices", yn(meta.has_supported_devices)),
        ("Encrypted", yn(meta.is_encrypted)),
        ("Icon", f"{len(meta.icon_bytes)} bytes (PNG)" if meta.icon_bytes else "none"),
    ]
    width = max(len(label) for label, _ in rows) + 1
    return "\n".join(f"{label + ':':<{width}} {value}" for label, value in rows)


def metadata_to_dict(meta: IpaMetadata) -> dict:
    data = {k: v for k, v in vars(meta).items() if k != "icon_bytes"}
    data["has_icon"] = meta.icon_bytes is not None
    return data


def merge_preset(base: Preset | None, args: argparse.Namespace) -> Preset:
    """Apply explicit CLI flags on top of ``base`` (or an empty preset)."""
    merged = replace(base) if base is not None else Preset(preset_name="", id="", created_at="")
    for attr, flag in (
        ("app_name", "name"),
        ("version", "version"),
        ("build_number", "build"),
        ("minimum_os_version", "min_ios"),
    ):
        value = getattr(args, flag)
        if value is not None:
            setattr(merged, attr, value)
    if args.bundle_id is not None or args.bundle_id_suffix is not None:
        # Either flag replaces the preset's whole bundle ID choice.
        merged.bundle_id = args.bundle_id
        merged.bundle_id_suffix = args.bundle_id_suffix
    for attr in ("strip_extensions", "enable_file_sharing", "remove_supported_devices"):
        value = getattr(args, attr)
        if value is not None:
            setattr(merged, attr, value)
    if args.keep_signature is not None:
        merged.strip_code_signature = not args.keep_signature
    return merged


def _save_cli_preset(merged: Preset, base: Preset | None, args: argparse.Namespace) -> Path:
    name = args.preset_name or (base.preset_name if base else "") or args.save_preset.stem
    settings = {k: v for k, v in vars(merged).items() if k not in ("preset_name", "id", "created_at")}
    if args.icon is not None:
        settings["icon_bytes"] = icon_file_to_png(args.icon)
        settings["icon_catalog"] = None
    return save_preset(new_preset(name, **settings), args.save_preset)


def main(argv: Sequence[str] | None = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)

    if args.inspect:
        used = [f for f in _PATCH_FLAGS if getattr(args, f) is not None]
        used += [f for f in _PATCH_SWITCHES if getattr(args, f) is not None]
        if used:
            parser.error(
                "--inspect cannot be combined with patch options: "
                + ", ".join("--" + u.replace("_", "-") for u in used)
            )
        if args.input is None:
            parser.error("--inspect requires an input .ipa")
        try:
            meta = inspect_ipa(args.input)
        except IpaError as exc:
            print(f"error: {exc}", file=sys.stderr)
            return 1
        if args.json:
            print(json.dumps(metadata_to_dict(meta), indent=2))
        else:
            print(format_metadata(meta))
        return 0

    if args.json:
        parser.error("--json can only be used with --inspect")
    if args.preset_name is not None and args.save_preset is None:
        parser.error("--preset-name can only be used with --save-preset")
    if args.input is None:
        if args.save_preset is None:
            parser.error("an input .ipa is required (or use --save-preset to only save a preset)")
        if args.output is not None:
            parser.error("--output requires an input .ipa")

    try:
        base = load_preset(args.preset) if args.preset is not None else None
        merged = merge_preset(base, args)
        if args.save_preset is not None:
            saved = _save_cli_preset(merged, base, args)
            if not args.quiet:
                print(f"Preset saved: {saved}")
    except PresetError as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 1
    if args.input is None:
        return 0

    output = args.output or default_output_path(args.input)

    progress = None
    if not args.quiet and sys.stderr.isatty():
        def progress(percent: int, message: str) -> None:
            text = message if len(message) <= 60 else "..." + message[-57:]
            sys.stderr.write(f"\r[{percent:3d}%] {text:<60}")
            if percent >= 100:
                sys.stderr.write("\n")
            sys.stderr.flush()

    try:
        with TemporaryDirectory(prefix="ios-cloak-") as tmp:
            needs_template_id = not merged.bundle_id and bool(merged.bundle_id_suffix)
            metadata = inspect_ipa(args.input) if needs_template_id else None
            options = preset_to_patch_options(
                merged, metadata,
                icon_out_path=None if args.icon is not None else Path(tmp) / "preset-icon.png",
                target_ipa=args.input if args.icon is None else None,
            )
            if args.icon is not None:
                options.icon_path = args.icon
            elif merged.icon_catalog is not None and options.native_icon is None:
                print("Warning: the saved icon catalog could not be merged. Using the preset PNG.", file=sys.stderr)
            if needs_template_id and options.bundle_id is None:
                raise PresetError(
                    "Cannot apply the bundle ID suffix: the input app has no CFBundleIdentifier"
                )
            result = patch_ipa(args.input, output, options, on_progress=progress)
    except (IpaError, PresetError) as exc:
        if progress is not None:
            sys.stderr.write("\n")
        print(f"error: {exc}", file=sys.stderr)
        return 1

    if not args.quiet:
        if base is not None:
            print(f"- Applied preset '{base.preset_name}'")
        for line in result.summary:
            print(line if line.startswith(("  ", "Warning")) else f"- {line}")
        print(f"Saved: {result.output_path}")
    return 0


if __name__ == "__main__":  # pragma: no cover
    sys.exit(main())
