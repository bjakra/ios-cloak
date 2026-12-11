#!/usr/bin/env bash
# Build dist/iOS-Cloak-linux-x86_64.AppImage: a portable desktop GUI that
# needs no Python, PySide6/Qt or Pillow on the user's machine.
#
# Requirements on the build machine:
#   * x86_64 Linux with Python 3.10+ (Debian/Ubuntu: sudo apt install python3-venv)
#   * the X11/xcb libraries Qt's platform plugins link against, so PyInstaller
#     can bundle them (Debian/Ubuntu: see the apt list in
#     .github/workflows/release.yml, e.g. libxcb-cursor0 libxkbcommon-x11-0)
#   * network access, to pip-install PyInstaller and the app dependencies and,
#     if it is not on PATH, to download appimagetool
#   * for the bundled Kvantum style plugin (WITH_KVANTUM=1, the default): a C++17
#     compiler, binutils and X11 development files (Debian/Ubuntu: libx11-dev;
#     Fedora: libX11-devel). The matching Qt SDK is downloaded with aqtinstall
#     and cached in $BUILD_DIR. CMake and Ninja are installed as needed.
#
# Environment overrides:
#   PYTHON         interpreter used to create the build venv (default: python3)
#   USE_VENV       1 = isolated venv in $BUILD_DIR (default); 0 = use $PYTHON as is
#   BUILD_DIR      scratch directory (default: <repo>/build/linux)
#   DIST_DIR       output directory  (default: <repo>/dist)
#   APPIMAGETOOL   path to appimagetool (default: PATH lookup, else download)
#   APPIMAGETOOL_URL  download URL used when appimagetool is not found
#   VERSION        version string embedded by appimagetool (optional)
#   WITH_KVANTUM   1 = build and bundle the Kvantum Qt style plugin (default); 0 = skip
#   KVANTUM_REF    Kvantum git tag or commit to build (default: V1.1.6)
#   KVANTUM_SHA256 SHA-256 of that source tarball (pinned for the default ref;
#                  verification is skipped with a warning for other refs unless set)
#   QT_SDK_DIR     cache for the aqtinstall Qt SDKs  (default: $BUILD_DIR/qt-sdk)
#   CMAKE_INCLUDE_PATH / CMAKE_LIBRARY_PATH  extra X11 header/library dirs (optional)

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"

PYTHON="${PYTHON:-python3}"
USE_VENV="${USE_VENV:-1}"
BUILD_DIR="${BUILD_DIR:-$REPO_ROOT/build/linux}"
DIST_DIR="${DIST_DIR:-$REPO_ROOT/dist}"
APPIMAGETOOL="${APPIMAGETOOL:-}"
APPIMAGETOOL_URL="${APPIMAGETOOL_URL:-https://github.com/AppImage/appimagetool/releases/download/continuous/appimagetool-x86_64.AppImage}"

APP_NAME="iOS-Cloak"
APP_ID="ios-cloak"
APPIMAGE_NAME="iOS-Cloak-linux-x86_64.AppImage"
SPEC_FILE="$SCRIPT_DIR/ios-cloak.spec"
ICON_SRC="$REPO_ROOT/web/assets/apple-touch-icon.png"
PYINSTALLER_REQ="pyinstaller>=6.10,<7"

WITH_KVANTUM="${WITH_KVANTUM:-1}"
KVANTUM_DEFAULT_REF="V1.1.6"
KVANTUM_DEFAULT_SHA256="5f487bbf4141b53d1ef991266a3b9dadece665d8b09d698b4d7ff7bed569c08e"
KVANTUM_REF="${KVANTUM_REF:-$KVANTUM_DEFAULT_REF}"
if [[ -z "${KVANTUM_SHA256+set}" ]]; then
    if [[ "$KVANTUM_REF" == "$KVANTUM_DEFAULT_REF" ]]; then
        KVANTUM_SHA256="$KVANTUM_DEFAULT_SHA256"
    else
        KVANTUM_SHA256=""
    fi
fi

