import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import net from 'node:net';
import { after, before, describe, it } from 'node:test';
import { createGatewayServer } from '../apps/gateway/server.mjs';

// 差分测试：把同一批输入分别喂给 Node 参考实现与一个移植实现，逐一比对
// 状态码、error.code、规范化响应体与安全头。固定向量（conformance.test.mjs）
// 只覆盖已知用例；差分测试用组合缺陷输入暴露"验证顺序"等语义分歧。
//
// 设 TETHERBENCH_DIFF_COMMAND / TETHERBENCH_DIFF_PORT 指向移植实现即可启用：
//   TETHERBENCH_DIFF_COMMAND='node' TETHERBENCH_DIFF_ARGS='gateway-go/...' ...
// 未设置时本文件退化为 Node-vs-Node 自检，验证差分装置本身正确（应零分歧）。
const vectors = JSON.parse(await readFile(new URL('../contracts/test-vectors/conformance.json', import.meta.url), 'utf8'));
const projectVersion = (await readFile(new URL('../VERSION', import.meta.url), 'utf8')).trim();

const diffCommand = process.env.TETHERBENCH_DIFF_COMMAND;
const diffArgs = (process.env.TETHERBENCH_DIFF_ARGS ?? '').split(' ').filter(Boolean);
const diffPort = Number(process.env.TETHERBENCH_DIFF_PORT ?? 4188);

let referenceUrl;
let referenceServer;
let targetUrl;
let targetChild;

async function startReference() {
  const instance = createGatewayServer({ heartbeatTimeoutMs: 30_000, sweepIntervalMs: 200 });
  await new Promise((resolve, reject) => {
    instance.once('error', reject);
    instance.listen(0, '127.0.0.1', resolve);
  });
  return { instance, url: `http://127.0.0.1:${instance.address().port}` };
}

