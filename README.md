# iOS Cloak

Edit iOS `.ipa` files on the fly — change app name, bundle identifier (for side-by-side duplicate installs), custom app icon, and common iOS tweaks — either **100% client-side in your browser** at **[bjakra.github.io/ios-cloak](https://bjakra.github.io/ios-cloak/)** or via the **Python CLI & PySide6 (Qt6) desktop GUI** (also packaged as portable Linux `.AppImage` and Windows `.exe` builds).

> **Note on Code Signing:** Modifying an `.ipa` invalidates its existing `_CodeSignature`. iOS Cloak outputs a clean, ready-to-sign `.ipa` that you can install with **AltStore, SideStore, Sideloadly, LiveContainer, TrollStore, Feather, or ESign**. Target `.ipa` files must already be decrypted to be sideloaded (encrypted App Store `.ipa` files can still be used as templates).

## Features

- **Rename App**: Updates `CFBundleDisplayName` and `CFBundleName` in `Info.plist` and localized `*.lproj/InfoPlist.strings`.
- **Change Bundle Identifier**: Updates `CFBundleIdentifier` in the main app and automatically re-prefixes `PlugIns/*.appex` and `Watch/*.app` (or strips them).
- **Replace App Icon**: Generates standard iOS icon sizes (`120×120`, `180×180`, `152×152`, `167×167`, `1024×1024`), writes `CFBundleIcons` / `CFBundleIcons~ipad`, and removes `CFBundleIconName` so iOS uses your custom icon instead of `Assets.car` without breaking in-app graphics.
- **Built-in Icon Photo Editor**: Auto-trim uniform/transparent margins, manual drag-to-crop/snip, rotate & flip, brush/eraser/shape/background fill drawing, iOS squircle mask preview, and undo/redo.
- **Copy from Template `.ipa`**: Copy selected settings and the app icon from a second IPA. Compatible asset catalogs preserve Liquid Glass layers and authored dark and tinted appearances. The template can be FairPlay-encrypted because its icon resources are read separately from its executable.
- **App Store Template Search**: Search Apple's public App Store catalog and copy the app's name, bundle ID, listing artwork, version, or minimum iOS version. To copy native icon appearances, use the app's IPA as the template.
- **Custom iOS Options**:
  - Strip `PlugIns/` and `Watch/` extensions (saves App ID slots for free Apple IDs)
  - Enable Files app sharing (`UIFileSharingEnabled` + `LSSupportsOpeningDocumentsInPlace`)
  - Remove `UISupportedDevices` restriction
  - Override `CFBundleShortVersionString`, `CFBundleVersion`, and `MinimumOSVersion`
  - Strip stale `_CodeSignature` directories

## Repository Layout

```text
ios-cloak/
├── SPEC.md                          # Shared technical specification & module contracts
├── .github/workflows/
│   ├── pages.yml                    # Auto-deploy web/ to GitHub Pages
│   └── release.yml                  # Build portable Linux AppImage & Windows .exe
├── packaging/                       # PyInstaller spec & Linux/Windows build scripts
├── web/                             # Client-side Vanilla JS web app (GitHub Pages)
│   ├── index.html
│   ├── css/
│   │   ├── styles.css
│   │   └── icon-editor.css
│   └── js/
│       ├── bplist.js                # Binary/XML plist & .strings parser/serializer
│       ├── icon.js                  # Canvas iOS icon generator
│       ├── icon-editor.js           # Icon photo editor modal
│       ├── appstore.js              # Public iTunes Search API client
│       ├── ipa-patcher.js           # Core browser IPA patcher
│       └── app.js                   # UI controller
├── python/                          # Python core patcher, CLI, and PySide6 GUI
│   ├── pyproject.toml
│   ├── requirements.txt
│   ├── run_gui.py
│   └── ios_cloak/
│       ├── __init__.py
│       ├── core.py
│       ├── appstore.py
│       ├── cli.py
│       └── gui.py
└── tests/
    ├── web/                         # 99 Node.js tests
    └── python/                      # 101 Python tests
```

## Quick Start

### Web App (GitHub Pages)
1. Open **[https://bjakra.github.io/ios-cloak/](https://bjakra.github.io/ios-cloak/)**.
2. Or test locally:
   ```bash
   python3 -m http.server 8000 --directory web
   ```
   Open `http://localhost:8000`.

### Portable Desktop App (Linux AppImage / Windows `.exe`)
Download `iOS-Cloak-linux-x86_64.AppImage` or `iOS-Cloak-windows-x64.exe` from **GitHub Releases** (or trigger the **Release Desktop Builds** workflow in GitHub Actions).

### Python CLI & PySide6 GUI (From Source)
```bash
cd python
pip install -r requirements.txt

# Launch PySide6 desktop GUI
python run_gui.py

# Or use the CLI
python -m ios_cloak.cli input.ipa -o output.ipa --name "Chess 2" --bundle-id com.custom.chess2 --icon icon.png
```