log() { printf '\033[1;34m==>\033[0m %s\n' "$*"; }
die() { printf '\033[1;31merror:\033[0m %s\n' "$*" >&2; exit 1; }

# --------------------------------------------------------------------------- #
# Preflight
# --------------------------------------------------------------------------- #
[[ "$(uname -s)" == "Linux" ]] || die "this script must run on Linux"
[[ "$(uname -m)" == "x86_64" ]] || die "only x86_64 AppImages are supported (host: $(uname -m))"
[[ -f "$SPEC_FILE" ]] || die "missing $SPEC_FILE"
[[ -f "$ICON_SRC" ]] || die "missing icon $ICON_SRC"
[[ -f "$REPO_ROOT/python/requirements.txt" ]] || die "missing python/requirements.txt"
PYTHON_PATH="$(command -v "$PYTHON")" || die "python interpreter '$PYTHON' not found"
PYTHON="$(realpath -s "$PYTHON_PATH")"
case "$WITH_KVANTUM" in
    0) ;;
    1)
        [[ "$KVANTUM_REF" =~ ^[[:alnum:]][[:alnum:]._-]*$ ]] || die "KVANTUM_REF must be a tag or commit"
        command -v readelf >/dev/null || die "readelf (binutils) is required to verify Kvantum"
        command -v "${CXX:-c++}" >/dev/null || die "a C++17 compiler is required to build Kvantum"
        ;;
    *) die "WITH_KVANTUM must be 0 or 1" ;;
esac

"$PYTHON" - <<'PY' || die "Python 3.10+ is required"
import sys
if sys.version_info < (3, 10):
    raise SystemExit(f"Python {sys.version.split()[0]} is too old")
PY

mkdir -p "$BUILD_DIR" "$DIST_DIR"
BUILD_DIR="$(cd "$BUILD_DIR" && pwd)"
QT_SDK_DIR="$(realpath -m "${QT_SDK_DIR:-$BUILD_DIR/qt-sdk}")"

# --------------------------------------------------------------------------- #
# Python build environment
# --------------------------------------------------------------------------- #
if [[ "$USE_VENV" == "1" ]]; then
    VENV_DIR="$BUILD_DIR/venv"
    if [[ ! -x "$VENV_DIR/bin/python" ]]; then
        log "Creating build virtualenv in $VENV_DIR"
        "$PYTHON" -m venv "$VENV_DIR"
    fi
    PY="$VENV_DIR/bin/python"
else
    PY="$PYTHON"
fi

log "Installing build dependencies"
"$PY" -m pip install --disable-pip-version-check --quiet --upgrade pip
"$PY" -m pip install --disable-pip-version-check --quiet \
    -r "$REPO_ROOT/python/requirements.txt" "$PYINSTALLER_REQ"

log "Checking that the GUI imports cleanly"
PYTHONPATH="$REPO_ROOT/python" QT_QPA_PLATFORM=offscreen "$PY" -c \
    "import PySide6.QtWidgets, PIL.Image, ios_cloak.core, ios_cloak.appstore, ios_cloak.gui" \
    || die "the GUI failed to import (is python/ios_cloak/gui.py a PySide6 app?)"

# --------------------------------------------------------------------------- #
# PyInstaller (onedir; the AppImage squashfs provides the compression)
# --------------------------------------------------------------------------- #
PYI_DIST="$BUILD_DIR/pyinstaller-dist"
PYI_WORK="$BUILD_DIR/pyinstaller-work"
log "Running PyInstaller"
rm -rf "$PYI_DIST"
IOS_CLOAK_BUILD_MODE=onedir "$PY" -m PyInstaller \
    --noconfirm --clean --log-level WARN \
    --distpath "$PYI_DIST" --workpath "$PYI_WORK" \
    "$SPEC_FILE"
[[ -x "$PYI_DIST/$APP_NAME/$APP_NAME" ]] || die "PyInstaller did not produce $PYI_DIST/$APP_NAME/$APP_NAME"

