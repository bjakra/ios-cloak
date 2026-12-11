# iOS Cloak

Edit iOS `.ipa` files on the fly — change app name, bundle identifier (for side-by-side duplicate installs), custom app icon, and common iOS tweaks — either **100% client-side in your browser (GitHub Pages)** or via a **Python CLI & CustomTkinter desktop GUI**.

> **Note on Code Signing:** Modifying an `.ipa` invalidates its existing `_CodeSignature`. iOS Cloak outputs a clean, ready-to-sign `.ipa` that you can install with **AltStore, SideStore, Sideloadly, LiveContainer, TrollStore, Feather, or ESign**. Input `.ipa` files must already be decrypted.

## Features

- **Rename App**: Updates `CFBundleDisplayName` and `CFBundleName` in `Info.plist` and localized `*.lproj/InfoPlist.strings`.
- **Change Bundle Identifier**: Updates `CFBundleIdentifier` in the main app and automatically re-prefixes `PlugIns/*.appex` and `Watch/*.app` (or strips them).
- **Replace App Icon**: Generates standard iOS icon sizes (`120×120`, `180×180`, `152×152`, `167×167`, `1024×1024`), writes `CFBundleIcons` / `CFBundleIcons~ipad`, and removes `CFBundleIconName` so iOS uses your custom icon instead of `Assets.car` without breaking in-app graphics.
- **Custom iOS Options**:
  - Strip `PlugIns/` and `Watch/` extensions (saves App ID slots for free Apple IDs)
  - Enable Files app sharing (`UIFileSharingEnabled` + `LSSupportsOpeningDocumentsInPlace`)
  - Remove `UISupportedDevices` restriction
  - Override `CFBundleShortVersionString`, `CFBundleVersion`, and `MinimumOSVersion`
  - Strip stale `_CodeSignature` directories

## Repository Layout

```text
ios-cloak/
├── SPEC.md                       # Shared technical specification & module contracts
├── .github/workflows/pages.yml   # Auto-deploy web/ to GitHub Pages
├── web/                          # Client-side Vanilla JS web app (GitHub Pages)
│   ├── index.html
│   ├── css/styles.css
│   └── js/
│       ├── bplist.js             # Binary/XML plist & .strings parser/serializer
│       ├── icon.js               # Canvas iOS icon generator
│       ├── ipa-patcher.js        # Core browser IPA patcher
│       └── app.js                # UI controller
├── python/                       # Python core patcher, CLI, and CustomTkinter GUI
│   ├── pyproject.toml
│   ├── requirements.txt
│   ├── run_gui.py
│   └── ios_cloak/
│       ├── __init__.py
│       ├── core.py
│       ├── cli.py
│       └── gui.py
└── tests/
    ├── web/
    └── python/
```

## Quick Start

### Web App (GitHub Pages)
1. Push this repo to GitHub and enable **Settings → Pages → Source: GitHub Actions**.
2. Or test locally:
   ```bash
   python3 -m http.server 8000 --directory web
   ```
   Open `http://localhost:8000`.

### Python CLI & GUI
```bash
cd python
pip install -r requirements.txt

# Launch desktop GUI
python run_gui.py

# Or use the CLI
python -m ios_cloak.cli input.ipa -o output.ipa --name "Chess 2" --bundle-id com.custom.chess2 --icon icon.png
```
