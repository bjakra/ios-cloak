import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  ITUNES_SEARCH_ENDPOINT,
  buildSearchUrl,
  normalizeCountry,
  normalizeLimit,
  upgradeArtworkUrl,
  normalizeAppStoreResult,
  normalizeSearchResponse,
  searchAppStore,
  fetchAppStoreIcon,
  sniffImageType,
  jsonp,
} from '../../web/js/appstore.js';
import { makePng } from './helpers.mjs';

const ART = 'https://is1-ssl.mzstatic.com/image/thumb/Purple221/v4/bb/3f/46/bb3f460a/AppIcon-0-0-1x_U007epad-0-1-0-0-85-220.png';

// Shape of a real iTunes Search API result (trimmed)
const RESULT = {
  wrapperType: 'software',
  kind: 'software',
  trackId: 329218549,
  trackName: 'Chess.com - Play and Learn',
  bundleId: 'com.chess.iphone',
  version: '4.10.43',
  minimumOsVersion: '17.0',
  sellerName: 'Chess.com, LLC',
  artistName: 'Chess.com',
  artworkUrl60: `${ART}/60x60bb.jpg`,
  artworkUrl100: `${ART}/100x100bb.jpg`,
  artworkUrl512: `${ART}/512x512bb.jpg`,
  trackViewUrl: 'https://apps.apple.com/us/app/chess-com-play-and-learn/id329218549?uo=4',
};

function response(body, { status = 200, json = true } = {}) {
  const bytes = body instanceof Uint8Array ? body : new TextEncoder().encode(json ? JSON.stringify(body) : String(body));
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => JSON.parse(new TextDecoder().decode(bytes)),
    arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
  };
}

/* ---------------- URL building ---------------- */

test('buildSearchUrl targets the iTunes Search API with encoded params', () => {
  const url = new URL(buildSearchUrl('  chess & go  ', { country: 'DE', limit: 5 }));
  assert.equal(`${url.origin}${url.pathname}`, ITUNES_SEARCH_ENDPOINT);
  assert.equal(url.searchParams.get('term'), 'chess & go');
  assert.equal(url.searchParams.get('entity'), 'software');
  assert.equal(url.searchParams.get('limit'), '5');
  assert.equal(url.searchParams.get('country'), 'de');
  assert.equal(url.searchParams.get('callback'), null);
  assert.equal(new URL(buildSearchUrl('x', { callback: 'cb1' })).searchParams.get('callback'), 'cb1');
  assert.equal(buildSearchUrl('a b'), 'https://itunes.apple.com/search?term=a+b&entity=software&limit=10&country=us');
});

test('country and limit are sanitised', () => {
  assert.equal(normalizeCountry('GB'), 'gb');
  assert.equal(normalizeCountry('usa'), 'us');
  assert.equal(normalizeCountry(undefined), 'us');
  assert.equal(normalizeCountry('j1'), 'us');
  assert.equal(normalizeLimit(0), 1);
  assert.equal(normalizeLimit(500), 200);
  assert.equal(normalizeLimit('25'), 25);
  assert.equal(normalizeLimit('abc'), 10);
  assert.equal(normalizeLimit(7.9), 7);
});

/* ---------------- Artwork URL upgrade ---------------- */

test('upgradeArtworkUrl requests the 1024x1024 PNG variant', () => {
  assert.equal(upgradeArtworkUrl(`${ART}/512x512bb.jpg`), `${ART}/1024x1024bb.png`);
  assert.equal(upgradeArtworkUrl(`${ART}/100x100bb.png`), `${ART}/1024x1024bb.png`);
  assert.equal(upgradeArtworkUrl(`${ART}/60x60bb.jpg`), `${ART}/1024x1024bb.png`);
  assert.equal(upgradeArtworkUrl(`${ART}/246x0w.webp`), `${ART}/1024x1024bb.png`);
  assert.equal(upgradeArtworkUrl(`${ART}/512x512bb-80.jpg?x=1`), `${ART}/1024x1024bb.png?x=1`);
  assert.equal(upgradeArtworkUrl(`${ART}/512x512bb.jpg`, 512), `${ART}/512x512bb.png`);
  // the ".png/" folder segment in mzstatic paths is not touched
  assert.ok(upgradeArtworkUrl(`${ART}/512x512bb.jpg`).includes('85-220.png/1024x1024bb.png'));
  assert.equal(upgradeArtworkUrl('https://example.com/icon.png'), 'https://example.com/icon.png');
  assert.equal(upgradeArtworkUrl(''), '');
  assert.equal(upgradeArtworkUrl(null), '');
});