# --------------------------------------------------------------------------- #
# Kvantum style plugin, built against the exact bundled Qt
# --------------------------------------------------------------------------- #
# The SDK is cached by the runtime version reported by PySide6. Compile the
# plugin with the current build machine's toolchain, including on CI.
build_kvantum() (
    local qt_version="$1" plugin_dir="$2" source_out="$3"
    local qt_root="$QT_SDK_DIR/$qt_version"
    local qt_dir="$qt_root/gcc_64"
    local qt_svg_config="$qt_dir/lib/cmake/Qt6Svg/Qt6SvgConfig.cmake"

    # Validate X11 headers early. CMake will find the matching X11 library.
    local -a inc_flags=() inc_dirs=()
    IFS=: read -r -a inc_dirs <<< "${CMAKE_INCLUDE_PATH:-}"
    local d
    for d in "${inc_dirs[@]}"; do [[ -n "$d" ]] && inc_flags+=("-I$d"); done
    printf '#include <X11/Xlib.h>\n#include <X11/Xatom.h>\n' \
        | "${CXX:-c++}" "${inc_flags[@]}" -fsyntax-only -x c++ - >/dev/null 2>&1 \
        || die "X11 development files are needed (Debian/Ubuntu: libx11-dev; Fedora: libX11-devel), or set WITH_KVANTUM=0"

    if [[ -f "$qt_root/.complete" && -f "$qt_svg_config" && -x "$qt_dir/libexec/moc" ]]; then
        log "Using cached Qt $qt_version SDK"
    else
        log "Fetching Qt $qt_version SDK (qtbase, qtsvg, icu)"
        "$PY" -m pip install --disable-pip-version-check --quiet "aqtinstall>=3.2"
        rm -rf "$qt_root"
        mkdir -p "$QT_SDK_DIR"
        # aqt writes a log in its current directory.
        (
            cd "$BUILD_DIR"
            "$PY" -m aqt install-qt linux desktop "$qt_version" linux_gcc_64 \
                    --archives qtbase qtsvg icu --outputdir "$QT_SDK_DIR" \
                || "$PY" -m aqt install-qt linux desktop "$qt_version" gcc_64 \
                    --archives qtbase qtsvg icu --outputdir "$QT_SDK_DIR"
        ) || die "aqtinstall could not fetch Qt $qt_version"
        [[ -f "$qt_svg_config" ]] || die "Qt SDK incomplete: $qt_dir"
        touch "$qt_root/.complete"
    fi
    [[ "$("$qt_dir/libexec/moc" -v 2>&1)" == "moc $qt_version" ]] \
        || die "Qt SDK tools at $qt_dir cannot run or do not match Qt $qt_version"

    "$PY" -m pip install --disable-pip-version-check --quiet "cmake>=3.21"
    local cmake_bin ninja_bin
    cmake_bin="$("$PY" -c 'from cmake import CMAKE_BIN_DIR; from pathlib import Path; print(Path(CMAKE_BIN_DIR) / "cmake")')"
    if ! ninja_bin="$(command -v ninja)"; then
        "$PY" -m pip install --disable-pip-version-check --quiet ninja
        ninja_bin="$("$PY" -c 'from ninja import BIN_DIR; from pathlib import Path; print(Path(BIN_DIR) / "ninja")')"
    fi

    local work
    work="$(mktemp -d "$BUILD_DIR/kvantum-build.XXXXXX")"
    trap 'rm -rf -- "$work"' EXIT
    local source_cache="$BUILD_DIR/kvantum-src"
    local tarball="$source_cache/Kvantum-$KVANTUM_REF.tar.gz"
    local archive="$tarball"
    mkdir -p "$source_cache"
    if [[ ! -f "$tarball" ]]; then
        archive="$work/download.tar.gz"
        curl -fL --retry 3 -o "$archive" "https://github.com/tsujan/Kvantum/archive/$KVANTUM_REF.tar.gz"
    fi
    if [[ -n "$KVANTUM_SHA256" ]]; then
        printf '%s  %s\n' "$KVANTUM_SHA256" "$archive" | sha256sum -c --quiet - \
            || die "Kvantum source checksum mismatch: $archive"
    else
        log "WARNING: KVANTUM_SHA256 is unset for $KVANTUM_REF"
    fi
    if [[ "$archive" != "$tarball" ]]; then
        mv "$archive" "$tarball"
    fi

    local source="$work/Kvantum-$KVANTUM_REF"
    mkdir -p "$source"
    tar -xzf "$tarball" -C "$source" --strip-components=1 --wildcards '*/Kvantum'
    [[ -f "$source/Kvantum/style/CMakeLists.txt" ]] || die "unexpected Kvantum source layout in $KVANTUM_REF"
    # The manager, preview app and standalone themes are outside the style target.
    sed -i -E '/add_subdirectory\((kvantumpreview|kvantummanager|themes)\)/d' "$source/Kvantum/CMakeLists.txt"

    # Qt6::Gui asks CMake for OpenGL headers, which this style target never uses.
    cat > "$source/no-opengl.cmake" <<'CMAKE'
if(NOT TARGET WrapOpenGL::WrapOpenGL)
  add_library(WrapOpenGL::WrapOpenGL INTERFACE IMPORTED)
endif()
CMAKE
    cat > "$source/build.sh" <<'KBUILD'
#!/usr/bin/env bash
# Build the packaged style using a matching Qt SDK, CMake, Ninja and X11 development files.
set -euo pipefail
source_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
qt_dir="${1:?pass the matching Qt SDK directory (gcc_64)}"
build_dir="${2:-$source_dir/build}"
# Kvantum >= 1.1 uses Qt 6 when Qt 5 is disabled. Install prefix sets the
# system theme lookup path, /usr/share/Kvantum. WITHOUT_KF skips KF6WindowSystem.
"${CMAKE:-cmake}" -S "$source_dir/Kvantum" -B "$build_dir" -G Ninja \
    -DCMAKE_MAKE_PROGRAM="${NINJA:-ninja}" \
    -DCMAKE_BUILD_TYPE=Release -DCMAKE_INSTALL_PREFIX=/usr \
    -DENABLE_QT5=OFF -DENABLE_QT6=ON -DWITHOUT_KF=ON \
    -DCMAKE_PREFIX_PATH="$qt_dir" -DQt6_DIR="$qt_dir/lib/cmake/Qt6" \
    -DCMAKE_SKIP_RPATH=ON -DCMAKE_PROJECT_INCLUDE="$source_dir/no-opengl.cmake" \
    -Wno-dev --log-level=ERROR
"${CMAKE:-cmake}" --build "$build_dir" --target kvantum
KBUILD

    log "Building Kvantum $KVANTUM_REF against Qt $qt_version"
    CMAKE="$cmake_bin" NINJA="$ninja_bin" bash "$source/build.sh" "$qt_dir" "$work/build"
    install -Dm0755 "$work/build/style/libkvantum.so" "$plugin_dir/libkvantum.so"
    strip --strip-unneeded "$plugin_dir/libkvantum.so"

    # Include Kvantum's license and the source and build files for the shipped plugin.
    install -Dm0644 "$source/Kvantum/COPYING" "$source_out/COPYING"
    tar -czf "$source_out/Kvantum-$KVANTUM_REF-source.tar.gz" -C "$work" "$(basename "$source")"
)

