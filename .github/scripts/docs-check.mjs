#!/usr/bin/env node
// Documentation and version integrity checks. Dependency-free and offline.
//
// Usage: node .github/scripts/docs-check.mjs   (runnable from any cwd)
//
// Checks:
//   1. Every relative markdown link in the repository resolves to an existing
//      file (external URLs and in-page anchors are skipped; fenced code blocks
//      are ignored).
//   2. VERSION is the single source of version truth: it exists, is a plain
//      semver-like string, and package.json declares no "version" field.
//   3. docs/adr/README.md lists every ADR file in docs/adr/.
//
// Exits 0 when clean, 1 on any finding.
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const errors = [];

const SKIP_DIRS = new Set([
  '.git', 'node_modules', 'target', 'dist', 'build', 'coverage',
  '.cache', '.local', '.pytest_cache', 'managed_components', 'vcpkg_installed',
]);

function collectMarkdown(dir, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name)) collectMarkdown(full, out);
    } else if (entry.name.toLowerCase().endsWith('.md')) {
      out.push(full);
    }
  }
  return out;
}

// 1. Relative link resolution.
const mdFiles = collectMarkdown(repoRoot);
for (const name of ['README.md', 'CONTRIBUTING.md', 'SECURITY.md', 'AGENTS.md']) {
  if (!existsSync(path.join(repoRoot, name))) errors.push(`missing required document: ${name}`);
}

const linkPattern = /!?\[[^\]]*\]\(\s*<?([^)\s>]*)>?(?:\s+["'][^)]*["'])?\s*\)/g;
const external = /^(?:[a-z][a-z0-9+.-]*:|\/\/|#)/i;

let linkCount = 0;
for (const file of mdFiles) {
  const shown = path.relative(repoRoot, file).split(path.sep).join('/');
  const lines = readFileSync(file, 'utf8').split(/\r?\n/);
  let inFence = false;
  lines.forEach((line, index) => {
    if (/^\s*(?:```|~~~)/.test(line)) {
      inFence = !inFence;
      return;
    }
    if (inFence) return;
    for (const match of line.matchAll(linkPattern)) {
      const raw = match[1];
      if (!raw || external.test(raw)) continue;
      linkCount += 1;
      let clean;
      try {
        clean = decodeURIComponent(raw.split('#')[0].split('?')[0]);
      } catch {
        errors.push(`${shown}:${index + 1}: link target is not valid URL encoding: "${raw}"`);
        continue;
      }
      if (!clean) continue;
      if (!existsSync(path.resolve(path.dirname(file), clean))) {
        errors.push(`${shown}:${index + 1}: broken link target "${raw}"`);
      }
    }
  });
}

// 2. VERSION is the single source of version truth.
const versionPath = path.join(repoRoot, 'VERSION');
if (!existsSync(versionPath)) {
  errors.push('VERSION file is missing');
} else {
  const version = readFileSync(versionPath, 'utf8').trim();
  if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(version)) {
    errors.push(`VERSION must be a plain semver-like string, found: "${version}"`);
  }
}
const pkgPath = path.join(repoRoot, 'package.json');
if (existsSync(pkgPath)) {
  const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
  if ('version' in pkg) {
    errors.push('package.json must not declare "version"; VERSION is the single source of truth');
  }
}

// 3. ADR index completeness.
const adrDir = path.join(repoRoot, 'docs', 'adr');
if (existsSync(adrDir)) {
  const indexPath = path.join(adrDir, 'README.md');
  if (!existsSync(indexPath)) {
    errors.push('docs/adr/README.md (ADR index) is missing');
  } else {
    const index = readFileSync(indexPath, 'utf8');
    for (const entry of readdirSync(adrDir)) {
      if (!entry.toLowerCase().endsWith('.md') || entry === 'README.md') continue;
      if (!index.includes(entry)) {
        errors.push(`docs/adr/README.md does not list ${entry}`);
      }
    }
  }
}

if (errors.length > 0) {
  console.error(`docs-check: ${errors.length} problem(s):`);
  for (const error of errors) console.error(`  - ${error}`);
  process.exit(1);
}
console.log(`docs-check: ok (${mdFiles.length} markdown files, ${linkCount} relative links, VERSION single-source, ADR index complete)`);
