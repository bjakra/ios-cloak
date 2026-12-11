"""Offline tests for ios_cloak.appstore (urlopen is mocked; no network access)."""

from __future__ import annotations

import io
import json
import unittest
from unittest import mock
from urllib.error import HTTPError, URLError
from urllib.parse import parse_qs, urlsplit

import ipa_fixtures  # noqa: F401  (puts python/ on sys.path)
from PIL import Image

import ios_cloak
from ios_cloak import appstore
from ios_cloak.appstore import (
    AppStoreApp,
    AppStoreError,
    download_artwork,
    search_app_store,
    upgrade_artwork_url,
)

ART_BASE = "https://is1-ssl.mzstatic.com/image/thumb/Purple/v4/aa/bb/AppIcon-0-0-1x_U007emarketing-0-7-0-85-220.png"

CHESS = {
    "wrapperType": "software",
    "kind": "software",
    "trackName": "Chess - Play & Learn",
    "bundleId": "com.chess.iphone",
    "version": "4.6.12",
    "minimumOsVersion": "15.0",
    "sellerName": "Chess.com",
    "artistName": "Chess.com Inc",
    "artworkUrl60": ART_BASE + "/60x60bb.jpg",
    "artworkUrl100": ART_BASE + "/100x100bb.jpg",
    "artworkUrl512": ART_BASE + "/512x512bb.jpg",
    "trackViewUrl": "https://apps.apple.com/us/app/chess/id329218549",
}


class FakeResponse:
    def __init__(self, data: bytes):
        self._buf = io.BytesIO(data)

    def read(self, n: int = -1) -> bytes:
        return self._buf.read(n)

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        return False


def json_bytes(results, **extra) -> bytes:
    return json.dumps({"resultCount": len(results), "results": results, **extra}).encode()


def image_bytes(fmt="JPEG", size=(32, 32), color=(200, 10, 10), mode="RGB", **kw) -> bytes:
    buf = io.BytesIO()
    Image.new(mode, size, color).save(buf, format=fmt, **kw)
    return buf.getvalue()


class UrlopenMock:
    """Routes URLs to canned responses (bytes) or exceptions and records requests."""

    def __init__(self, routes: dict[str, object] | None = None, default: object = None):
        self.routes = routes or {}
        self.default = default
        self.requests = []

    def __call__(self, request, timeout=None):
        self.requests.append((request, timeout))
        result = self.routes.get(request.full_url, self.default)
        if isinstance(result, BaseException):
            raise result
        if result is None:
            raise AssertionError(f"unexpected URL {request.full_url}")
        return FakeResponse(result)

    def query(self, index: int = 0) -> dict[str, list[str]]:
        return parse_qs(urlsplit(self.requests[index][0].full_url).query)


def patched(fake: UrlopenMock):
    return mock.patch.object(appstore, "urlopen", fake)


class SearchTests(unittest.TestCase):
    def test_parses_results_and_upgrades_artwork(self):
        fake = UrlopenMock(default=json_bytes([CHESS]))
        with patched(fake):
            apps = search_app_store("chess")
        self.assertEqual(apps, [AppStoreApp(
            app_name="Chess - Play & Learn",
            bundle_id="com.chess.iphone",
            version="4.6.12",
            minimum_os_version="15.0",
            seller_name="Chess.com",
            artwork_url=ART_BASE + "/1024x1024bb.png",
            artwork_thumb_url=ART_BASE + "/100x100bb.jpg",
            track_view_url="https://apps.apple.com/us/app/chess/id329218549",
        )])

    def test_request_parameters(self):
        fake = UrlopenMock(default=json_bytes([]))
        with patched(fake):
            search_app_store("  Échecs & Go  ", country="DE", limit=5, timeout=3.5)
        request, timeout = fake.requests[0]
        self.assertTrue(request.full_url.startswith("https://itunes.apple.com/search?"))
        self.assertEqual(fake.query(), {
            "term": ["Échecs & Go"], "entity": ["software"], "limit": ["5"], "country": ["de"],
        })
        self.assertEqual(timeout, 3.5)
        self.assertIn("ios-cloak", request.get_header("User-agent"))

    def test_limit_is_clamped(self):
        fake = UrlopenMock(default=json_bytes([]))
        with patched(fake):
            search_app_store("x", limit=1000)
            search_app_store("x", limit=0)
        self.assertEqual(fake.query(0)["limit"], ["200"])
        self.assertEqual(fake.query(1)["limit"], ["1"])

    def test_blank_query_makes_no_request(self):
        fake = UrlopenMock()
        with patched(fake):
            self.assertEqual(search_app_store("   "), [])
        self.assertEqual(fake.requests, [])

    def test_invalid_country(self):
        for country in ("usa", "1x", "", "u s"):
            with self.subTest(country=country), self.assertRaises(ValueError):
                with patched(UrlopenMock(default=json_bytes([]))):
                    search_app_store("x", country=country or "!!")

    def test_fallbacks_skips_and_dedup(self):
        minimal = {"bundleId": "org.min", "trackName": "Min", "artistName": "Artist",
                   "artworkUrl60": "https://example.com/a/60x60bb.png"}
        no_bundle = {"trackName": "Ghost"}
        fake = UrlopenMock(default=json_bytes([CHESS, no_bundle, "junk", minimal, CHESS]))
        with patched(fake):
            apps = search_app_store("x")
        self.assertEqual([a.bundle_id for a in apps], ["com.chess.iphone", "org.min"])
        m = apps[1]
        self.assertEqual(m.seller_name, "Artist")
        self.assertEqual(m.artwork_url, "https://example.com/a/1024x1024bb.png")
        self.assertEqual(m.artwork_thumb_url, "https://example.com/a/60x60bb.png")
        self.assertEqual((m.version, m.minimum_os_version, m.track_view_url), ("", "", ""))

    def test_network_and_payload_errors(self):
        url = "https://itunes.apple.com/search"
        cases = [
            HTTPError(url, 503, "Service Unavailable", {}, None),
            URLError("Name or service not known"),
            TimeoutError("timed out"),
            b"<html>not json</html>",
            json.dumps({"errorMessage": "Invalid value(s)"}).encode(),
            json.dumps([1, 2]).encode(),
        ]
        for case in cases:
            with self.subTest(case=repr(case)[:40]), self.assertRaises(AppStoreError):
                with patched(UrlopenMock(default=case)):
                    search_app_store("chess")

    def test_upgrade_artwork_url(self):
        self.assertEqual(upgrade_artwork_url(ART_BASE + "/100x100bb.jpg"), ART_BASE + "/1024x1024bb.png")
        self.assertEqual(upgrade_artwork_url(ART_BASE + "/512x512bb.png"), ART_BASE + "/1024x1024bb.png")
        self.assertEqual(upgrade_artwork_url("https://x/y/60x60-75.jpg"), "https://x/y/1024x1024bb.png")
        self.assertEqual(upgrade_artwork_url("https://x/y/icon.png"), "https://x/y/icon.png")
        self.assertEqual(upgrade_artwork_url(""), "")


