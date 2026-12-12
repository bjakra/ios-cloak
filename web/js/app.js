/**
 * iOS Cloak — Web UI controller.
 *
 * Pure DOM glue around the engine in ./ipa-patcher.js (SPEC.md §3).
 * Everything runs locally in the browser tab; nothing is uploaded.
 */
import { inspectIpa, patchIpa, preparePresetIcon, prepareTemplateIcon } from './ipa-patcher.js';
import { openIconEditor } from './icon-editor.js';
import { decodeImageToPngFile } from './image-decode.js';
import { searchAppStore, fetchAppStoreIcon } from './appstore.js';
import {
  createPreset,
  serializePreset,
  readPresetFile,
  presetIconToFile,
  presetIconCatalog,
  listBrowserPresets,
  saveBrowserPreset,
  deleteBrowserPreset,
  resolvePresetForMeta,
  presetFilename,
} from './preset.js';

/* -------------------------------------------------------------------------- */
/* DOM                                                                        */
/* -------------------------------------------------------------------------- */

const $ = (sel, root = document) => root.querySelector(sel);

const el = {
  body: document.body,
  landing: $('#landing'),
  workspace: $('#workspace'),
  dropzone: $('#dropzone'),
  ipaInput: $('#ipa-input'),
  ipaInput2: $('#ipa-input-2'),
  changeIpa: $('#change-ipa'),
  dragOverlayText: $('#drag-overlay-text'),

  errorBanner: $('#error-banner'),
  errorTitle: $('#error-title'),
  errorText: $('#error-text'),
  errorClose: $('#error-close'),

  metaIcon: $('#meta-icon'),
  metaName: $('#meta-name'),
  metaBundle: $('#meta-bundle'),
  metaFile: $('#meta-file'),
  metaVersion: $('#meta-version'),
  metaBuild: $('#meta-build'),
  metaMinOs: $('#meta-minos'),
  metaExec: $('#meta-exec'),
  metaPlugins: $('#meta-plugins'),
  metaWatch: $('#meta-watch'),
  metaBadges: $('#meta-badges'),
  metaEncrypted: $('#meta-encrypted'),
  appstoreBtn: $('#appstore-btn'),

  installMode: $('#install-mode'),
  previewCaption: $('#preview-caption'),
  hsOriginal: $('#hs-original'),
  hsNew: $('#hs-new'),

  form: $('#patch-form'),
  appName: $('#f-app-name'),
  bundleId: $('#f-bundle-id'),
  version: $('#f-version'),
  buildNumber: $('#f-build'),
  minimumOsVersion: $('#f-minos'),
  bundleSuffix: $('#bundle-suffix'),
  bundleRandom: $('#bundle-random'),

  iconPicker: $('#icon-picker'),
  iconInput: $('#icon-input'),
  iconPreviewImg: $('#icon-preview-img'),
  iconPreviewEmpty: $('#icon-preview-empty'),
  iconStatus: $('#icon-status'),
  iconInfo: $('#icon-info'),
  iconRemove: $('#icon-remove'),
  iconChooseLabel: $('#icon-choose-label'),
  iconEdit: $('#icon-edit'),

  templateBtn: $('#template-btn'),
  templateInput: $('#template-input'),
  tplDialog: $('#template-dialog'),
  tplForm: $('#template-form'),
  tplClose: $('#tpl-close'),
  tplCancel: $('#tpl-cancel'),
  tplApply: $('#tpl-apply'),
  tplToggleAll: $('#tpl-toggle-all'),
  tplIcon: $('#tpl-icon'),
  tplName: $('#tpl-name'),
  tplBundle: $('#tpl-bundle'),
  tplFile: $('#tpl-file'),
  tplClone: $('#tpl-c-clone'),
  tplTitle: $('#tpl-title'),
  tplTag: $('#tpl-tag'),
  tplTags: $('#tpl-tags'),
  tplLink: $('#tpl-link'),
  tplBack: $('#tpl-back'),

  searchDialog: $('#search-dialog'),
  searchForm: $('#search-form'),
  searchQuery: $('#search-query'),
  searchCountry: $('#search-country'),
  searchSubmit: $('#search-submit'),
  searchClose: $('#search-close'),
  searchStatus: $('#search-status'),
  searchStatusText: $('#search-status-text'),
  searchSpinner: $('#search-spinner'),
  searchResults: $('#search-results'),

  presetSelect: $('#preset-select'),
  presetAuto: $('#preset-auto'),
  presetSave: $('#preset-save'),
  presetImport: $('#preset-import'),
  presetImportBtn: $('#preset-import-btn'),
  presetExport: $('#preset-export'),
  presetDelete: $('#preset-delete'),
  presetStatus: $('#preset-status'),
  presetDialog: $('#preset-dialog'),
  presetDialogTitle: $('#preset-dialog-title'),
  presetDialogClose: $('#preset-dialog-close'),
  presetForm: $('#preset-form'),
  presetEdit: $('#preset-edit'),
  presetName: $('#preset-name'),
  presetBundleSuffix: $('#preset-bundle-suffix'),
  presetBundleExact: $('#preset-bundle-exact'),
  presetBundleNone: $('#preset-bundle-none'),
  presetSuffix: $('#preset-suffix'),
  presetSuffixHint: $('#preset-suffix-hint'),
  presetExactValue: $('#preset-exact-value'),
  presetIncludeIcon: $('#preset-include-icon'),
  presetIconRow: $('#preset-icon-row'),
  presetIconHint: $('#preset-icon-hint'),
  presetSummary: $('#preset-summary'),
  presetSaved: $('#preset-saved'),
  presetSavedTitle: $('#preset-saved-title'),
  presetCancel: $('#preset-cancel'),
  presetDownload: $('#preset-download'),
  presetSubmit: $('#preset-submit'),
  tplSubClone: $('#tpl-sub-clone'),

  optStripExt: $('#opt-strip-ext'),
  optFiles: $('#opt-files'),
  optDevices: $('#opt-devices'),
  optCodesig: $('#opt-codesig'),

  changes: $('#changes'),
  patchBtn: $('#patch-btn'),
  patchBtnLabel: $('#patch-btn-label'),

  progressCard: $('#progress-card'),
  progress: $('#progress'),
  progressBar: $('#progress-bar'),
  progressPct: $('#progress-pct'),
  progressStatus: $('#progress-status'),
  progressTitle: $('#progress-title'),
  log: $('#log'),

  resultCard: $('#result-card'),
  resultFile: $('#result-file'),
  resultStale: $('#result-stale'),
  downloadBtn: $('#download-btn'),
  shareBtn: $('#share-btn'),
  summary: $('#summary'),
};

/** Text fields: form key (== patchIpa option name == inspectIpa key) → input. */
const TEXT_FIELDS = ['appName', 'bundleId', 'version', 'buildNumber', 'minimumOsVersion'];

const OPTION_NOTES = {
  stripExtensions: makeNote('#opt-strip-ext-desc'),
  enableFileSharing: makeNote('#opt-files-desc'),
  removeSupportedDevices: makeNote('#opt-devices-desc'),
  stripCodeSignature: makeNote('#opt-codesig-desc'),
};

/** Default hint HTML (static strings authored in index.html) so we can restore it. */
const DEFAULT_HINTS = Object.fromEntries(
  TEXT_FIELDS.map((key) => [key, hintFor(key).innerHTML]),
);

/* -------------------------------------------------------------------------- */
/* State                                                                      */
/* -------------------------------------------------------------------------- */

const state = {
  file: null,          // original File
  meta: null,          // inspectIpa() result
  metaIconOk: false,   // whether meta.iconDataUrl actually decoded
  iconFile: null,      // custom icon File
  nativeIcon: null,    // prepared template catalog for the loaded target
  portableIcon: null,  // isolated template catalog for presets
  iconUrl: null,       // object URL for custom icon preview
  iconDims: null,      // { w, h }
  template: null,      // { meta, fileName, iconOk } for the "Copy from another .ipa" dialog
  editingIcon: false,
  iconReqId: 0,        // bumps on every setIcon()/clearIcon() so stale decodes are dropped
  decodingIcon: false, // fallback decoder (./image-decode.js) running
  iconStatusBackup: null,
  applyingTemplate: false,
  search: { query: '', country: 'US', results: [], reqId: 0, loading: false },
  presets: {
    saved: [], unsaved: [], activeId: null, autoApply: false, saving: false, lastSaved: null,
    listRequest: 0, pendingIcon: null,
  },
  resultUrl: null,     // object URL of the patched blob
  resultShareFile: null,
  builtSignature: null,
  busy: false,
  loading: false,
};

/* -------------------------------------------------------------------------- */
/* Utilities                                                                  */
/* -------------------------------------------------------------------------- */

class UserError extends Error {
  constructor(title, message) {
    super(message);
    this.name = 'UserError';
    this.title = title;
  }
}

function hintFor(key) {
  return $(`.field[data-field="${key}"] .field__hint`);
}

function fieldFor(key) {
  return $(`.field[data-field="${key}"]`);
}

function makeNote(descSelector) {
  const note = document.createElement('span');
  note.className = 'note';
  note.hidden = true;
  $(descSelector).appendChild(note);
  return note;
}

function setNote(note, text, tone = '') {
  note.textContent = text || '';
  note.hidden = !text;
  note.className = tone ? `note note--${tone}` : 'note';
}

function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return '';
  if (bytes < 1024) return `${bytes} B`;
  const units = ['KB', 'MB', 'GB'];
  let v = bytes / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i++; }
  return `${v >= 100 ? v.toFixed(0) : v.toFixed(1)} ${units[i]}`;
}

function plural(n, one, many = `${one}s`) {
  return `${n} ${n === 1 ? one : many}`;
}

function errorMessage(err) {
  if (!err) return 'Unknown error.';
  const msg = typeof err === 'string' ? err : (err.message || String(err));
  if (err.name === 'RangeError' || /out of memory|allocation|array buffer/i.test(msg)) {
    return `${msg} — the .ipa may be too large for this browser’s memory. Try a desktop browser or close other tabs.`;
  }
  return msg;
}

function hueFor(text) {
  let h = 0;
  for (const ch of text || '') h = (h * 31 + ch.codePointAt(0)) >>> 0;
  return h % 360;
}

function initialOf(name) {
  const first = Array.from((name || '').trim())[0];
  return first ? first.toLocaleUpperCase() : '';
}

function randomToken(len = 6) {
  const letters = 'abcdefghijklmnopqrstuvwxyz';
  const alnum = `${letters}0123456789`;
  const bytes = new Uint8Array(len);
  crypto.getRandomValues(bytes);
  let out = letters[bytes[0] % letters.length];
  for (let i = 1; i < len; i++) out += alnum[bytes[i] % alnum.length];
  return out;
}

function isProbablyImage(file) {
  return (file.type && file.type.startsWith('image/')) ||
    /\.(png|jpe?g|webp|gif|heic|heif|bmp|avif|tiff?|jxl|svg|ico)$/i.test(file.name || '');
}

/** Short format label for a file, e.g. "PNG", "JXL", "SVG". */
function imageKind(file) {
  const fromType = (file.type || '').replace(/^image\//, '').replace(/\+xml$/, '').replace(/^x-/, '');
  const fromExt = ((file.name || '').match(/\.([a-z0-9]+)$/i) || [])[1] || '';
  const kind = (fromType || fromExt || 'image').toUpperCase();
  return kind === 'JPEG' ? 'JPG' : kind;
}

function isIOS() {
  return /iPad|iPhone|iPod/.test(navigator.userAgent) ||
    (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
}

function loadImage(src) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve({ w: img.naturalWidth, h: img.naturalHeight });
    img.onerror = () => reject(new Error('Image could not be decoded'));
    img.src = src;
  });
}

