// Regression tests for copying a template's catalog icon (layered / appearance icons).
// These are archive-level checks: they prove what the exported IPA contains, not what
// SpringBoard renders. On-device behaviour still has to be confirmed by installing.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { patchIpa, setZipLib } from '../../web/js/ipa-patcher.js';
import { readPlist } from '../../web/js/bplist.js';
import { nodeZipLib, buildFixtureIpa, unzip, makePng, enc, APP } from './helpers.mjs';

setZipLib(nodeZipLib);

const CATALOG = enc('merged-catalog-bytes');
const ALTERNATES = { AppIconGrey: { CFBundleIconName: 'AppIconGrey' } };

// Mirror the icon keys of a target like LiveContainer, which ships a flat icon.
const TARGET_ICON_KEYS = {
  CFBundleIconName: 'AppIcon',
  CFBundleIconFile: 'AppIcon60x60',
  CFBundleIconUsesAutomaticDarkModeVariant: true,
  UIPrerenderedIcon: true,
  CFBundleIcons: {
    CFBundleAlternateIcons: ALTERNATES,
    CFBundlePrimaryIcon: {
      CFBundleIconName: 'AppIcon',
      CFBundleIconFiles: ['AppIcon60x60'],
      UIPrerenderedIcon: true,
      NSAppIconComplementingColorNames: ['Accent'],
    },
  },
  'CFBundleIcons~ipad': {
    CFBundleAlternateIcons: ALTERNATES,
    CFBundlePrimaryIcon: { CFBundleIconName: 'AppIcon', CFBundleIconFiles: ['AppIcon60x60', 'AppIcon76x76'] },
  },
};

async function patchWithNativeIcon(options = {}) {
  const { bytes } = buildFixtureIpa({ infoOverrides: TARGET_ICON_KEYS });
  const before = unzip(bytes, { strict: false });
  const nativeIcon = { data: CATALOG, name: 'AppIcon', layered: true };
  const res = await patchIpa(bytes, { nativeIcon, ...options });
  const files = unzip(res.bytes);
  return { res, files, before, info: readPlist(files.get(APP + 'Info.plist').data).value };
}

function assertPointsAtCatalog(info) {
  for (const hint of ['CFBundleIconUsesAutomaticDarkModeVariant', 'UIPrerenderedIcon']) {
    assert.equal(Object.hasOwn(info, hint), false, `${hint} removed`);
  }
  assert.equal(info.CFBundleIconName, 'AppIcon');
  for (const key of ['CFBundleIcons', 'CFBundleIcons~ipad']) {
    const primary = info[key].CFBundlePrimaryIcon;
    assert.equal(primary.CFBundleIconName, 'AppIcon');
    assert.equal(Object.hasOwn(primary, 'UIPrerenderedIcon'), false);
    assert.equal(Object.hasOwn(primary, 'CFBundleIconUsesAutomaticDarkModeVariant'), false);
    assert.deepEqual(info[key].CFBundleAlternateIcons, ALTERNATES);
  }
  assert.deepEqual(info.CFBundleIcons.CFBundlePrimaryIcon.NSAppIconComplementingColorNames, ['Accent']);
}

test('catalog-only native icon drops flat-icon hints and stale loose references', async () => {
  const { res, files, before, info } = await patchWithNativeIcon();
  assert.deepEqual(files.get(APP + 'Assets.car').data, CATALOG);
  assertPointsAtCatalog(info);
  // The target's own loose PNGs show the old app's art, so nothing may point at them.
  assert.equal(Object.hasOwn(info, 'CFBundleIconFile'), false);
  for (const key of ['CFBundleIcons', 'CFBundleIcons~ipad']) {
    assert.equal(Object.hasOwn(info[key].CFBundlePrimaryIcon, 'CFBundleIconFiles'), false);
  }
  // The files themselves are unrelated assets and stay untouched.
  assert.deepEqual(files.get(APP + 'AppIcon60x60@2x.png').data, before.get(APP + 'AppIcon60x60@2x.png').data);
  assert.deepEqual([...files.keys()].filter((name) => name.includes('/Cloak')), []);
  assert.ok(res.summary.includes('Copied layered template icon'));
});

test('native icon with a preview points loose fallbacks at the generated PNGs', async () => {
  const iconFile = new Blob([makePng(64, 64, () => [0, 120, 255, 255])]);
  const { files, before, info } = await patchWithNativeIcon({ iconFile });
  assert.deepEqual(files.get(APP + 'Assets.car').data, CATALOG);
  assertPointsAtCatalog(info);
  assert.equal(info.CFBundleIconFile, 'CloakAppIcon60x60');
  assert.deepEqual(info.CFBundleIcons.CFBundlePrimaryIcon.CFBundleIconFiles, ['CloakAppIcon60x60']);
  assert.deepEqual(info['CFBundleIcons~ipad'].CFBundlePrimaryIcon.CFBundleIconFiles,
    ['CloakAppIcon60x60', 'CloakAppIcon76x76', 'CloakAppIcon83.5x83.5']);
  for (const name of ['CloakAppIcon60x60@2x.png', 'CloakAppIcon76x76@2x~ipad.png', 'CloakAppIcon1024x1024.png']) {
    assert.ok(files.has(APP + name), `${name} present`);
  }
  assert.deepEqual(files.get(APP + 'AppIcon60x60@2x.png').data, before.get(APP + 'AppIcon60x60@2x.png').data);
});
