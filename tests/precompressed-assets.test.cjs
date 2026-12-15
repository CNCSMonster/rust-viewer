// Precompressed siblings are committed, so a stale `.gz` would serve old bytes
// under a new URL. These checks fail when a sibling drifts from its source or a
// compressible asset was added without one.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { gunzipSync } = require('node:zlib');
const { readFileSync, readdirSync, statSync, existsSync } = require('node:fs');
const { join, relative } = require('node:path');

const root = join(__dirname, '..', 'static');
const minBytes = 1024;
const compressible = /\.(js|css|svg|json|html|txt|md)$/i;

function walk(dir, out = []) {
  for (const entry of readdirSync(dir)) {
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) walk(path, out);
    else out.push(path);
  }
  return out;
}

const files = walk(root);
const sources = files.filter((file) => compressible.test(file) && !file.endsWith('.gz'));
const packed = files.filter((file) => file.endsWith('.gz'));

test('every precompressed sibling decompresses to its source', () => {
  assert.ok(packed.length > 0);
  for (const file of packed) {
    const source = file.slice(0, -3);
    assert.ok(existsSync(source), `${relative(root, file)} has no source`);
    assert.deepEqual(gunzipSync(readFileSync(file)), readFileSync(source), `${relative(root, file)} is stale`);
  }
});

test('every compressible asset above the threshold has a sibling', () => {
  for (const file of sources) {
    if (statSync(file).size < minBytes) continue;
    assert.ok(existsSync(`${file}.gz`), `${relative(root, file)} needs a precompressed sibling`);
  }
});

test('the largest asset compresses within the transfer budget', () => {
  const file = join(root, 'vendor', 'mermaid.min.js');
  const size = statSync(`${file}.gz`).size;
  assert.ok(size <= 1_600_000, `mermaid.min.js.gz is ${size} bytes`);
  assert.ok(size < statSync(file).size);
});
