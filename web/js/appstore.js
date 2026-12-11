/**
 * appstore.js — App Store template search for iOS Cloak (zero-build ES module).
 *
 * Uses Apple's public iTunes Search API (no key, CORS-enabled) to look up an
 * app's name, bundle ID, version, minimum iOS version and its 1024×1024 icon,
 * so they can be used as a template for patching.
 *
 *   import { searchAppStore, fetchAppStoreIcon } from './appstore.js';
 *   const results = await searchAppStore('chess', { country: 'us', limit: 10 });
 *   const iconFile = await fetchAppStoreIcon(results[0].artworkUrl, results[0].artworkThumbUrl);
 *
 * `fetch` is used first; if the browser blocks it (CORS / privacy extensions),
 * the search falls back to JSONP via a <script> tag.
 */

export const ITUNES_SEARCH_ENDPOINT = 'https://itunes.apple.com/search';
const REQUEST_TIMEOUT_MS = 15000;

/**
 * Build the iTunes Search API URL.
 * @param {string} query
 * @param {{ country?: string, limit?: number, callback?: string }} [opts]
 */
export function buildSearchUrl(query, opts = {}) {
  const country = normalizeCountry(opts.country);
  const limit = normalizeLimit(opts.limit);
  const params = new URLSearchParams({
    term: String(query ?? '').trim(),
    entity: 'software',
    limit: String(limit),
    country,
  });
  if (opts.callback) params.set('callback', opts.callback);
  return `${ITUNES_SEARCH_ENDPOINT}?${params.toString()}`;
}

/** Two-letter ISO country code (lower-case); anything else becomes "us". */
export function normalizeCountry(country) {
  const c = String(country ?? '').trim().toLowerCase();
  return /^[a-z]{2}$/.test(c) ? c : 'us';
}

/** Clamp the result limit to the API's 1–200 range (default 10). */
export function normalizeLimit(limit) {
  const n = Math.floor(Number(limit));
  if (!Number.isFinite(n)) return 10;
  return Math.min(200, Math.max(1, n));
}

/**
 * Turn an mzstatic artwork URL into its 1024×1024 PNG variant, e.g.
 * ".../AppIcon.png/512x512bb.jpg" -> ".../AppIcon.png/1024x1024bb.png".
 * URLs that don't follow the "<w>x<h><suffix>.<ext>" pattern are returned unchanged.
 * @param {string} url
 * @param {number} [size]
 */