verify_kvantum() {
    local plugin="$1" bundle="$2"
    "$PY" - "$plugin" "$bundle" <<'PYVERIFY'
import os
import re
import subprocess
import sys
from pathlib import Path

plugin, bundle = (Path(arg).resolve() for arg in sys.argv[1:])
baseline = {
    "libc.so.6", "libm.so.6", "libdl.so.2", "libpthread.so.0", "librt.so.1",
    "ld-linux-x86-64.so.2", "libstdc++.so.6", "libgcc_s.so.1", "libX11.so.6",
}
dynamic = subprocess.check_output(["readelf", "-d", plugin], text=True)
if re.search(r"\((RPATH|RUNPATH)\)", dynamic):
    sys.exit("libkvantum.so has an RPATH/RUNPATH")

needed = set(re.findall(r"\(NEEDED\).*\[(.+?)\]", dynamic))
qt = {name for name in needed if name.startswith("libQt6")}
unexpected = needed - qt - baseline
if unexpected:
    sys.exit(f"Unexpected Kvantum dependencies: {', '.join(sorted(unexpected))}")
if "libQt6Svg.so.6" not in qt:
    sys.exit("Kvantum was built without Qt6Svg")

# Match PyInstaller's library search path and resolve all relocations, including
# unversioned ones. ldd can exit successfully even if a relocation failed.
env = dict(os.environ, LD_LIBRARY_PATH=str(bundle), LC_ALL="C")
env.pop("LD_PRELOAD", None)
env.pop("LD_AUDIT", None)
result = subprocess.run(["ldd", "-r", plugin], env=env, capture_output=True, text=True)
report = result.stdout + result.stderr
if result.returncode or re.search(r"not found|undefined symbol|symbol lookup error", report):
    sys.exit(report)
providers = {
    name: Path(path).resolve()
    for name, path in re.findall(r"^\s*(\S+) => (/.+) \(0x[\da-f]+\)$", result.stdout, re.M)
}
if qt - providers.keys():
    sys.exit(f"Missing Qt libraries: {', '.join(sorted(qt - providers.keys()))}")
for name, path in providers.items():
    if name.startswith("libQt") and not path.is_relative_to(bundle):
        sys.exit(f"{name} resolved outside the bundle: {path}")
for name in sorted(needed & providers.keys()):
    print(f"  {name:22} <- {'bundle' if providers[name].is_relative_to(bundle) else 'system'}")
print("  libkvantum.so: all relocations resolved, no RPATH/RUNPATH")
PYVERIFY
}

