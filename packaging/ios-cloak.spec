# -*- mode: python ; coding: utf-8 -*-
"""PyInstaller spec for the iOS Cloak desktop GUI (``python/run_gui.py``).

Bundles ``ios_cloak``, PySide6 (QtCore/QtGui/QtWidgets and the Qt plugins they
need), Pillow and the optional Pillow image plugins (``pillow_heif`` for
HEIC/HEIF with its native libheif, ``pillow_jxl`` for JPEG XL when installed)
into a windowed ``iOS-Cloak`` executable, so the end user needs no Python
installation. Unused heavy Qt modules (WebEngine, Quick/QML,
Multimedia, 3D, ...) are excluded, and leftover Qt libraries or plugins that
depend on them are filtered out to keep the AppImage and .exe lean.

Build mode comes from the ``IOS_CLOAK_BUILD_MODE`` environment variable:

* ``onefile`` (default on Windows): one self-extracting executable. This is
  the same as ``pyinstaller --onefile --windowed``.
* ``onedir``  (default elsewhere): an ``iOS-Cloak/`` folder. The AppImage
  uses this because it is already compressed and starts faster.

Usage (from the repository root)::

    pyinstaller --noconfirm --clean packaging/ios-cloak.spec
"""

import os
import re
import sys
from importlib.util import find_spec
from pathlib import Path

from PyInstaller.utils.hooks import collect_delvewheel_libs_directory, collect_submodules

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

# --------------------------------------------------------------------------- #
# Qt trimming
# --------------------------------------------------------------------------- #

# PySide6 Python modules the GUI never imports. Excluding them stops
# PyInstaller's hooks from collecting their (large) Qt libraries.
EXCLUDED_QT_MODULES = [
    "PySide6.Qt3DAnimation", "PySide6.Qt3DCore", "PySide6.Qt3DExtras",
    "PySide6.Qt3DInput", "PySide6.Qt3DLogic", "PySide6.Qt3DRender",
    "PySide6.QtBluetooth", "PySide6.QtCharts", "PySide6.QtDataVisualization",
    "PySide6.QtDesigner", "PySide6.QtGraphs", "PySide6.QtGraphsWidgets",
    "PySide6.QtHelp", "PySide6.QtHttpServer", "PySide6.QtLocation",
    "PySide6.QtMultimedia", "PySide6.QtMultimediaWidgets", "PySide6.QtNfc",
    "PySide6.QtPdf", "PySide6.QtPdfWidgets", "PySide6.QtPositioning",
    "PySide6.QtQml", "PySide6.QtQuick", "PySide6.QtQuick3D",
    "PySide6.QtQuickControls2", "PySide6.QtQuickTest", "PySide6.QtQuickWidgets",
    "PySide6.QtRemoteObjects", "PySide6.QtScxml", "PySide6.QtSensors",
    "PySide6.QtSerialBus", "PySide6.QtSerialPort", "PySide6.QtSpatialAudio",
    "PySide6.QtSql", "PySide6.QtStateMachine", "PySide6.QtTest",
    "PySide6.QtTextToSpeech", "PySide6.QtUiTools", "PySide6.QtWebChannel",
    "PySide6.QtWebEngineCore", "PySide6.QtWebEngineQuick", "PySide6.QtWebEngineWidgets",
    "PySide6.QtWebSockets", "PySide6.QtWebView",
]

EXCLUDED_PY_MODULES = [
    # The GUI is Qt-based; keep Tcl/Tk out even if the build Python ships it.
    "tkinter", "_tkinter", "customtkinter",
    "pytest", "_pytest", "IPython", "matplotlib", "numpy",
]

# NOTE: Qt6Svg, Qt6DBus, Qt6Network and the imageformats/iconengines plugins
# are deliberately absent from these drop lists (Kvantum needs Qt6Svg).
#
# Qt shared libraries / plugins that only serve the excluded modules but can
# still be dragged in through plugin dependencies (e.g. the virtual-keyboard
# input context pulls in QtQuick + QtQml).
_QT_LIB_DROP = re.compile(
    r"Qt6(3D\w*|Bluetooth|Charts|DataVisualization|Designer\w*|Graphs\w*|Help|HttpServer|"
    r"Location|Multimedia\w*|Nfc|Pdf\w*|Positioning\w*|Qml\w*|Quick\w*|RemoteObjects|"
    r"Scxml|Sensors|SerialBus|SerialPort|ShaderTools|SpatialAudio|Sql|StateMachine\w*|"
    r"Test|TextToSpeech|VirtualKeyboard\w*|WebChannel|WebEngine\w*|WebSockets|WebView\w*)\b",
    re.IGNORECASE,
)
_QT_PLUGIN_DIR_DROP = {
    "assetimporters", "designer", "generic_qml", "geometryloaders", "multimedia",
    "position", "qmllint", "qmltooling", "renderers", "renderplugins", "sceneparsers",
    "sensors", "sqldrivers", "texttospeech", "webview",
}
_QT_FILE_DROP = re.compile(
    # libqgtk3: the GTK3 platform theme would bundle the build host's GTK
    # stack, a classic AppImage breakage; Qt falls back to its own dialogs.
    r"(^|[\\/])(opengl32sw\.dll|(lib)?qpdf\.(dll|so)|(lib)?qtvirtualkeyboardplugin\.(dll|so)|libqgtk3\.so|"
    r"QtWebEngineProcess(\.exe)?|qtwebengine\w*\.pak)$",
    re.IGNORECASE,
)

