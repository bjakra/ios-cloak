"""App Store template search using Apple's public iTunes Search API.

Only the standard library (``urllib.request`` + ``json``) and Pillow are used.

>>> apps = search_app_store("chess", limit=3)            # doctest: +SKIP
>>> png = download_artwork(apps[0].artwork_url,           # doctest: +SKIP
...                        fallback_url=apps[0].artwork_thumb_url)
"""

from __future__ import annotations

import io
import json
import re
from dataclasses import dataclass
from typing import Any
from urllib.error import HTTPError, URLError
from urllib.parse import urlencode, urlsplit
from urllib.request import Request, urlopen

__all__ = [
    "ITUNES_SEARCH_URL",
    "AppStoreApp",
    "AppStoreError",
    "download_artwork",
    "search_app_store",
    "upgrade_artwork_url",
]

ITUNES_SEARCH_URL = "https://itunes.apple.com/search"
USER_AGENT = "ios-cloak (App Store template search)"
MAX_RESULTS = 200  # iTunes Search API hard limit
MAX_RESPONSE_BYTES = 32 * 1024 * 1024
ARTWORK_SIZE_SUFFIX = "1024x1024bb.png"

# Last path segment of mzstatic artwork URLs, e.g. "100x100bb.jpg" or "512x512bb.png".
_ARTWORK_SIZE_RE = re.compile(r"/\d+x\d+[a-z\-0-9]*\.(?:png|jpe?g|webp)$", re.IGNORECASE)
_COUNTRY_RE = re.compile(r"^[a-z]{2}$")


class AppStoreError(RuntimeError):
    """Raised when the App Store cannot be reached or returns unusable data."""


@dataclass
class AppStoreApp:
    app_name: str
    bundle_id: str
    version: str
    minimum_os_version: str
    seller_name: str
    artwork_url: str
    artwork_thumb_url: str
    track_view_url: str = ""


def upgrade_artwork_url(url: str) -> str:
    """Rewrite an mzstatic artwork URL to its 1024x1024 PNG rendition."""
    if not url:
        return ""
    upgraded, count = _ARTWORK_SIZE_RE.subn("/" + ARTWORK_SIZE_SUFFIX, url)
    return upgraded if count else url


def _fetch(url: str, timeout: float) -> bytes:
    scheme = urlsplit(url).scheme.lower()
    if scheme not in ("https", "http"):
        raise AppStoreError(f"Refusing to fetch non-HTTP URL: {url!r}")
    request = Request(url, headers={"User-Agent": USER_AGENT, "Accept": "*/*"})
    try:
        with urlopen(request, timeout=timeout) as response:
            data = response.read(MAX_RESPONSE_BYTES + 1)
    except HTTPError as exc:
        exc.close()  # an HTTPError is also an open response; release it
        raise AppStoreError(f"App Store request failed: HTTP {exc.code} {exc.reason}") from exc
    except URLError as exc:
        raise AppStoreError(f"Could not reach the App Store: {exc.reason}") from exc
    except (TimeoutError, OSError) as exc:
        raise AppStoreError(f"Could not reach the App Store: {exc}") from exc
    if len(data) > MAX_RESPONSE_BYTES:
        raise AppStoreError("App Store response is unexpectedly large")
    return data


def _text(entry: dict, *keys: str) -> str:
    for key in keys:
        value = entry.get(key)
        if value not in (None, ""):
            return str(value)
    return ""


def _parse_result(entry: dict) -> AppStoreApp | None:
    bundle_id = _text(entry, "bundleId")
    if not bundle_id:
        return None
    large = _text(entry, "artworkUrl512", "artworkUrl100", "artworkUrl60")
    thumb = _text(entry, "artworkUrl100", "artworkUrl60", "artworkUrl512")
    return AppStoreApp(
        app_name=_text(entry, "trackName", "trackCensoredName"),
        bundle_id=bundle_id,
        version=_text(entry, "version"),
        minimum_os_version=_text(entry, "minimumOsVersion"),
        seller_name=_text(entry, "sellerName", "artistName"),
        artwork_url=upgrade_artwork_url(large),
        artwork_thumb_url=thumb,
        track_view_url=_text(entry, "trackViewUrl"),
    )


def search_app_store(
    query: str,
    country: str = "us",
    limit: int = 10,
    timeout: float = 10.0,
) -> list[AppStoreApp]:
    """Search the App Store for iOS apps matching ``query``.

    Returns an empty list for a blank query. Raises :class:`AppStoreError` on
    network or response errors and ``ValueError`` for an invalid country code.
    """
    term = (query or "").strip()
    if not term:
        return []
    country_code = (country or "us").strip().lower()
    if not _COUNTRY_RE.match(country_code):
        raise ValueError(f"Invalid App Store country code {country!r} (expected e.g. 'us', 'de')")
    count = max(1, min(MAX_RESULTS, int(limit)))

    params = urlencode({
        "term": term,
        "entity": "software",
        "limit": count,
        "country": country_code,
    })
    raw = _fetch(f"{ITUNES_SEARCH_URL}?{params}", timeout)
    try:
        payload: Any = json.loads(raw.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError) as exc:
        raise AppStoreError("App Store returned an invalid response") from exc
    results = payload.get("results") if isinstance(payload, dict) else None
    if not isinstance(results, list):
        raise AppStoreError("App Store response has no results list")

    apps: list[AppStoreApp] = []
    seen: set[str] = set()
    for entry in results:
        if not isinstance(entry, dict):
            continue
        app = _parse_result(entry)
        if app is None or app.bundle_id in seen:
            continue
        seen.add(app.bundle_id)
        apps.append(app)
    return apps


def _to_png(data: bytes) -> bytes:
    from PIL import Image

    with Image.open(io.BytesIO(data)) as src:
        src.load()
        has_alpha = "A" in src.getbands() or "transparency" in src.info
        img = src if src.mode in ("RGB", "RGBA") else src.convert("RGBA" if has_alpha else "RGB")
        buf = io.BytesIO()
        img.save(buf, format="PNG")
    return buf.getvalue()


def download_artwork(artwork_url: str, fallback_url: str = "", timeout: float = 10.0) -> bytes:
    """Download App Store artwork and return it as standard PNG bytes.

    Tries ``artwork_url`` first (normally the 1024px rendition), then
    ``fallback_url`` (e.g. ``artwork_thumb_url``). Raises
    :class:`AppStoreError` if neither yields a decodable image.
    """
    urls = [u for u in dict.fromkeys((artwork_url, fallback_url)) if u]
    if not urls:
        raise AppStoreError("No artwork URL given")
    errors: list[str] = []
    for url in urls:
        try:
            return _to_png(_fetch(url, timeout))
        except AppStoreError as exc:
            errors.append(str(exc))
        except Exception as exc:  # Pillow raises several types for bad images
            errors.append(f"not a valid image ({exc.__class__.__name__})")
    raise AppStoreError("Could not download artwork: " + "; ".join(errors))