export function upgradeArtworkUrl(url, size = 1024) {
  if (typeof url !== 'string' || !url) return '';
  return url.replace(/\/\d+x\d+[a-z]*(-\d+)?\.(?:jpe?g|png|webp)(?=$|[?#])/i, `/${size}x${size}bb.png`);
}

/**
 * Normalise one iTunes Search API result.
 * @param {any} r
 * @returns {{ appName: string, bundleId: string, version: string, minimumOsVersion: string,
 *   sellerName: string, artworkUrl: string, artworkThumbUrl: string, trackViewUrl: string }}
 */
export function normalizeAppStoreResult(r) {
  const s = (v) => (typeof v === 'string' ? v.trim() : v == null ? '' : String(v));
  const big = s(r && (r.artworkUrl512 || r.artworkUrl100 || r.artworkUrl60));
  return {
    appName: s(r && (r.trackName || r.trackCensoredName)),
    bundleId: s(r && r.bundleId),
    version: s(r && r.version),
    minimumOsVersion: s(r && r.minimumOsVersion),
    sellerName: s(r && (r.sellerName || r.artistName)),
    artworkUrl: upgradeArtworkUrl(big),
    artworkThumbUrl: s(r && (r.artworkUrl100 || r.artworkUrl60 || r.artworkUrl512)),
    trackViewUrl: s(r && r.trackViewUrl),
  };
}

/**
 * Normalise a full API response, keeping only apps that have a bundle ID.
 * @param {any} json
 */
export function normalizeSearchResponse(json) {
  const results = json && Array.isArray(json.results) ? json.results : [];
  const seen = new Set();
  const out = [];
  for (const r of results) {
    if (!r || typeof r !== 'object') continue;
    if (r.kind && r.kind !== 'software' && r.wrapperType !== 'software') continue;
    const n = normalizeAppStoreResult(r);
    if (!n.bundleId || seen.has(n.bundleId)) continue;
    seen.add(n.bundleId);
    out.push(n);
  }
  return out;
}

function withTimeout(fetchImpl, url, init = {}) {
  if (typeof AbortController !== 'function') return fetchImpl(url, init);
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), REQUEST_TIMEOUT_MS);
  return Promise.resolve(fetchImpl(url, { ...init, signal: ctrl.signal })).finally(() => clearTimeout(timer));
}

let jsonpSeq = 0;

/**
 * Minimal JSONP loader (browser only).
 * @param {(callbackName: string) => string} urlForCallback
 * @returns {Promise<any>}
 */
export function jsonp(urlForCallback) {
  if (typeof document === 'undefined') return Promise.reject(new Error('JSONP requires a browser'));
  return new Promise((resolve, reject) => {
    const name = `__iosCloakJsonp${Date.now().toString(36)}${++jsonpSeq}`;
    const script = document.createElement('script');
    let timer = 0;
    const cleanup = () => {
      clearTimeout(timer);
      try {
        delete window[name];
      } catch {
        window[name] = undefined;
      }
      script.remove();
    };
    window[name] = (data) => {
      cleanup();
      resolve(data);
    };
    script.onerror = () => {
      cleanup();
      reject(new Error('JSONP request failed'));
    };
    timer = setTimeout(() => {
      // keep a no-op in place in case the script arrives late
      cleanup();
      window[name] = () => {};
      reject(new Error('JSONP request timed out'));
    }, REQUEST_TIMEOUT_MS);
    script.async = true;
    script.referrerPolicy = 'no-referrer';
    script.src = urlForCallback(name);
    document.head.appendChild(script);
  });
}

/**
 * Search the App Store for apps.
 * @param {string} query app name, developer or bundle ID
 * @param {{ country?: string, limit?: number, fetchImpl?: typeof fetch,
 *   jsonpImpl?: (urlForCallback: (name: string) => string) => Promise<any> }} [options]
 * @returns {Promise<Array<{ appName: string, bundleId: string, version: string, minimumOsVersion: string,
 *   sellerName: string, artworkUrl: string, artworkThumbUrl: string, trackViewUrl: string }>>}
 */
export async function searchAppStore(query, { country = 'us', limit = 10, fetchImpl, jsonpImpl } = {}) {
  const term = String(query ?? '').trim();
  if (!term) return [];
  const opts = { country, limit };
  const doFetch = fetchImpl || (typeof fetch === 'function' ? fetch.bind(globalThis) : null);

  let fetchError = null;
  if (doFetch) {
    let res;
    try {
      res = await withTimeout(doFetch, buildSearchUrl(term, opts), { headers: { Accept: 'application/json' } });
    } catch (err) {
      fetchError = err; // network / CORS / blocked -> try JSONP below
    }
    if (res) {
      if (!res.ok) throw new Error(`App Store search failed (HTTP ${res.status}). Please try again later.`);
      let json;
      try {
        json = await res.json();
      } catch {
        throw new Error('App Store search returned an unexpected response.');
      }
      return normalizeSearchResponse(json);
    }
  }

  const loader = jsonpImpl || (typeof document !== 'undefined' ? jsonp : null);
  if (loader) {
    try {
      const json = await loader((cb) => buildSearchUrl(term, { ...opts, callback: cb }));
      return normalizeSearchResponse(json);
    } catch {
      /* fall through to the error below */
    }
  }
  const reason = fetchError && fetchError.name === 'AbortError' ? 'the request timed out' : 'the request was blocked or you are offline';
  throw new Error(`Could not reach the App Store (${reason}). Check your connection or disable content blockers for this page.`);
}

/** Sniff an image type from its first bytes. */
export function sniffImageType(bytes) {
  if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return 'image/png';
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 &&
    bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50
  ) {
    return 'image/webp';
  }
  return null;
}

/**
 * Download an App Store icon as a File for the icon pipeline (setIcon()).
 * Tries `artworkUrl` (usually the 1024×1024 PNG) first, then `fallbackUrl`.
 * @param {string} artworkUrl
 * @param {string} [fallbackUrl]
 * @param {{ fetchImpl?: typeof fetch }} [options]
 * @returns {Promise<File>} named "appstore-icon.png"
 */
export async function fetchAppStoreIcon(artworkUrl, fallbackUrl, { fetchImpl } = {}) {
  const doFetch = fetchImpl || (typeof fetch === 'function' ? fetch.bind(globalThis) : null);
  if (!doFetch) throw new Error('fetch() is not available');
  const urls = [...new Set([artworkUrl, fallbackUrl].filter((u) => typeof u === 'string' && u))];
  if (!urls.length) throw new Error('This app has no App Store icon');

  let lastError = null;
  for (const url of urls) {
    try {
      const res = await withTimeout(doFetch, url, { mode: 'cors', credentials: 'omit' });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const bytes = new Uint8Array(await res.arrayBuffer());
      const type = sniffImageType(bytes);
      if (!type) throw new Error('not an image');
      return new File([bytes], 'appstore-icon.png', { type, lastModified: Date.now() });
    } catch (err) {
      lastError = err;
    }
  }
  throw new Error(`Could not download the App Store icon (${lastError && lastError.message ? lastError.message : 'network error'}).`);
}
