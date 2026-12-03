import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, readFile, readdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('../firmware/bridge-p4/tools/diagnose-node.ps1', import.meta.url));
const windows = { skip: process.platform !== 'win32' };
const quote = (value: string) => "'" + value.replaceAll("'", "''") + "'";
interface ExitRecord {
  status: string;
  childPid: number | null;
  exitCodeSigned: number | null;
  exitCodeUnsigned: number | null;
  exitCodeHex: string | null;
  error: { message: string } | null;
}

async function runFixture(source: string, args: string[] = [], nodePath = process.execPath, nodeFlags: string[] = []) {
  const root = resolve('build', `diagnostics-${new Date().toISOString().slice(0, 10).replaceAll('-', '')}`, 'wrapper-tests');
  await mkdir(root, { recursive: true });
  const folder = await mkdtemp(join(root, 'node fixture '));
  const fixture = join(folder, 'child with spaces.mjs');
  await writeFile(fixture, source);
  const command = `Set-Location -LiteralPath ${quote(folder)}; & ${quote(script)} -NodePath ${quote(nodePath)} -OutputRoot ${quote(folder)} -NodeArguments @(${[...nodeFlags, fixture, ...args].map(quote).join(',')}); exit $LASTEXITCODE`;
  // Launch an independent fixture; an inherited runner context suppresses nested --test execution.
  const environment = { ...process.env };
  delete environment.NODE_TEST_CONTEXT;
  const child = spawn('pwsh.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(command, 'utf16le').toString('base64')],
    { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, timeout: 15000, env: environment });
  let output = '', error = '';
  child.stdout.setEncoding('utf8'); child.stderr.setEncoding('utf8');
  child.stdout.on('data', (data: string) => { output += data; });
  child.stderr.on('data', (data: string) => { error += data; });
  const code = await new Promise<number | null>((accept, reject) => {
    child.once('error', reject); child.once('close', accept);
  });
  assert.equal(error, '', 'PowerShell must not lose diagnostics to its own stderr');
  const entries = (await readdir(folder)).filter((name) => name.startsWith('node-'));
  assert.equal(entries.length, 1, 'One invocation must create one unique run directory');
  const directory = join(folder, entries[0]);
  assert.equal(output.trim(), directory);
  return { folder, directory, code, exit: JSON.parse(await readFile(join(directory, 'exit.json'), 'utf8')) as ExitRecord,
    stdout: await readFile(join(directory, 'stdout.log'), 'utf8'), stderr: await readFile(join(directory, 'stderr.log'), 'utf8') };
}

test('Node diagnostic wrapper records startup first, preserves arguments/environment and closes stdin', windows, async () => {
  const result = await runFixture(`
import assert from 'node:assert/strict';
import { appendFileSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
const reportDirectory = process.execArgv.find((value) => value.startsWith('--report-directory=')).slice('--report-directory='.length);
assert(existsSync(join(reportDirectory, 'started.json')));
appendFileSync(join(dirname(process.argv[1]), 'launch-count.txt'), 'once\\n');
let input = '';
for await (const value of process.stdin) input += value;
console.log(JSON.stringify({ args: process.argv.slice(2), input, cwd: process.cwd(), nodeOptions: process.env.NODE_OPTIONS ?? null,
  excludeEnv: process.report.excludeEnv, excludeNetwork: process.report.excludeNetwork }));
console.error('stderr saved separately');
`, ['argument with spaces', "quote' and 中文", '--a-script-option']);
  assert.equal(result.code, 0);
  assert.deepEqual(JSON.parse(result.stdout), { args: ['argument with spaces', "quote' and 中文", '--a-script-option'], input: '', cwd: result.folder,
    nodeOptions: process.env.NODE_OPTIONS ?? null, excludeEnv: true, excludeNetwork: true });
  assert.match(result.stderr, /stderr saved separately/);
  assert.equal(await readFile(join(result.folder, 'launch-count.txt'), 'utf8'), 'once\n');
  assert.deepEqual([result.exit.status, result.exit.exitCodeSigned, result.exit.exitCodeUnsigned, result.exit.exitCodeHex],
    ['exited', 0, 0, '0x00000000']);
});

test('Node diagnostic wrapper preserves uncaught JavaScript failure and excludes private report sections', windows, async () => {
  const result = await runFixture("console.log('before throw'); throw new Error('fixture JavaScript failure');");
  assert.equal(result.code, 1);
  assert.equal(result.exit.exitCodeSigned, 1);
  assert.match(result.stdout, /before throw/);
  assert.match(result.stderr, /fixture JavaScript failure/);
  const reports = (await readdir(result.directory)).filter((name) => /^report\..*\.json$/.test(name));
  assert.equal(reports.length, 1);
  const report = JSON.parse(await readFile(join(result.directory, reports[0]), 'utf8'));
  assert.equal(Object.hasOwn(report, 'environmentVariables'), false);
  assert.equal(Object.hasOwn(report.header, 'networkInterfaces'), false);
});

test('Node diagnostic wrapper accepts test-runner flags directly', windows, async () => {
  const result = await runFixture("import { test } from 'node:test'; test('local fixture test', () => {});", [], process.execPath,
    ['--test', '--test-reporter=tap']);
  assert.equal(result.code, 0);
  assert.match(result.stdout, /ok 1 - local fixture test/);
  assert.equal(result.exit.exitCodeSigned, 0);
});

test('Node diagnostic wrapper drains both output streams beyond their pipe buffers', windows, async () => {
  const result = await runFixture("process.stdout.write('A'.repeat(262144)); process.stderr.write('B'.repeat(262144));");
  assert.equal(result.code, 0);
  assert.equal(result.stdout, 'A'.repeat(262144));
  assert.equal(result.stderr, 'B'.repeat(262144));
});

test('Node diagnostic wrapper preserves simulated 0xC0000409 exit status without retry', windows, async () => {
  // This only simulates the process exit status; it is not a native fail-fast reproduction.
  const result = await runFixture(`import { appendFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
appendFileSync(join(dirname(process.argv[1]), 'launch-count.txt'), 'once\\n');
console.log('simulated exit status, not a crash'); process.exit(-1073740791);`);
  assert.equal(result.code! >>> 0, 3221226505);
  assert.deepEqual([result.exit.status, result.exit.exitCodeSigned, result.exit.exitCodeUnsigned, result.exit.exitCodeHex],
    ['exited', -1073740791, 3221226505, '0xC0000409']);
  assert.equal(await readFile(join(result.folder, 'launch-count.txt'), 'utf8'), 'once\n');
  assert.match(result.stdout, /simulated exit status, not a crash/);
});

test('Node diagnostic wrapper records executable startup failure without launching a replacement', windows, async () => {
  const result = await runFixture("throw new Error('must not execute');", [], 'tetherbench-node-that-does-not-exist.exe');
  assert.equal(result.code, 1);
  assert.equal(result.exit.status, 'start-failed');
  assert.equal(result.exit.childPid, null);
  assert.equal(result.exit.exitCodeSigned, null);
  assert.equal(result.exit.exitCodeUnsigned, null);
  assert.equal(result.exit.exitCodeHex, null);
  assert.match(result.exit.error?.message ?? '', /tetherbench-node-that-does-not-exist/);
  assert.equal(result.stdout, ''); assert.equal(result.stderr, '');
});
