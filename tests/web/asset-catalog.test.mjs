// Merged asset catalogs must use the BOM tree layout CoreUI reads on device.
//
// Regression: the writer left out the inline key copies of RENDITIONS nodes and the last
// child of index nodes, so iOS could not resolve the merged icon. The synthetic catalogs
// and the strict layout checker live in tests/python/car_fixtures.py; these tests run the
// web writer over the same inputs and require byte-identical output to the Python writer.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { copyCatalogIcon } from '../../web/js/asset-catalog.js';

const PY_TESTS = fileURLToPath(new URL('../python/', import.meta.url));

let python = true;
try { execFileSync('python3', ['--version'], { stdio: 'ignore' }); } catch { python = false; }

function py(script, input) {
  return execFileSync('python3', ['-c', `import sys; sys.path.insert(0, ${JSON.stringify(PY_TESTS)})\n${script}`],
    { input: input && Buffer.from(input), maxBuffer: 1 << 28 });
}

const catalog = (tag, fillers = 0, extra = '') =>
  new Uint8Array(py(`import car_fixtures as cf; sys.stdout.buffer.write(cf.build_catalog(${JSON.stringify(tag)}, ${fillers}${extra}))`));

function pythonMerge(donor, target) {
  const input = Buffer.concat([Buffer.alloc(4), donor, target ?? Buffer.alloc(0)]);
  input.writeUInt32BE(donor.length, 0);
  return new Uint8Array(py(
    'from struct import unpack\nimport car_fixtures  # puts python/ on sys.path\n' +
    'from ios_cloak.asset_catalog import copy_catalog_icon\n' +
    'data = sys.stdin.buffer.read(); n = unpack(">I", data[:4])[0]\n' +
    'donor, target = data[4:4 + n], data[4 + n:] or None\n' +
    'sys.stdout.buffer.write(copy_catalog_icon(donor, target, "AppIcon", "AppIcon" if target else "").data)',
    input));
}

const checkTrees = (bytes) =>
  JSON.parse(py('import json, car_fixtures as cf; print(json.dumps(cf.check_trees(sys.stdin.buffer.read())))', bytes));

for (const [label, fillers, depth] of [['small target', 5, 0], ['target that needs index nodes', 700, 1]]) {
  test(`merging into a ${label} writes actool's tree layout`, { skip: !python && 'python3 unavailable' }, () => {
    const donor = catalog('donor');
    const target = catalog('target', fillers);
    const merged = copyCatalogIcon(donor, target, 'AppIcon', 'AppIcon');
    assert.equal(merged.name, 'AppIcon');
    const depths = checkTrees(merged.data);
    assert.equal(depths.RENDITIONS, depth);
    assert.deepEqual(Buffer.from(merged.data), Buffer.from(pythonMerge(donor, target)), 'web and Python bytes match');
  });
}

test('the template catalog is the base and app assets win clashes, as in Python', { skip: !python && 'python3 unavailable' }, () => {
  const template = catalog('template', 3, ', atlas="template"');
  const app = catalog('app', 2, ', atlas="app"');
  const merged = copyCatalogIcon(template, app, 'AppIcon', 'AppIcon');
  checkTrees(merged.data);
  assert.deepEqual(Buffer.from(merged.data), Buffer.from(pythonMerge(template, app)), 'web and Python bytes match');
  const names = JSON.parse(py('import json, car_fixtures\nfrom ios_cloak.asset_catalog import _Catalog\n' +
    'c = _Catalog(sys.stdin.buffer.read())\n' +
    'print(json.dumps({r.id: bytes(r.data[40:168]).split(bytes(1))[0].decode() for r in c.renditions if r.id in (0, 100, 102)}))',
  merged.data));
  assert.deepEqual(names, { 0: 'ZZZZPackedAsset-app', 100: 'app-image-0.png', 102: 'template-image-2.png' });
});

test('the portable form is the template catalog unchanged', { skip: !python && 'python3 unavailable' }, () => {
  const template = catalog('template', 3, ', atlas="template"');
  const portable = copyCatalogIcon(template, null, 'AppIcon', '');
  assert.deepEqual(Buffer.from(portable.data), Buffer.from(template));
  assert.deepEqual(Buffer.from(portable.data), Buffer.from(pythonMerge(template, null)));
});
