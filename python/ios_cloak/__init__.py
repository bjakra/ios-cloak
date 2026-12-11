"""iOS Cloak -- edit iOS ``.ipa`` files (name, bundle ID, icon, tweaks)."""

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
    "IpaError",
    "IpaMetadata",
    "PatchOptions",
    "PatchResult",
    "__version__",
    "inspect_ipa",
    "patch_ipa",
]
