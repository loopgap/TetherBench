// 对仓库内全部 JS/ESM 源文件做语法检查，填补 `node --check` 逐文件列举的缺口。
// 新增目录（bench/、apps/cli/、scripts/）自动纳入，无需改 package.json。
// 零依赖；仅用 node:fs / node:path / node:child_process。
import { spawnSync } from 'node:child_process';
import { readdir, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = fileURLToPath(new URL('..', import.meta.url));
const SCAN_DIRS = ['apps', 'bench', 'scripts', 'test', '.github/scripts'];
const SKIP_DIRS = new Set(['node_modules', 'target', 'bin', 'build', 'dist', 'results', '.git']);
const EXTENSIONS = new Set(['.mjs', '.cjs', '.js']);

async function collect(dir, found) {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return; // 目录不存在时跳过（如 gateway-rs 未落地）
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name)) await collect(full, found);
      continue;
    }
    if (EXTENSIONS.has(path.extname(entry.name))) found.push(full);
  }
}

const files = [];
for (const relative of SCAN_DIRS) {
  await collect(path.join(repoRoot, relative), files);
}
files.sort();

let failures = 0;
for (const file of files) {
  const result = spawnSync(process.execPath, ['--check', file], { encoding: 'utf8' });
  if (result.status !== 0) {
    failures += 1;
    process.stderr.write(`FAIL ${path.relative(repoRoot, file)}\n${result.stderr}\n`);
  }
}

process.stdout.write(`check-syntax: ${files.length - failures}/${files.length} file(s) ok\n`);
process.exitCode = failures > 0 ? 1 : 0;