/** Decode a `data:` URL into a File without a network round-trip. */
function dataUrlToFile(dataUrl, filename) {
  const match = /^data:([^;,]*)((?:;[^;,]*)*?),(.*)$/s.exec(dataUrl || '');
  if (!match) throw new Error('Invalid image data URL.');
  const mime = match[1] || 'image/png';
  const isBase64 = /;base64/i.test(match[2]);
  let bytes;
  if (isBase64) {
    const bin = atob(match[3]);
    bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  } else {
    bytes = new TextEncoder().encode(decodeURIComponent(match[3]));
  }
  return new File([bytes], filename, { type: mime, lastModified: Date.now() });
}

function iconFilenameFor(name) {
  const base = (name || 'app').replace(/[^\w.-]+/g, '_').replace(/^_+|_+$/g, '') || 'app';
  return `${base}-icon.png`;
}

/** Briefly highlight elements that were just filled in programmatically. */
function flash(...nodes) {
  for (const node of nodes) {
    if (!node) continue;
    node.classList.remove('is-flash');
    void node.offsetWidth;
    node.classList.add('is-flash');
    setTimeout(() => node.classList.remove('is-flash'), 1500);
  }
}

function setButtonLoading(btn, on) {
  btn.classList.toggle('is-loading', on);
  const spinner = $('.spinner', btn);
  if (spinner) spinner.hidden = !on;
}

/**
 * Fill an `.app-icon` container (img + placeholder) with an image or a
 * lettered gradient placeholder. Falls back automatically if the image fails
 * to decode (e.g. Apple's CgBI-optimized PNGs, which browsers can't render).
 */
function paintIcon(container, src, name, onFail, onLoad) {
  const img = $('img', container);
  const ph = $('.app-icon__placeholder', container);
  ph.textContent = initialOf(name);
  ph.style.setProperty('--ph-hue', String(hueFor(name || '?')));
  if (!src) {
    img.hidden = true;
    img.removeAttribute('src');
    return;
  }
  if (img.getAttribute('src') === src && !img.hidden) {
    if (onLoad) onLoad();
    return;
  }
  img.onerror = () => {
    img.hidden = true;
    img.removeAttribute('src');
    if (onFail) onFail();
  };
  img.onload = () => {
    img.hidden = false;
    if (onLoad) onLoad();
  };
  img.hidden = false;
  img.src = src;
}

/* -------------------------------------------------------------------------- */
/* Error banner                                                               */
/* -------------------------------------------------------------------------- */

function showError(title, message) {
  el.errorTitle.textContent = title || 'Something went wrong';
  el.errorText.textContent = message || '';
  el.errorBanner.hidden = false;
  // Restart the entrance animation so repeated errors are noticeable.
  el.errorBanner.style.animation = 'none';
  void el.errorBanner.offsetWidth;
  el.errorBanner.style.animation = '';
  el.errorBanner.scrollIntoView({ behavior: 'smooth', block: 'center' });
}

function hideError() {
  el.errorBanner.hidden = true;
}

/* -------------------------------------------------------------------------- */
/* Loading an .ipa                                                            */
/* -------------------------------------------------------------------------- */

function setLoading(on) {
  state.loading = on;
  el.dropzone.classList.toggle('is-loading', on);
  el.dropzone.setAttribute('aria-busy', String(on));
  el.changeIpa.classList.toggle('is-loading', on);
  el.changeIpa.classList.toggle('is-disabled', on);
  $('.spinner', el.changeIpa).hidden = !on;
  $('.icon', el.changeIpa).style.display = on ? 'none' : '';
}

async function loadIpa(file) {
  if (!file) return;
  if (state.busy || state.loading) return;
  hideError();

  if (isProbablyImage(file)) {
    showError('That’s an image, not an .ipa',
      state.meta
        ? `To use “${file.name}” as the app icon, drop it on the App icon section or choose it there.`
        : 'Load an .ipa first, then pick this image as the custom app icon.');
    return;
  }

  setLoading(true);
  try {
    const buffer = await file.arrayBuffer();
    const head = new Uint8Array(buffer, 0, Math.min(4, buffer.byteLength));
    if (head.length < 4 || head[0] !== 0x50 || head[1] !== 0x4b) {
      throw new UserError('Not a valid .ipa',
        `“${file.name}” isn’t a ZIP archive. An .ipa is a ZIP file containing Payload/<App>.app/.`);
    }

    const meta = await inspectIpa(buffer);
    if (!meta || typeof meta !== 'object') throw new Error('The engine returned no metadata.');

    state.file = file;
    state.meta = meta;
    state.template = null;
    closeTemplateDialog();
    closeSearchDialog();
    resetResult();
    clearIcon({ silent: true });
    renderMeta();
    fillForm();
    showWorkspace();
    closePresetDialog();
    await onIpaLoadedPresets();
  } catch (err) {
    if (!(err instanceof UserError)) console.error(err);
    showError(err.title || 'Couldn’t read this .ipa', errorMessage(err));
  } finally {
    setLoading(false);
    el.ipaInput.value = '';
    el.ipaInput2.value = '';
  }
}

function showWorkspace() {
  const wasHidden = el.workspace.hidden;
  el.landing.hidden = true;
  el.workspace.hidden = false;
  if (wasHidden) window.scrollTo({ top: 0, behavior: 'auto' });
}

/* -------------------------------------------------------------------------- */
/* Metadata card                                                              */
/* -------------------------------------------------------------------------- */

function renderMeta() {
  const m = state.meta;
  const name = m.appName || m.executableName || 'Untitled app';

  state.metaIconOk = false;
  paintIcon(el.metaIcon, m.iconDataUrl, name, () => {
    state.metaIconOk = false;
    updatePreview();
    updateIconActions();
  }, () => {
    state.metaIconOk = true;
    updatePreview();
    updateIconActions();
  });

  el.metaName.textContent = name;
  el.metaBundle.textContent = m.bundleId || 'No bundle identifier';
  el.metaFile.textContent = [state.file.name, formatBytes(state.file.size), m.appDir]
    .filter(Boolean).join(' · ');
  el.metaVersion.textContent = m.version || '—';
  el.metaBuild.textContent = m.buildNumber || '—';
  el.metaMinOs.textContent = m.minimumOsVersion ? `iOS ${m.minimumOsVersion}` : '—';
  el.metaExec.textContent = m.executableName || '—';
  el.metaExec.title = m.executableName || '';
  el.metaPlugins.textContent = String(m.pluginsCount ?? 0);
  el.metaWatch.textContent = String(m.watchCount ?? 0);

  const badges = [];
  const encrypted = m.isEncrypted === true;
  if (encrypted) {
    badges.push(['warn', 'Encrypted (FairPlay)',
      'The main executable is FairPlay-encrypted (App Store download). Decrypt it before sideloading.']);
  }
  el.metaEncrypted.hidden = !encrypted;
  badges.push(m.hasAssetsCar
    ? ['info', 'Assets.car · preserved', 'Compiled asset catalog found. It is kept so in-app graphics keep working.']
    : ['', 'No Assets.car', 'This bundle has no compiled asset catalog.']);
  const ext = (m.pluginsCount || 0) + (m.watchCount || 0);
  if (ext > 0) badges.push(['info', plural(ext, 'extension'), 'Each extension needs its own App ID when signing.']);
  badges.push(m.fileSharingEnabled
    ? ['ok', 'Files sharing on', 'UIFileSharingEnabled is already true.']
    : ['', 'Files sharing off', 'UIFileSharingEnabled is not set.']);
  badges.push(m.hasSupportedDevices
    ? ['warn', 'Device allow-list', 'UISupportedDevices restricts which devices can install this app.']
    : ['ok', 'Any device', 'No UISupportedDevices restriction.']);
  if (!m.iconDataUrl) badges.push(['', 'Icon in Assets.car only', 'No loose PNG icon was found to preview.']);

  el.metaBadges.replaceChildren(...badges.map(([tone, text, title]) => {
    const b = document.createElement('span');
    b.className = tone ? `badge badge--${tone}` : 'badge';
    b.textContent = text;
    b.title = title;
    return b;
  }));
}

/* -------------------------------------------------------------------------- */
/* Form                                                                       */
/* -------------------------------------------------------------------------- */

function fillForm() {
  const m = state.meta;
  for (const key of TEXT_FIELDS) {
    el[key].value = m[key] || '';
    el[key].placeholder = m[key] || placeholderFor(key);
  }
  el.optStripExt.checked = false;
  el.optFiles.checked = false;
  el.optDevices.checked = false;
  el.optCodesig.checked = true;
  onFormChange();
}

function placeholderFor(key) {
  return {
    appName: 'My App',
    bundleId: 'com.example.app',
    version: '1.0',
    buildNumber: '1',
    minimumOsVersion: '15.0',
  }[key];
}

function originalOf(key) {
  return (state.meta && state.meta[key]) || '';
}

function valueOf(key) {
  return el[key].value.trim();
}

function isChanged(key) {
  const v = valueOf(key);
  return v !== '' && v !== originalOf(key);
}

const VERSION_RE = /^\d+(\.\d+){0,2}$/;
const BUNDLE_CHARS_RE = /^[A-Za-z0-9.-]+$/;

/** @returns {{ level: ''|'ok'|'warn'|'invalid', html?: string, text?: string }} */
function validateField(key) {
  const v = valueOf(key);
  const orig = originalOf(key);
  const m = state.meta;

  if (v === '') {
    return orig
      ? { level: 'warn', text: `Empty — the original value “${orig}” will be kept.` }
      : { level: '' };
  }

  switch (key) {
    case 'appName': {
      if (v.length > 15 && isChanged(key)) {
        return { level: 'warn', text: 'Long names get truncated with “…” on the Home Screen.' };
      }
      return { level: '' };
    }
    case 'bundleId': {
      if (!BUNDLE_CHARS_RE.test(v)) {
        return { level: 'invalid', text: 'Only letters A–Z, digits 0–9, hyphens (-) and periods (.) are allowed.' };
      }
      if (v.startsWith('.') || v.endsWith('.') || v.includes('..')) {
        return { level: 'invalid', text: 'Bundle ID can’t start or end with a period or contain empty segments.' };
      }
      if (!isChanged(key)) return { level: '' };
      if (!v.includes('.')) {
        return { level: 'warn', text: 'Use reverse-DNS style, e.g. com.yourname.app.' };
      }
      const ext = (m.pluginsCount || 0) + (m.watchCount || 0);
      let text = 'New ID — this copy installs side-by-side with the original.';
      if (ext > 0) {
        text += el.optStripExt.checked
          ? ` ${plural(ext, 'extension')} will be stripped.`
          : ` ${plural(ext, 'extension ID')} will be re-prefixed to match.`;
      }
      return { level: 'ok', text };
    }
    case 'version':
    case 'buildNumber': {
      if (!VERSION_RE.test(v)) {
        return { level: 'warn', text: 'Apple expects up to three period-separated integers, e.g. 1.4.2.' };
      }
      return { level: '' };
    }
    case 'minimumOsVersion': {
      if (!VERSION_RE.test(v)) {
        return { level: 'invalid', text: 'Use a numeric iOS version such as 15.0 or 16.4.' };
      }
      if (orig && VERSION_RE.test(orig) && compareVersions(v, orig) < 0) {
        return { level: 'warn', text: `Lower than the original (${orig}). The app may crash if it uses newer iOS APIs.` };
      }
      return { level: '' };
    }
    default:
      return { level: '' };
  }
}

function compareVersions(a, b) {
  const pa = a.split('.').map(Number);
  const pb = b.split('.').map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] || 0) - (pb[i] || 0);
    if (d) return d;
  }
  return 0;
}

