// CLI 聚焦回归测试：每条用例钉住一个已修复的缺陷（H-1/H-2/M-1/M-2/M-3/M-4）。
// 形式与 test/integration.test.mjs 一致——node:test + assert/strict + spawn
// 子进程做端到端断言，零第三方依赖。放在 apps/cli/ 而非 test/ 是因为
// npm run check 同时做 TypeScript 类型检查与 node --test 端到端断言。

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import type { Server } from 'node:http';
import { after, describe, it } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createGatewayServer } from '../gateway/server.ts';
import { CliError, DEFAULT_URL, gatewayRequest, resolveBaseUrl } from './lib.ts';
import { cmdExchange, cmdHeartbeat, cmdWatch, formatWatchSummary, readExchangeData, readStdin, retainWatchChange, sleep } from './commands.ts';
import type { CommandResult, ParsedCommandArgs } from './lib.ts';
import { runSelftest } from './selftest.ts';

interface CliProcessResult { code: number | null; stdout: string; stderr: string }
interface CliRunOptions { env?: NodeJS.ProcessEnv; timeoutMs?: number; interruptAfterMs?: number; nodeArgs?: string[] }

const CLI = fileURLToPath(new URL('./tetherbench.ts', import.meta.url));

// 与 integration.test.mjs 的 run 相同，但 stdout/stderr 分开收集：
// --json 契约要求 stdout 是且仅是一个 JSON 文档，混流会让断言失去意义。
function run(
  args: string[],
  { env = {}, timeoutMs = 15_000, interruptAfterMs, nodeArgs = [] }: CliRunOptions = {},
): Promise<CliProcessResult> {
  return new Promise<CliProcessResult>((resolve) => {
    const child = spawn(process.execPath, [...nodeArgs, CLI, ...args], {
      cwd: process.cwd(),
      env: { ...process.env, ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    const interrupter = interruptAfterMs == null ? null : setTimeout(() => child.kill('SIGINT'), interruptAfterMs);
    const killer = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
    child.on('close', (code) => {
      clearTimeout(killer);
      if (interrupter) clearTimeout(interrupter);
      resolve({ code, stdout, stderr });
    });
  });
}

async function captureStderr(
  action: () => Promise<CommandResult>,
  controller: AbortController,
): Promise<{ result: CommandResult; stderr: string }> {
  let stderr = '';
  const originalStderrWrite = process.stderr.write;
  const interrupter = setTimeout(() => controller.abort(), 5000);
  process.stderr.write = (chunk) => {
    const text = String(chunk);
    stderr += text;
    controller.abort();
    return true;
  };
  try {
    const result = await action();
    return { result, stderr };
  } finally {
    clearTimeout(interrupter);
    process.stderr.write = originalStderrWrite;
  }
}

// 以 200 + 固定垃圾体应答一切请求的桩服务：模拟"对端不是 TetherBench Gateway"。
// 端口用 listen(0) 由 OS 分配（docs/ports.md 规则 1：测试不硬编码端口）。
const stubs: Server[] = [];
function listenUrl(server: Server): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (!address || typeof address === 'string') {
        reject(new Error('Expected the stub server to listen on a TCP port.'));
        return;
      }
      resolve(`http://127.0.0.1:${address.port}`);
    });
  });
}

function stub(body: string | Buffer, status = 200): Promise<string> {
  const server = createServer((req, res) => {
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(body);
  });
  stubs.push(server);
  return listenUrl(server);
}
after(() => { for (const server of stubs) server.close(); });

function delayedBodyStub(delayMs: number): Promise<string> {
  const server = createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.write('{"state":');
    const timer = setTimeout(() => res.end('"prototype"}'), delayMs);
    timer.unref();
  });
  stubs.push(server);
  return listenUrl(server);
}

