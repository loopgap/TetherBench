import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { gzipSync } from 'node:zlib';
import { test } from 'node:test';

test('console build stays within its JavaScript and total asset budgets', async (t) => {
  const output = new URL('../build/console/', import.meta.url);
  const files = await readdir(output);
  assert.ok(files.length > 0, 'Run npm run build:web before checking console assets.');
  assert.ok(files.every((name) => name.endsWith('.js')), 'Browser output must contain JavaScript only; keep maps and declarations out of this directory.');
  const scripts = await Promise.all(files.map((name) => readFile(new URL(name, output))));
  const assets = [...scripts, await readFile(new URL('../apps/console/index.html', import.meta.url)),
    await readFile(new URL('../apps/console/styles.css', import.meta.url))];
  const javascript = scripts.reduce((sum, file) => sum + file.length, 0);
  const total = assets.reduce((sum, file) => sum + file.length, 0);
  const gzip = assets.reduce((sum, file) => sum + gzipSync(file).length, 0);
  t.diagnostic(`Console: JavaScript ${javascript} bytes; all assets ${total} bytes; gzip reference ${gzip} bytes.`);
  assert.ok(javascript <= 96 * 1024, `JavaScript exceeds 96 KiB: ${javascript} bytes.`);
  assert.ok(total <= 160 * 1024, `Console assets exceed 160 KiB: ${total} bytes.`);
  assert.ok(gzip <= 40 * 1024, `Compressed reference exceeds 40 KiB: ${gzip} bytes.`);
});