class DownloadArtworkTests(unittest.TestCase):
    BIG = ART_BASE + "/1024x1024bb.png"
    THUMB = ART_BASE + "/100x100bb.jpg"

    def assert_png(self, data: bytes, size, mode=None):
        self.assertTrue(data.startswith(b"\x89PNG\r\n\x1a\n"))
        with Image.open(io.BytesIO(data)) as im:
            self.assertEqual(im.size, size)
            if mode:
                self.assertEqual(im.mode, mode)

    def test_primary_url_converted_to_png(self):
        fake = UrlopenMock({self.BIG: image_bytes("JPEG", (1024, 1024))})
        with patched(fake):
            data = download_artwork(self.BIG, self.THUMB, timeout=2)
        self.assert_png(data, (1024, 1024), "RGB")
        self.assertEqual([(r.full_url, t) for r, t in fake.requests], [(self.BIG, 2)])

    def test_falls_back_when_primary_fails(self):
        for failure in (HTTPError(self.BIG, 404, "Not Found", {}, None), b"<html>oops</html>"):
            with self.subTest(failure=repr(failure)[:30]):
                fake = UrlopenMock({self.BIG: failure, self.THUMB: image_bytes("JPEG", (100, 100))})
                with patched(fake):
                    self.assert_png(download_artwork(self.BIG, self.THUMB), (100, 100))
                self.assertEqual(len(fake.requests), 2)

    def test_both_fail(self):
        fake = UrlopenMock({self.BIG: URLError("offline"), self.THUMB: b"nope"})
        with patched(fake), self.assertRaisesRegex(AppStoreError, "offline.*not a valid image"):
            download_artwork(self.BIG, self.THUMB)

    def test_transparency_preserved_as_rgba(self):
        art = image_bytes("PNG", (16, 16), 0, mode="P", transparency=0)
        with patched(UrlopenMock(default=art)):
            self.assert_png(download_artwork(self.BIG), (16, 16), "RGBA")

    def test_rejects_non_http_urls_without_fetching(self):
        fake = UrlopenMock(default=image_bytes())
        with patched(fake), self.assertRaises(AppStoreError):
            download_artwork("file:///etc/passwd")
        self.assertEqual(fake.requests, [])

    def test_requires_a_url(self):
        with self.assertRaises(AppStoreError):
            download_artwork("", "")

    def test_same_url_tried_once(self):
        fake = UrlopenMock(default=URLError("down"))
        with patched(fake), self.assertRaises(AppStoreError):
            download_artwork(self.BIG, self.BIG)
        self.assertEqual(len(fake.requests), 1)


class PackageExportTests(unittest.TestCase):
    def test_reexports(self):
        self.assertIs(ios_cloak.AppStoreApp, AppStoreApp)
        self.assertIs(ios_cloak.search_app_store, search_app_store)
        self.assertIs(ios_cloak.download_artwork, download_artwork)
        for name in ("AppStoreApp", "search_app_store", "download_artwork"):
            self.assertIn(name, ios_cloak.__all__)


if __name__ == "__main__":
    unittest.main()
