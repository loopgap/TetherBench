import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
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
  return {
    status: response.status,
    code: parsed?.error?.code ?? null,
    // 规范化：剥离随时间/随机性变化的字段，只比对语义。
    shape: normalize(parsed, path, method),
    nosniff: response.headers.get('x-content-type-options'),
    referrer: response.headers.get('referrer-policy'),
    cspSelf: (response.headers.get('content-security-policy') ?? '').startsWith("default-src 'self'"),
    allow: response.headers.get('allow'),
  };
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
      const diverged = flags?.statusOnly
        ? expected.status !== actual.status
        : expected.status !== actual.status
          || expected.code !== actual.code
          || JSON.stringify(expected.shape) !== JSON.stringify(actual.shape)
          || expected.nosniff !== actual.nosniff
          || expected.referrer !== actual.referrer
          || expected.cspSelf !== actual.cspSelf
          || (expected.allow ?? null) !== (actual.allow ?? null);
      if (diverged) {
        divergences.push({ case: name, method, path, reference: expected, target: actual });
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
});
