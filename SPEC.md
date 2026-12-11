# iOS Cloak — Shared Technical Specification

This document is the **single source of truth** for all contributors/agents building `ios-cloak`. Every module must conform to the file ownership boundaries, iOS patching rules, and public API contracts defined below.

---

## 1. File Ownership Boundaries

To allow parallel development with zero merge conflicts, each agent must **only** create or modify files in its assigned area:

| Agent | Role | Owned Paths |
|---|---|---|
| **Agent 1** | Web IPA Engine | `web/js/bplist.js`, `web/js/icon.js`, `web/js/ipa-patcher.js`, `tests/web/` |
| **Agent 2** | Web UI & Styling | `web/index.html`, `web/css/styles.css`, `web/js/app.js`, `web/assets/` |
| **Agent 3** | Python Core & CLI | `python/pyproject.toml`, `python/requirements.txt`, `python/ios_cloak/__init__.py`, `python/ios_cloak/core.py`, `python/ios_cloak/cli.py`, `tests/python/` |
| **Agent 4** | Python CustomTkinter GUI | `python/ios_cloak/gui.py`, `python/run_gui.py` |

Do **not** modify `SPEC.md`, `.gitignore`, or `.github/workflows/pages.yml`.

---

## 2. iOS `.ipa` Patching Specification

Both the Web Engine (`web/js/ipa-patcher.js`) and the Python Core (`python/ios_cloak/core.py`) must implement the exact same behavior:

### 2.1 Bundle Discovery
- Locate the main app bundle at `Payload/<AppName>.app/Info.plist` (top-level inside `Payload/`, ending with `.app/`).
- If no valid `Payload/*.app/Info.plist` is found, raise/throw a clear error.

### 2.2 Plist Support
- Input `Info.plist` files may be **binary plist (`bplist00`)** or **XML plist**.
- Must accurately preserve existing types (strings, booleans, integers, floats, arrays, dicts, data, dates).
- Output `Info.plist` may be written as valid **binary plist (`bplist00`)** (preferred in Python via `plistlib.FMT_BINARY`) or valid **XML plist 1.0** (both are natively supported by iOS and all sideloaders).

### 2.3 Renaming the App (`appName`)
When `appName` is a non-empty string:
1. Set `CFBundleDisplayName = appName` and `CFBundleName = appName` in `Payload/<App>.app/Info.plist`.
2. Scan all `Payload/<App>.app/*.lproj/InfoPlist.strings` files:
   - Each file may be a binary plist (`bplist00`), XML plist, or UTF-8 / UTF-16 `.strings` text file.
   - Update `CFBundleDisplayName` and `CFBundleName` if present (preserving all other keys such as `NSCameraUsageDescription`).

### 2.4 Changing Bundle Identifier (`bundleId`)
When `bundleId` is a non-empty string and differs from `oldBundleId`:
1. Set `CFBundleIdentifier = bundleId` in `Payload/<App>.app/Info.plist`.
2. If `stripExtensions` is `true`:
   - Remove all archive entries under `Payload/<App>.app/PlugIns/` and `Payload/<App>.app/Watch/`.
3. If `stripExtensions` is `false`:
   - Find all `Info.plist` files inside `Payload/<App>.app/PlugIns/*.appex/Info.plist`, `Payload/<App>.app/Watch/*.app/Info.plist`, and `Payload/<App>.app/Watch/*.app/PlugIns/*.appex/Info.plist`.
   - For each nested `Info.plist`:
     - If its `CFBundleIdentifier` starts with `oldBundleId + "."`, replace that prefix with `bundleId + "."`.
     - Otherwise, set `CFBundleIdentifier` to `${bundleId}.${sanitizedExtensionDirName}`.
     - If `WKCompanionAppBundleIdentifier` equals `oldBundleId`, update it to `bundleId`.
     - If `WKAppBundleIdentifier` starts with `oldBundleId + "."`, replace that prefix with `bundleId + "."`.

### 2.5 Replacing the App Icon (`icon`)
When a custom icon image is provided:
1. Center-crop the source image to a `1:1` square (cover fit) and flatten any transparency onto a solid white (`#FFFFFF`) background (iOS rejects transparent app icons).
2. Generate standard PNG icon files inside `Payload/<App>.app/`:
   - `AppIcon60x60@2x.png` (120×120)
   - `AppIcon60x60@3x.png` (180×180)
   - `AppIcon76x76@2x~ipad.png` (152×152)
   - `AppIcon83.5x83.5@2x~ipad.png` (167×167)
   - `AppIcon1024x1024.png` (1024×1024)
3. **Do NOT delete `Assets.car`** (apps rely on it for in-app UI graphics).
4. In `Payload/<App>.app/Info.plist`:
   - Delete `CFBundleIconName`, `CFBundleIconFile`, and `CFBundleIconFiles` if present at top level.
   - Set `CFBundleIcons`:
     ```json
     {
       "CFBundlePrimaryIcon": {
         "CFBundleIconFiles": ["AppIcon60x60"],
         "UIPrerenderedIcon": true
       }
     }
     ```
   - Set `CFBundleIcons~ipad`:
     ```json
     {
       "CFBundlePrimaryIcon": {
         "CFBundleIconFiles": ["AppIcon60x60", "AppIcon76x76", "AppIcon83.5x83.5"],
         "UIPrerenderedIcon": true
       }
     }
     ```