/** Validate & decorate every field. Returns the first invalid key, if any. */
function renderValidation() {
  let firstInvalid = null;
  for (const key of TEXT_FIELDS) {
    const field = fieldFor(key);
    const hint = hintFor(key);
    const res = validateField(key);
    const changed = isChanged(key);

    field.classList.toggle('is-changed', changed);
    field.classList.toggle('is-invalid', res.level === 'invalid');
    field.classList.toggle('is-warn', res.level === 'warn');
    field.classList.toggle('is-ok', res.level === 'ok');
    el[key].setAttribute('aria-invalid', String(res.level === 'invalid'));

    const resetBtn = $(`[data-reset="${key}"]`, field);
    resetBtn.hidden = el[key].value === originalOf(key);

    if (res.text) hint.textContent = res.text;
    else hint.innerHTML = DEFAULT_HINTS[key];

    if (res.level === 'invalid' && !firstInvalid) firstInvalid = key;
  }
  return firstInvalid;
}

function renderOptionNotes() {
  const m = state.meta;
  if (!m) return;
  const plugins = m.pluginsCount || 0;
  const watch = m.watchCount || 0;

  if (plugins + watch === 0) {
    setNote(OPTION_NOTES.stripExtensions, 'This app has no PlugIns or Watch apps — nothing to strip.');
  } else {
    const found = [plugins && plural(plugins, 'PlugIn'), watch && plural(watch, 'Watch app')].filter(Boolean).join(' + ');
    setNote(OPTION_NOTES.stripExtensions,
      el.optStripExt.checked ? `${found} will be removed.` : `Found ${found}.`,
      el.optStripExt.checked ? 'warn' : '');
  }

  setNote(OPTION_NOTES.enableFileSharing,
    m.fileSharingEnabled ? 'Already enabled in this app.' : '',
    'ok');

  setNote(OPTION_NOTES.removeSupportedDevices,
    m.hasSupportedDevices ? 'This app currently restricts supported devices.' : 'This app has no device allow-list.',
    m.hasSupportedDevices ? 'warn' : '');

  setNote(OPTION_NOTES.stripCodeSignature,
    el.optCodesig.checked ? '' : 'Leaving stale signatures can make some sideloaders fail to sign.',
    'warn');
}

/** Options object exactly per SPEC.md §3 patchIpa(). Only changed text fields are sent. */
function collectOptions() {
  const options = {
    stripExtensions: el.optStripExt.checked,
    enableFileSharing: el.optFiles.checked,
    removeSupportedDevices: el.optDevices.checked,
    stripCodeSignature: el.optCodesig.checked,
    iconFile: state.iconFile || null,
    nativeIcon: state.nativeIcon,
  };
  for (const key of TEXT_FIELDS) {
    if (isChanged(key)) options[key] = valueOf(key);
  }
  return options;
}

function signatureOf(options) {
  const icon = options.iconFile
    ? `${options.iconFile.name}|${options.iconFile.size}|${options.iconFile.lastModified}`
    : null;
  return JSON.stringify({ ...options, iconFile: icon, nativeIcon: options.nativeIcon?.revision ?? null });
}

function renderChanges(options) {
  const chips = [];
  const add = (text, muted = false) => chips.push([text, muted]);
  if (options.appName) add(`Name → ${options.appName}`);
  if (options.bundleId) add(`ID → ${options.bundleId}`);
  if (options.version) add(`Version ${options.version}`);
  if (options.buildNumber) add(`Build ${options.buildNumber}`);
  if (options.minimumOsVersion) add(`iOS ${options.minimumOsVersion}+`);
  if (options.nativeIcon) add(options.nativeIcon.layered ? 'Layered icon' : 'Icon appearances');
  else if (options.iconFile) add('New icon');
  if (options.stripExtensions) add('Strip extensions');
  if (options.enableFileSharing) add('Files sharing');
  if (options.removeSupportedDevices) add('Any device');
  const edits = chips.length;
  if (options.stripCodeSignature) add('Strip signatures', true);

  const nodes = [];
  const label = document.createElement('span');
  label.className = 'changes__label';
  label.textContent = edits ? `${plural(edits, 'change')}:` : 'No edits yet';
  nodes.push(label);
  for (const [text, muted] of chips) {
    const chip = document.createElement('span');
    chip.className = muted ? 'chip chip--muted' : 'chip';
    chip.textContent = text;
    chip.title = text;
    nodes.push(chip);
  }
  el.changes.replaceChildren(...nodes);
}

function onFormChange() {
  if (!state.meta) return;
  const invalid = renderValidation();
  renderOptionNotes();
  const options = collectOptions();
  renderChanges(options);
  updatePreview();
  updateIconActions();
  el.patchBtn.disabled = state.busy || state.decodingIcon || Boolean(state.presets.pendingIcon || invalid);

  if (!el.resultCard.hidden) {
    el.resultStale.hidden = signatureOf(options) === state.builtSignature;
  }
}

/* -------------------------------------------------------------------------- */
/* Bundle ID helpers                                                          */
/* -------------------------------------------------------------------------- */

function baseBundleId() {
  return originalOf('bundleId') || 'com.example.app';
}

function applySuffix() {
  const base = baseBundleId();
  const cur = valueOf('bundleId');
  const prefix = `${base}.clone`;
  let next = prefix;
  if (cur.startsWith(prefix)) {
    const tail = cur.slice(prefix.length);
    if (tail === '') next = `${prefix}2`;
    else if (/^\d+$/.test(tail)) next = `${prefix}${Number(tail) + 1}`;
  }
  setBundleId(next);
}

function applyRandom() {
  setBundleId(`${baseBundleId()}.${randomToken(6)}`);
}

function setBundleId(value) {
  el.bundleId.value = value;
  onFormChange();
  el.bundleId.focus({ preventScroll: true });
  // Put the caret at the end so the new suffix is visible on narrow screens.
  try { el.bundleId.setSelectionRange(value.length, value.length); } catch { /* ignore */ }
  el.bundleId.scrollLeft = el.bundleId.scrollWidth;
}

/* -------------------------------------------------------------------------- */
/* Custom icon                                                                */
/* -------------------------------------------------------------------------- */

/**
 * Decode an icon image. Tries the browser's native decoder first (zero overhead
 * for PNG/JPG/WebP/AVIF/SVG/ICO…); only if that fails is the lazy fallback in
 * ./image-decode.js used, which hands back a standard PNG File.
 * @returns {Promise<{ file: File, url: string, dims: {w:number,h:number}, convertedFrom: string|null } | null>}
 *   null when a newer setIcon()/clearIcon() call superseded this one.
 */
async function decodeIcon(file, reqId) {
  let url = URL.createObjectURL(file);
  try {
    const dims = await loadImage(url);
    if (dims.w > 0 && dims.h > 0) return { file, url, dims, convertedFrom: null };
    // Decoded but 0×0: an SVG with only a viewBox has no intrinsic size and
    // can't be rasterised, and the fallback decoder doesn't handle SVG either.
    if (/svg/i.test(`${file.type} ${file.name}`)) {
      URL.revokeObjectURL(url);
      throw new UserError('This SVG has no size',
        `“${file.name}” only has a viewBox, so it can’t be turned into an icon. Add width="1024" height="1024" to its <svg> tag or export it as PNG.`);
    }
  } catch (err) {
    if (err instanceof UserError) throw err;
    /* otherwise fall through to the fallback decoder */
  }
  URL.revokeObjectURL(url);
  url = null;
  if (reqId !== state.iconReqId) return null;

  setIconDecoding(true);
  try {
    const decoded = await decodeImageToPngFile(file);
    if (reqId !== state.iconReqId) return null;
    if (!(decoded instanceof Blob) || decoded.size === 0) throw new Error('The decoder returned no image.');
    const baseName = (file.name || 'icon').replace(/\.[^.]+$/, '') || 'icon';
    const png = decoded instanceof File && decoded.type === 'image/png'
      ? decoded
      : new File([decoded], `${baseName}.png`, { type: 'image/png', lastModified: Date.now() });
    url = URL.createObjectURL(png);
    const dims = await loadImage(url);
    if (reqId !== state.iconReqId) {
      URL.revokeObjectURL(url);
      return null;
    }
    return { file: png, url, dims, convertedFrom: imageKind(file) };
  } catch (err) {
    if (url) URL.revokeObjectURL(url);
    throw err;
  } finally {
    if (reqId === state.iconReqId) setIconDecoding(false);
  }
}

/** Show/hide the brief "Decoding image…" state in the App icon card. */
function setIconDecoding(on) {
  state.decodingIcon = on;
  el.iconPicker.setAttribute('aria-busy', String(on));
  // Keep the oldest backup if a newer pick interrupts a decode, so a failure
  // restores the status of the icon that is actually still in use.
  if (on && !state.iconStatusBackup) {
    state.iconStatusBackup = {
      status: el.iconStatus.textContent,
      warn: el.iconStatus.classList.contains('is-warn'),
      info: el.iconInfo.innerHTML,
    };
  }
  if (on) {
    el.iconStatus.textContent = 'Decoding image…';
    el.iconStatus.classList.remove('is-warn');
    el.iconInfo.textContent = 'This format isn’t supported natively by your browser, so it’s being converted to PNG on this device.';
  }
  updateIconActions();
  onFormChange();
}

function restoreIconStatus() {
  const b = state.iconStatusBackup;
  if (!b) return;
  el.iconStatus.textContent = b.status;
  el.iconStatus.classList.toggle('is-warn', b.warn);
  el.iconInfo.innerHTML = b.info;
  state.iconStatusBackup = null;
}

function showNativeIcon(nativeIcon) {
  state.nativeIcon = { ...nativeIcon, revision: state.iconReqId };
  el.iconStatus.textContent = nativeIcon.layered ? 'Layered icon' : 'Icon with appearances';
  el.iconStatus.classList.remove('is-warn');
  el.iconInfo.textContent = state.iconFile
    ? 'Includes iOS icon appearances. The preview shows the default artwork.'
    : 'Includes iOS icon appearances.';
  el.iconRemove.hidden = false;
  el.iconChooseLabel.textContent = 'Replace';
}

async function setIcon(file, nativeIcon = null, portableIcon = nativeIcon?.portable ?? null) {
  if (!file) {
    if (nativeIcon) {
      clearIcon({ silent: true });
      showNativeIcon(nativeIcon);
      state.portableIcon = portableIcon;
      onFormChange();
      return true;
    }
    return;
  }
  if (!state.meta) {
    showError('Load an .ipa first', 'Choose the app to patch before picking a custom icon.');
    return;
  }
  if (!isProbablyImage(file)) {
    showError('Unsupported icon file', `“${file.name}” doesn’t look like an image. Use a PNG, JPG or another image format.`);
    el.iconInput.value = '';
    return;
  }
  const reqId = ++state.iconReqId;
  if (state.decodingIcon) {
    // A previous pick is still decoding; it's now stale, so drop its busy state.
    state.decodingIcon = false;
    el.iconPicker.setAttribute('aria-busy', 'false');
  }
  let decoded;
  try {
    decoded = await decodeIcon(file, reqId);
  } catch (err) {
    if (reqId !== state.iconReqId) return;
    restoreIconStatus();
    if (err instanceof UserError) {
      showError(err.title, err.message);
    } else if (err && err.name === 'ImageDecodeError') {
      // image-decode.js messages are already user-facing.
      showError('Couldn’t read that image', `“${file.name}”: ${err.message}`);
    } else {
      console.error(err);
      const detail = err && err.message ? ` (${err.message})` : '';
      showError('Couldn’t read that image',
        `“${file.name}” couldn’t be decoded${detail}. Convert it to PNG or JPG and try again.`);
    }
    return;
  } finally {
    el.iconInput.value = '';
  }
  if (!decoded) return; // superseded by a newer icon choice or clearIcon()
  state.iconStatusBackup = null;

  const { file: iconFile, url, dims, convertedFrom } = decoded;
  hideError();
  if (state.iconUrl) URL.revokeObjectURL(state.iconUrl);
  // From here on the preview, photo editor, presets and patchIpa() all see this
  // File — a standard PNG when the fallback decoder was needed.
  state.iconFile = iconFile;
  state.nativeIcon = null;
  state.portableIcon = portableIcon;
  state.iconUrl = url;
  state.iconDims = dims;

  el.iconPreviewImg.src = url;
  el.iconPreviewImg.hidden = false;
  el.iconPreviewEmpty.hidden = true;
  el.iconPicker.classList.add('has-icon');
  el.iconRemove.hidden = false;
  el.iconChooseLabel.textContent = 'Replace';

  const isVector = !convertedFrom && /svg/i.test(file.type || file.name || '');
  const warnings = [];
  if (dims.w !== dims.h) warnings.push('not square — it will be center-cropped');
  if (!isVector && Math.min(dims.w, dims.h) < 1024) warnings.push('below 1024×1024 — it will be upscaled');
  el.iconStatus.textContent = file.name || 'Custom icon';
  el.iconStatus.classList.toggle('is-warn', warnings.length > 0);
  const kind = convertedFrom ? `PNG (converted from ${convertedFrom})` : imageKind(iconFile);
  const info = `${dims.w}×${dims.h} · ${kind} · ${formatBytes(iconFile.size)}`;
  el.iconInfo.textContent = warnings.length
    ? `${info}. Heads-up: ${warnings.join('; ')}.`
    : `${info}. Transparent areas become white; all iPhone & iPad sizes are generated.`;
  if (nativeIcon) showNativeIcon(nativeIcon);

  bumpNewTile();
  onFormChange();
  return true;
}

