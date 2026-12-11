"""iOS Cloak -- edit iOS ``.ipa`` files (name, bundle ID, icon, tweaks)."""

from .appstore import AppStoreApp, AppStoreError, download_artwork, search_app_store
from .preset import (
    Preset,
    PresetError,
    default_presets_dir,
    delete_named_preset,
    list_saved_presets,
    load_preset,
    preset_to_patch_options,
    save_named_preset,
    save_preset,
)
from .core import (
    ICON_SPECS,
    IpaError,
    IpaMetadata,
    PatchOptions,
    PatchResult,
    inspect_ipa,
    patch_ipa,
)

__version__ = "1.0.0"

__all__ = [
    "ICON_SPECS",
    "AppStoreApp",
    "AppStoreError",
    "IpaError",
    "IpaMetadata",
    "PatchOptions",
    "PatchResult",
    "Preset",
    "PresetError",
    "__version__",
    "default_presets_dir",
    "delete_named_preset",
    "download_artwork",
    "inspect_ipa",
    "list_saved_presets",
    "load_preset",
    "patch_ipa",
    "preset_to_patch_options",
    "save_named_preset",
    "save_preset",
    "search_app_store",
]