### 2.6 Custom iOS Options
- `version` (string, optional): If non-empty, set `CFBundleShortVersionString`.
- `buildNumber` (string, optional): If non-empty, set `CFBundleVersion`.
- `minimumOsVersion` (string, optional): If non-empty, set `MinimumOSVersion`.
- `stripExtensions` (boolean, default `false`): Remove `Payload/<App>.app/PlugIns/` and `Payload/<App>.app/Watch/`.
- `enableFileSharing` (boolean, default `false`): Set `UIFileSharingEnabled = true` and `LSSupportsOpeningDocumentsInPlace = true`.
- `removeSupportedDevices` (boolean, default `false`): Delete `UISupportedDevices` from `Info.plist`.
- `stripCodeSignature` (boolean, default `true`): Remove all `_CodeSignature/` directories anywhere inside `Payload/<App>.app/`.

### 2.7 ZIP Preservation
- Preserve Unix file permissions (`external_attr` / executable bits on Mach-O binaries inside `Payload/<App>.app/<CFBundleExecutable>`) where supported, and write a valid standard ZIP archive with `.ipa` extension.

---

## 3. Web Engine API Contract (`web/js/ipa-patcher.js`)

`web/js/ipa-patcher.js` must be a standard browser ES module (`type="module"`) with **zero build step**. Use `fflate` via ESM CDN (`https://cdn.jsdelivr.net/npm/fflate@0.8.2/esm/browser.js`), and optionally allow dependency injection of `zipLib` for offline Node testing.

```js
/**
 * Inspect an .ipa ArrayBuffer without modifying it.
 * @param {ArrayBuffer | Uint8Array} ipaData
 * @returns {Promise<{
 *   appDir: string,              // e.g. "Payload/Chess.app/"
 *   appName: string,             // CFBundleDisplayName || CFBundleName || ""
 *   bundleId: string,            // CFBundleIdentifier || ""
 *   version: string,             // CFBundleShortVersionString || ""
 *   buildNumber: string,         // CFBundleVersion || ""
 *   minimumOsVersion: string,    // MinimumOSVersion || ""
 *   executableName: string,      // CFBundleExecutable || ""
 *   pluginsCount: number,        // Count of PlugIns/*.appex
 *   watchCount: number,          // Count of Watch/*.app
 *   hasAssetsCar: boolean,
 *   fileSharingEnabled: boolean,
 *   hasSupportedDevices: boolean,
 *   iconDataUrl: string | null   // Best-effort PNG data URL if a loose PNG icon exists in the bundle, else null
 * }>}
 */
export async function inspectIpa(ipaData) {}

/**
 * Patch an .ipa ArrayBuffer with user-specified options.
 * @param {ArrayBuffer | Uint8Array} ipaData
 * @param {{
 *   appName?: string,
 *   bundleId?: string,
 *   version?: string,
 *   buildNumber?: string,
 *   minimumOsVersion?: string,
 *   iconFile?: File | Blob | null,
 *   stripExtensions?: boolean,
 *   enableFileSharing?: boolean,
 *   removeSupportedDevices?: boolean,
 *   stripCodeSignature?: boolean
 * }} options
 * @param {(percent: number, message: string) => void} [onProgress]
 * @returns {Promise<{
 *   blob: Blob,
 *   bytes: Uint8Array,
 *   suggestedFilename: string,
 *   summary: string[]
 * }>}
 */
export async function patchIpa(ipaData, options, onProgress) {}
```

---

## 4. Python Core API Contract (`python/ios_cloak/core.py`)

`python/ios_cloak/core.py` must expose the following dataclasses and functions (Python 3.10+):

```python
from dataclasses import dataclass, field
from pathlib import Path
from typing import Callable

@dataclass
class IpaMetadata:
    app_dir: str
    app_name: str
    bundle_id: str
    version: str
    build_number: str
    minimum_os_version: str
    executable_name: str
    plugins_count: int
    watch_count: int
    has_assets_car: bool
    file_sharing_enabled: bool
    has_supported_devices: bool
    icon_bytes: bytes | None = None

@dataclass
class PatchOptions:
    app_name: str | None = None
    bundle_id: str | None = None
    version: str | None = None
    build_number: str | None = None
    minimum_os_version: str | None = None
    icon_path: str | Path | None = None
    strip_extensions: bool = False
    enable_file_sharing: bool = False
    remove_supported_devices: bool = False
    strip_code_signature: bool = True

@dataclass
class PatchResult:
    output_path: Path
    summary: list[str] = field(default_factory=list)

def inspect_ipa(ipa_path: str | Path) -> IpaMetadata: ...

def patch_ipa(
    ipa_path: str | Path,
    output_path: str | Path,
    options: PatchOptions,
    on_progress: Callable[[int, str], None] | None = None,
) -> PatchResult: ...
```

---

## 5. Judge Verification Criteria

At the end of the project, the judge will verify:
1. **Strict adherence** to file ownership boundaries (no conflicts or broken cross-module imports).
2. **Correctness on realistic iOS IPAs** (binary `bplist00` `Info.plist`, localized `*.lproj/InfoPlist.strings`, `PlugIns/*.appex` & `Watch/*.app` prefixing/stripping, `Assets.car` preservation + `CFBundleIconName` removal, icon sizing & opaque PNGs, `_CodeSignature` stripping, executable permissions preserved).
3. **End-to-end compatibility** between Agent 1 + Agent 2 (Web) and Agent 3 + Agent 4 (Python).
4. **Tests passing** in both `tests/web/` and `tests/python/`.
5. **UX polish** in both the GitHub Pages web app (desktop + mobile responsive) and the CustomTkinter GUI (non-blocking background thread, clear feedback, error handling).
