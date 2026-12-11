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
#
# Environment overrides:
#   PYTHON         interpreter used to create the build venv (default: python3)
#   USE_VENV       1 = isolated venv in $BUILD_DIR (default); 0 = use $PYTHON as is
#   BUILD_DIR      scratch directory (default: <repo>/build/linux)
#   DIST_DIR       output directory  (default: <repo>/dist)
#   APPIMAGETOOL   path to appimagetool (default: PATH lookup, else download)
#   APPIMAGETOOL_URL  download URL used when appimagetool is not found
#   VERSION        version string embedded by appimagetool (optional)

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
command -v "$PYTHON" >/dev/null 2>&1 || die "python interpreter '$PYTHON' not found"

"$PYTHON" - <<'PY' || die "Python 3.10+ is required"
import sys
if sys.version_info < (3, 10):
    raise SystemExit(f"Python {sys.version.split()[0]} is too old")
PY

mkdir -p "$BUILD_DIR" "$DIST_DIR"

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

cat > "$APPDIR/AppRun" <<'APPRUN'
#!/bin/sh
# AppImage entry point: start the bundled PyInstaller executable.
HERE="$(dirname "$(readlink -f "$0")")"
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