describe('CLI regressions (adversarial review fixes)', () => {
  it('M-5: sleep resolves immediately when its signal was already aborted', async () => {
    const controller = new AbortController();
    controller.abort();
    assert.equal(await sleep({ signal: controller.signal }, 5), true);
  });

  it('M-5: debug stack traces sanitize terminal controls and preserve line breaks', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'tetherbench-cli-'));
    try {
      const preload = join(directory, 'unexpected-error.mjs');
      await writeFile(preload, String.raw`Date.now = () => { throw new Error("bad\u001b[2J"); };`);
      const result = await run(['health'], {
        env: { TETHERBENCH_DEBUG: '1' },
        nodeArgs: ['--import', pathToFileURL(preload).href],
      });
      assert.equal(result.code, 1);
      assert.match(result.stderr, /Error: bad/);
      assert.match(result.stderr, /\n\s+at /);
      assert.doesNotMatch(result.stderr, /[\x00-\x09\x0B-\x1F\x7F-\x9F]/);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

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

  it('H-1: --timeout remains active while the response body is read', async () => {
    const url = await delayedBodyStub(700);
    const started = Date.now();
    const r = await run(['health', '--url', url, '--timeout', '120']);
    const elapsed = Date.now() - started;
    assert.equal(r.code, 3, `expected exit 3 (gateway timeout), stderr: ${r.stderr}`);
    assert.match(r.stderr, /timed out after 120 ms/);
    assert.ok(elapsed < 2500, `process must stop near the body timeout, took ${elapsed}ms`);
  });

  it('gatewayRequest accepts BOM-prefixed JSON at its 128 KiB limit', async () => {
    const size = 128 * 1024;
    const data = 'x'.repeat(size - Buffer.byteLength('\ufeff' + JSON.stringify({ data: '' })));
    const body = '\ufeff' + JSON.stringify({ data });
    assert.equal(Buffer.byteLength(body), size);
    const url = await stub(body);
    const result = await gatewayRequest({ baseUrl: url, timeoutMs: 1000 }, 'GET', '/api/v1/health');
    assert.equal(result.status, 200);
    assert.equal(result.body?.data, data);
  });

  it('CLI rejects oversized advertised and chunked response bodies with exit 5', async () => {
    const body = JSON.stringify({ data: 'x'.repeat(128 * 1024) });
    for (const chunked of [false, true]) {
      const server = createServer((req, res) => {
        res.writeHead(200, {
          'Content-Type': 'application/json',
          ...(chunked ? {} : { 'Content-Length': Buffer.byteLength(body) }),
        });
        if (chunked) res.write(body.slice(0, 64 * 1024));
        res.end(chunked ? body.slice(64 * 1024) : body);
      });
      stubs.push(server);
      const url = await listenUrl(server);
      const result = await run(['health', '--url', url, '--json']);
      assert.equal(result.code, 5, `chunked=${chunked}: ${result.stderr}`);
      const error = JSON.parse(result.stdout).error;
      assert.equal(error.exitCode, 5);
      assert.match(error.message, /response exceeds 131072 bytes/);
    }
  });

  it('watch polling commands preserve malformed oversized response exit 5', async () => {
    const url = await stub(JSON.stringify({ data: 'x'.repeat(128 * 1024) }));
    for (const args of [
      ['watch', '--interval', '100'],
      ['heartbeat', '--id', 'probe-1', '--watch', '100'],
    ]) {
      const result = await run([...args, '--url', url, '--json']);
      assert.equal(result.code, 5, `${args[0]}: ${result.stderr}`);
      const error = JSON.parse(result.stdout).error;
      assert.equal(error.exitCode, 5, args[0]);
      assert.match(error.message, /response exceeds 131072 bytes/, args[0]);
    }
  });

  it('CLI response bound accommodates the largest conforming device registry', async () => {
    const devices = Array.from({ length: 64 }, (_, index) => ({
      id: String(index).padEnd(64, 'x'), name: '\0'.repeat(64),
      capabilities: Array.from({ length: 16 }, (_, capability) => `a${capability}`.padEnd(64, 'x')),
      connected: true, sessionActive: false, lastSeenAt: '2026-12-14T00:00:00.000Z',
    }));
    const body = JSON.stringify({ devices });
    assert.ok(Buffer.byteLength(body) > 100 * 1024);
    const url = await stub(body);
    const result = await run(['devices', '--url', url, '--json']);
    assert.equal(result.code, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout).devices, devices);
  });

  it('H-1: gatewayRequest handles a signal that is already aborted', async () => {
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(
      gatewayRequest({ baseUrl: DEFAULT_URL, timeoutMs: 1000, signal: controller.signal }, 'GET', '/api/v1/health'),
      (error) => error instanceof CliError && error.exitCode === 130 && error.interrupted === true,
    );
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

  it('health rejects negative and fractional counts with exit 5 in both output modes', async () => {
    for (const field of ['devices', 'sessions']) {
      for (const count of [-1, 0.5]) {
        const body = { state: 'prototype', version: '0.0.1-alpha', devices: 1, sessions: 0, [field]: count };
        const url = await stub(JSON.stringify(body));
        const human = await run(['health', '--url', url]);
        assert.equal(human.code, 5, `${field}=${count}: ${human.stderr}`);
        assert.equal(human.stdout, '');
        assert.match(human.stderr, /does not look like a TetherBench Gateway/);

        const json = await run(['health', '--url', url, '--json']);
        assert.equal(json.code, 5, `${field}=${count}: ${json.stderr}`);
        assert.equal(JSON.parse(json.stdout).error.exitCode, 5);
      }
    }
  });

  it('health accepts zero and full-capacity integer counts', async () => {
    for (const counts of [{ devices: 0, sessions: 0 }, { devices: 64, sessions: 0 }, { devices: 64, sessions: 64 }]) {
      const body = { state: 'prototype', version: '0.0.1-alpha', ...counts };
      const url = await stub(JSON.stringify(body));
      const human = await run(['health', '--url', url]);
      assert.equal(human.code, 0, human.stderr);
      assert.match(human.stdout, new RegExp(`devices: +${counts.devices}\\n`));
      assert.match(human.stdout, new RegExp(`sessions: +${counts.sessions}\\n`));

      const json = await run(['health', '--url', url, '--json']);
      assert.equal(json.code, 0, json.stderr);
      assert.deepEqual(JSON.parse(json.stdout), body);
    }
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

  it('M-1: devices rejects entries missing any field used by display or watch', async () => {
    const complete = { id: 'probe-1', name: 'Probe', capabilities: ['uart'], connected: true, sessionActive: false, lastSeenAt: '2026-12-13T00:00:00.000Z' };
    const malformed = [
      { ...complete, name: undefined },
      { ...complete, capabilities: [null] },
      { ...complete, sessionActive: 'false' },
      { ...complete, lastSeenAt: 'not-a-date' },
      { ...complete, sessionId: 'internal-session-id' },
    ];
    for (const device of malformed) {
      const url = await stub(JSON.stringify({ devices: [device] }));
      const r = await run(['devices', '--url', url]);
      assert.equal(r.code, 5, `malformed entry should exit 5: ${JSON.stringify(device)}`);
      assert.match(r.stderr, /malformed device entry/i);
    }
  });

  it('M-6: one-shot commands reject malformed successful response shapes with exit 5', async () => {
    const device = {
      id: 'probe-1', name: 'Probe', capabilities: ['uart'], connected: true,
      sessionActive: false, lastSeenAt: '2026-12-13T00:00:00.000Z',
    };
    const cases = [
      {
        name: 'register requires a complete device response', status: 201,
        body: { ...device, connected: false },
        args: ['register', '--id', 'probe-1', '--name', 'Probe'],
      },
      {
        name: 'register requires the response id to match the requested id', status: 201,
        body: { ...device, id: 'another-probe' },
        args: ['register', '--id', 'probe-1', '--name', 'Probe'],
      },
      {
        name: 'heartbeat requires a complete connected device response', status: 200,
        body: { ...device, connected: false },
        args: ['heartbeat', '--id', 'probe-1'],
      },
      {
        name: 'heartbeat requires the response id to match the requested id', status: 200,
        body: { ...device, id: 'another-probe' },
        args: ['heartbeat', '--id', 'probe-1'],
      },
      {
        name: 'unregister requires disconnected and releasedSession', status: 200,
        body: { releasedSession: true },
        args: ['unregister', '--id', 'probe-1'],
      },
      {
        name: 'acquire requires id, matching deviceId, and a non-empty createdAt', status: 201,
        body: { id: 'session-1', deviceId: 'another-device', createdAt: '2026-12-13T00:00:00.000Z' },
        args: ['acquire', '--id', 'probe-1'],
      },
      {
        name: 'release requires released true and the requested id', status: 200,
        body: { released: false, id: 'session-1' },
        args: ['release', '--session', 'session-1'],
      },
      {
        name: 'exchange requires an exact echo', status: 200,
        body: { data: 'different', byteLength: 2 },
        args: ['exchange', '--session', 'session-1', '--data', 'é'],
      },
      {
        name: 'exchange requires the UTF-8 byte count', status: 200,
        body: { data: 'é', byteLength: 1 },
        args: ['exchange', '--session', 'session-1', '--data', 'é'],
      },
    ];

    for (const testCase of cases) {
      const url = await stub(JSON.stringify(testCase.body), testCase.status);
      const result = await run([...testCase.args, '--url', url, '--json']);
      assert.equal(result.code, 5, `${testCase.name}: ${result.stderr}`);
      assert.equal(JSON.parse(result.stdout).error.exitCode, 5, testCase.name);
    }
  });

  it('M-6: heartbeat watch counts a malformed 200 response as a failure', async () => {
    const device = {
      id: 'another-probe', name: 'Probe', capabilities: ['uart'], connected: true,
      sessionActive: false, lastSeenAt: '2026-12-13T00:00:00.000Z',
    };
    const url = await stub(JSON.stringify(device));
    const controller = new AbortController();
    const result = await captureStderr(() => cmdHeartbeat(
      { baseUrl: url, timeoutMs: 1000, json: true, signal: controller.signal },
      { values: { id: 'probe-1', watch: '100' } },
    ), controller);
    assert.equal(result.result.exitCode, 0);
    assert.equal(result.result.document.sent, 0);
    assert.equal(result.result.document.failures, 1);
    assert.match(result.stderr, /heartbeat failed \(malformed response\)/);
  });

  it('M-6: exchange accepts the contract-allowed lone-surrogate replacement', async () => {
    const server = createServer(async (req, res) => {
      let requestBody = '';
      for await (const chunk of req) requestBody += chunk;
      const { data } = JSON.parse(requestBody);
      const normalized = Buffer.from(data, 'utf8').toString('utf8');
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data: normalized, byteLength: Buffer.byteLength(normalized, 'utf8') }));
    });
    stubs.push(server);
    const url = await listenUrl(server);
    const result = await cmdExchange(
      { baseUrl: url, timeoutMs: 1000, json: true },
      { values: { session: 'session-1', data: '\ud800' } },
    );
    assert.equal(result.exitCode, 0);
    assert.equal(result.document.data, '\ufffd');
    assert.equal(result.document.byteLength, 3);
  });

  it('M-6: watch counts a malformed 200 device list as a poll error', async () => {
    const url = await stub(JSON.stringify({ devices: [{
      id: 'probe-1', name: 'Probe', capabilities: ['uart'], connected: false,
      sessionActive: false, lastSeenAt: '2026-12-13T00:00:00.000Z',
    }] }));
    const controller = new AbortController();
    const result = await captureStderr(() => cmdWatch(
      { baseUrl: url, timeoutMs: 1000, json: true, signal: controller.signal },
      { values: { interval: '100' } },
    ), controller);
    assert.equal(result.result.exitCode, 0);
    assert.equal(result.result.document.polls, 1);
    assert.equal(result.result.document.pollErrors, 1);
    assert.match(result.stderr, /malformed device list/);
  });

  it('M-1: malformed JSON remains a null response body and exits 5', async () => {
    const url = await stub('{');
    const r = await run(['health', '--url', url]);
    assert.equal(r.code, 5);
    assert.match(r.stderr, /non-JSON body/);
  });

  it('CLI rejects invalid UTF-8 inside a JSON response with exit 5', async () => {
    const body = Buffer.concat([
      Buffer.from('{"state":"prototype","version":"0.0.1-'),
      Buffer.from([0xff]),
      Buffer.from('alpha","devices":0,"sessions":0}'),
    ]);
    const url = await stub(body);
    const result = await run(['health', '--url', url, '--json']);
    assert.equal(result.code, 5);
    const error = JSON.parse(result.stdout).error;
    assert.equal(error.exitCode, 5);
    assert.match(error.message, /non-JSON body/);
  });

  it('M-3: --data-file reads UTF-8 and strips one CRLF within the bounded raw size', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'tetherbench-cli-'));
    try {
      const file = join(directory, 'payload.txt');
      await writeFile(file, `${'é'.repeat(2048)}\r\n`);
      const value = await readExchangeData({ values: { 'data-file': file } });
      assert.equal(value, 'é'.repeat(2048));
      assert.equal(Buffer.byteLength(value, 'utf8'), 4096);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('M-3: --data-file rejects input beyond the bounded raw size', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'tetherbench-cli-'));
    try {
      const file = join(directory, 'oversized.txt');
      await writeFile(file, Buffer.alloc(4099, 0x61));
      await assert.rejects(
        readExchangeData({ values: { 'data-file': file } }),
        (error) => error instanceof CliError && error.exitCode === 2 && /exceeds 4098 raw bytes/.test(error.message),
      );
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('M-3: --data-file maps an aborted read to the interrupt exit code', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'tetherbench-cli-'));
    try {
      const file = join(directory, 'payload.txt');
      await writeFile(file, 'payload');
      const controller = new AbortController();
      controller.abort();
      await assert.rejects(
        readExchangeData({ values: { 'data-file': file } }, controller.signal),
        (error) => error instanceof CliError && error.exitCode === 130 && error.message === 'Interrupted.',
      );
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('M-4: watch retains the latest 1000 changes and counts omitted entries', () => {
    const changes: Parameters<typeof retainWatchChange>[0] = [];
    let truncated = 0;
    for (let index = 0; index < 1005; index += 1) {
      truncated += retainWatchChange(changes, { text: `event-${index}` });
    }
    assert.equal(changes.length, 1000);
    assert.equal(truncated, 5);
    assert.equal(changes[0].text, 'event-5');
    assert.equal(changes.at(-1)?.text, 'event-1004');
  });

  it('M-4: watch reports truncation in its result and human summary', async () => {
    const devices = Array.from({ length: 501 }, (_, index) => ({
      id: `probe-${index}`,
      name: `Probe ${index}`,
      capabilities: ['uart'],
      connected: true,
      sessionActive: false,
      lastSeenAt: '2026-12-13T00:00:00.000Z',
    }));
    const controller = new AbortController();
    let requestCount = 0;
    const server = createServer((req, res) => {
      requestCount += 1;
      if (requestCount === 3) controller.abort();
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ devices: requestCount === 1 ? devices : [] }));
    });
    stubs.push(server);
    const url = await listenUrl(server);
    const interrupter = setTimeout(() => controller.abort(), 5000);
    let result: Awaited<ReturnType<typeof cmdWatch>>;
    try {
      result = await cmdWatch({ baseUrl: url, timeoutMs: 1000, json: true, signal: controller.signal }, { values: { interval: '100' } });
    } finally {
      clearTimeout(interrupter);
    }
    assert.ok(result.document.polls >= 2);
    assert.equal(result.document.changes.length, 1000);
    assert.equal(result.document.truncatedChanges, 2);
    assert.match(formatWatchSummary(result.document as Parameters<typeof formatWatchSummary>[0]), /2 earlier change\(s\) omitted/);
  });

  it('M-5: human output strips terminal controls while JSON preserves gateway values', async () => {
    const rawName = 'Probe\x1B[2J\x07';
    const rawCapability = 'uart\x1B[2K';
    const device = { id: 'probe-1', name: rawName, capabilities: [rawCapability], connected: true, sessionActive: false, lastSeenAt: '2026-12-13T00:00:00.000Z' };
    const url = await stub(JSON.stringify({ devices: [device] }));
    const human = await run(['devices', '--url', url]);
    assert.equal(human.code, 0);
    assert.doesNotMatch(human.stdout, /[\x00-\x09\x0B-\x1F\x7F-\x9F]/);
    assert.match(human.stdout, /Probe/);
    assert.match(human.stdout, /uart/);

    const json = await run(['devices', '--url', url, '--json']);
    assert.equal(json.code, 0);
    assert.equal(JSON.parse(json.stdout).devices[0].name, rawName);
    assert.equal(JSON.parse(json.stdout).devices[0].capabilities[0], rawCapability);
  });

  it('exchange preserves line and tab layout while filtering terminal controls from human output', async () => {
    const data = 'first\nsecond\tcolumn\x1B[2J\r\x07\x9B';
    const byteLength = Buffer.byteLength(data, 'utf8');
    const url = await stub(JSON.stringify({ data, byteLength }));
    const args = ['exchange', '--session', 'session-1', '--data', data, '--url', url];
    const human = await run(args);
    assert.equal(human.code, 0);
    assert.equal(human.stdout, `Echo (${byteLength} UTF-8 bytes, ${data.length} characters):\nfirst\nsecond\tcolumn\n`);
    assert.doesNotMatch(human.stdout, /[\x00-\x08\x0B-\x1F\x7F-\x9F]/);

    const json = await run([...args, '--json']);
    assert.equal(json.code, 0);
    assert.equal(JSON.parse(json.stdout).data, data);
  });

  it('M-5: human Gateway errors are sanitized while JSON error values remain unchanged', async () => {
    const rawCode = 'device_exists\x1B[2J\x07';
    const rawMessage = 'Rejected\x1B[2J\x07';
    const url = await stub(JSON.stringify({ error: { code: rawCode, message: rawMessage } }), 409);
    const args = ['register', '--id', 'probe-1', '--name', 'Probe', '--url', url];
    const human = await run(args);
    assert.equal(human.code, 4);
    assert.doesNotMatch(human.stderr, /[\x00-\x09\x0B-\x1F\x7F-\x9F]/);
    assert.match(human.stderr, /device_exists/);
    assert.match(human.stderr, /Rejected/);

    const json = await run([...args, '--json']);
    assert.equal(json.code, 4);
    const jsonErrorMessage = JSON.parse(json.stdout).error.message;
    assert.ok(jsonErrorMessage.includes(rawCode));
    assert.ok(jsonErrorMessage.includes(rawMessage));
  });

  it('M-5: top-level CLI errors sanitize terminal controls and preserve JSON data', async () => {
    const url = 'http://127.0.0.1\x1B[2J';
    const human = await run(['health', '--url', url]);
    assert.equal(human.code, 2);
    assert.doesNotMatch(human.stderr.replace(/\n/g, ''), /[\x00-\x1F\x7F-\x9F]/);

    const json = await run(['--json', 'health', '--url', url]);
    assert.equal(json.code, 2);
    assert.match(JSON.parse(json.stdout).error.message, /\x1B\[2J/);
  });

  it('M-5: heartbeat watch sanitizes direct stderr diagnostics', async () => {
    const rawCode = 'device_exists\x1B[2J';
    const rawMessage = 'Rejected\x07';
    const server = createServer((req, res) => {
      res.writeHead(409, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { code: rawCode, message: rawMessage } }));
    });
    stubs.push(server);
    const url = await listenUrl(server);
    const controller = new AbortController();
    const r = await captureStderr(() => cmdHeartbeat(
      { baseUrl: url, timeoutMs: 1000, json: true, signal: controller.signal },
      { values: { id: 'probe-1', watch: '100' } },
    ), controller);
    assert.equal(r.result.exitCode, 0);
    assert.doesNotMatch(r.stderr, /[\x00-\x09\x0B-\x1F\x7F-\x9F]/);
    assert.match(r.stderr, /device_exists/);
    assert.match(r.stderr, /Rejected/);
    assert.equal(r.result.document.failures, 1);
  });

  it('M-5: watch poll errors sanitize Gateway controlled error codes', async () => {
    const rawCode = 'busy\x1B[2J';
    const server = createServer((req, res) => {
      res.writeHead(503, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { code: rawCode, message: 'Unavailable' } }));
    });
    stubs.push(server);
    const url = await listenUrl(server);
    const controller = new AbortController();
    const r = await captureStderr(() => cmdWatch(
      { baseUrl: url, timeoutMs: 1000, json: true, signal: controller.signal },
      { values: { interval: '100' } },
    ), controller);
    assert.equal(r.result.exitCode, 0);
    assert.doesNotMatch(r.stderr, /[\x00-\x09\x0B-\x1F\x7F-\x9F]/);
    assert.match(r.stderr, /busy/);
    assert.equal(r.result.document.pollErrors, 1);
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
    await assert.rejects(pending, (err) => err instanceof CliError && err.exitCode === 130);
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
    // 与 apps/gateway/server.ts 对 TETHERBENCH_PORT 的约定一致：空串（compose/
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

  it('selftest preserves a pre-existing device and its session', async () => {
    const server = createGatewayServer();
    stubs.push(server);
    const baseUrl = await listenUrl(server);
    const requestContext = { baseUrl, timeoutMs: 5000 };
    const existingId = 'cli-selftest-' + process.pid;
    const existingSessionResult = await gatewayRequest(requestContext, 'POST', '/api/v1/devices', {
      id: existingId, name: 'Existing selftest device', capabilities: ['uart'],
    });
    assert.equal(existingSessionResult.status, 201);
    const existingSession = await gatewayRequest(requestContext, 'POST', '/api/v1/devices/' + existingId + '/sessions');
    assert.equal(existingSession.status, 201);
    const existingSessionId = existingSession.body?.id;
    if (typeof existingSessionId !== 'string') throw new Error('Gateway did not return a session id.');

    const calls: Array<{ method: string; path: string; body?: unknown }> = [];
    const result = await runSelftest({
      ...requestContext,
      json: true,
      send: (method, path, body) => {
        calls.push({ method, path, body });
        return gatewayRequest(requestContext, method, path, body);
      },
    });
    const registration = calls.find((call) => call.method === 'POST' && call.path === '/api/v1/devices'
      && (call.body as { id?: string } | undefined)?.id?.startsWith('cli-selftest-'));
    const selftestId = (registration?.body as { id?: string } | undefined)?.id;

    try {
      assert.equal(result.exitCode, 0);
      assert.equal(result.document.total, 31);
      assert.ok(typeof selftestId === 'string' && /^cli-selftest-[0-9a-f-]{36}$/.test(selftestId));
      assert.equal(calls.filter((call) => call.method === 'DELETE' && call.path === '/api/v1/devices/' + selftestId).length, 1,
        'selftest should delete its own device once and use a read-only postcondition');

      const devices = await gatewayRequest(requestContext, 'GET', '/api/v1/devices');
      assert.deepEqual(devices.body?.devices?.map((device: { id: string }) => device.id), [existingId]);
      assert.equal(devices.body?.devices?.[0]?.sessionActive, true);
      const exchange = await gatewayRequest(requestContext, 'POST', '/api/v1/sessions/' + existingSessionId + '/exchange', { data: 'still active' });
      assert.equal(exchange.status, 200);
      assert.equal(exchange.body?.data, 'still active');
    } finally {
      if (typeof selftestId === 'string') await gatewayRequest(requestContext, 'DELETE', '/api/v1/devices/' + selftestId);
      await gatewayRequest(requestContext, 'DELETE', '/api/v1/devices/' + existingId);
    }
  });

  for (const status of [200, 503]) {
    const fault = status === 200 ? 'a non-array devices field' : 'an HTTP error with a valid list';
    it('selftest rejects ' + fault + ' at both device checks', async () => {
      const server = createGatewayServer();
      stubs.push(server);
      const ctx = { baseUrl: await listenUrl(server), timeoutMs: 5000 };
      await gatewayRequest(ctx, 'POST', '/api/v1/devices', { id: 'other', name: 'Other device', capabilities: [] });
      const other = await gatewayRequest(ctx, 'POST', '/api/v1/devices/other/sessions');
      assert.equal(other.status, 201);

      const result = await runSelftest({
        ...ctx,
        json: true,
        send: async (method, path, body) => {
          const response = await gatewayRequest(ctx, method, path, body);
          if (method !== 'GET' || path !== '/api/v1/devices') return response;
          return status === 200 ? { ...response, body: { devices: {} } } : { ...response, status };
        },
      });

      assert.equal(result.exitCode, 1);
      const failures = result.document.steps.filter((step: { result: string }) => step.result === 'FAIL');
      assert.equal(failures.length, 2);
      assert.match(failures[0].step, /^device list shows/);
      assert.match(failures[1].step, /^deleted device is absent/);
      for (const failure of failures) assert.match(failure.detail, status === 200 ? /array/ : /503/);
      const health = await gatewayRequest(ctx, 'GET', '/api/v1/health');
      assert.equal(health.body?.devices, 1);
      assert.equal(health.body?.sessions, 1);
      assert.equal((await gatewayRequest(ctx, 'GET', '/api/v1/sessions/' + other.body?.id)).status, 200);
    });
  }

  it('selftest does not retry or leak a session when the first acquire fails', async () => {
    const server = createGatewayServer();
    stubs.push(server);
    const requestContext = { baseUrl: await listenUrl(server), timeoutMs: 5000 };
    let acquires = 0;
    const result = await runSelftest({
      ...requestContext,
      json: true,
      send: async (method, path, body) => {
        if (method === 'POST' && path.endsWith('/sessions') && ++acquires === 1) {
          throw new Error('First acquire failed before reaching the gateway');
        }
        return gatewayRequest(requestContext, method, path, body);
      },
    });

    const devices = await gatewayRequest(requestContext, 'GET', '/api/v1/devices');
    assert.equal(result.exitCode, 1);
    assert.deepEqual(devices.body?.devices?.map((device: { sessionActive: boolean }) => device.sessionActive), [false]);
    assert.equal(acquires, 1);
  });

  it('selftest does not unregister a device when a competing session blocks its force-release check', async () => {
    const server = createGatewayServer();
    stubs.push(server);
    const baseUrl = await listenUrl(server);
    const requestContext = { baseUrl, timeoutMs: 5000 };
    const calls: Array<{ method: string; path: string; body?: unknown }> = [];
    let successfulReleases = 0;
    let competingSessionId: string | undefined;
    const result = await runSelftest({
      ...requestContext,
      json: true,
      send: async (method, path, body) => {
        calls.push({ method, path, body });
        if (method === 'POST' && path.startsWith('/api/v1/devices/') && path.endsWith('/sessions')
          && successfulReleases === 2 && competingSessionId === undefined) {
          const competing = await gatewayRequest(requestContext, method, path, body);
          assert.equal(competing.status, 201);
          competingSessionId = competing.body?.id;
        }
        const response = await gatewayRequest(requestContext, method, path, body);
        if (method === 'DELETE' && path.startsWith('/api/v1/sessions/') && response.status === 200) successfulReleases += 1;
        return response;
      },
    });
    const registration = calls.find((call) => call.method === 'POST' && call.path === '/api/v1/devices'
      && (call.body as { id?: string } | undefined)?.id?.startsWith('cli-selftest-'));
    const selftestId = (registration?.body as { id?: string } | undefined)?.id;

    try {
      assert.equal(result.exitCode, 1);
      assert.ok(typeof selftestId === 'string');
      assert.ok(typeof competingSessionId === 'string');
      assert.equal(calls.filter((call) => call.method === 'DELETE' && call.path === '/api/v1/devices/' + selftestId).length, 0,
        'a failed acquire must not force-release another client session');
      const device = await gatewayRequest(requestContext, 'GET', '/api/v1/devices');
      const retained = device.body?.devices?.find((item: { id: string }) => item.id === selftestId);
      assert.equal(retained?.sessionActive, true);
      const exchange = await gatewayRequest(requestContext, 'POST', '/api/v1/sessions/' + competingSessionId + '/exchange', { data: 'other client' });
      assert.equal(exchange.status, 200);
      assert.equal(exchange.body?.data, 'other client');
    } finally {
      if (typeof selftestId === 'string') await gatewayRequest(requestContext, 'DELETE', '/api/v1/devices/' + selftestId);
    }
  });

  it('selftest cleans up only its last acquired session after an ambiguous release response', async () => {
    const server = createGatewayServer();
    stubs.push(server);
    const baseUrl = await listenUrl(server);
    const requestContext = { baseUrl, timeoutMs: 5000 };
    const calls: Array<{ method: string; path: string; body?: unknown }> = [];
    let selftestId: string | undefined;
    let ownedSessionId: string | undefined;
    let releaseReplies = 0;
    const result = await runSelftest({
      ...requestContext,
      json: true,
      send: async (method, path, body) => {
        calls.push({ method, path, body });
        if (method === 'DELETE' && ownedSessionId && path === '/api/v1/sessions/' + ownedSessionId) {
          releaseReplies += 1;
          if (releaseReplies === 1) return { status: 200, code: null, body: { released: true, id: ownedSessionId }, elapsedMs: 0 };
          if (releaseReplies === 2) return { status: 404, code: 'session_not_found', body: null, elapsedMs: 0 };
        }
        if (method === 'POST' && path === '/api/v1/devices') {
          selftestId = (body as { id?: string } | undefined)?.id;
        }
        const response = await gatewayRequest(requestContext, method, path, body);
        if (method === 'POST' && path.endsWith('/sessions') && response.status === 201 && !ownedSessionId) {
          ownedSessionId = response.body?.id;
        }
        return response;
      },
    });

    try {
      assert.equal(result.exitCode, 1, 'the server left the session active after a reported release');
      assert.ok(typeof selftestId === 'string');
      assert.ok(typeof ownedSessionId === 'string');
      assert.equal(releaseReplies, 3, 'the final cleanup retries the exact session id once');
      assert.equal(calls.filter((call) => call.method === 'DELETE' && call.path === '/api/v1/devices/' + selftestId).length, 0,
        'cleanup must not delete the device to release a session');
      const devices = await gatewayRequest(requestContext, 'GET', '/api/v1/devices');
      const retained = devices.body?.devices?.find((item: { id: string }) => item.id === selftestId);
      assert.equal(retained?.sessionActive, false, 'the exact owned session should be released');
    } finally {
      if (typeof selftestId === 'string') await gatewayRequest(requestContext, 'DELETE', '/api/v1/devices/' + selftestId);
    }
  });

  it('selftest rejects an empty session id without sending an ambiguous delete', async () => {
    const server = createGatewayServer();
    stubs.push(server);
    const baseUrl = await listenUrl(server);
    const requestContext = { baseUrl, timeoutMs: 5000 };
    const calls: Array<{ method: string; path: string; body?: unknown }> = [];
    let selftestId: string | undefined;
    const result = await runSelftest({
      ...requestContext,
      json: true,
      send: async (method, path, body) => {
        calls.push({ method, path, body });
        if (method === 'POST' && path === '/api/v1/devices') selftestId = (body as { id?: string } | undefined)?.id;
        const response = await gatewayRequest(requestContext, method, path, body);
        if (method === 'POST' && path.endsWith('/sessions') && response.status === 201) {
          return { ...response, body: response.body ? { ...response.body, id: '' } : null };
        }
        return response;
      },
    });

    try {
      assert.equal(result.exitCode, 1);
      assert.equal(result.document.steps.find((item: { step: string }) => item.step.startsWith('acquire session ->'))?.result, 'FAIL');
      assert.ok(typeof selftestId === 'string');
      assert.equal(calls.some((call) => call.method === 'DELETE' && call.path === '/api/v1/devices/' + selftestId), false,
        'a malformed acquire response must not trigger device-wide cleanup');
      assert.equal(calls.some((call) => call.method === 'DELETE' && call.path.startsWith('/api/v1/sessions/')), false,
        'the empty session id must not produce an ambiguous release request');
      const devices = await gatewayRequest(requestContext, 'GET', '/api/v1/devices');
      assert.equal(devices.body?.devices?.find((item: { id: string }) => item.id === selftestId)?.sessionActive, true);
    } finally {
      if (typeof selftestId === 'string') await gatewayRequest(requestContext, 'DELETE', '/api/v1/devices/' + selftestId);
    }
  });
});