function clearIcon({ silent = false } = {}) {
  state.iconReqId++; // cancel any in-flight decode
  state.iconStatusBackup = null;
  if (state.decodingIcon) {
    state.decodingIcon = false;
    el.iconPicker.setAttribute('aria-busy', 'false');
  }
  if (state.iconUrl) URL.revokeObjectURL(state.iconUrl);
  state.iconFile = null;
  state.nativeIcon = null;
  state.portableIcon = null;
  state.iconUrl = null;
  state.iconDims = null;
  el.iconPreviewImg.hidden = true;
  el.iconPreviewImg.removeAttribute('src');
  el.iconPreviewEmpty.hidden = false;
  el.iconPicker.classList.remove('has-icon');
  el.iconRemove.hidden = true;
  el.iconChooseLabel.textContent = 'Choose image';
  el.iconStatus.textContent = 'No custom icon — the current icon is kept.';
  el.iconStatus.classList.remove('is-warn');
  el.iconInfo.innerHTML = DEFAULT_ICON_INFO;
  el.iconInput.value = '';
  if (!silent) onFormChange();
}

const DEFAULT_ICON_INFO = el.iconInfo.innerHTML;

/* -------------------------------------------------------------------------- */
/* Icon photo editor (./icon-editor.js)                                       */
/* -------------------------------------------------------------------------- */

/** The image the editor would start from: the custom icon, else the IPA's own icon. */
function editableIconSource() {
  if (state.iconFile) return state.iconFile;
  const m = state.meta;
  if (m && m.iconDataUrl && state.metaIconOk) {
    return dataUrlToFile(m.iconDataUrl, iconFilenameFor(m.appName || m.executableName));
  }
  return null;
}

function updateIconActions() {
  const canEdit = Boolean(state.meta) &&
    (Boolean(state.iconFile) || (!state.nativeIcon && Boolean(state.meta.iconDataUrl) && state.metaIconOk));
  el.iconEdit.disabled = !canEdit || state.busy || state.editingIcon || state.decodingIcon;
  el.iconEdit.title = canEdit
    ? (state.nativeIcon || state.portableIcon ? 'Editing this preview creates a flat icon'
      : state.iconFile ? 'Crop, zoom or draw on your custom icon' : 'Start from the app’s current icon')
    : 'Choose an image (or load an .ipa with a readable icon) to edit it';
}

async function editIcon() {
  if (state.editingIcon || state.busy) return;
  let source;
  try {
    source = editableIconSource();
  } catch (err) {
    showError('Couldn’t open the icon', errorMessage(err));
    return;
  }
  if (!source) return;

  state.editingIcon = true;
  setButtonLoading(el.iconEdit, true);
  updateIconActions();
  try {
    const appName = valueOf('appName') || (state.meta && state.meta.appName) || '';
    const edited = await openIconEditor(source, { appName });
    if (edited instanceof Blob) {
      const file = edited instanceof File
        ? edited
        : new File([edited], iconFilenameFor(appName), { type: edited.type || 'image/png', lastModified: Date.now() });
      await setIcon(file);
      flash(el.iconPreviewImg.parentElement);
    }
  } catch (err) {
    console.error(err);
    showError('Icon editor failed', errorMessage(err));
  } finally {
    state.editingIcon = false;
    setButtonLoading(el.iconEdit, false);
    updateIconActions();
  }
}

/* -------------------------------------------------------------------------- */
/* Home screen preview                                                        */
/* -------------------------------------------------------------------------- */

function updatePreview() {
  const m = state.meta;
  if (!m) return;
  const origName = m.appName || m.executableName || 'App';
  const newName = valueOf('appName') || origName;
  const origIcon = state.metaIconOk ? m.iconDataUrl : null;
  const sideBySide = isChanged('bundleId') && validateField('bundleId').level !== 'invalid';

  paintIcon($('.app-icon', el.hsOriginal), origIcon, origName);
  $('.hs-app__label', el.hsOriginal).textContent = origName;

  paintIcon($('.app-icon', el.hsNew), state.iconUrl || (state.nativeIcon ? null : origIcon), newName);
  $('.hs-app__label', el.hsNew).textContent = newName;

  el.hsOriginal.hidden = !sideBySide;
  el.installMode.textContent = sideBySide ? 'Side-by-side' : 'Replaces original';
  el.installMode.className = sideBySide ? 'tag tag--ok' : 'tag tag--warn';
  el.previewCaption.textContent = sideBySide
    ? 'New bundle ID — the patched copy sits next to the original.'
    : 'Same bundle ID — installing will update/replace the original app. Change the bundle ID to keep both.';
}

function bumpNewTile() {
  // Restart the little "pop" animation when the icon changes.
  el.hsNew.classList.add('is-bump');
  void el.hsNew.offsetWidth;
  el.hsNew.classList.remove('is-bump');
}

/* -------------------------------------------------------------------------- */
/* Patching                                                                   */
/* -------------------------------------------------------------------------- */

let logStart = 0;

function log(message, tone = '') {
  const last = el.log.lastElementChild;
  // Collapse repeated progress messages into a single line.
  if (last && !tone && last.dataset.msg === message && !last.className) return;
  const li = document.createElement('li');
  if (tone) li.className = `is-${tone}`;
  li.dataset.msg = message;
  const t = document.createElement('time');
  t.textContent = `+${((performance.now() - logStart) / 1000).toFixed(1)}s`;
  const s = document.createElement('span');
  s.textContent = message;
  li.append(t, s);
  el.log.appendChild(li);
  el.log.scrollTop = el.log.scrollHeight;
}

function setProgress(percent, message) {
  const p = Math.max(0, Math.min(100, Number.isFinite(percent) ? percent : 0));
  el.progressBar.style.width = `${p}%`;
  el.progressPct.textContent = `${Math.round(p)}%`;
  el.progress.setAttribute('aria-valuenow', String(Math.round(p)));
  if (message) el.progressStatus.textContent = message;
}

function setBusy(on) {
  state.busy = on;
  el.form.classList.toggle('is-busy', on);
  el.form.setAttribute('aria-busy', String(on));
  el.changeIpa.classList.toggle('is-disabled', on);
  el.ipaInput2.disabled = on;
  el.templateBtn.classList.toggle('is-disabled', on);
  el.templateInput.disabled = on;
  el.appstoreBtn.disabled = on;
  updatePresetControls();
  el.patchBtn.disabled = on;
  updateIconActions();
  el.patchBtnLabel.textContent = on ? 'Building…' : 'Build patched .ipa';
  const icon = $('.icon', el.patchBtn);
  let spinner = $('.spinner', el.patchBtn);
  if (on && !spinner) {
    spinner = document.createElement('span');
    spinner.className = 'spinner';
    el.patchBtn.insertBefore(spinner, el.patchBtnLabel);
  } else if (!on && spinner) {
    spinner.remove();
  }
  icon.style.display = on ? 'none' : '';
}

function resetResult() {
  if (state.resultUrl) URL.revokeObjectURL(state.resultUrl);
  state.resultUrl = null;
  state.resultShareFile = null;
  state.builtSignature = null;
  el.resultCard.hidden = true;
  el.progressCard.hidden = true;
  el.downloadBtn.setAttribute('href', '#');
  el.summary.replaceChildren();
}

async function runPatch() {
  if (!state.meta || !state.file || state.busy || state.decodingIcon || state.presets.pendingIcon) return;
  hideError();
  const invalid = renderValidation();
  if (invalid) {
    el[invalid].focus();
    showError('Please fix the highlighted field', hintFor(invalid).textContent);
    return;
  }

  const options = collectOptions();
  const signature = signatureOf(options);

  resetResult();
  setBusy(true);
  el.progressCard.hidden = false;
  el.progress.classList.remove('is-done', 'is-error');
  el.progressTitle.textContent = 'Patching';
  el.log.replaceChildren();
  logStart = performance.now();
  setProgress(0, 'Reading .ipa…');
  log(`Reading ${state.file.name} (${formatBytes(state.file.size)})`);
  el.progressCard.scrollIntoView({ behavior: 'smooth', block: 'nearest' });

  try {
    // Re-read from the File so every build starts from pristine bytes.
    const data = await state.file.arrayBuffer();
    const result = await patchIpa(data, options, (percent, message) => {
      setProgress(percent, message);
      if (message) log(message);
    });

    let blob = result && result.blob;
    if (!(blob instanceof Blob) && result && result.bytes) {
      blob = new Blob([result.bytes], { type: 'application/octet-stream' });
    }
    if (!(blob instanceof Blob)) throw new Error('The engine did not return a patched file.');

    const seconds = ((performance.now() - logStart) / 1000).toFixed(1);
    setProgress(100, `Done in ${seconds}s`);
    el.progress.classList.add('is-done');
    el.progressTitle.textContent = 'Patched';
    log(`Built ${formatBytes(blob.size)} .ipa`, 'ok');

    state.builtSignature = signature;
    showResult(blob, result);
  } catch (err) {
    console.error(err);
    const msg = errorMessage(err);
    el.progress.classList.add('is-error');
    el.progressTitle.textContent = 'Failed';
    el.progressStatus.textContent = 'Patching failed — nothing was saved.';
    log(msg, 'error');
    showError('Patching failed', msg);
  } finally {
    setBusy(false);
    onFormChange();
  }
}

function suggestedName(result) {
  let name = (result && result.suggestedFilename) || '';
  if (!name) {
    const base = (valueOf('appName') || state.meta.appName || 'app').replace(/[^\w.-]+/g, '_');
    name = `${base}-patched.ipa`;
  }
  return /\.ipa$/i.test(name) ? name : `${name}.ipa`;
}

function showResult(blob, result) {
  const filename = suggestedName(result);
  state.resultUrl = URL.createObjectURL(blob);
  el.downloadBtn.href = state.resultUrl;
  el.downloadBtn.setAttribute('download', filename);
  el.resultFile.textContent = `${filename} · ${formatBytes(blob.size)}`;
  el.resultStale.hidden = true;

  const items = Array.isArray(result && result.summary) && result.summary.length
    ? result.summary
    : ['Repackaged without content changes.'];
  el.summary.replaceChildren(...items.map((line) => {
    const li = document.createElement('li');
    li.textContent = String(line);
    return li;
  }));

  // Native share sheet (great on iPhone: send straight to Feather/SideStore/etc).
  state.resultShareFile = null;
  el.shareBtn.hidden = true;
  try {
    if (typeof File === 'function' && navigator.canShare) {
      const shareFile = new File([blob], filename, { type: 'application/octet-stream' });
      if (navigator.canShare({ files: [shareFile] })) {
        state.resultShareFile = shareFile;
        el.shareBtn.hidden = false;
      }
    }
  } catch { /* sharing unsupported */ }

  el.resultCard.hidden = false;
  requestAnimationFrame(() => {
    el.resultCard.scrollIntoView({ behavior: 'smooth', block: 'start' });
    el.resultCard.focus({ preventScroll: true });
  });
}