# --------------------------------------------------------------------------- #
# AppDir
# --------------------------------------------------------------------------- #
APPDIR="$BUILD_DIR/$APP_NAME.AppDir"
log "Assembling $APPDIR"
rm -rf "$APPDIR"
mkdir -p "$APPDIR/usr/lib" "$APPDIR/usr/bin" \
         "$APPDIR/usr/share/applications" \
         "$APPDIR/usr/share/icons/hicolor/256x256/apps"

cp -a "$PYI_DIST/$APP_NAME" "$APPDIR/usr/lib/$APP_ID"
ln -s "../lib/$APP_ID/$APP_NAME" "$APPDIR/usr/bin/$APP_NAME"

if [[ "$WITH_KVANTUM" == "1" ]]; then
    BUNDLE_INTERNAL="$APPDIR/usr/lib/$APP_ID/_internal"
    QT_PLUGINS="$BUNDLE_INTERNAL/PySide6/Qt/plugins"
    [[ -f "$QT_PLUGINS/imageformats/libqsvg.so" && -f "$QT_PLUGINS/iconengines/libqsvgicon.so" ]] \
        || die "bundled Qt SVG plugins not found at $QT_PLUGINS"
    QT_VERSION="$("$PY" -c 'from PySide6.QtCore import qVersion; print(qVersion())')"
    build_kvantum "$QT_VERSION" "$QT_PLUGINS/styles" "$APPDIR/usr/share/doc/kvantum"
    log "Verifying the bundled Kvantum plugin"
    verify_kvantum "$QT_PLUGINS/styles/libkvantum.so" "$BUNDLE_INTERNAL" \
        || die "the Kvantum plugin does not match the bundle"
fi

cat > "$APPDIR/AppRun" <<'APPRUN'
#!/bin/sh
# AppImage entry point: start the bundled PyInstaller executable.
HERE="$(dirname "$(readlink -f "$0")")"