/* ---------------- Normalisation ---------------- */

test('normalizeAppStoreResult maps the API fields', () => {
  assert.deepEqual(normalizeAppStoreResult(RESULT), {
    appName: 'Chess.com - Play and Learn',
    bundleId: 'com.chess.iphone',
    version: '4.10.43',
    minimumOsVersion: '17.0',
    sellerName: 'Chess.com, LLC',
    artworkUrl: `${ART}/1024x1024bb.png`,
    artworkThumbUrl: `${ART}/100x100bb.jpg`,
    trackViewUrl: RESULT.trackViewUrl,
  });
});

test('normalizeAppStoreResult falls back to artworkUrl100 and artistName', () => {
  const r = normalizeAppStoreResult({ trackName: 'X', bundleId: 'a.b', artistName: 'Dev', artworkUrl100: `${ART}/100x100bb.jpg` });
  assert.equal(r.artworkUrl, `${ART}/1024x1024bb.png`);
  assert.equal(r.artworkThumbUrl, `${ART}/100x100bb.jpg`);
  assert.equal(r.sellerName, 'Dev');
  assert.equal(r.version, '');
  assert.equal(r.minimumOsVersion, '');
  const empty = normalizeAppStoreResult({});
  assert.equal(empty.artworkUrl, '');
  assert.equal(empty.appName, '');
});

test('normalizeSearchResponse drops non-apps, missing bundle IDs and duplicates', () => {
  const out = normalizeSearchResponse({
    resultCount: 5,
    results: [RESULT, { ...RESULT, trackName: 'dup' }, { ...RESULT, bundleId: '' }, { kind: 'song', wrapperType: 'track', bundleId: 'x.y' }, null, { ...RESULT, bundleId: 'com.other', trackName: 'Other' }],
  });
  assert.deepEqual(out.map((r) => r.bundleId), ['com.chess.iphone', 'com.other']);
  assert.deepEqual(normalizeSearchResponse(null), []);
  assert.deepEqual(normalizeSearchResponse({ results: 'nope' }), []);
});

/* ---------------- searchAppStore ---------------- */

test('searchAppStore fetches and normalises results', async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    return response({ resultCount: 1, results: [RESULT] });
  };
  const res = await searchAppStore('chess', { country: 'gb', limit: 3, fetchImpl });
  assert.equal(calls.length, 1);
  const u = new URL(calls[0].url);
  assert.equal(u.searchParams.get('term'), 'chess');
  assert.equal(u.searchParams.get('country'), 'gb');
  assert.equal(u.searchParams.get('limit'), '3');
  assert.equal(u.searchParams.get('entity'), 'software');
  assert.ok(calls[0].init.signal, 'request has a timeout signal');
  assert.equal(res.length, 1);
  assert.equal(res[0].bundleId, 'com.chess.iphone');
  assert.equal(res[0].artworkUrl, `${ART}/1024x1024bb.png`);
});

test('searchAppStore: empty query does not hit the network', async () => {
  let called = false;
  const res = await searchAppStore('   ', { fetchImpl: async () => { called = true; return response({}); } });
  assert.deepEqual(res, []);
  assert.equal(called, false);
});

test('searchAppStore: HTTP errors are reported', async () => {
  await assert.rejects(searchAppStore('x', { fetchImpl: async () => response({}, { status: 503 }) }), /HTTP 503/);
  await assert.rejects(searchAppStore('x', { fetchImpl: async () => response('<html>', { json: false }) }), /unexpected response/);
});