async function shareResult() {
  if (!state.resultShareFile) return;
  try {
    await navigator.share({ files: [state.resultShareFile], title: state.resultShareFile.name });
  } catch (err) {
    if (err && err.name === 'AbortError') return;
    showError('Sharing failed', `${errorMessage(err)} Use “Download patched .ipa” instead.`);
  }
}

/* -------------------------------------------------------------------------- */
/* Template copier ("Copy from another .ipa…" / "Search App Store…")          */
/* -------------------------------------------------------------------------- */

/** Rows in the template dialog. `key` matches the tpl-c-* / tpl-v-* element ids. */
const TPL_TEXT_KEYS = ['appName', 'bundleId', 'version', 'buildNumber', 'minimumOsVersion'];
const TPL_KEYS = [...TPL_TEXT_KEYS, 'icon', 'fileSharing'];

/** Which rows each template source can offer, and which are ticked by default. */
const TPL_SOURCES = {
  ipa: {
    keys: TPL_KEYS,
    // Keep the existing ID unless the user selects Bundle ID from the other IPA.
    defaults: new Set(['appName', 'icon', 'version', 'buildNumber', 'minimumOsVersion', 'fileSharing']),
    noun: 'this .ipa',
    title: 'Copy from another .ipa',
  },
  appstore: {
    keys: ['appName', 'bundleId', 'icon', 'version', 'minimumOsVersion'],
    defaults: new Set(['appName', 'bundleId', 'icon', 'version']),
    noun: 'this App Store listing',
    title: 'Copy from the App Store',
  },
};

const tplCheck = (key) => $(`#tpl-c-${key}`);
const tplValue = (key) => $(`#tpl-v-${key}`);
const tplRow = (key) => $(`.tpl-row[data-copy="${key}"]`);
const tplSource = () => TPL_SOURCES[(state.template && state.template.source) || 'ipa'];
const tplKeys = () => tplSource().keys;

function openDialog(d) {
  if (typeof d.showModal === 'function') {
    if (!d.open) d.showModal();
  } else {
    d.setAttribute('open', '');
  }
}

function closeDialog(d) {
  if (typeof d.close === 'function' && d.open) d.close();
  else d.removeAttribute('open');
}

async function loadTemplate(file) {
  if (!file || !state.meta || state.busy || state.loading) return;
  hideError();
  if (isProbablyImage(file)) {
    showError('That’s an image, not an .ipa',
      'Pick another .ipa to copy settings from. To use an image as the icon, choose it in the App icon section.');
    return;
  }
  state.loading = true;
  el.templateBtn.classList.add('is-disabled');
  setButtonLoading(el.templateBtn, true);
  try {
    const buffer = await file.arrayBuffer();
    const head = new Uint8Array(buffer, 0, Math.min(4, buffer.byteLength));
    if (head.length < 4 || head[0] !== 0x50 || head[1] !== 0x4b) {
      throw new UserError('Not a valid .ipa', `“${file.name}” isn’t a ZIP archive, so it can’t be used as a template.`);
    }
    const meta = await inspectIpa(buffer);
    if (!meta || typeof meta !== 'object') throw new Error('The engine returned no metadata.');

    let iconOk = false;
    if (meta.iconDataUrl) {
      try { await loadImage(meta.iconDataUrl); iconOk = true; } catch { iconOk = false; }
    }
    let nativeIcon = null;
    let nativeUnavailable = false;
    if (meta.hasAssetsCar) {
      try {
        nativeIcon = await prepareTemplateIcon(buffer, state.file);
      } catch {
        nativeUnavailable = true;
      }
    }
    state.template = { source: 'ipa', meta, fileName: file.name, fileSize: file.size,
      iconOk, nativeIcon, nativeUnavailable };
    renderTemplateDialog();
    openTemplateDialog();
  } catch (err) {
    if (!(err instanceof UserError)) console.error(err);
    showError(err.title || 'Couldn’t read the template .ipa', errorMessage(err));
  } finally {
    state.loading = false;
    el.templateBtn.classList.remove('is-disabled');
    setButtonLoading(el.templateBtn, false);
    el.templateInput.value = '';
  }
}

/** What the form would hold after copying `key` (text keys only). */
function templateTargetValue(key) {
  const t = state.template.meta;
  const v = String(t[key] || '').trim();
  if (key === 'bundleId' && v && el.tplClone.checked) return `${v}.clone`;
  return v;
}

/** @returns {{ available: boolean, text: string }} */
function describeTemplateRow(key) {
  const tpl = state.template;
  const t = tpl.meta;
  const noun = tplSource().noun;

  if (TPL_TEXT_KEYS.includes(key)) {
    const target = templateTargetValue(key);
    if (!target) return { available: false, text: `Not set in ${noun}` };
    const current = el[key].value.trim();
    if (target === current) return { available: false, text: `Already “${current}”` };
    if (key === 'bundleId' && !BUNDLE_CHARS_RE.test(target)) {
      return { available: false, text: `“${target}” isn’t a valid bundle ID` };
    }
    return { available: true, text: current ? `${current} → ${target}` : target };
  }

  if (key === 'icon') {
    if (tpl.source === 'appstore') {
      return tpl.store.artworkUrl || tpl.store.artworkThumbUrl
        ? { available: true, text: 'Download this app’s App Store artwork as the custom icon' }
        : { available: false, text: 'This listing has no artwork' };
    }
    if (tpl.nativeIcon) return { available: true, text: tpl.nativeIcon.layered
      ? 'Copy the layered icon with its iOS appearances' : 'Copy the default, dark and tinted icon artwork when available' };
    if (!t.iconDataUrl) return { available: false, text: 'No compatible icon or preview image in this .ipa' };
    if (!tpl.iconOk) return { available: false, text: 'This .ipa’s icon is in a format browsers can’t decode' };
    return { available: true, text: tpl.nativeUnavailable
      ? 'Copy the flat image. This catalog could not be merged.' : 'Copy the default icon image' };
  }

  if (key === 'fileSharing') {
    const want = Boolean(t.fileSharingEnabled);
    if (want === el.optFiles.checked) {
      return { available: false, text: want ? 'Already enabled' : 'Off in this .ipa — same as current' };
    }
    return { available: true, text: want ? 'Turn on (enabled in this .ipa)' : 'Turn off (disabled in this .ipa)' };
  }
  return { available: false, text: '' };
}

function renderTemplateDialog() {
  const tpl = state.template;
  const t = tpl.meta;
  const src = tplSource();
  const name = t.appName || t.executableName || 'Untitled app';
  el.tplTitle.textContent = src.title;

  if (tpl.source === 'appstore') {
    paintIcon(el.tplIcon, tpl.store.artworkThumbUrl || tpl.store.artworkUrl || null, name);
    el.tplFile.textContent = [
      tpl.store.sellerName,
      t.version && `v${t.version}`,
      t.minimumOsVersion && `iOS ${t.minimumOsVersion}+`,
      `${tpl.country} store`,
    ].filter(Boolean).join(' · ');
  } else {
    paintIcon(el.tplIcon, tpl.iconOk ? t.iconDataUrl : null, name);
    el.tplFile.textContent = [
      tpl.fileName,
      formatBytes(tpl.fileSize),
      t.version && `v${t.version}${t.buildNumber ? ` (${t.buildNumber})` : ''}`,
      t.minimumOsVersion && `iOS ${t.minimumOsVersion}+`,
    ].filter(Boolean).join(' · ');
  }
  el.tplName.textContent = name;
  el.tplBundle.textContent = t.bundleId || 'No bundle identifier';

  // Source tag: reassure that encrypted IPAs are fine as templates.
  let tag = null;
  if (tpl.source === 'ipa' && t.isEncrypted === true) {
    tag = ['ok', 'Encrypted — template OK',
      'This .ipa is FairPlay-encrypted. That only affects the executable — its name, bundle ID, versions and icon can still be copied.'];
  } else if (tpl.source === 'appstore') {
    tag = ['', 'App Store', 'Public metadata from Apple’s iTunes Search API'];
  }
  el.tplTag.hidden = !tag;
  if (tag) {
    el.tplTag.className = tag[0] ? `tag tag--${tag[0]}` : 'tag';
    el.tplTag.textContent = tag[1];
    el.tplTag.title = tag[2];
  }
  const link = tpl.source === 'appstore' && /^https:\/\//i.test(tpl.store.trackViewUrl || '')
    ? tpl.store.trackViewUrl : '';
  el.tplLink.hidden = !link;
  if (link) el.tplLink.href = link;
  else el.tplLink.setAttribute('href', '#');
  el.tplTags.hidden = !tag && !link;

  el.tplBack.hidden = tpl.source !== 'appstore' || !state.search.results.length;

  el.tplClone.checked = false;
  const keys = src.keys;
  for (const key of TPL_KEYS) {
    const row = tplRow(key);
    const offered = keys.includes(key);
    row.hidden = !offered;
    const box = tplCheck(key);
    box.checked = offered && describeTemplateRow(key).available && src.defaults.has(key);
  }
  refreshTemplateRows();
}

function refreshTemplateRows() {
  if (!state.template) return;
  let selected = 0;
  let available = 0;
  for (const key of tplKeys()) {
    const res = describeTemplateRow(key);
    const box = tplCheck(key);
    box.disabled = !res.available;
    if (!res.available) box.checked = false;
    tplRow(key).classList.toggle('is-disabled', !res.available);
    tplValue(key).textContent = res.text;
    if (res.available) available++;
    if (box.checked) selected++;
  }
  // The ".clone" sub-option only matters when Bundle ID is being copied.
  const bundleOn = tplCheck('bundleId').checked;
  const hasBundle = Boolean(String(state.template.meta.bundleId || '').trim());
  el.tplClone.disabled = !hasBundle;
  el.tplSubClone.classList.toggle('is-disabled', !hasBundle);
  el.tplSubClone.hidden = !hasBundle;
  el.tplSubClone.style.opacity = bundleOn ? '' : '0.6';

  if (!state.applyingTemplate) {
    el.tplApply.disabled = selected === 0;
    el.tplApply.textContent = selected ? `Apply selected (${selected})` : 'Apply selected';
  }
  el.tplToggleAll.disabled = available === 0;
  el.tplToggleAll.textContent = selected === available && available > 0 ? 'Select none' : 'Select all';
}

function openTemplateDialog() {
  openDialog(el.tplDialog);
  // Focus the first actionable checkbox rather than the close button.
  const first = tplKeys().map(tplCheck).find((c) => !c.disabled) || el.tplCancel;
  first.focus({ preventScroll: true });
}

function closeTemplateDialog() {
  closeDialog(el.tplDialog);
}

/** Download the App Store artwork as a File that setIcon() accepts. */
async function fetchTemplateStoreIcon(tpl) {
  const { artworkUrl, artworkThumbUrl } = tpl.store;
  let file = await fetchAppStoreIcon(artworkUrl || artworkThumbUrl, artworkThumbUrl);
  if (!(file instanceof Blob)) throw new Error('The App Store returned no image.');
  if (!(file instanceof File) || !isProbablyImage(file)) {
    file = new File([file], iconFilenameFor(tpl.meta.appName), {
      type: file.type && file.type.startsWith('image/') ? file.type : 'image/png',
      lastModified: Date.now(),
    });
  }
  return file;
}