# Pass qt6ct's Kvantum selection to the bundled Qt before QApplication starts.
# Qt has no bundled qt6ct platform theme plugin.
platform_theme="${QT_QPA_PLATFORMTHEME:-}"
if [ "${platform_theme%%:*}" = qt6ct ] && [ -z "${QT_STYLE_OVERRIDE:-}" ] \
    && [ -f "$HERE/usr/lib/ios-cloak/_internal/PySide6/Qt/plugins/styles/libkvantum.so" ]; then
    case "${XDG_CONFIG_HOME:-}" in
        /*) config_dir="$XDG_CONFIG_HOME" ;;
        *) config_dir="$HOME/.config" ;;
    esac
    ct_conf="$config_dir/qt6ct/qt6ct.conf"
    if [ -r "$ct_conf" ]; then
        ct_style="$(awk '
            /^\[/ { appearance = /^\[Appearance\][[:space:]]*$/ }
            appearance && /^[[:space:]]*style[[:space:]]*=/ {
                sub(/^[^=]*=[[:space:]]*/, "")
                sub(/[[:space:]]*$/, "")
                print tolower($0)
                exit
            }
        ' "$ct_conf")"
        case "$ct_style" in
            kvantum|kvantum-dark) export QT_STYLE_OVERRIDE="$ct_style" ;;
        esac
    fi
fi

exec "$HERE/usr/lib/ios-cloak/iOS-Cloak" "$@"
APPRUN
chmod 0755 "$APPDIR/AppRun"

cat > "$APPDIR/usr/share/applications/$APP_ID.desktop" <<DESKTOP
[Desktop Entry]
Type=Application
Name=iOS Cloak
GenericName=IPA Editor
Comment=Rename, re-identify and re-icon iOS .ipa files for side-by-side sideloading
Exec=$APP_NAME %f
Icon=$APP_ID
Terminal=false
Categories=Utility;
Keywords=ios;ipa;sideload;bundle;icon;
StartupWMClass=$APP_NAME
DESKTOP
cp "$APPDIR/usr/share/applications/$APP_ID.desktop" "$APPDIR/$APP_ID.desktop"

if command -v desktop-file-validate >/dev/null 2>&1; then
    desktop-file-validate "$APPDIR/$APP_ID.desktop"
fi

# The source icon is 180x180; upscale to the standard 256x256 hicolor size.
"$PY" - "$ICON_SRC" "$APPDIR/usr/share/icons/hicolor/256x256/apps/$APP_ID.png" <<'PY'
import sys
from PIL import Image
with Image.open(sys.argv[1]) as im:
    im.convert("RGBA").resize((256, 256), Image.Resampling.LANCZOS).save(sys.argv[2])
PY
cp "$APPDIR/usr/share/icons/hicolor/256x256/apps/$APP_ID.png" "$APPDIR/$APP_ID.png"
ln -s "$APP_ID.png" "$APPDIR/.DirIcon"

# --------------------------------------------------------------------------- #
# appimagetool
# --------------------------------------------------------------------------- #
if [[ -z "$APPIMAGETOOL" ]]; then
    if command -v appimagetool >/dev/null 2>&1; then
        APPIMAGETOOL="$(command -v appimagetool)"
    else
        APPIMAGETOOL="$BUILD_DIR/tools/appimagetool-x86_64.AppImage"
        if [[ ! -x "$APPIMAGETOOL" ]]; then
            log "Downloading appimagetool"
            mkdir -p "$(dirname "$APPIMAGETOOL")"
            curl -fL --retry 3 -o "$APPIMAGETOOL.part" "$APPIMAGETOOL_URL"
            chmod +x "$APPIMAGETOOL.part"
            mv "$APPIMAGETOOL.part" "$APPIMAGETOOL"
        fi
    fi
fi
[[ -x "$APPIMAGETOOL" ]] || die "appimagetool not executable: $APPIMAGETOOL"

OUTPUT="$DIST_DIR/$APPIMAGE_NAME"
log "Packaging $OUTPUT"
rm -f "$OUTPUT"
# APPIMAGE_EXTRACT_AND_RUN lets appimagetool (itself an AppImage) run without
# FUSE, e.g. inside containers and CI runners.
ARCH=x86_64 APPIMAGE_EXTRACT_AND_RUN=1 "$APPIMAGETOOL" --no-appstream "$APPDIR" "$OUTPUT"
chmod 0755 "$OUTPUT"

log "Built $OUTPUT ($(du -h "$OUTPUT" | cut -f1))"
if command -v sha256sum >/dev/null 2>&1; then
    (cd "$DIST_DIR" && sha256sum "$APPIMAGE_NAME")
fi