# The GTK stack the dropped libqgtk3 plugin dragged in from the build host
# (Linux). Nothing else in the bundle links against these.
_GTK_STACK_DROP = re.compile(
    r"^lib(gtk-3|gdk-3|gdk_pixbuf-2\.0|atk-1\.0|atk-bridge-2\.0|atspi|epoxy|glycin-\d+|"
    r"cairo|cairo-gobject|pixman-1|pango-1\.0|pangocairo-1\.0|pangoft2-1\.0|"
    r"tinysparql-3\.0|json-glib-1\.0|cloudproviders|seccomp|rsvg-2)\.so"
)

# Libraries that must come from the host system, following the standard
# AppImage excludelist (https://github.com/AppImageCommunity/pkg2appimage
# /blob/master/excludelist). Linux only.
#
# libfontconfig must match the host's /etc/fonts/conf.d/: a bundled copy from
# the Ubuntu 22.04 build runner warns on newer distros (e.g. Fedora:
# "invalid attribute 'xsi:nil'" in 48-guessfamily.conf) and can miss fonts.
# Its dependencies go with it (libxml2 is the XML parser Fedora builds of
# fontconfig use instead of expat): if libfreetype/libharfbuzz/libexpat stayed
# bundled, PyInstaller's search path would make the host's newer fontconfig
# bind to the build runner's older copies (mixed font stack, possible
# "symbol lookup error"). Bundled consumers only need long-stable API
# (Fc*, FT_*, XML_*), which the packaging checks verify against Ubuntu 22.04.
_HOST_LIB_DROP = re.compile(r"^lib(fontconfig|freetype|harfbuzz|expat|xml2)\.so(\.\d+)*$")


def _keep(dest: str) -> bool:
    """Whether a collected file (by its destination path) stays in the bundle."""
    norm = dest.replace("\\", "/")
    if sys.platform.startswith("linux"):
        basename = norm.rsplit("/", 1)[-1]
        if _GTK_STACK_DROP.match(basename) or _HOST_LIB_DROP.match(basename):
            return False
    if not re.search(r"PySide6/|Qt6", norm):
        return True  # not Qt: Python, Pillow, ios_cloak, system libs
    parts = norm.split("/")
    if "qml" in parts:
        return False
    if "plugins" in parts:
        idx = parts.index("plugins")
        if idx + 1 < len(parts) and parts[idx + 1] in _QT_PLUGIN_DIR_DROP:
            return False
    if "translations" in parts:
        # Keep only the Qt base catalogs used by standard dialogs.
        return re.match(r"qt(base)?_[\w-]+\.qm$", parts[-1]) is not None
    if _QT_FILE_DROP.search(norm):
        return False
    return _QT_LIB_DROP.search(parts[-1]) is None


# --------------------------------------------------------------------------- #
# Windows icon
# --------------------------------------------------------------------------- #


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

# --------------------------------------------------------------------------- #
# Analysis
# --------------------------------------------------------------------------- #

hiddenimports = [
    # run_gui.py imports the GUI lazily; list the package explicitly.
    "ios_cloak",
    "ios_cloak.appstore",
    "ios_cloak.cli",
    "ios_cloak.core",
    "ios_cloak.gui",
    "ios_cloak.preset",
    "PySide6.QtCore",
    "PySide6.QtGui",
    "PySide6.QtWidgets",
    # Kept explicitly: the Kvantum style plugin that build_linux_appimage.sh adds
    # to plugins/styles/ links libQt6Svg.so.6 to render SVG themes, and the
    # imageformats/libqsvg + iconengines/libqsvgicon plugins draw SVG icons.
    # Importing QtSvg makes PyInstaller collect the library and both plugins.
    "PySide6.QtSvg",
]
extra_binaries = []
extra_datas = []

# Optional Pillow plugins, registered at runtime by
# ios_cloak.core.register_optional_image_plugins() inside try/except. They are
# bundled when installed in the build environment (pillow-heif is listed in
# python/requirements.txt; pillow-jxl-plugin is the optional "jxl" extra).
if find_spec("pillow_heif") is not None:
    # HeifImagePlugin/as_plugin are imported dynamically by register_heif_opener().
    hiddenimports += collect_submodules("pillow_heif") + ["_pillow_heif"]
    # Linux/macOS: libheif, libde265 and libx265 live in pillow_heif.libs/ and are
    # found through the extension's RPATH by PyInstaller's dependency analysis.
    # Windows: the delvewheel-repaired wheel loads its DLLs via
    # os.add_dll_directory(), which analysis cannot see, so collect them explicitly
    # (this helper is a no-op on other platforms).
    extra_datas, extra_binaries = collect_delvewheel_libs_directory(
        "pillow_heif", datas=extra_datas, binaries=extra_binaries
    )
    print("ios-cloak.spec: bundling pillow_heif (HEIC/HEIF)")
else:
    print("ios-cloak.spec: WARNING pillow_heif not installed; HEIC/HEIF icons unsupported")
if find_spec("pillow_jxl") is not None:
    hiddenimports += collect_submodules("pillow_jxl")
    print("ios-cloak.spec: bundling pillow_jxl (JPEG XL)")

a = Analysis(  # noqa: F821
    [str(ENTRY_SCRIPT)],
    pathex=[str(PYTHON_DIR)],
    binaries=extra_binaries,
    datas=extra_datas,
    hiddenimports=hiddenimports,
    hookspath=[],
    hooksconfig={},
    runtime_hooks=[],
    excludes=EXCLUDED_QT_MODULES + EXCLUDED_PY_MODULES,
    noarchive=False,
    optimize=0,
)

_before = len(a.binaries) + len(a.datas)
a.binaries = [entry for entry in a.binaries if _keep(entry[0])]
a.datas = [entry for entry in a.datas if _keep(entry[0])]
print(f"ios-cloak.spec: trimmed {_before - len(a.binaries) - len(a.datas)} unused Qt/GTK files")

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
