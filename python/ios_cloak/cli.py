"""Command-line interface for iOS Cloak.

Examples::

    ios-cloak App.ipa --inspect
    ios-cloak App.ipa -o App2.ipa --name "App 2" --bundle-id com.me.app2 --icon icon.png
    python -m ios_cloak.cli App.ipa --strip-extensions --enable-file-sharing
"""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path
from typing import Sequence

from . import __version__
from .core import IpaError, IpaMetadata, PatchOptions, inspect_ipa, patch_ipa

_PATCH_FLAGS = (
    "name", "bundle_id", "version", "build", "min_ios", "icon", "output",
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
            "--bundle-id com.me.chess2 --icon icon.png"
        ),
        formatter_class=argparse.RawDescriptionHelpFormatter,
    )
    parser.add_argument("input", type=Path, help="path to the input .ipa file")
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
    app.add_argument("--icon", type=Path, metavar="IMAGE", help="new app icon (PNG/JPEG/...; cropped to square)")

    ver = parser.add_argument_group("version")
    ver.add_argument("--version", metavar="X.Y.Z", help="set CFBundleShortVersionString")
    ver.add_argument("--build", metavar="N", help="set CFBundleVersion")
    ver.add_argument("--min-ios", metavar="X.Y", help="set MinimumOSVersion")

    tweaks = parser.add_argument_group("tweaks")
    tweaks.add_argument(
        "--strip-extensions", action="store_true",
        help="remove PlugIns/ and Watch/ (saves App ID slots on free accounts)",
    )
    tweaks.add_argument(
        "--enable-file-sharing", action="store_true",
        help="set UIFileSharingEnabled and LSSupportsOpeningDocumentsInPlace",
    )
    tweaks.add_argument(
        "--remove-supported-devices", action="store_true",
        help="delete the UISupportedDevices restriction",
    )
    tweaks.add_argument(
        "--keep-signature", action="store_true",
        help="keep existing _CodeSignature folders (stripped by default)",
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


def main(argv: Sequence[str] | None = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)

    if args.inspect:
        used = [f for f in _PATCH_FLAGS if getattr(args, f) is not None]
        used += [f for f in _PATCH_SWITCHES if getattr(args, f)]
        if used:
            parser.error(
                "--inspect cannot be combined with patch options: "
                + ", ".join("--" + u.replace("_", "-") for u in used)
            )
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

    output = args.output or default_output_path(args.input)
    options = PatchOptions(
        app_name=args.name,
        bundle_id=args.bundle_id,
        version=args.version,
        build_number=args.build,
        minimum_os_version=args.min_ios,
        icon_path=args.icon,
        strip_extensions=args.strip_extensions,
        enable_file_sharing=args.enable_file_sharing,
        remove_supported_devices=args.remove_supported_devices,
        strip_code_signature=not args.keep_signature,
    )

    progress = None
    if not args.quiet and sys.stderr.isatty():
        def progress(percent: int, message: str) -> None:
            text = message if len(message) <= 60 else "..." + message[-57:]
            sys.stderr.write(f"\r[{percent:3d}%] {text:<60}")
            if percent >= 100:
                sys.stderr.write("\n")
            sys.stderr.flush()

    try:
        result = patch_ipa(args.input, output, options, on_progress=progress)
    except IpaError as exc:
        if progress is not None:
            sys.stderr.write("\n")
        print(f"error: {exc}", file=sys.stderr)
        return 1

    if not args.quiet:
        for line in result.summary:
            print(line if line.startswith(("  ", "Warning")) else f"- {line}")
        print(f"Saved: {result.output_path}")
    return 0


if __name__ == "__main__":  # pragma: no cover
    sys.exit(main())
