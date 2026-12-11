"""iOS Cloak -- edit iOS ``.ipa`` files (name, bundle ID, icon, tweaks)."""

from .appstore import AppStoreApp, AppStoreError, download_artwork, search_app_store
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
    "__version__",
    "download_artwork",
    "inspect_ipa",
    "patch_ipa",
    "search_app_store",
]
