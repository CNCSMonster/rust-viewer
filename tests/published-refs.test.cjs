// The gate that keeps internal ticket numbers and internal document paths out of
// files that ship with the source release. It must fail on a real hit, not warn.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = require('node:fs');
const { join } = require('node:path');
const { tmpdir } = require('node:os');

const root = join(__dirname, '..');
const gate = join(root, 'tools', 'check-published-refs.mjs');
const run = (args) => spawnSync(process.execPath, [gate, ...args], { cwd: root, encoding: 'utf8' });

test('published files contain no internal references', () => {
  const result = run([]);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /no internal references/);
});

test('gate fails on a ticket number and passes again after removal', () => {
  const dir = mkdtempSync(join(tmpdir(), 'rv-ref-gate-'));
  try {
    const file = join(dir, 'sample.js');
    writeFileSync(file, '// ' + 'ISSUE' + '-001\n');
    const bad = run([file]);
    assert.notEqual(bad.status, 0);
    assert.match(bad.stderr, /sample\.js/);
    writeFileSync(file, '// behavior note\n');
    const good = run([file]);
    assert.equal(good.status, 0, good.stderr);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('gate rejects internal document paths and ticket directory references', () => {
  const dir = mkdtempSync(join(tmpdir(), 'rv-ref-gate-'));
  try {
    const file = join(dir, 'sample.rs');
    for (const leak of ['DESI' + 'GN.md', 'issues' + '/sample.md']) {
      writeFileSync(file, `/// see ${leak}\n`);
      assert.notEqual(run([file]).status, 0, leak);
    }
    writeFileSync(file, '/// see the cache notes\n');
    assert.equal(run([file]).status, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('vendored bundles are still scanned for numbers and document names', () => {
  const dir = mkdtempSync(join(tmpdir(), 'rv-ref-gate-'));
  try {
    const file = join(dir, 'vendor', 'bundle.js');
    mkdirSync(join(dir, 'vendor'), { recursive: true });
    writeFileSync(file, `// upstream note: https://example.test/x/${'issues' + '/564'}\n`);
    assert.equal(run([file]).status, 0, 'an upstream issue URL is not our leak');
    writeFileSync(file, '// ' + 'ISSUE' + '-001\n');
    assert.notEqual(run([file]).status, 0);
    writeFileSync(file, '// see ' + 'DESI' + 'GN.md\n');
    assert.notEqual(run([file]).status, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('first-party files leak on an extension-less internal document name', () => {
  const dir = mkdtempSync(join(tmpdir(), 'rv-ref-gate-'));
  try {
    const file = join(dir, 'notes.rs');
    writeFileSync(file, '// external override is authoritative (' + 'DESI' + 'GN \u5b9a\u6848 4)\n');
    const hit = run([file]);
    assert.notEqual(hit.status, 0);
    assert.match(hit.stderr, /notes\.rs/);
    writeFileSync(file, '// external override is authoritative: the disk layout wins\n');
    assert.equal(run([file]).status, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('vendored identifiers are not reported as internal document names', () => {
  const dir = mkdtempSync(join(tmpdir(), 'rv-ref-gate-'));
  try {
    mkdirSync(join(dir, 'vendor'), { recursive: true });
    const file = join(dir, 'vendor', 'bundle.js');
    writeFileSync(file, 'var DESIGN_CONSTRAINT = 1; var ISSUE_TRACKER = "github";\n');
    assert.equal(run([file]).status, 0);
    writeFileSync(file, '// ' + 'ISSUE' + '-001\n');
    assert.notEqual(run([file]).status, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
