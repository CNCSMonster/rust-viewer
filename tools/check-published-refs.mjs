#!/usr/bin/env node
// Gate for files that ship with the source release: internal ticket numbers and
// internal document paths must not appear there. Vendored third-party bundles are
// scanned for ticket numbers but skipped for document paths, because upstream
// sources legitimately contain paths such as `.../issues/1234`.
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';

const root = process.cwd();
const defaults = ['src', 'static', 'tests', 'build.rs', 'Cargo.toml', 'README.md', 'LICENSE'];
const skipDirs = new Set(['.git', 'node_modules', 'target', 'worktrees']);
const binary = /\.(ttf|woff2?|png|jpe?g|gif|ico|zip|gz|br)$/i;
const numberRule = /(?:ISSUE|TASK)-\d+/g;
// Internal file names are always a leak. The bare `issues/` directory name is only a
// leak in first-party files: upstream bundles legitimately cite `.../issues/1234` URLs.
const docRule = /(?:DESIGN\.md|ISSUES\.md|RAW-ISSUES\.md|INBOX\.md)/g;
const ticketPathRule = /issues\//g;
// Short names without the extension are the same leak ("（DESIGN 定案 4）"); the word
// boundary keeps identifiers such as DESIGN_CONSTRAINT out of the match.
const shortNameRule = /\b(?:DESIGN|ISSUES|INBOX|RAW-ISSUES)\b/g;

function walk(path, out) {
  let stat;
  try { stat = statSync(path); } catch { return; }
  if (stat.isDirectory()) {
    for (const entry of readdirSync(path)) {
      if (skipDirs.has(entry)) continue;
      walk(join(path, entry), out);
    }
  } else if (stat.isFile() && !binary.test(path)) {
    out.push(path);
  }
}

const targets = process.argv.length > 2 ? process.argv.slice(2).map((p) => resolve(p)) : defaults.map((p) => join(root, p));
const files = [];
for (const target of targets) walk(target, files);

const hits = [];
for (const file of files) {
  const rel = relative(root, file) || file;
  const text = readFileSync(file, 'utf8');
  const isVendored = /(^|\/)vendor\//.test(rel);
  // Vendored bundles keep number and file-name checks only: their prose is upstream's,
  // so the bare directory name and capitalized short words are not our leak.
  const rules = isVendored
    ? [numberRule, docRule]
    : [numberRule, docRule, ticketPathRule, shortNameRule];
  for (const rule of rules) {
    const matches = text.match(rule);
    if (matches) hits.push(`${rel}: ${[...new Set(matches)].join(', ')}`);
  }
}

if (hits.length) {
  console.error('Internal references found in published files:');
  for (const hit of hits) console.error(`  ${hit}`);
  console.error(`\n${hits.length} file(s) must be cleaned before release.`);
  process.exit(1);
}
console.log(`checked ${files.length} published file(s): no internal references`);