async function applyTemplate() {
  const tpl = state.template;
  if (!tpl || state.applyingTemplate) return;
  const picked = tplKeys().filter((key) => {
    const box = tplCheck(key);
    return box.checked && !box.disabled;
  });
  if (!picked.length) return;

  // Resolve the icon first so a slow network fetch keeps the dialog open with feedback.
  let iconFile = null;
  let iconError = null;
  if (picked.includes('icon')) {
    if (tpl.source === 'appstore') {
      state.applyingTemplate = true;
      el.tplApply.disabled = true;
      el.tplApply.textContent = 'Downloading icon…';
      el.tplDialog.setAttribute('aria-busy', 'true');
      try {
        iconFile = await fetchTemplateStoreIcon(tpl);
      } catch (err) {
        iconError = err;
      } finally {
        state.applyingTemplate = false;
        el.tplDialog.removeAttribute('aria-busy');
      }
      // The user closed the dialog (= cancel) or switched templates meanwhile.
      if (state.template !== tpl || !el.tplDialog.open) {
        refreshTemplateRows();
        return;
      }
    } else if (tpl.iconOk) {
      try {
        const t = tpl.meta;
        iconFile = dataUrlToFile(t.iconDataUrl, iconFilenameFor(t.appName || t.executableName));
      } catch (err) {
        iconError = err;
      }
    }
  }

  const flashed = [];
  for (const key of picked) {
    if (TPL_TEXT_KEYS.includes(key)) {
      el[key].value = templateTargetValue(key);
      flashed.push(el[key]);
    } else if (key === 'fileSharing') {
      el.optFiles.checked = Boolean(tpl.meta.fileSharingEnabled);
      flashed.push(el.optFiles);
    }
  }

  closeTemplateDialog();

  const nativeIcon = picked.includes('icon') ? tpl.nativeIcon : null;
  if (iconFile || nativeIcon) {
    await setIcon(iconFile, nativeIcon);
    flashed.push(el.iconPreviewImg.parentElement);
  }

  onFormChange();
  bumpNewTile();
  flash(...flashed);

  if (iconError) {
    console.error(iconError);
    showError('Couldn’t copy the icon',
      `${errorMessage(iconError)} The other selected fields were copied.`);
  }
}

/* -------------------------------------------------------------------------- */
/* App Store search (./appstore.js)                                           */
/* -------------------------------------------------------------------------- */

const STORE_COUNTRIES = ['US', 'DE', 'GB', 'FR', 'JP', 'CA', 'AU'];
const SEARCH_HINT = 'Search by app name, then pick a result to choose what to copy.';

function guessCountry() {
  const langToCountry = { de: 'DE', fr: 'FR', ja: 'JP' };
  for (const tag of navigator.languages || [navigator.language || '']) {
    const [lang, region] = String(tag).split('-');
    if (region && STORE_COUNTRIES.includes(region.toUpperCase())) return region.toUpperCase();
    if (langToCountry[lang]) return langToCountry[lang];
  }
  return 'US';
}

function setSearchStatus(text, { loading = false, error = false, compact = false } = {}) {
  el.searchStatusText.textContent = text;
  el.searchSpinner.hidden = !loading;
  el.searchStatus.classList.toggle('is-error', error);
  el.searchStatus.classList.toggle('is-compact', compact);
  el.searchStatus.hidden = !text && !loading;
}

function setSearchLoading(on) {
  state.search.loading = on;
  setButtonLoading(el.searchSubmit, on);
  el.searchSubmit.disabled = on;
  el.searchResults.setAttribute('aria-busy', String(on));
}

function openSearchDialog() {
  if (!state.meta || state.busy) return;
  if (!state.search.query && !el.searchQuery.value) {
    // Handy default: look up the app being patched (e.g. to grab its hi-res icon).
    el.searchQuery.value = state.meta.appName || '';
  }
  openDialog(el.searchDialog);
  el.searchQuery.focus({ preventScroll: true });
  el.searchQuery.select();
}

function closeSearchDialog() {
  closeDialog(el.searchDialog);
}

async function runSearch() {
  const query = el.searchQuery.value.trim();
  const country = el.searchCountry.value;
  if (!query) {
    setSearchStatus('Type an app name to search.', { error: true });
    el.searchQuery.focus();
    return;
  }
  const reqId = ++state.search.reqId;
  setSearchLoading(true);
  setSearchStatus(`Searching the ${country} App Store…`, { loading: true });
  try {
    const results = await searchAppStore(query, { country, limit: 25 });
    if (reqId !== state.search.reqId) return; // a newer search superseded this one
    state.search.query = query;
    state.search.country = country;
    state.search.results = Array.isArray(results) ? results.filter((r) => r && typeof r === 'object') : [];
    renderSearchResults();
  } catch (err) {
    if (reqId !== state.search.reqId) return;
    console.error(err);
    state.search.results = [];
    el.searchResults.replaceChildren();
    setSearchStatus(`Couldn’t reach the App Store: ${errorMessage(err)} Check your connection or content blocker and try again.`, { error: true });
  } finally {
    if (reqId === state.search.reqId) setSearchLoading(false);
  }
}

function renderSearchResults() {
  const { results, query, country } = state.search;
  if (!results.length) {
    el.searchResults.replaceChildren();
    setSearchStatus(`No apps found for “${query}” in the ${country} store. Try another spelling or country.`);
    return;
  }
  setSearchStatus(`${plural(results.length, 'result')} in the ${country} store — pick one to choose what to copy.`, { compact: true });
  el.searchResults.replaceChildren(...results.map((r, i) => {
    const li = document.createElement('li');
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'sr-item';
    btn.dataset.index = String(i);

    const name = r.appName || 'Untitled app';
    const icon = document.createElement('span');
    icon.className = 'app-icon';
    icon.setAttribute('aria-hidden', 'true');
    const img = document.createElement('img');
    img.alt = '';
    img.loading = 'lazy';
    img.decoding = 'async';
    img.referrerPolicy = 'no-referrer';
    img.hidden = true;
    const ph = document.createElement('span');
    ph.className = 'app-icon__placeholder';
    icon.append(img, ph);
    paintIcon(icon, r.artworkThumbUrl || r.artworkUrl || null, name);

    const text = document.createElement('span');
    text.className = 'sr-item__text';
    const n = document.createElement('span');
    n.className = 'sr-item__name';
    n.textContent = name;
    const id = document.createElement('span');
    id.className = 'sr-item__id';
    id.textContent = r.bundleId || '—';
    const meta = document.createElement('span');
    meta.className = 'sr-item__meta';
    meta.textContent = [r.sellerName, r.version && `v${r.version}`, r.minimumOsVersion && `iOS ${r.minimumOsVersion}+`]
      .filter(Boolean).join(' · ');
    text.append(n, id, meta);

    const chev = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    chev.setAttribute('viewBox', '0 0 24 24');
    chev.setAttribute('class', 'icon sr-item__chev');
    chev.setAttribute('aria-hidden', 'true');
    const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    path.setAttribute('d', 'M9 5l7 7-7 7');
    chev.appendChild(path);

    btn.setAttribute('aria-label', `${name}${r.sellerName ? ` by ${r.sellerName}` : ''}${r.bundleId ? `, ${r.bundleId}` : ''}`);
    btn.append(icon, text, chev);
    li.appendChild(btn);
    return li;
  }));
}

function pickSearchResult(index) {
  const r = state.search.results[index];
  if (!r) return;
  state.template = {
    source: 'appstore',
    store: r,
    country: state.search.country,
    meta: {
      appName: r.appName || '',
      bundleId: r.bundleId || '',
      version: r.version || '',
      minimumOsVersion: r.minimumOsVersion || '',
      buildNumber: '',
      executableName: '',
    },
  };
  closeSearchDialog();
  renderTemplateDialog();
  openTemplateDialog();
}

/* -------------------------------------------------------------------------- */
/* Presets (./preset.js)                                                      */
/* -------------------------------------------------------------------------- */

/** UI-only settings (which preset is active, auto-apply) — the presets themselves live in preset.js storage. */
const PRESET_UI_KEY = 'ios-cloak.ui.presets.v1';
const PRESET_SUFFIX_RE = /^\.?[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)*$/;
const DEFAULT_PRESET_STATUS = el.presetStatus.innerHTML;

/** Preset option key → toggle element. */
const PRESET_OPTION_INPUTS = {
  stripExtensions: el.optStripExt,
  enableFileSharing: el.optFiles,
  removeSupportedDevices: el.optDevices,
  stripCodeSignature: el.optCodesig,
};

function loadPresetUiPrefs() {
  try {
    const raw = localStorage.getItem(PRESET_UI_KEY);
    const prefs = raw ? JSON.parse(raw) : null;
    if (prefs && typeof prefs === 'object') {
      state.presets.activeId = typeof prefs.activeId === 'string' ? prefs.activeId : null;
      state.presets.autoApply = prefs.autoApply === true;
    }
  } catch { /* storage unavailable or corrupted: use defaults */ }
}

function savePresetUiPrefs() {
  try {
    localStorage.setItem(PRESET_UI_KEY, JSON.stringify({
      activeId: state.presets.autoApply ? state.presets.activeId : null,
      autoApply: state.presets.autoApply,
    }));
  } catch { /* ignore: prefs are a convenience */ }
}

function setPresetStatus(text, tone = '') {
  if (text) el.presetStatus.textContent = text;
  else el.presetStatus.innerHTML = DEFAULT_PRESET_STATUS;
  el.presetStatus.className = tone ? `presets-status is-${tone}` : 'presets-status';
}

/** Saved presets plus any imported ones that couldn't be stored (kept for this session). */
function allPresets() {
  const unsaved = state.presets.unsaved;
  const unsavedIds = new Set(unsaved.map((p) => p.id));
  return [...state.presets.saved.filter((p) => !unsavedIds.has(p.id)), ...unsaved];
}

function findPreset(id) {
  return id ? allPresets().find((p) => p.id === id) || null : null;
}

function isStoredPreset(id) {
  return state.presets.saved.some((p) => p.id === id);
}

async function refreshPresetList() {
  const request = ++state.presets.listRequest;
  const saved = await listBrowserPresets();
  if (request !== state.presets.listRequest) return;
  state.presets.saved = saved;
  const presets = allPresets();
  if (state.presets.activeId && !findPreset(state.presets.activeId)) state.presets.activeId = null;

  const makeOption = (label, value) => {
    const o = document.createElement('option');
    o.value = value;
    o.textContent = label;
    return o;
  };
  const seen = new Map();
  const options = [makeOption(presets.length ? 'No preset' : 'No saved presets yet', '')];
  for (const p of presets) {
    const n = (seen.get(p.presetName) || 0) + 1;
    seen.set(p.presetName, n);
    let label = n > 1 ? `${p.presetName} (${n})` : p.presetName;
    if (state.presets.unsaved.some((preset) => preset.id === p.id)) label += ' — not saved';
    options.push(makeOption(label, p.id));
  }
  el.presetSelect.replaceChildren(...options);
  el.presetSelect.value = state.presets.activeId || '';
  updatePresetControls();
}

function updatePresetControls() {
  const id = el.presetSelect.value;
  const busy = state.busy;
  el.presetSelect.disabled = busy || el.presetSelect.options.length <= 1;
  el.presetExport.disabled = busy || !id;
  el.presetDelete.disabled = busy || !id;
  el.presetSave.disabled = busy || !state.meta || Boolean(state.presets.pendingIcon);
  el.presetImportBtn.classList.toggle('is-disabled', busy);
  el.presetImport.disabled = busy;
  el.presetAuto.checked = state.presets.autoApply;
}

/** Human-readable list of what a resolved preset changes. */
function describeResolvedPreset(resolved, preset) {
  const { fields, options } = resolved;
  const parts = [];
  if (fields.appName !== null) parts.push(`Name → ${fields.appName}`);
  if (fields.bundleId !== null) parts.push(`ID → ${fields.bundleId}`);
  if (fields.version !== null) parts.push(`Version ${fields.version}`);
  if (fields.buildNumber !== null) parts.push(`Build ${fields.buildNumber}`);
  if (fields.minimumOsVersion !== null) parts.push(`iOS ${fields.minimumOsVersion}+`);
  if (preset?.iconCatalog || preset?.iconPngBase64) parts.push('Icon');
  const opt = (v, on, off) => { if (v !== null) parts.push(v ? on : off); };
  opt(options.stripExtensions, 'Strip extensions', 'Keep extensions');
  opt(options.enableFileSharing, 'Files sharing on', 'Files sharing off');
  opt(options.removeSupportedDevices, 'Any device', 'Keep device list');
  opt(options.stripCodeSignature, 'Strip signatures', 'Keep signatures');
  return parts;
}

