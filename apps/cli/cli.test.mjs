// CLI 聚焦回归测试：每条用例钉住一个已修复的缺陷（H-1/H-2/M-1/M-2/M-3/M-4）。
// 形式与 test/integration.test.mjs 一致——node:test + assert/strict + spawn
// 子进程做端到端断言，零第三方依赖。放在 apps/cli/ 而非 test/ 是因为
// node --test 会递归发现 **/*.test.mjs，同时避免与 test/ 的并行修改冲突。

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { PassThrough } from 'node:stream';
import { after, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { DEFAULT_URL, resolveBaseUrl } from './lib.mjs';
import { readStdin } from './commands.mjs';

const CLI = fileURLToPath(new URL('./tetherbench.mjs', import.meta.url));

// 与 integration.test.mjs 的 run 相同，但 stdout/stderr 分开收集：
// --json 契约要求 stdout 是且仅是一个 JSON 文档，混流会让断言失去意义。
function run(args, { env = {}, timeoutMs = 15_000 } = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI, ...args], {
      cwd: process.cwd(),
      env: { ...process.env, ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    const killer = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
    child.on('close', (code) => { clearTimeout(killer); resolve({ code, stdout, stderr }); });
  });
}

// 以 200 + 固定垃圾体应答一切请求的桩服务：模拟"对端不是 TetherBench Gateway"。
// 端口用 listen(0) 由 OS 分配（docs/ports.md 规则 1：测试不硬编码端口）。
const stubs = [];
function stub(body) {
  const server = createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(body);
  });
  stubs.push(server);
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${server.address().port}`));
  });
}
after(() => { for (const server of stubs) server.close(); });

describe('CLI regressions (adversarial review fixes)', () => {
  it('H-1: --timeout bounds total process lifetime', async () => {
    // 192.0.2.1 是 TEST-NET-1 黑洞地址：SYN 既无 RST 也无应答。修复前 undici
    // 的连接 socket 在 abort 后仍滞留事件循环直到 OS 连接超时（Windows 实测
    // ~8.6s），总墙钟 ≈ timeout + 8.6s；修复后须在 timeout 附近退出。
    const started = Date.now();
    const { code, stderr } = await run(
      ['health', '--url', 'http://192.0.2.1:18770', '--timeout', '1000'],
      { env: { TETHERBENCH_ALLOW_REMOTE: '1' } },
    );
    const elapsed = Date.now() - started;
    assert.equal(code, 3, `expected exit 3 (gateway timeout), stderr: ${stderr}`);
    assert.ok(elapsed < 5000, `process must exit near --timeout, took ${elapsed}ms`);
  });

  it('H-2: health against a 200 non-Gateway body exits 5', async () => {
    const url = await stub('{"foo":1}');
    const human = await run(['health', '--url', url]);
    assert.equal(human.code, 5);
    assert.match(human.stderr, /does not look like a TetherBench Gateway/);
    // --json 不得透传垃圾体；stdout 仍须是单一可解析 JSON 文档。
    const json = await run(['health', '--url', url, '--json']);
    assert.equal(json.code, 5);
    assert.equal(JSON.parse(json.stdout).error.exitCode, 5);
  });

  it('H-2: devices against a malformed body exits 5 instead of faking an empty list', async () => {
    const url = await stub('{"foo":1}');
    const r = await run(['devices', '--url', url]);
    assert.equal(r.code, 5);
    assert.match(r.stderr, /does not look like a TetherBench Gateway/);
  });

  it('M-1: devices with a null entry exits 5, not 1 (the selftest FAIL code)', async () => {
    const url = await stub('{"devices":[null]}');
    const r = await run(['devices', '--url', url]);
    assert.equal(r.code, 5);
    assert.match(r.stderr, /malformed device entry/i);
  });

  it('M-2: every early-exit path emits exactly one JSON document in --json mode', async () => {
    const unknown = await run(['--json', 'frobnicate']);
    assert.equal(unknown.code, 2);
    assert.equal(JSON.parse(unknown.stdout).error.exitCode, 2);

    const missingValue = await run(['--json', '--url']);
    assert.equal(missingValue.code, 2);
    assert.equal(JSON.parse(missingValue.stdout).error.exitCode, 2);

    const noArgs = await run(['--json']);
    assert.equal(noArgs.code, 2);
    assert.equal(JSON.parse(noArgs.stdout).error.exitCode, 2);
    // usage 散文允许去 stderr，但不得污染 stdout 的 JSON 文档。
    assert.doesNotMatch(noArgs.stdout, /Usage:/);
  });

  it('M-2: without --json the no-args path still prints usage on stdout and exits 2', async () => {
    const r = await run([]);
    assert.equal(r.code, 2);
    assert.match(r.stdout, /Usage: tetherbench/);
  });

  it('M-3: readStdin rejects and destroys the stream when the signal aborts', async () => {
    const stream = new PassThrough();
    const controller = new AbortController();
    const pending = readStdin(controller.signal, stream);
    controller.abort(new Error('interrupted'));
    await assert.rejects(pending, (err) => err.exitCode === 130);
    assert.equal(stream.destroyed, true, 'abort must destroy the stream so the process can exit');
  });

  it('M-3: readStdin removes its listeners after a normal end', async () => {
    const stream = new PassThrough();
    const controller = new AbortController();
    const pending = readStdin(controller.signal, stream);
    stream.end('hello');
    assert.equal((await pending).toString(), 'hello');
    assert.equal(stream.listenerCount('data'), 0);
    assert.equal(stream.listenerCount('end'), 0);
    controller.abort(); // 读取已结算，abort 必须是 no-op（不得产生未处理错误）
  });

  it('M-4: declared-but-empty TETHERBENCH_URL falls back to the default URL', () => {
    // 与 apps/gateway/server.mjs 对 TETHERBENCH_PORT 的约定一致：空串（compose/
    // CI/.env 中常见）回落默认值，而不是退化成 Invalid gateway URL ""（exit 2）。
    const saved = process.env.TETHERBENCH_URL;
    try {
      process.env.TETHERBENCH_URL = '';
      assert.equal(resolveBaseUrl(undefined), new URL(DEFAULT_URL).origin);
      process.env.TETHERBENCH_URL = '   ';
      assert.equal(resolveBaseUrl(undefined), new URL(DEFAULT_URL).origin);
    } finally {
      if (saved === undefined) delete process.env.TETHERBENCH_URL;
      else process.env.TETHERBENCH_URL = saved;
    }
  });

  it('M-4: CLI subprocess with TETHERBENCH_URL= no longer exits 2', async () => {
    // 默认端口上有没有 Gateway 都行：拒绝连接是 exit 3，健康是 exit 0，
    // 唯独不能再是 exit 2 的 Invalid gateway URL ""。
    const r = await run(['health'], { env: { TETHERBENCH_URL: '' } });
    assert.notEqual(r.code, 2);
    assert.doesNotMatch(r.stderr, /Invalid gateway URL/);
  });
});
