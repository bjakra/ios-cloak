# -*- mode: python ; coding: utf-8 -*-
"""PyInstaller spec for the iOS Cloak desktop GUI (``python/run_gui.py``).

Bundles ``ios_cloak``, CustomTkinter (code + JSON themes/fonts), Pillow and
tkinter with its Tcl/Tk runtime into a windowed ``iOS-Cloak`` executable, so
the end user needs no Python installation.

Build mode comes from the ``IOS_CLOAK_BUILD_MODE`` environment variable:

* ``onefile`` (default on Windows): one self-extracting executable. This is
  the same as ``pyinstaller --onefile --windowed``.
* ``onedir``  (default elsewhere): an ``iOS-Cloak/`` folder. The AppImage
  uses this because it is already compressed and starts faster.

Usage (from the repository root)::

    pyinstaller --noconfirm --clean packaging/ios-cloak.spec
"""

import os
import sys
from pathlib import Path

from PyInstaller.utils.hooks import collect_data_files, collect_submodules

APP_NAME = "iOS-Cloak"
REPO_ROOT = Path(SPECPATH).resolve().parent  # noqa: F821 - injected by PyInstaller
PYTHON_DIR = REPO_ROOT / "python"
ENTRY_SCRIPT = PYTHON_DIR / "run_gui.py"
ICON_PNG = REPO_ROOT / "web" / "assets" / "apple-touch-icon.png"

BUILD_MODE = os.environ.get(
    "IOS_CLOAK_BUILD_MODE", "onefile" if sys.platform == "win32" else "onedir"
).strip().lower()
if BUILD_MODE not in {"onefile", "onedir"}:
    raise SystemExit(f"IOS_CLOAK_BUILD_MODE must be 'onefile' or 'onedir', got {BUILD_MODE!r}")

for required in (ENTRY_SCRIPT, PYTHON_DIR / "ios_cloak" / "gui.py"):
    if not required.is_file():
        raise SystemExit(f"Missing build input: {required}")


def _windows_icon():
    """Convert the shared PNG logo into a multi-size .ico for the Windows exe."""
    if sys.platform != "win32" or not ICON_PNG.is_file():
        return None
    from PIL import Image

    work_dir = Path(globals().get("workpath") or (REPO_ROOT / "build"))
    work_dir.mkdir(parents=True, exist_ok=True)
    ico_path = work_dir / f"{APP_NAME}.ico"
    with Image.open(ICON_PNG) as src:
        # Pillow only writes ICO sizes <= the source size, so upscale to 256 first.
        img = src.convert("RGBA").resize((256, 256), Image.Resampling.LANCZOS)
        img.save(ico_path, sizes=[(s, s) for s in (16, 24, 32, 48, 64, 128, 256)])
    return str(ico_path)


ICON = _windows_icon()

datas = collect_data_files("customtkinter")  # themes/*.json, fonts, icons

hiddenimports = sorted(
    set(collect_submodules("customtkinter"))
    | {
        # run_gui.py imports these lazily; list them so analysis always finds them.
        "ios_cloak",
        "ios_cloak.core",
        "ios_cloak.cli",
        "ios_cloak.gui",
        # Tk integration that PyInstaller can miss through Pillow/CustomTkinter.
        "PIL.ImageTk",
        "PIL._tkinter_finder",
        "tkinter",
        "tkinter.filedialog",
        "tkinter.messagebox",
    }
)

a = Analysis(  # noqa: F821
    [str(ENTRY_SCRIPT)],
    pathex=[str(PYTHON_DIR)],
    binaries=[],
    datas=datas,
    hiddenimports=hiddenimports,
    hookspath=[],
    hooksconfig={},
    runtime_hooks=[],
    excludes=["pytest", "_pytest", "IPython", "matplotlib", "numpy"],
    noarchive=False,
    optimize=0,
)
pyz = PYZ(a.pure)  # noqa: F821

common_exe_options = dict(
    name=APP_NAME,
    debug=False,
    bootloader_ignore_signals=False,
    strip=False,
    upx=False,  # UPX-packed executables trigger antivirus false positives
    console=False,  # windowed: no terminal window on Windows/macOS
    disable_windowed_traceback=False,
    argv_emulation=False,
    target_arch=None,
    codesign_identity=None,
    entitlements_file=None,
    icon=ICON,
)

if BUILD_MODE == "onefile":
    exe = EXE(  # noqa: F821
        pyz,
        a.scripts,
        a.binaries,
        a.datas,
        [],
        upx_exclude=[],
        runtime_tmpdir=None,
        **common_exe_options,
    )
else:
    exe = EXE(  # noqa: F821
        pyz,
        a.scripts,
        [],
        exclude_binaries=True,
        **common_exe_options,
    )
    coll = COLLECT(  # noqa: F821
        exe,
        a.binaries,
        a.datas,
        strip=False,
        upx=False,
        upx_exclude=[],
        name=APP_NAME,
    )