/**
 * Apply a preset to the loaded app: non-null fields, option toggles and the
 * embedded icon. Returns true on success.
 */
async function applyPreset(preset, { auto = false } = {}) {
  if (!preset || !state.meta) return false;
  const target = state.file;
  let resolved;
  try {
    resolved = resolvePresetForMeta(preset, state.meta);
  } catch (err) {
    showError(`Couldn’t apply “${preset.presetName}”`, errorMessage(err));
    setPresetStatus(`“${preset.presetName}” doesn’t fit this app — see the error above.`, 'warn');
    return false;
  }

  const flashed = [];
  for (const key of TEXT_FIELDS) {
    const v = resolved.fields[key];
    if (v !== null && v !== undefined) {
      el[key].value = v;
      flashed.push(el[key]);
    }
  }
  for (const [key, input] of Object.entries(PRESET_OPTION_INPUTS)) {
    const v = resolved.options[key];
    if (typeof v === 'boolean' && input.checked !== v) {
      input.checked = v;
      flashed.push(input);
    }
  }

  let iconProblem = null;
  let nativeIcon = null;
  let portableIcon = null;
  const iconRequest = state.iconReqId;
  if (preset.iconCatalog) {
    const request = {};
    state.presets.pendingIcon = request;
    onFormChange();
    updatePresetControls();
    setPresetStatus('Preparing preset icon…');
    try {
      portableIcon = presetIconCatalog(preset);
      nativeIcon = await preparePresetIcon(portableIcon, target);
      if (!nativeIcon) throw new Error('The saved catalog has no matching icon.');
    } catch (err) {
      iconProblem = err;
    } finally {
      if (state.presets.pendingIcon === request) {
        state.presets.pendingIcon = null;
        onFormChange();
        updatePresetControls();
      }
    }
  }
  if (state.file !== target || state.presets.activeId !== preset.id) return false;
  if (iconRequest === state.iconReqId && (preset.iconPngBase64 || nativeIcon)) {
    try {
      const png = presetIconToFile(preset);
      const file = png && new File([png], iconFilenameFor(preset.presetName), { type: 'image/png', lastModified: Date.now() });
      const appliedIcon = await setIcon(file, nativeIcon, portableIcon);
      if (appliedIcon) flashed.push(el.iconPreviewImg.parentElement);
      else if (iconRequest + 1 === state.iconReqId && nativeIcon && state.presets.activeId === preset.id) {
        await setIcon(null, nativeIcon, portableIcon);
      }
    } catch (err) {
      if (nativeIcon && state.presets.activeId === preset.id) await setIcon(null, nativeIcon, portableIcon);
      else iconProblem = err;
    }
  }

  if (state.file !== target || state.presets.activeId !== preset.id) return false;
  onFormChange();
  bumpNewTile();
  flash(...flashed);

  const parts = describeResolvedPreset(resolved, preset);
  const appName = state.meta.appName || state.meta.executableName || 'this app';
  if (iconProblem) {
    const fallback = portableIcon && state.portableIcon === portableIcon && state.iconFile;
    setPresetStatus(fallback
      ? `Applied “${preset.presetName}” with its PNG. The saved icon appearances could not be merged into this IPA.`
      : `Applied “${preset.presetName}”. Its saved icon could not be applied.`, 'warn');
  } else {
    setPresetStatus(
      `${auto ? 'Auto-applied' : 'Applied'} “${preset.presetName}” to ${appName}${parts.length ? `: ${parts.join(' · ')}` : ' (it doesn’t change anything)'}.`,
      'ok',
    );
  }
  return true;
}

async function onPresetSelected() {
  hideError();
  const id = el.presetSelect.value;
  state.presets.activeId = id || null;
  savePresetUiPrefs();
  updatePresetControls();
  if (!id) {
    setPresetStatus('No preset active. Your current edits are kept.');
    return;
  }
  await applyPreset(findPreset(id));
}

/** Called right after a new .ipa has been inspected and the form reset. */
async function onIpaLoadedPresets() {
  await refreshPresetList();
  const preset = findPreset(state.presets.activeId);
  if (state.presets.autoApply && preset) {
    await applyPreset(preset, { auto: true });
    return;
  }
  // Without auto-apply a fresh .ipa starts clean, so don't show a stale selection.
  state.presets.activeId = null;
  el.presetSelect.value = '';
  updatePresetControls();
  setPresetStatus('');
}