test('searchAppStore falls back to JSONP when fetch is blocked', async () => {
  let jsonpUrl = null;
  const res = await searchAppStore('chess', {
    fetchImpl: async () => {
      throw new TypeError('Failed to fetch');
    },
    jsonpImpl: async (urlFor) => {
      jsonpUrl = urlFor('__cb42');
      return { results: [RESULT] };
    },
  });
  assert.equal(new URL(jsonpUrl).searchParams.get('callback'), '__cb42');
  assert.equal(new URL(jsonpUrl).searchParams.get('term'), 'chess');
  assert.equal(res[0].bundleId, 'com.chess.iphone');
});

test('searchAppStore gives a clear error when both fetch and JSONP fail', async () => {
  await assert.rejects(
    searchAppStore('chess', {
      fetchImpl: async () => {
        throw new TypeError('Failed to fetch');
      },
      jsonpImpl: async () => {
        throw new Error('blocked');
      },
    }),
    /Could not reach the App Store/,
  );
});

test('jsonp() requires a browser', async () => {
  await assert.rejects(jsonp(() => 'https://example.com'), /browser/);
});

/* ---------------- fetchAppStoreIcon ---------------- */

test('fetchAppStoreIcon returns appstore-icon.png from the 1024 artwork', async () => {
  const png = makePng(2, 2, () => [1, 2, 3, 255]);
  const seen = [];
  const file = await fetchAppStoreIcon(`${ART}/1024x1024bb.png`, `${ART}/100x100bb.jpg`, {
    fetchImpl: async (url, init) => {
      seen.push([url, init.mode, init.credentials]);
      return response(png);
    },
  });
  assert.ok(file instanceof File);
  assert.equal(file.name, 'appstore-icon.png');
  assert.equal(file.type, 'image/png');
  assert.deepEqual(new Uint8Array(await file.arrayBuffer()), png);
  assert.deepEqual(seen, [[`${ART}/1024x1024bb.png`, 'cors', 'omit']]);
});

test('fetchAppStoreIcon falls back when the 1024 artwork 404s or is not an image', async () => {
  const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 0xff, 0xd9]);
  for (const bad of [response({}, { status: 404 }), response('<html>nope</html>', { json: false })]) {
    const urls = [];
    const file = await fetchAppStoreIcon(`${ART}/1024x1024bb.png`, `${ART}/100x100bb.jpg`, {
      fetchImpl: async (url) => {
        urls.push(url);
        return url.includes('1024x1024') ? bad : response(jpeg);
      },
    });
    assert.deepEqual(urls, [`${ART}/1024x1024bb.png`, `${ART}/100x100bb.jpg`]);
    assert.equal(file.name, 'appstore-icon.png');
    assert.equal(file.type, 'image/jpeg');
  }
});

test('fetchAppStoreIcon errors when every URL fails', async () => {
  await assert.rejects(
    fetchAppStoreIcon('https://a/1.png', 'https://a/2.png', {
      fetchImpl: async () => {
        throw new TypeError('Failed to fetch');
      },
    }),
    /Could not download the App Store icon/,
  );
  await assert.rejects(fetchAppStoreIcon('', '', { fetchImpl: async () => response({}) }), /no App Store icon/);
  // same URL twice is only fetched once
  let n = 0;
  await assert.rejects(fetchAppStoreIcon('https://a/1.png', 'https://a/1.png', { fetchImpl: async () => (n++, response({}, { status: 500 })) }));
  assert.equal(n, 1);
});

test('sniffImageType', () => {
  assert.equal(sniffImageType(makePng(1, 1, () => [0, 0, 0, 255])), 'image/png');
  assert.equal(sniffImageType(new Uint8Array([0xff, 0xd8, 0xff, 0xdb])), 'image/jpeg');
  assert.equal(sniffImageType(new TextEncoder().encode('RIFF\0\0\0\0WEBPVP8 ')), 'image/webp');
  assert.equal(sniffImageType(new TextEncoder().encode('<html>')), null);
});