async function startTarget() {
  const child = spawn(diffCommand, diffArgs, {
    cwd: process.cwd(),
    env: { ...process.env, TETHERBENCH_PORT: String(diffPort) },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const url = `http://127.0.0.1:${diffPort}`;
  for (let attempt = 1; attempt <= 100; attempt += 1) {
    if (child.exitCode !== null) {
      throw new Error(`target exited early (code ${child.exitCode}) — check TETHERBENCH_DIFF_COMMAND/ARGS`);
    }
    try {
      const response = await fetch(new URL('/api/v1/health', url));
      if (response.ok) return { child, url };
    } catch {
      // 尚未就绪
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`target at ${url} never became healthy`);
}

async function probe(baseUrl, path, { method = 'GET', body, raw, headers } = {}) {
  const response = await fetch(new URL(path, baseUrl), {
    method,
    headers: raw === undefined && body === undefined ? headers : { 'Content-Type': 'application/json', ...headers },
    body: raw !== undefined ? raw : body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  let parsed = null;
  if (text.length) {
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = { __unparseable: true };
    }
  }
  const shape = normalize(parsed, path, method);
  return {
    status: response.status,
    code: parsed?.error?.code ?? null,
    // 规范化：剥离随时间/随机性变化的字段，只比对语义。
    shape,
    // 逐字节比对仅在响应不含时间戳/随机会话 ID 时有意义（见 bytesComparable）。
    raw: text,
    contentLength: response.headers.get('content-length'),
    nosniff: response.headers.get('x-content-type-options'),
    referrer: response.headers.get('referrer-policy'),
    cspSelf: (response.headers.get('content-security-policy') ?? '').startsWith("default-src 'self'"),
    allow: response.headers.get('allow'),
  };
}

// 归一化后不含占位符的响应可以逐字节比对——JSON.parse 会吞掉尾随空白、
// 编码差异等"解析后不可见"的分歧，故对确定性响应额外做字节级比较。
function bytesComparable(shape) {
  return !JSON.stringify(shape ?? null).includes('<timestamp>')
    && !JSON.stringify(shape ?? null).includes('<session-id>');
}

// 原始套接字请求：fetch/undici 禁止重复头与畸形请求行，只有裸 socket 能发。
function rawRequest(port, requestText) {
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, '127.0.0.1', () => socket.write(requestText));
    let data = '';
    socket.setEncoding('latin1');
    socket.on('data', (chunk) => { data += chunk; });
    socket.on('end', () => resolve(data));
    socket.on('error', reject);
    setTimeout(() => { socket.destroy(); resolve(data); }, 4000);
  });
}

function rawStatusAndBody(responseText) {
  const status = Number((responseText.match(/^HTTP\/[\d.]+ (\d{3})/) ?? [])[1]);
  const separator = responseText.indexOf('\r\n\r\n');
  return { status, body: separator === -1 ? '' : responseText.slice(separator + 4) };
}

function truncate(text) {
  return text.length > 300 ? `${text.slice(0, 300)}…(${text.length} bytes)` : text;
}

function portOf(baseUrl) {
  return Number(new URL(baseUrl).port);
}

// 取真实（未归一化）响应体：probe() 会把会话 ID 归一化成占位符，
// 但原始套接字测试需要真实 ID 才能拼出请求行。
async function fetchJson(baseUrl, path, { method = 'GET', body } = {}) {
  const response = await fetch(new URL(path, baseUrl), {
    method,
    headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  return { status: response.status, value: text ? JSON.parse(text) : null };
}

// 归一化易变字段，使两个实现的响应可逐字节比较。
function normalize(value, path, method) {
  if (value === null || value === undefined) return null;
  if (Array.isArray(value)) return value.map((item) => normalize(item, path, method));
  if (typeof value !== 'object') return value;
  const out = {};
  for (const [key, item] of Object.entries(value)) {
    if (key === 'lastSeenAt' || key === 'createdAt') {
      out[key] = typeof item === 'string' ? '<timestamp>' : item;
    } else if (key === 'id' && method === 'POST' && path.endsWith('/sessions')) {
      out[key] = '<session-id>';
    } else if (key === 'version') {
      out[key] = item;
    } else {
      out[key] = normalize(item, path, method);
    }
  }
  return out;
}

// 组合缺陷语料：每条都可能在"先校验哪个字段"上产生分歧。
// 差分测试的价值正在于此——两个实现对同一缺陷可能返回不同 error.code。
// 第四项可选 {statusOnly: true}：契约明确允许多种合规实现时只比对状态码
// （见 contracts/gateway-conformance.md "畸形百分号编码的例外"）。
const CORPUS = [
  ['valid-device', 'POST', '/api/v1/devices', { body: { ...vectors.device, id: 'diff-valid' } }],
  ['id-and-name-bad', 'POST', '/api/v1/devices', { body: { id: '../bad', name: '', capabilities: [] } }],
  ['id-bad-name-ok', 'POST', '/api/v1/devices', { body: { id: '../bad', name: 'ok', capabilities: [] } }],
  ['id-ok-name-bad', 'POST', '/api/v1/devices', { body: { id: 'ok-id', name: '', capabilities: [] } }],
  ['id-ok-cap-bad', 'POST', '/api/v1/devices', { body: { id: 'ok-id2', name: 'ok', capabilities: ['BAD'] } }],
  ['name-and-cap-bad', 'POST', '/api/v1/devices', { body: { id: 'ok-id3', name: '', capabilities: ['BAD'] } }],
  ['dup-and-too-many-cap', 'POST', '/api/v1/devices', { body: { id: 'ok-id4', name: 'ok', capabilities: [...Array(17).keys()].map((n) => `c${n % 3}`) } }],
  ['array-body', 'POST', '/api/v1/devices', { body: [1, 2, 3] }],
  ['null-body', 'POST', '/api/v1/devices', { raw: 'null' }],
  ['empty-body', 'POST', '/api/v1/devices', { raw: '' }],
  ['broken-json', 'POST', '/api/v1/devices', { raw: '{"id": ' }],
  ['wrong-content-type', 'POST', '/api/v1/devices', { raw: JSON.stringify(vectors.device), headers: { 'Content-Type': 'text/plain' } }],
  ['proto-pollution', 'POST', '/api/v1/devices', { raw: '{"__proto__":{"polluted":true},"id":"../x","name":"p","capabilities":[]}' }],
  ['exchange-missing-session', 'POST', '/api/v1/sessions/nonexistent/exchange', { body: { data: 'x' } }],
  ['exchange-data-not-string', 'POST', '/api/v1/sessions/x/exchange', { body: { data: 42 } }],
  ['heartbeat-missing-device', 'POST', '/api/v1/devices/ghost/heartbeat', { body: {} }],
  ['delete-missing-device', 'DELETE', '/api/v1/devices/ghost', {}],
  ['sessions-missing-device', 'POST', '/api/v1/devices/ghost/sessions', {}],
  ['delete-missing-session', 'DELETE', '/api/v1/sessions/ghost', {}],
  ['unknown-path', 'GET', '/api/v1/nope', {}],
  ['method-not-allowed', 'DELETE', '/api/v1/devices', {}],
  ['bad-percent-encoding', 'POST', '/api/v1/devices/%E0%A4%A/heartbeat', { body: {} }, { statusOnly: true }],
  ['oversize-name', 'POST', '/api/v1/devices', { body: { ...vectors.device, id: 'diff-big', name: 'x'.repeat(20_000) } }],

  // --- 回归语料：以下每条都对应一个曾被差分测试漏掉的真实分歧 ---
  // H3：错误媒体类型 + 超限界。校验顺序决定 415 还是 413。
  ['wrong-ct-oversize', 'POST', '/api/v1/devices', {
    raw: JSON.stringify({ ...vectors.device, id: 'diff-ct', name: 'x'.repeat(20_000) }),
    headers: { 'Content-Type': 'text/plain' },
  }],
  // H4：设备名长度须按裁剪后的值校验（存储的就是裁剪后的值）。
  ['name-pad-raw67-trim63', 'POST', '/api/v1/devices', { body: { id: 'diff-pad', name: `  ${'n'.repeat(63)}  `, capabilities: [] } }],
  ['name-pad-raw65-trim1', 'POST', '/api/v1/devices', { body: { id: 'diff-pad2', name: `${' '.repeat(64)}A`, capabilities: [] } }],
  ['name-spaces-64', 'POST', '/api/v1/devices', { body: { id: 'diff-pad3', name: ' '.repeat(64), capabilities: [] } }],
  // M6：U+FEFF 属 JS trim 的空白集，但不属 Go strings.TrimSpace。
  ['name-bom-wrap', 'POST', '/api/v1/devices', { body: { id: 'diff-bom', name: '﻿ab﻿', capabilities: [] } }],
  ['name-nbsp-wrap', 'POST', '/api/v1/devices', { body: { id: 'diff-nbsp', name: ' ab ', capabilities: [] } }],
  // M3(b)：合法十六进制但非法 UTF-8 的转义（与畸形十六进制不同，两者都到得了应用层）。
  ['invalid-utf8-escape-fffe', 'DELETE', '/api/v1/devices/%FF%FE', {}],
  ['invalid-utf8-escape-overlong', 'DELETE', '/api/v1/devices/%C0%80', {}],
  ['invalid-utf8-escape-surrogate', 'DELETE', '/api/v1/devices/%ED%A0%80', {}],
  ['valid-utf8-escape-cjk', 'DELETE', '/api/v1/devices/%E4%B8%AD', {}],
  ['encoded-slash-segment', 'DELETE', '/api/v1/devices/a%2Fb', {}],
  // M2：URL 点段规范化（RFC 3986）。方向是 fail-closed，但必须一致。
  ['dot-segment-static', 'GET', '/./app.js', {}],
  ['dot-segment-api', 'GET', '/./api/v1/health', {}],
  ['dot-segment-mid', 'GET', '/api/v1/./health', {}],
  ['double-slash-api', 'GET', '/api/v1//health', {}],
  ['trailing-slash-static', 'GET', '/app.js/', {}],
  // M1：Allow 只能列真正可用的方法。/api/v1/health 无 POST 路由，广告 POST 会让
  // Allow 与实际 404/405 自相矛盾（Node 与 Go 曾一起错，差分因两边同错而漏过）。
  ['put-health-allow', 'PUT', '/api/v1/health', {}],
  ['post-health-not-advertised', 'POST', '/api/v1/health', {}],
  ['put-devices-allow', 'PUT', '/api/v1/devices', {}],
  ['get-device-path-allow', 'GET', '/api/v1/devices/some-id', {}],
  // H1：超限体必须在所有端点返回 413，包括忽略请求体的那些；且不得零字节断链。
  ['oversize-body-bodyless-heartbeat', 'POST', '/api/v1/devices/ghost/heartbeat', {
    raw: 'x'.repeat(20_480),
  }],
  ['oversize-body-bodyless-delete', 'DELETE', '/api/v1/devices/ghost', {
    raw: 'x'.repeat(20_480),
  }],
  ['oversize-body-unknown-path', 'POST', '/api/v1/nope', { raw: 'x'.repeat(20_480) }],
  ['oversize-body-wrong-method', 'DELETE', '/api/v1/devices', { raw: 'x'.repeat(20_480) }],
  // 字节级：仅对**状态无关**的错误信封做逐字节比对，抓尾随换行等解析后不可见的
  // 分歧。health / devices 列表的字节会随前面语料的注册结果而变（而注册成功率本身
  // 正是被测分歧之一），故不做字节比对——那两个端点的形状比对由各自专项用例覆盖。
  ['not-found-envelope-bytes', 'GET', '/api/v1/definitely-not-a-route', {}],
  ['method-not-allowed-envelope-bytes', 'DELETE', '/api/v1/devices', {}],
];

describe(`Gateway differential (${diffCommand ? 'reference vs port' : 'reference self-check'})`, () => {
  before(async () => {
    ({ instance: referenceServer, url: referenceUrl } = await startReference());
    if (diffCommand) {
      ({ child: targetChild, url: targetUrl } = await startTarget());
    } else {
      // 无外部目标：对同一参考实现起第二个实例，验证差分装置零误报。
      const second = await startReference();
      targetChild = null;
      targetUrl = second.url;
      // 复用 referenceServer 变量保存第二实例以便清理。
      globalThis.__secondReference = second.instance;
    }
  });

  after(async () => {
    const second = globalThis.__secondReference;
    if (second?.listening) {
      second.closeAllConnections?.();
      await new Promise((resolve) => second.close(resolve));
    }
    if (referenceServer?.listening) {
      referenceServer.closeAllConnections?.();
      await new Promise((resolve) => referenceServer.close(resolve));
    }
    if (targetChild && targetChild.exitCode === null) {
      targetChild.kill('SIGTERM');
      await new Promise((resolve) => setTimeout(resolve, 300));
      if (targetChild.exitCode === null) targetChild.kill('SIGKILL');
    }
  });

  it('produces identical observable responses for every corpus input', async () => {
    const divergences = [];
    // 语料顺序敏感（含注册/删除），两实现必须按同一顺序收到同一序列。
    for (const [name, method, path, options, flags] of CORPUS) {
      const expected = await probe(referenceUrl, path, { method, ...options });
      const actual = await probe(targetUrl, path, { method, ...options });
      // 契约允许多种合规实现时只比状态码；否则逐字段比对。
      let diverged;
      if (flags?.statusOnly) {
        diverged = expected.status !== actual.status;
      } else {
        diverged = expected.status !== actual.status
          || expected.code !== actual.code
          || JSON.stringify(expected.shape) !== JSON.stringify(actual.shape)
          || expected.nosniff !== actual.nosniff
          || expected.referrer !== actual.referrer
          || expected.cspSelf !== actual.cspSelf
          || (expected.allow ?? null) !== (actual.allow ?? null);
        // 确定性响应额外逐字节比对：JSON.parse 容忍尾随空白与编码差异，
        // 字节级比较才能抓到（曾漏掉 Go 每个 JSON 响应多一个 \n）。
        if (!diverged && bytesComparable(expected.shape)) {
          diverged = expected.raw !== actual.raw;
        }
      }
      if (diverged) {
        divergences.push({
          case: name,
          method,
          path,
          reference: { ...expected, raw: truncate(expected.raw) },
          target: { ...actual, raw: truncate(actual.raw) },
        });
      }
    }
    // 语料会注册若干设备且故意不删除（删除本身也是被测语义之一）。清理两侧，
    // 使本套件可与其他套件共享同一网关而不留下脏状态。
    for (const base of [referenceUrl, targetUrl]) {
      const listed = await probe(base, '/api/v1/devices');
      for (const device of listed.shape?.devices ?? []) {
        if (String(device.id).startsWith('diff-')) {
          await probe(base, `/api/v1/devices/${encodeURIComponent(device.id)}`, { method: 'DELETE' });
        }
      }
    }

    assert.deepEqual(
      divergences.map((entry) => `${entry.case}: ref=${entry.reference.status}/${entry.reference.code} target=${entry.target.status}/${entry.target.code}`),
      [],
      `${divergences.length} divergence(s):\n${JSON.stringify(divergences, null, 2)}`,
    );
  });

  it('agrees on the full lifecycle including ordering of list results', async () => {
    // 注册两个设备，比对列表顺序语义（Node Map 为插入序）。
    const ids = ['diff-order-b', 'diff-order-a'];
    for (const id of ids) {
      await probe(referenceUrl, '/api/v1/devices', { method: 'POST', body: { ...vectors.device, id } });
      await probe(targetUrl, '/api/v1/devices', { method: 'POST', body: { ...vectors.device, id } });
    }
    const refList = await probe(referenceUrl, '/api/v1/devices');
    const targetList = await probe(targetUrl, '/api/v1/devices');
    assert.deepEqual(
      refList.shape.devices.map((device) => device.id),
      targetList.shape.devices.map((device) => device.id),
      'device list ordering diverges',
    );
    for (const id of ids) {
      await probe(referenceUrl, `/api/v1/devices/${id}`, { method: 'DELETE' });
      await probe(targetUrl, `/api/v1/devices/${id}`, { method: 'DELETE' });
    }
  });

  it('reports the same health version from VERSION', async () => {
    const refHealth = await probe(referenceUrl, '/api/v1/health');
    const targetHealth = await probe(targetUrl, '/api/v1/health');
    assert.equal(refHealth.shape.version, projectVersion);
    assert.equal(targetHealth.shape.version, refHealth.shape.version, 'version must come from VERSION in both');
    assert.equal(targetHealth.shape.state, 'prototype');
  });

  // 以下两项 fetch/undici 结构上无法表达，必须用原始套接字：
  // - 重复 Origin 头（undici 禁止重复设置该头）
  // - 服务器 panic/崩溃导致的零字节响应（fetch 抛异常而非给出状态码）

  it('rejects a duplicated Origin header the same way (no fail-open)', async () => {
    const good = new URL(referenceUrl).origin;
    const request = [
      'GET /api/v1/health HTTP/1.1',
      `Host: 127.0.0.1:${portOf(referenceUrl)}`,
      `Origin: ${good}`,
      'Origin: https://evil.invalid',
      'Connection: close',
      '',
      '',
    ].join('\r\n');

    const ref = rawStatusAndBody(await rawRequest(portOf(referenceUrl), request));
    const target = rawStatusAndBody(await rawRequest(portOf(targetUrl), request.replace(`127.0.0.1:${portOf(referenceUrl)}`, `127.0.0.1:${portOf(targetUrl)}`)));

    assert.equal(ref.status, 403, 'reference must fail closed on a duplicated Origin');
    assert.equal(target.status, ref.status, `duplicate-Origin divergence: reference ${ref.status}, target ${target.status} (fail-open is a security defect)`);
  });

  it('answers a non-object exchange body on a live session with 400, not an empty response', async () => {
    const results = {};
    for (const [label, base] of [['reference', referenceUrl], ['target', targetUrl]]) {
      const id = `diff-panic-${label}`;
      await fetchJson(base, '/api/v1/devices', { method: 'POST', body: { ...vectors.device, id } });
      const acquired = await fetchJson(base, `/api/v1/devices/${id}/sessions`, { method: 'POST' });
      assert.equal(acquired.status, 201, `${label}: setup must acquire a session`);
      const sessionId = acquired.value.id;

      // 会话存活 + 顶层非对象 JSON：未加保护的类型断言会在此 panic。
      const body = '[1,2]';
      const request = [
        `POST /api/v1/sessions/${sessionId}/exchange HTTP/1.1`,
        `Host: 127.0.0.1:${portOf(base)}`,
        'Content-Type: application/json',
        `Content-Length: ${Buffer.byteLength(body)}`,
        'Connection: close',
        '',
        body,
      ].join('\r\n');

      const raw = await rawRequest(portOf(base), request);
      const parsed = rawStatusAndBody(raw);
      results[label] = { status: parsed.status, body: parsed.body.slice(0, 120), bytes: raw.length };

      await fetchJson(base, `/api/v1/sessions/${sessionId}`, { method: 'DELETE' });
      await fetchJson(base, `/api/v1/devices/${id}`, { method: 'DELETE' });
    }

    assert.equal(results.reference.status, 400, 'reference must answer 400 invalid_data');
    assert.ok(results.reference.bytes > 0, 'reference must send a response');
    assert.equal(
      results.target.status,
      results.reference.status,
      `exchange non-object body divergence: reference ${results.reference.status} vs target ${results.target.status}; `
      + `target sent ${results.target.bytes} byte(s) — zero bytes means a panic/aborted connection, not an error response`,
    );
    assert.ok(results.target.bytes > 0, 'target must send an error response, not an empty reply');
  });
});