function downloadPreset(preset) {
  const text = serializePreset(preset);
  const blob = new Blob([text], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = presetFilename(preset);
  a.rel = 'noopener';
  a.style.display = 'none';
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

function exportSelectedPreset() {
  const preset = findPreset(el.presetSelect.value);
  if (!preset) return;
  try {
    downloadPreset(preset);
    setPresetStatus(`Exported “${preset.presetName}” as ${presetFilename(preset)}.`, 'ok');
  } catch (err) {
    showError('Couldn’t export the preset', errorMessage(err));
  }
}

async function deleteSelectedPreset() {
  const preset = findPreset(el.presetSelect.value);
  if (!preset) return;
  if (!window.confirm(`Delete the preset “${preset.presetName}” from this browser?\n\nYour current edits are not changed.`)) return;
  try {
    if (isStoredPreset(preset.id)) await deleteBrowserPreset(preset.id);
  } catch (err) {
    showError('Couldn’t delete the preset', errorMessage(err));
    return;
  }
  state.presets.unsaved = state.presets.unsaved.filter((p) => p.id !== preset.id);
  if (state.presets.activeId === preset.id) state.presets.activeId = null;
  savePresetUiPrefs();
  await refreshPresetList();
  setPresetStatus(`Deleted “${preset.presetName}”.`);
}

/** Store a preset locally; on failure keep it for this session and report why. */
async function storePreset(preset) {
  try {
    await saveBrowserPreset(preset);
    state.presets.unsaved = state.presets.unsaved.filter((p) => p.id !== preset.id);
    return null;
  } catch (err) {
    state.presets.unsaved = [preset, ...state.presets.unsaved.filter((p) => p.id !== preset.id)];
    return err;
  }
}

async function importPresetFile(file) {
  if (!file) return;
  hideError();
  let preset;
  try {
    preset = await readPresetFile(file);
  } catch (err) {
    showError('Couldn’t import the preset', errorMessage(err));
    return;
  } finally {
    el.presetImport.value = '';
  }
  const storeError = await storePreset(preset);
  state.presets.activeId = preset.id;
  savePresetUiPrefs();
  await refreshPresetList();
  const applied = state.meta ? await applyPreset(preset) : false;
  if (!applied && !el.errorBanner.hidden) return;
  if (storeError) {
    showError('Preset imported for this session only', `${errorMessage(storeError)}`);
  } else if (!applied) {
    setPresetStatus(`Imported “${preset.presetName}”.`, 'ok');
  }
}

/* ---- Save preset dialog ---- */

function presetBundleMode() {
  const checked = el.presetForm.querySelector('input[name="presetBundleMode"]:checked');
  return checked ? checked.value : 'none';
}

function setPresetBundleMode(mode) {
  ({ suffix: el.presetBundleSuffix, exact: el.presetBundleExact, none: el.presetBundleNone })[mode].checked = true;
}

function normalizedSuffix() {
  const raw = el.presetSuffix.value.trim();
  if (!raw) return '';
  return raw.startsWith('.') ? raw : `.${raw}`;
}

/** Build the createPreset() input from the current form + dialog choices. */
function collectPresetInput() {
  const fields = {
    appName: null, bundleId: null, bundleIdSuffix: null, version: null, buildNumber: null, minimumOsVersion: null,
  };
  for (const key of ['appName', 'version', 'buildNumber', 'minimumOsVersion']) {
    if (isChanged(key)) fields[key] = valueOf(key);
  }
  const mode = presetBundleMode();
  if (mode === 'exact' && valueOf('bundleId')) fields.bundleId = valueOf('bundleId');
  if (mode === 'suffix' && normalizedSuffix()) fields.bundleIdSuffix = normalizedSuffix();

  const options = {};
  for (const [key, input] of Object.entries(PRESET_OPTION_INPUTS)) options[key] = input.checked;

  return {
    presetName: el.presetName.value,
    fields,
    options,
    iconFile: el.presetIncludeIcon.checked && state.iconFile ? state.iconFile : null,
    iconCatalog: el.presetIncludeIcon.checked ? state.portableIcon : null,
  };
}

/** Validate the dialog; returns an error message or ''. */
function validatePresetDialog() {
  const mode = presetBundleMode();
  const suffixField = el.presetSuffix;
  let suffixError = '';
  if (mode === 'suffix') {
    const sfx = normalizedSuffix();
    if (!sfx) suffixError = 'Enter a suffix such as .clone';
    else if (!PRESET_SUFFIX_RE.test(sfx)) suffixError = 'Use letters, digits, hyphens and dots only.';
  }
  suffixField.setAttribute('aria-invalid', String(Boolean(suffixError)));
  el.presetSuffixHint.classList.toggle('is-error', Boolean(suffixError));
  if (suffixError) {
    el.presetSuffixHint.textContent = suffixError;
  } else {
    const base = originalOf('bundleId') || 'com.example.app';
    el.presetSuffixHint.textContent = `Works for any app — e.g. ${base} → ${base}${normalizedSuffix() || '.clone'}`;
  }
  return suffixError;
}

function renderPresetSummary() {
  const input = collectPresetInput();
  const chips = [];
  const { fields, options } = input;
  if (fields.appName) chips.push(`Name → ${fields.appName}`);
  if (fields.bundleId) chips.push(`ID → ${fields.bundleId}`);
  if (fields.bundleIdSuffix) chips.push(`ID + ${fields.bundleIdSuffix}`);
  if (fields.version) chips.push(`Version ${fields.version}`);
  if (fields.buildNumber) chips.push(`Build ${fields.buildNumber}`);
  if (fields.minimumOsVersion) chips.push(`iOS ${fields.minimumOsVersion}+`);
  if (input.iconCatalog) chips.push('Icon with appearances');
  else if (input.iconFile) chips.push('Icon');
  const onOff = [
    [options.stripExtensions, 'Strip extensions'],
    [options.enableFileSharing, 'Files sharing'],
    [options.removeSupportedDevices, 'Any device'],
    [options.stripCodeSignature, 'Strip signatures'],
  ];
  const nodes = chips.map((text) => Object.assign(document.createElement('span'), { className: 'chip', textContent: text, title: text }));
  for (const [on, label] of onOff) {
    const text = `${label}: ${on ? 'on' : 'off'}`;
    nodes.push(Object.assign(document.createElement('span'), { className: 'chip chip--muted', textContent: text, title: text }));
  }
  el.presetSummary.replaceChildren(...nodes);

  const err = validatePresetDialog();
  el.presetSubmit.disabled = Boolean(err) || state.presets.saving;
}

function openPresetDialog() {
  if (!state.meta || state.busy) return;
  hideError();
  state.presets.lastSaved = null;
  el.presetEdit.hidden = false;
  el.presetSaved.hidden = true;
  el.presetDownload.hidden = true;
  el.presetCancel.hidden = false;
  el.presetSubmit.textContent = 'Save preset';
  el.presetDialogTitle.textContent = 'Save preset';

  const active = findPreset(state.presets.activeId);
  el.presetName.value = active
    ? active.presetName
    : `${valueOf('appName') || state.meta.appName || 'My'} preset`.trim();

  // Save the entered ID verbatim unless the user selects a relative suffix.
  const orig = originalOf('bundleId');
  const cur = valueOf('bundleId');
  const bundleChanged = isChanged('bundleId');
  el.presetBundleExact.disabled = !cur;
  el.presetExactValue.textContent = cur || 'No bundle ID entered';
  el.presetSuffix.value = orig && cur.startsWith(`${orig}.`) ? cur.slice(orig.length) : '.clone';
  setPresetBundleMode(bundleChanged ? 'exact' : 'none');

  const icon = state.iconFile;
  const catalog = state.portableIcon;
  const canIncludeIcon = Boolean(icon || catalog);
  el.presetIncludeIcon.disabled = !canIncludeIcon;
  el.presetIncludeIcon.checked = canIncludeIcon;
  el.presetIconRow.classList.toggle('is-disabled', !canIncludeIcon);
  el.presetIconHint.textContent = catalog
    ? 'Includes the icon’s iOS appearances' + (icon ? ' and a PNG preview.' : '.')
    : icon
      ? `${icon.name || 'Custom icon'} · ${formatBytes(icon.size)} — stored as PNG inside the preset.`
      : 'Choose an icon in the App icon section to include it.';

  renderPresetSummary();
  openDialog(el.presetDialog);
  el.presetName.focus({ preventScroll: true });
  el.presetName.select();
}

function closePresetDialog() {
  closeDialog(el.presetDialog);
}

async function submitPresetDialog() {
  // After saving, the primary button becomes "Done".
  if (state.presets.lastSaved) {
    closePresetDialog();
    return;
  }
  if (state.presets.saving || validatePresetDialog()) return;

  state.presets.saving = true;
  el.presetSubmit.disabled = true;
  el.presetSubmit.textContent = 'Saving…';
  let preset;
  try {
    preset = await createPreset(collectPresetInput());
    // Saving under an existing name replaces that preset instead of duplicating it.
    const key = preset.presetName.toLocaleLowerCase();
    const existing = allPresets().find((p) => p.presetName.toLocaleLowerCase() === key);
    if (existing) preset.id = existing.id;
  } catch (err) {
    state.presets.saving = false;
    el.presetSubmit.textContent = 'Save preset';
    renderPresetSummary();
    showError('Couldn’t create the preset', errorMessage(err));
    return;
  }

  const storeError = await storePreset(preset);
  state.presets.saving = false;
  state.presets.lastSaved = preset;
  state.presets.activeId = preset.id;
  savePresetUiPrefs();
  await refreshPresetList();

  el.presetEdit.hidden = true;
  el.presetSaved.hidden = false;
  el.presetDownload.hidden = false;
  el.presetCancel.hidden = true;
  el.presetSubmit.disabled = false;
  el.presetSubmit.textContent = 'Done';
  el.presetDialogTitle.textContent = storeError ? 'Preset ready' : 'Preset saved';
  el.presetSavedTitle.textContent = storeError
    ? `“${preset.presetName}” couldn’t be stored in this browser — download it to keep it.`
    : `Saved “${preset.presetName}”`;
  setPresetStatus(storeError
    ? `“${preset.presetName}” is available until you close this tab. ${errorMessage(storeError)}`
    : `Saved “${preset.presetName}” — pick it from the list to apply it to any .ipa.`, storeError ? 'warn' : 'ok');
  el.presetDownload.focus({ preventScroll: true });
}

function initPresets() {
  loadPresetUiPrefs();
  refreshPresetList();

  el.presetSelect.addEventListener('change', onPresetSelected);
  el.presetAuto.addEventListener('change', () => {
    state.presets.autoApply = el.presetAuto.checked;
    savePresetUiPrefs();
    const preset = findPreset(state.presets.activeId);
    if (state.presets.autoApply) {
      setPresetStatus(preset
        ? `“${preset.presetName}” will be applied automatically to the next .ipa you load.`
        : 'Pick a preset — it will then be applied automatically to every .ipa you load.', preset ? 'ok' : '');
    } else {
      setPresetStatus('Auto-apply is off.');
    }
  });
  el.presetSave.addEventListener('click', openPresetDialog);
  el.presetImport.addEventListener('change', () => importPresetFile(el.presetImport.files[0]));
  el.presetExport.addEventListener('click', exportSelectedPreset);
  el.presetDelete.addEventListener('click', deleteSelectedPreset);

  el.presetForm.addEventListener('submit', (e) => {
    e.preventDefault();
    submitPresetDialog();
  });
  el.presetForm.addEventListener('input', () => { if (!state.presets.lastSaved) renderPresetSummary(); });
  el.presetForm.addEventListener('change', () => { if (!state.presets.lastSaved) renderPresetSummary(); });
  el.presetSuffix.addEventListener('focus', () => {
    setPresetBundleMode('suffix');
    renderPresetSummary();
  });
  el.presetDownload.addEventListener('click', () => {
    if (!state.presets.lastSaved) return;
    try {
      downloadPreset(state.presets.lastSaved);
    } catch (err) {
      showError('Couldn’t download the preset', errorMessage(err));
    }
  });
  el.presetCancel.addEventListener('click', closePresetDialog);
  el.presetDialogClose.addEventListener('click', closePresetDialog);
  el.presetDialog.addEventListener('click', (e) => {
    if (e.target === el.presetDialog) closePresetDialog();
  });
}

/* -------------------------------------------------------------------------- */
/* Drag & drop (whole window)                                                 */
/* -------------------------------------------------------------------------- */

let dragDepth = 0;

function hasFiles(e) {
  return Boolean(e.dataTransfer) && Array.from(e.dataTransfer.types || []).includes('Files');
}

function setDragging(on) {
  el.body.classList.toggle('is-dragging', on);
  el.dropzone.classList.toggle('is-over', on);
  if (on) {
    el.dragOverlayText.textContent = state.meta
      ? 'Drop an image to use as the icon, or another .ipa to switch apps'
      : 'Drop your .ipa to load it';
  }
}

function handleDroppedFiles(files) {
  const file = files && files[0];
  if (!file || state.busy) return;
  if (isProbablyImage(file) && state.meta) setIcon(file);
  else loadIpa(file);
}

function initDragAndDrop() {
  window.addEventListener('dragenter', (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    dragDepth++;
    setDragging(true);
  });
  window.addEventListener('dragover', (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = state.busy ? 'none' : 'copy';
  });
  window.addEventListener('dragleave', (e) => {
    if (!hasFiles(e)) return;
    dragDepth = Math.max(0, dragDepth - 1);
    if (dragDepth === 0) setDragging(false);
  });
  window.addEventListener('drop', (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    dragDepth = 0;
    setDragging(false);
    handleDroppedFiles(e.dataTransfer.files);
  });
}

/* -------------------------------------------------------------------------- */
/* Wiring                                                                     */
/* -------------------------------------------------------------------------- */

function initSiteInfo() {
  const details = $('.site-info details');
  const panel = $('p', details);
  const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
  let closing = false;

  $('summary', details).addEventListener('click', (event) => {
    if (closing) {
      event.preventDefault();
      return;
    }
    if (!details.open || reducedMotion.matches) return;

    const opening = panel.getAnimations?.().find((animation) => animation.animationName === 'rise');
    if (!opening) return;

    // Keep the disclosure open until its panel has finished animating out.
    event.preventDefault();
    closing = true;
    opening.reverse();
    const finish = () => {
      details.open = false;
      opening.playbackRate = 1;
      closing = false;
    };
    opening.finished.then(finish, finish);
  });
}

function init() {
  // iOS Safari greys out .ipa files when `accept` lists extensions without a
  // registered UTI, so let the user pick anything and validate ourselves.
  if (isIOS()) {
    el.ipaInput.removeAttribute('accept');
    el.ipaInput2.removeAttribute('accept');
    el.templateInput.removeAttribute('accept');
  }

  el.ipaInput.addEventListener('change', () => loadIpa(el.ipaInput.files[0]));
  el.ipaInput2.addEventListener('change', () => loadIpa(el.ipaInput2.files[0]));
  el.errorClose.addEventListener('click', hideError);

  for (const key of TEXT_FIELDS) {
    el[key].addEventListener('input', onFormChange);
    el[key].addEventListener('blur', () => {
      // Normalise whitespace on blur; keep typing smooth while focused.
      const trimmed = el[key].value.trim();
      if (trimmed !== el[key].value) {
        el[key].value = trimmed;
        onFormChange();
      }
    });
  }

  el.form.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-reset]');
    if (!btn) return;
    const key = btn.dataset.reset;
    el[key].value = originalOf(key);
    onFormChange();
    el[key].focus();
  });

  // Enter moves to the next text field instead of kicking off a build.
  el.form.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' || e.isComposing || !(e.target instanceof HTMLInputElement)) return;
    if (e.target.type !== 'text') return;
    e.preventDefault();
    const idx = TEXT_FIELDS.findIndex((k) => el[k] === e.target);
    const nextKey = TEXT_FIELDS[idx + 1];
    if (nextKey) el[nextKey].focus();
    else e.target.blur();
  });

  el.form.addEventListener('submit', (e) => {
    e.preventDefault();
    runPatch();
  });

  for (const opt of [el.optStripExt, el.optFiles, el.optDevices, el.optCodesig]) {
    opt.addEventListener('change', onFormChange);
  }

  el.bundleSuffix.addEventListener('click', applySuffix);
  el.bundleRandom.addEventListener('click', applyRandom);

  el.iconInput.addEventListener('change', () => setIcon(el.iconInput.files[0]));
  el.iconRemove.addEventListener('click', () => clearIcon());
  el.iconEdit.addEventListener('click', editIcon);

  // Template copier
  el.templateInput.addEventListener('change', () => loadTemplate(el.templateInput.files[0]));
  el.tplForm.addEventListener('change', refreshTemplateRows);
  el.tplForm.addEventListener('submit', (e) => {
    e.preventDefault();
    applyTemplate();
  });
  el.tplClose.addEventListener('click', closeTemplateDialog);
  el.tplCancel.addEventListener('click', closeTemplateDialog);
  el.tplToggleAll.addEventListener('click', () => {
    const boxes = tplKeys().map(tplCheck).filter((c) => !c.disabled);
    const all = boxes.every((c) => c.checked);
    for (const c of boxes) c.checked = !all;
    refreshTemplateRows();
  });
  // Click on the dimmed backdrop closes the dialog.
  el.tplDialog.addEventListener('click', (e) => {
    if (e.target === el.tplDialog) closeTemplateDialog();
  });
  el.tplBack.addEventListener('click', () => {
    closeTemplateDialog();
    openDialog(el.searchDialog);
    const again = el.searchResults.querySelector('.sr-item');
    (again || el.searchQuery).focus({ preventScroll: true });
  });

  // App Store search
  state.search.country = guessCountry();
  el.searchCountry.value = state.search.country;
  setSearchStatus(SEARCH_HINT);
  el.appstoreBtn.addEventListener('click', openSearchDialog);
  el.searchForm.addEventListener('submit', (e) => {
    e.preventDefault();
    runSearch();
  });
  el.searchCountry.addEventListener('change', () => {
    // Re-run the current search in the newly selected storefront.
    if (state.search.query && el.searchQuery.value.trim()) runSearch();
  });
  el.searchResults.addEventListener('click', (e) => {
    const item = e.target.closest('.sr-item');
    if (item) pickSearchResult(Number(item.dataset.index));
  });
  el.searchClose.addEventListener('click', closeSearchDialog);
  el.searchDialog.addEventListener('click', (e) => {
    if (e.target === el.searchDialog) closeSearchDialog();
  });

  el.downloadBtn.addEventListener('click', (e) => {
    if (!state.resultUrl) e.preventDefault();
  });
  el.shareBtn.addEventListener('click', shareResult);

  initDragAndDrop();
  initPresets();
  initSiteInfo();

  window.addEventListener('unhandledrejection', (e) => {
    console.error(e.reason);
    showError('Unexpected error', errorMessage(e.reason));
  });
}

init();
window.__iosCloakBooted = true;
