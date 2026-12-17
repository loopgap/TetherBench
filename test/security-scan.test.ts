import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

const shellCandidates = process.platform === 'win32'
  ? [join(process.env.ProgramFiles ?? 'C:\\Program Files', 'Git', 'usr', 'bin', 'sh.exe'), join(process.env.ProgramFiles ?? 'C:\\Program Files', 'Git', 'bin', 'sh.exe'), 'sh']
  : ['sh'];
const shell = shellCandidates.find((candidate) => existsSync(candidate)
  || (candidate === 'sh' && spawnSync(candidate, ['-c', 'exit 0']).status === 0));

test('security scan includes untracked sources while respecting ignores and withholding secret values', {
  skip: !shell && 'POSIX sh is unavailable',
}, () => {
  const fixture = mkdtempSync(join(tmpdir(), 'tb-security-scan-'));
  const globalConfig = join(fixture, 'global.gitconfig');
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: globalConfig };
  if (process.platform === 'win32') {
    const pathKey = Object.keys(env).find((key) => key.toLowerCase() === 'path') ?? 'PATH';
    env[pathKey] = dirname(shell!) + delimiter + env[pathKey];
  }
  const git = (...args: string[]) => execFileSync('git', ['-c', 'core.excludesFile=/dev/null', ...args], { cwd: fixture, env, windowsHide: true });
  const scan = () => spawnSync(shell!, ['.github/scripts/security-scan.sh'], {
    cwd: fixture, env, encoding: 'utf8', windowsHide: true, timeout: 10000,
  });
  const secret = 'AK' + 'IA' + 'A'.repeat(16);

  try {
    mkdirSync(join(fixture, '.github', 'scripts'), { recursive: true });
    mkdirSync(join(fixture, 'apps', 'console'), { recursive: true });
    mkdirSync(join(fixture, 'build'));
    for (const file of ['security-scan.sh', 'secret-patterns.txt']) {
      copyFileSync(fileURLToPath(new URL('../.github/scripts/' + file, import.meta.url)), join(fixture, '.github', 'scripts', file));
    }
    writeFileSync(join(fixture, '.gitignore'), 'build/\n');
    writeFileSync(join(fixture, 'build', 'ignored.js'), secret + '\nnode.innerHTML = value;\n');
    git('init', '--quiet');
    git('add', '.github', '.gitignore');
    writeFileSync(globalConfig, `[core]\n\texcludesFile = ${fixture.replaceAll('\\', '/')}\n`);

    let result = scan();
    assert.equal(result.status, 0, result.stdout + result.stderr);

    const source = join(fixture, 'new source.js');
    writeFileSync(source, secret + '\n');
    result = scan();
    assert.equal(result.status, 1, 'an untracked secret must fail the scan');
    assert.match(result.stdout, /new source\.js/);
    assert.ok(!(result.stdout + result.stderr).includes(secret), 'secret values must stay out of diagnostics');

    writeFileSync(source, 'export const value = 1;\n');
    const view = join(fixture, 'apps', 'console', 'new view.js');
    writeFileSync(view, 'node.innerHTML = value;\n');
    result = scan();
    assert.equal(result.status, 1, 'an untracked console DOM sink must fail the scan');
    assert.match(result.stdout, /apps\/console\/new view\.js/);

    writeFileSync(view, 'node.textContent = value;\n');
    result = scan();
    assert.equal(result.status, 0, result.stdout + result.stderr);
    git('add', 'new source.js');
    writeFileSync(source, secret + '\n');
    result = scan();
    assert.equal(result.status, 1, 'tracked working tree sources must still be checked');
    assert.ok(!(result.stdout + result.stderr).includes(secret));
  } finally {
    rmSync(fixture, { recursive: true, force: true });
  }
});
