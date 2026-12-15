#!/usr/bin/env node
// Regenerates the `.gz` siblings that the embedded static handler serves to
// clients that accept gzip. Run after editing any file under `static/`; the
// matching node test fails when a sibling is stale or missing.
import { gzipSync } from 'node:zlib';
import { readFileSync, writeFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

const root = join(import.meta.dirname, '..', 'static');
const minBytes = 1024;
const compressible = /\.(js|css|svg|json|html|txt|md)$/i;

const files = [];
function walk(dir) {
  for (const entry of readdirSync(dir)) {
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) walk(path);
    else files.push(path);
  }
}
walk(root);

let written = 0;
for (const file of files) {
  if (!compressible.test(file) || statSync(file).size < minBytes) continue;
  const source = readFileSync(file);
  const packed = gzipSync(source, { level: 9 });
  writeFileSync(`${file}.gz`, packed);
  written += 1;
  console.log(`${relative(root, file)}: ${source.length} -> ${packed.length} B`);
}
console.log(`wrote ${written} precompressed asset(s)`);
