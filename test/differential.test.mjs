import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import net from 'node:net';
import { after, before, describe, it } from 'node:test';
import { createGatewayServer } from '../apps/gateway/server.ts';
import { exchangeAfterRevocation } from './pending-exchange.mjs';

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
    cacheControl: response.headers.get('cache-control'),
    corp: response.headers.get('cross-origin-resource-policy'),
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
// error 时 resolve 已收到的数据而非 reject：畸形输入下服务端常在写完响应后紧跟
// RST（对端还在灌超大头部时尤其如此），此时响应字节是完整有效的，测试要判定的
// 正是"有没有状态行"，一个尾部 RST 不该让用例失败。
function rawRequest(port, requestText) {
  return new Promise((resolve) => {
    const socket = net.connect(port, '127.0.0.1', () => socket.write(requestText));
    let data = '';
    socket.setEncoding('latin1');
    socket.on('data', (chunk) => { data += chunk; });
    // error 必须有监听器（否则 Node 抛出未捕获异常），但不在其上 resolve：
    // 畸形输入下服务端写完响应后常紧跟 RST，而 RST 可能先于响应数据到达。
    // 以 close 为终止事件——它在 end/error 之后触发，此时字节已收齐。
    socket.on('error', () => {});
    socket.on('close', () => resolve(data));
    setTimeout(() => { socket.destroy(); resolve(data); }, 4000);
  });
}

function rawExchange(port, requestText, timeoutMs = 4000) {
  return new Promise((resolve) => {
    const socket = net.connect(port, '127.0.0.1');
    let data = '';
    let timedOut = false;
    socket.setEncoding('latin1');
    socket.on('connect', () => socket.write(requestText));
    socket.on('data', (chunk) => { data += chunk; });
    socket.on('error', () => {});
    const timer = setTimeout(() => {
      timedOut = true;
      socket.destroy();
    }, timeoutMs);
    socket.on('close', () => {
      clearTimeout(timer);
      resolve({ data, closed: !timedOut });
    });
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
  ['capabilities-at-limit', 'POST', '/api/v1/devices', {
    body: {
      ...vectors.device,
      id: 'diff-cap-limit',
      capabilities: Array.from(
        { length: vectors.limits.maxCapabilities },
        (_, index) => 'cap' + index,
      ),
    },
  }],
  ['too-many-unique-capabilities', 'POST', '/api/v1/devices', {
    body: { ...vectors.invalid.tooManyCapabilities, id: 'diff-cap-over' },
  }],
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
  // ECMAScript trim 不裁 U+0085/NEL，Go 必须存储与 Node 相同的原字符串。
  ['name-nel-wrap', 'POST', '/api/v1/devices', {
    body: { id: 'diff-nel', name: vectors.nameTrim.nelWrapped.input, capabilities: [] },
  }],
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

  // --- 回归语料：JSON 解析边界（见契约"JSON 解析的边界语义"）---
  // M1：扁平但含 64 个空数组的 JSON（累计容器数 66，嵌套深度仅 2）。曾有的 Rust
  // 缺陷把深度计数器实现成"只增不减"，于是它数的是累计容器总数——这条会被误判
  // invalid_json，而 Node/Go 正常 201。修复后三者一致 201。
  ['json-flat-64-containers', 'POST', '/api/v1/devices', {
    raw: `{"id":"diff-flat","name":"n","capabilities":["swd"],"pad":[${'[],'.repeat(63)}[]]}`,
  }],
  // M3：孤立代理项 \ud800。三实现都 201，但回显的 name 字节不同（Node 保留为
  // "\ud800" 转义，Go/Rust 替换为 U+FFFD）——契约判为合规差异，故 statusOnly。
  ['json-lone-surrogate', 'POST', '/api/v1/devices', {
    raw: '{"id":"diff-surr","name":"\\ud800x","capabilities":[]}',
  }, { statusOnly: true }],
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
          || expected.cacheControl !== actual.cacheControl
          || expected.corp !== actual.corp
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
      const referenceRegistration = await probe(referenceUrl, '/api/v1/devices', {
        method: 'POST', body: { ...vectors.device, id },
      });
      const targetRegistration = await probe(targetUrl, '/api/v1/devices', {
        method: 'POST', body: { ...vectors.device, id },
      });
      assert.deepEqual(targetRegistration.shape, referenceRegistration.shape,
        `registration response diverges for ${id}`);
    }
    const refList = await probe(referenceUrl, '/api/v1/devices');
    const targetList = await probe(targetUrl, '/api/v1/devices');
    assert.deepEqual(
      refList.shape.devices.map((device) => device.id),
      targetList.shape.devices.map((device) => device.id),
      'device list ordering diverges',
    );

    const activeId = ids[0];
    const referenceHeartbeat = await probe(referenceUrl, `/api/v1/devices/${activeId}/heartbeat`, { method: 'POST' });
    const targetHeartbeat = await probe(targetUrl, `/api/v1/devices/${activeId}/heartbeat`, { method: 'POST' });
    assert.deepEqual(targetHeartbeat.shape, referenceHeartbeat.shape,
      'inactive-device heartbeat response diverges from registration shape');
    assert.equal(targetHeartbeat.shape.sessionActive, false);

    const referenceSession = await probe(referenceUrl, `/api/v1/devices/${activeId}/sessions`, { method: 'POST' });
    const targetSession = await probe(targetUrl, `/api/v1/devices/${activeId}/sessions`, { method: 'POST' });
    assert.deepEqual(targetSession.shape, referenceSession.shape, 'session creation response diverges');

    for (const [baseUrl, session] of [
      [referenceUrl, JSON.parse(referenceSession.raw)],
      [targetUrl, JSON.parse(targetSession.raw)],
    ]) {
      const exchange = await probe(baseUrl, `/api/v1/sessions/${session.id}/exchange`, {
        method: 'POST', body: { data: vectors.exchange.loneSurrogate },
      });
      assert.equal(exchange.status, 200);
      assert.equal(exchange.shape.byteLength, 3);
      assert.ok([vectors.exchange.loneSurrogate, '\ufffd'].includes(exchange.shape.data),
        'Gateway may preserve an unpaired surrogate or replace it with U+FFFD');
      const lineSeparators = await probe(baseUrl, `/api/v1/sessions/${session.id}/exchange`, {
        method: 'POST', body: { data: vectors.exchange.lineSeparators },
      });
      assert.equal(lineSeparators.status, 200);
      assert.equal(lineSeparators.shape.data, vectors.exchange.lineSeparators);
      assert.equal(lineSeparators.shape.byteLength, Buffer.byteLength(vectors.exchange.lineSeparators, 'utf8'));
    }

    const referenceActiveHeartbeat = await probe(referenceUrl, `/api/v1/devices/${activeId}/heartbeat`, { method: 'POST' });
    const targetActiveHeartbeat = await probe(targetUrl, `/api/v1/devices/${activeId}/heartbeat`, { method: 'POST' });
    assert.deepEqual(targetActiveHeartbeat.shape, referenceActiveHeartbeat.shape,
      'active-device heartbeat response diverges from registration shape');
    assert.equal(targetActiveHeartbeat.shape.sessionActive, true);

    for (const id of ids) {
      await probe(referenceUrl, `/api/v1/devices/${id}`, { method: 'DELETE' });
      await probe(targetUrl, `/api/v1/devices/${id}`, { method: 'DELETE' });
    }
  });

  it('agrees on rejecting pending exchanges after session or device removal', async () => {
    const vector = vectors.exchangeSessionRevocation;
    for (const action of vector.actions) {
      const results = [];
      for (const base of [referenceUrl, targetUrl]) {
        const id = `pending-${randomUUID().slice(0, 8)}`;
        assert.equal((await probe(base, '/api/v1/devices', { method: 'POST',
          body: { ...vectors.device, id } })).status, 201);
        try {
          const acquired = await probe(base, `/api/v1/devices/${id}/sessions`, { method: 'POST' });
          assert.equal(acquired.status, 201);
          const sessionId = JSON.parse(acquired.raw).id;
          const result = await exchangeAfterRevocation(base, sessionId, vector.data, async () => {
            const path = action === 'release-session' ? `/api/v1/sessions/${sessionId}` : `/api/v1/devices/${id}`;
            assert.equal((await probe(base, path, { method: 'DELETE' })).status, 200);
          });
          assert.equal(result.status, vector.status, `${base} ${action}`);
          assert.equal(result.body.error.code, vector.errorCode, `${base} ${action}`);
          assert.equal((await probe(base, `/api/v1/sessions/${sessionId}`)).status, 404);
          results.push(result);
        } finally { await probe(base, `/api/v1/devices/${id}`, { method: 'DELETE' }); }
      }
      assert.deepEqual(results[0], results[1], action);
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

  // 裸套接字用例统一按 base 构造请求：绝不能用字符串 replace 把一个 base 的请求
  // 改写到另一个 base——replace 只替换首个匹配（Host 行），Origin 头会残留参考端口，
  // 于是两边都因"Origin 非法"而 403，假通过（这个假阴性曾让 H2 逃逸整轮审查）。
  const rawRequestFor = (baseUrl, build) => {
    const port = portOf(baseUrl);
    const origin = new URL(baseUrl).origin;
    return build({ port, origin }).join('\r\n');
  };

  it('rejects a duplicated Origin header the same way (no fail-open)', async () => {
    // 恶意 Origin 放第二个头：只查第一个的实现会 fail-open 放行（CSRF 绕过）。
    const build = ({ port, origin }) => [
      'GET /api/v1/health HTTP/1.1',
      `Host: 127.0.0.1:${port}`,
      `Origin: ${origin}`,
      'Origin: https://evil.invalid',
      'Connection: close',
      '',
      '',
    ];

    const ref = rawStatusAndBody(await rawRequest(portOf(referenceUrl), rawRequestFor(referenceUrl, build)));
    const target = rawStatusAndBody(await rawRequest(portOf(targetUrl), rawRequestFor(targetUrl, build)));

    assert.equal(ref.status, 403, 'reference must fail closed on a duplicated Origin');
    assert.equal(target.status, ref.status, `duplicate-Origin divergence: reference ${ref.status}, target ${target.status} (fail-open is a security defect)`);
  });

  it('rejects a duplicated Host header the same way (no DNS-rebinding bypass)', async () => {
    // RFC 9112 §3.2：HTTP/1.1 必须恰好一个 Host。取首个放行会让
    // "Host: 127.0.0.1:<port>" + "Host: evil.invalid" 绕过白名单。
    const build = ({ port }) => [
      'GET /api/v1/health HTTP/1.1',
      `Host: 127.0.0.1:${port}`,
      'Host: evil.invalid',
      'Connection: close',
      '',
      '',
    ];
    const ref = rawStatusAndBody(await rawRequest(portOf(referenceUrl), rawRequestFor(referenceUrl, build)));
    const target = rawStatusAndBody(await rawRequest(portOf(targetUrl), rawRequestFor(targetUrl, build)));
    assert.equal(ref.status, 400, 'reference must reject a duplicated Host with 400');
    assert.equal(target.status, ref.status, `duplicate-Host divergence: reference ${ref.status}, target ${target.status} (accepting the first Host is a DNS-rebinding bypass)`);
  });

  it('honors Connection: close in repeated fields and comma-separated options', async () => {
    for (const [label, baseUrl] of [['reference', referenceUrl], ['target', targetUrl]]) {
      const headerForms = [
        [`Connection: ${vectors.connectionClose.single}`],
        vectors.connectionClose.fields.map((value) => `Connection: ${value}`),
        [`Connection: ${vectors.connectionClose.combined}`],
      ];
      for (const headers of headerForms) {
        const request = [
          'GET /api/v1/health HTTP/1.1',
          `Host: 127.0.0.1:${portOf(baseUrl)}`,
          ...headers,
          '',
          'GET /api/v1/devices HTTP/1.1',
          `Host: 127.0.0.1:${portOf(baseUrl)}`,
          '',
          '',
        ].join('\r\n');
        const { data, closed } = await rawExchange(portOf(baseUrl), request);
        const statuses = [...data.matchAll(/HTTP\/1\.[01] (\d{3})/g)].map((match) => Number(match[1]));
        assert.deepEqual(statuses, [200], `${label}: valid request with Connection: close must get one response, got ${JSON.stringify(statuses)}`);
        assert.match(data.split('\r\n\r\n', 1)[0], /connection:\s*close/i,
          `${label}: response must advertise connection close`);
        assert.equal(closed, true, `${label}: connection must close after the first response`);
      }
    }
  });

  it('rejects whitespace between a header field name and its colon in every Gateway', async () => {
    const malformed = vectors.malformedHeaders.whitespaceBeforeColon;
    const build = ({ port }) => [
      'GET /api/v1/health HTTP/1.1',
      `${malformed.fieldName}: 127.0.0.1:${port}`,
      'Connection: close',
      '',
      '',
    ];
    const ref = rawStatusAndBody(await rawRequest(portOf(referenceUrl), rawRequestFor(referenceUrl, build)));
    const target = rawStatusAndBody(await rawRequest(portOf(targetUrl), rawRequestFor(targetUrl, build)));
    assert.equal(ref.status, malformed.status, 'reference must reject whitespace before the header colon');
    assert.equal(target.status, ref.status,
      `header-name divergence: reference ${ref.status}, target ${target.status}`);
  });

  it('rejects malformed Content-Length syntax with statusOnly transport comparison', { timeout: 15_000 }, async () => {
    const requestFor = (baseUrl, value) => [
      'GET /api/v1/health HTTP/1.1',
      `Host: 127.0.0.1:${portOf(baseUrl)}`,
      `Content-Length: ${value}`,
      'Connection: close',
      '',
      '',
    ].join('\r\n');
    const checkClosedBadRequest = (result, label) => {
      assert.ok(result.closed, `${label}: malformed framing must close the connection`);
      const status = Number((result.data.match(/^HTTP\/1\.[01] (\d{3})/) ?? [])[1]);
      assert.equal(status, vectors.malformedContentLength.status, `${label}: expected transport 400`);
      assert.match(result.data.split('\r\n\r\n', 1)[0], /connection:\s*close/i,
        `${label}: the rejected framing must not leave a reusable connection`);
    };

    for (const malformed of vectors.malformedContentLength.invalidValues) {
      const [ref, target] = await Promise.all([
        rawExchange(portOf(referenceUrl), requestFor(referenceUrl, malformed.value)),
        rawExchange(portOf(targetUrl), requestFor(targetUrl, malformed.value)),
      ]);
      checkClosedBadRequest(ref, `reference ${malformed.name}`);
      checkClosedBadRequest(target, `target ${malformed.name}`);
      // Parser-layer error bodies vary by stack, so this is statusOnly plus the
      // framing requirement that both implementations close the connection.
      assert.equal(
        Number((ref.data.match(/^HTTP\/1\.[01] (\d{3})/) ?? [])[1]),
        Number((target.data.match(/^HTTP\/1\.[01] (\d{3})/) ?? [])[1]),
        `${malformed.name}: reference and target status must match`,
      );
    }

    const validRequests = await Promise.all([
      rawExchange(portOf(referenceUrl), requestFor(referenceUrl, vectors.malformedContentLength.validOuterOws)),
      rawExchange(portOf(targetUrl), requestFor(targetUrl, vectors.malformedContentLength.validOuterOws)),
    ]);
    for (const [label, result] of [['reference', validRequests[0]], ['target', validRequests[1]]]) {
      assert.ok(result.closed, `${label}: valid OWS request must close cleanly`);
      assert.equal(Number((result.data.match(/^HTTP\/1\.[01] (\d{3})/) ?? [])[1]), 200,
        `${label}: HTTP OWS around decimal digits must be accepted`);
    }
  });

  it('matches Origin to each request Host, including empty Origin rejection', async () => {
    for (const host of vectors.originBoundary.hosts) {
      const otherHost = vectors.originBoundary.hosts.find((candidate) => candidate !== host);
      for (const base of [referenceUrl, targetUrl]) {
        for (const originHost of ['', 'null', otherHost, host]) {
          const origin = originHost === '' || originHost === 'null' ? originHost : `http://${originHost}:${portOf(base)}`;
          const response = rawStatusAndBody(await rawRequest(portOf(base), [
            'GET /api/v1/health HTTP/1.1', `Host: ${host}:${portOf(base)}`, `Origin: ${origin}`,
            'Connection: close', '', '',
          ].join('\r\n')));
          assert.equal(response.status, originHost === host ? 200 : vectors.originBoundary.status, `${base}: ${host} / ${origin}`);
          if (originHost !== host) assert.match(response.body, new RegExp(vectors.originBoundary.errorCode));
        }
      }
    }
  });

  it('never executes a request embedded in a rejected encoded body in any Gateway', async () => {
    const vector = vectors.unsupportedEncodingBody;
    for (const framing of vector.framings) {
      for (const base of [referenceUrl, targetUrl]) {
        const id = `diff-encoded-${framing}`;
        assert.equal((await probe(base, '/api/v1/devices', { method: 'POST', body: { ...vectors.device, id } })).status, 201);
        try {
          const host = `Host: 127.0.0.1:${portOf(base)}`;
          const hidden = [`DELETE /api/v1/devices/${id} HTTP/1.1`, host, 'Connection: keep-alive', '', ''].join('\r\n');
          const body = framing === 'chunked' ? `${Buffer.byteLength(hidden).toString(16)}\r\n${hidden}\r\n0\r\n\r\n` : hidden;
          const response = await rawExchange(portOf(base), [
            'POST /api/v1/devices HTTP/1.1', host, `Content-Encoding: ${vector.encoding}`,
            framing === 'chunked' ? 'Transfer-Encoding: chunked' : `Content-Length: ${Buffer.byteLength(hidden)}`,
            '', body + ['GET /api/v1/health HTTP/1.1', host, 'Connection: close', '', ''].join('\r\n'),
          ].join('\r\n'));
          assert.ok(response.closed, `${base} ${framing}: response must complete without a timeout`);
          const statuses = [...response.data.matchAll(/HTTP\/1\.[01] (\d{3})/g)].map((match) => Number(match[1]));
          assert.ok(JSON.stringify(statuses) === JSON.stringify([vector.status])
            || JSON.stringify(statuses) === JSON.stringify([vector.status, 200]), `${base} ${framing}: unexpected responses ${statuses}`);
          assert.match(response.data, new RegExp(vector.errorCode));
          const listed = await probe(base, '/api/v1/devices');
          assert.ok(listed.shape.devices.some((device) => device.id === id), `${base} ${framing}: hidden DELETE must never run`);
        } finally { await probe(base, `/api/v1/devices/${id}`, { method: 'DELETE' }); }
      }
    }
  });

  it('never smuggles a second request hidden after a CL+TE body', async () => {
    // 契约"请求帧与畸形输入"：CL 与 TE 并存有两种合规处置，二者帧边界都唯一确定：
    //   (a) 400 fail-closed（Node llhttp 的传输层拒绝、Rust 的 bad_request）→ 只发一个
    //       响应且必须带 Connection: close（否则尾随字节会被同连接的下一请求误读）；
    //   (b) TE 优先并丢弃 CL（Go net/http，RFC 9112 §6.3）→ chunked 体正确读空，
    //       尾随的 GET 被分帧为合法的 keep-alive 第二请求，得到 [400, 200]：第一个 400
    //       是 heartbeat 这个无体端点收到 chunked 体的 unexpected_body，第二个 200 是 GET。
    //       两块的 Content-Length 都必须等于实际体字节数。
    // 禁止的是第三种：按 CL 分帧而让 TE 的字节留在流里（Rust 曾有此缺陷）。其确切线级
    // 特征已实测推导：CL=30 吞掉 "0\r\n\r\nGET /api/v1/health HTTP/1"（30 字节），残片
    // 以 ".1\r\nHost: ..." 开头——不是合法请求行，传输层必判 400，于是序列为 [400, 400]。
    // 故 [400, 400] 是走私的判据，与两种合规序列都可区分。
    const build = ({ port }) => [
      'POST /api/v1/devices/ghost/heartbeat HTTP/1.1',
      `Host: 127.0.0.1:${port}`,
      'Content-Length: 30',
      'Transfer-Encoding: chunked',
      'Connection: keep-alive',
      '',
      '0',
      '',
      `GET /api/v1/health HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nConnection: close\r\n\r\n`,
    ];
    const seq = (text) => [...text.matchAll(/HTTP\/1\.[01] (\d{3})/g)].map((m) => m[1]);
    // 每块的头/体分界与声明长度：用于证明帧边界唯一确定（无走私）。
    const frames = (text) => text.split(/(?=HTTP\/1\.[01] \d{3})/).filter(Boolean).map((block) => {
      const separator = block.indexOf('\r\n\r\n');
      const head = block.slice(0, separator);
      const body = block.slice(separator + 4);
      const declared = Number((head.match(/content-length: *(\d+)/i) ?? [])[1] ?? NaN);
      return {
        status: (head.match(/HTTP\/1\.[01] (\d{3})/) ?? [])[1],
        closesConnection: /connection: *close/i.test(head),
        declaredLength: Number.isFinite(declared) ? declared : null,
        actualLength: body.length,
      };
    });
    const checkConformant = (raw, label) => {
      const sequence = seq(raw);
      const blocks = frames(raw);
      assert.ok(
        sequence.join(',') === '400' || sequence.join(',') === '400,200',
        `${label}: CL+TE framing defect — produced [${sequence}], but the only conformant `
        + `sequences are [400] (fail-closed) or [400, 200] (TE-precedence framing the `
        + `trailing GET as a separate keep-alive request). [400, 400] specifically means the `
        + `CL was honoured and the chunked tail bytes were mis-framed — request smuggling.`,
      );
      if (sequence.length === 1) {
        // 单响应必须关连接，否则残留在接收缓冲里的 TE 字节会污染下一请求。
        assert.ok(blocks[0].closesConnection,
          `${label}: a fail-closed CL+TE response must carry Connection: close, else the `
          + `unread TE bytes stay on the connection and can be mis-framed by the next request`);
      }
      // 帧边界必须唯一确定：每个声明的 Content-Length 都要等于实际体字节数。
      for (const [index, block] of blocks.entries()) {
        assert.ok(
          block.declaredLength === null || block.declaredLength === block.actualLength,
          `${label}: block ${index} declared Content-Length ${block.declaredLength} but sent `
          + `${block.actualLength} body bytes — ambiguous framing, a smuggling precondition`,
        );
      }
      return sequence;
    };

    const refRaw = await rawRequest(portOf(referenceUrl), rawRequestFor(referenceUrl, build));
    const targetRaw = await rawRequest(portOf(targetUrl), rawRequestFor(targetUrl, build));
    checkConformant(refRaw, 'reference');
    checkConformant(targetRaw, 'target');
  });

  it('keeps CL+TE framing rejection ahead of Expect and Content-Encoding', { timeout: 15_000 }, async () => {
    // 契约允许两种一致策略：(a) 传输层先拒绝 CL+TE，两例都是 400；(b) TE 优先，
    // 再依次检查应用头，未知 Expect 是 417、不支持的 Content-Encoding 是 415。
    // 两种路径都把伪装成 chunked 请求体的 DELETE 留在体内；只有体结束后的 health
    // 请求可以在服务器选择排空并复用连接时得到 200。
    const vector = vectors.clTeCombinedPriority;
    const statusSequence = (text) => [...text.matchAll(/HTTP\/1\.[01] (\d{3})/g)]
      .map((match) => Number(match[1]));
    const responseBlocks = (text) => text.split(/(?=HTTP\/1\.[01] \d{3})/).filter(Boolean);
    const idFor = (label, scenario) => `diff-clte-${label}-${scenario}`;

    for (const [label, base] of [['reference', referenceUrl], ['target', targetUrl]]) {
      const ids = ['expect', 'encoding'].map((scenario) => idFor(label, scenario));
      try {
        for (const id of ids) {
          assert.equal(
            (await fetchJson(base, '/api/v1/devices', {
              method: 'POST', body: { ...vectors.device, id },
            })).status,
            201,
            `${label}: setup must register ${id}`,
          );
        }

        const runCombinedRequest = async (scenario, id) => {
          const hiddenDelete = [
            `DELETE /api/v1/devices/${id} HTTP/1.1`,
            `Host: 127.0.0.1:${portOf(base)}`,
            'Connection: keep-alive',
            '',
            '',
          ].join('\r\n');
          const chunkPrefix = `${Buffer.byteLength(hiddenDelete).toString(16)}\r\n`;
          const chunkedBody = `${chunkPrefix}${hiddenDelete}\r\n0\r\n\r\n`;
          const requestText = [
            'POST /api/v1/devices HTTP/1.1',
            `Host: 127.0.0.1:${portOf(base)}`,
            `Content-Length: ${Buffer.byteLength(chunkPrefix)}`,
            'Transfer-Encoding: chunked',
            ...(scenario === 'expect'
              ? [`Expect: ${vector.unknownExpectation}`]
              : [`Content-Encoding: ${vector.unsupportedEncoding}`]),
            'Connection: keep-alive',
            '',
            `${chunkedBody}GET /api/v1/health HTTP/1.1\r\n`
              + `Host: 127.0.0.1:${portOf(base)}\r\nConnection: close\r\n\r\n`,
          ].join('\r\n');
          return rawExchange(portOf(base), requestText, 3500);
        };

        const [expectResponse, encodingResponse] = await Promise.all([
          runCombinedRequest('expect', ids[0]),
          runCombinedRequest('encoding', ids[1]),
        ]);
        const expectStatuses = statusSequence(expectResponse.data);
        const encodingStatuses = statusSequence(encodingResponse.data);
        const pair = [expectStatuses[0], encodingStatuses[0]];

        assert.ok(expectResponse.closed, `${label}: unknown Expect connection must finish`);
        assert.deepEqual(expectStatuses, [pair[0]],
          `${label}: unknown Expect must reject once and close, got [${expectStatuses}]`);
        assert.match(responseBlocks(expectResponse.data)[0] ?? '', /connection:\s*close/i,
          `${label}: unknown Expect leaves its framed body unread and must close`);
        assert.ok(encodingResponse.closed, `${label}: Content-Encoding connection must finish`);
        assert.ok(
          encodingStatuses.join(',') === '400'
            || encodingStatuses.join(',') === '415'
            || encodingStatuses.join(',') === '415,200',
          `${label}: Content-Encoding response must be 400 fail-closed, or 415 with optional `
            + `health 200 after draining the body, got [${encodingStatuses}]`,
        );
        if (encodingStatuses.length === 1) {
          assert.match(responseBlocks(encodingResponse.data)[0] ?? '', /connection:\s*close/i,
            `${label}: a one-response Content-Encoding rejection must close`);
        }
        if (encodingStatuses.length === 2) {
          assert.equal(encodingStatuses[1], 200,
            `${label}: only the request after the complete chunked body may be reused`);
        }
        assert.ok(
          [vector.directRejectStatuses, vector.transferEncodingPriorityStatuses]
            .some((allowed) => JSON.stringify(pair) === JSON.stringify(allowed)),
          `${label}: CL+TE priority pair must be [400, 400] or [417, 415], got [${pair}]`,
        );

        const listed = await fetchJson(base, '/api/v1/devices');
        for (const id of ids) {
          assert.ok(listed.value.devices.some((device) => device.id === id),
            `${label}: hidden DELETE for ${id} must never run`);
        }
      } finally {
        for (const id of ids) await fetchJson(base, `/api/v1/devices/${id}`, { method: 'DELETE' });
      }
    }
  });

  it('answers oversized headers with a status line, never zero bytes', async () => {
    // 2 MiB 头部超过所有实现的上限。不变式 6：必须回 431，绝不能零字节/RST 丢响应
    // ——零字节让客户端无法区分"服务拒绝"与"服务崩溃"。
    const build = ({ port }) => [
      `GET /api/v1/health HTTP/1.1`,
      `Host: 127.0.0.1:${port}`,
      `X-Big: ${'b'.repeat(2 * 1024 * 1024)}`,
      'Connection: close',
      '',
      '',
    ];
    const refRaw = await rawRequest(portOf(referenceUrl), rawRequestFor(referenceUrl, build));
    const targetRaw = await rawRequest(portOf(targetUrl), rawRequestFor(targetUrl, build));
    const status = (text) => Number((text.match(/^HTTP\/1\.[01] (\d{3})/) ?? [])[1]);
    // 两端都必须回 431 且非零字节。此前这里豁免了 Node（"llhttp 在客户端仍灌入超大
    // 头部时可能 RST 丢响应"）——那个豁免写于 Node 的 clientError handler 修复之前。
    // 修复后 Node 稳定返回 431（半关闭 + 排空避免 RST），豁免已无必要；保留它会让
    // Node 侧的 clientError 回归（例如重复 clientError 又走了 destroy 分支）逃过门禁。
    assert.equal(status(refRaw), 431, `reference oversized header must yield 431, got ${status(refRaw)} (${refRaw.length} bytes) — zero bytes means the response was lost to an RST`);
    assert.equal(status(targetRaw), 431, `target oversized header must yield 431, got ${status(targetRaw)} (${targetRaw.length} bytes) — zero bytes means the response was lost to an RST`);
    assert.ok(refRaw.length > 0 && targetRaw.length > 0, 'both sides must send the 431, not close with zero bytes');
  });

  it('does not send a body for a HEAD request', async () => {
    // HEAD 发体会帧错乱：客户端不为 HEAD 读体，多发的字节被当成下一响应开头。
    // 无需攻击者，一个守规矩的 keep-alive 客户端管道化 HEAD+GET 即可触发。
    //
    // HEAD 不被路由，故一律 405。405 时请求体尚未读完（HEAD 无体，但流未 'end'），
    // 实现有两种合规处置防止残留字节污染 keep-alive（契约不变式 1）：
    //   (a) 排空后复用连接 → 管道化的 GET 得到干净的 200，序列 ['405','200']；
    //   (b) 干净地关连接（Connection: close）→ GET 不被服务，序列 ['405']。
    // codex 的 server.ts 取 (b)。两者都不发 HEAD 体，都不帧错位。
    const build = ({ port }) => [
      `HEAD /api/v1/health HTTP/1.1`,
      `Host: 127.0.0.1:${port}`,
      'Connection: keep-alive',
      '',
      `GET /api/v1/health HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nConnection: close\r\n\r\n`,
    ];
    const ref = await rawRequest(portOf(referenceUrl), rawRequestFor(referenceUrl, build));
    const target = await rawRequest(portOf(targetUrl), rawRequestFor(targetUrl, build));
    const seq = (text) => [...text.matchAll(/HTTP\/1\.[01] (\d{3})/g)].map((m) => m[1]);
    // 契约允许 (a) 与 (b) 两种处置，故**不比对两端是否同处置**（参考实现选关连接、
    // Rust 选排空复用，两者都合规），只断言各自落在允许集合内且不发 HEAD 体。
    // 强行要求一致会把一个合规实现判为缺陷——见 ADR 0010 判定原则 3。
    for (const [label, text] of [['reference', ref], ['target', target]]) {
      const sequence = seq(text);
      assert.ok(
        sequence.join(',') === '405,200' || sequence.join(',') === '405',
        `${label}: HEAD must yield 405, optionally followed by a reused-connection 200, got [${sequence}]`,
      );
      if (sequence.length === 1) {
        assert.ok(/connection:\s*close/i.test(text.split('\r\n\r\n')[0]),
          `${label}: a non-reused connection must be closed cleanly (Connection: close), not left framing-corrupt`);
      }
      // 真正的判据：第一个响应头结束（\r\n\r\n）之后，必须**立刻**是下一个响应的状态行
      // 或 EOF——中间任何游离字节都是 HEAD 泄漏的体。
      // 上面的状态序列断言**不足以**证明 HEAD 没发体：体 JSON 里不含 "HTTP/1.x ddd"，
      // 所以一个对 HEAD 发体的实现照样产出 ['405','200'] —— 这是曾存在的假阴性，
      // 用一个故意发 74 字节体的假服务器验证过（当前断言放行，下面的字节断言拦住）。
      const headerEnd = text.indexOf('\r\n\r\n');
      assert.ok(headerEnd > 0, `${label}: HEAD response must have a header block`);
      const nextResponse = text.indexOf('HTTP/1.', headerEnd + 4);
      const stray = nextResponse < 0
        ? text.length - (headerEnd + 4)              // 无后续响应：到 EOF 的字节数必须为 0
        : nextResponse - (headerEnd + 4);            // 有后续响应：两者之间必须为 0
      assert.equal(
        stray,
        0,
        `${label}: HEAD response leaked ${stray} body byte(s) after the header block — `
        + 'a conformant keep-alive client would not read them and would mis-frame the stream',
      );
    }
  });

  it('stays conformant on obs-fold headers and chunked bodies (both dispositions allowed)', async () => {
    // 这两项契约允许多种合规处置，故不比对彼此一致，只断言各自落在允许集合内
    // 且绝不返回零字节（零字节 = 帧边界丢失，是不变式 6 的违反）。

    // obs-fold：(a) 400 拒绝（Node llhttp、Rust）；(b) 折行替换为空格后接受（Go，200）。
    // 禁止的是静默丢弃折行字节——那会让后续请求的边界错位。
    const foldBuild = ({ port }) => [
      'GET /api/v1/health HTTP/1.1',
      `Host: 127.0.0.1:${port}`,
      'X-Fold: a',
      '\tb',
      'Connection: close',
      '',
      '',
    ];
    // chunked 请求体：(a) 解码并接受（Node/Go，201）；(b) 501 not_implemented（Rust）。
    // 本产品无任何客户端使用 chunked（CLI/模拟器/控制台都用 fetch 发定长 JSON）。
    const payload = JSON.stringify({ ...vectors.device, id: 'diff-chunked' });
    const half = Math.floor(payload.length / 2);
    const chunk = (s) => `${s.length.toString(16)}\r\n${s}\r\n`;
    const chunkedBuild = ({ port }) => [
      'POST /api/v1/devices HTTP/1.1',
      `Host: 127.0.0.1:${port}`,
      'Content-Type: application/json',
      'Transfer-Encoding: chunked',
      'Connection: close',
      '',
      // join 只在元素之间插 CRLF，故末尾必须自带完整的 chunked 终止符 "0\r\n\r\n"；
      // 缺一个换行会让服务端一直等后续 chunk 数据，请求挂死到超时。
      `${chunk(payload.slice(0, half))}${chunk(payload.slice(half))}0\r\n\r\n`,
    ];

    // 重复长度可被直接拒绝。去重后只有空体心跳能进入设备查询，非空体必须先返回 400。
    const dupSameClBuild = (body) => ({ port }) => [
      'POST /api/v1/devices/ghost/heartbeat HTTP/1.1',
      `Host: 127.0.0.1:${port}`,
      `Content-Length: ${Buffer.byteLength(body)}`,
      `Content-Length: ${Buffer.byteLength(body)}`,
      'Connection: close',
      '',
      body,
    ];
    // 其他 Transfer-Encoding 值（identity）与 CL 并存：Node/Rust 400，Go 501。
    // 契约只强制 chunked 的处置，其余 TE 值同样实现自定。
    const teIdentityBuild = ({ port }) => [
      'POST /api/v1/devices/ghost/heartbeat HTTP/1.1',
      `Host: 127.0.0.1:${port}`,
      'Content-Length: 5',
      'Transfer-Encoding: identity',
      'Connection: close',
      '',
      'AAAAA',
    ];

    for (const [name, build, allowed] of [
      ['obs-fold header', foldBuild, [400, 200]],
      ['chunked request body', chunkedBuild, [201, 501]],
      ...vectors.duplicateContentLength.map(({ body, statuses }) =>
        [`duplicate identical Content-Length ${Buffer.byteLength(body)}`, dupSameClBuild(body), statuses]),
      ['Transfer-Encoding: identity with CL', teIdentityBuild, [400, 501]],
    ]) {
      for (const [label, base] of [['reference', referenceUrl], ['target', targetUrl]]) {
        const raw = await rawRequest(portOf(base), rawRequestFor(base, build));
        const status = Number((raw.match(/^HTTP\/1\.[01] (\d{3})/) ?? [])[1]);
        assert.ok(raw.length > 0, `${name}: ${label} returned zero bytes — the response was lost`);
        assert.ok(
          allowed.includes(status),
          `${name}: ${label} returned ${status}, expected one of [${allowed}] per contract`,
        );
      }
    }
    // 清理 chunked 用例可能注册的设备。
    for (const base of [referenceUrl, targetUrl]) {
      await fetchJson(base, '/api/v1/devices/diff-chunked', { method: 'DELETE' });
    }
  });

  it('answers Expect: 100-continue so a compliant client never deadlocks', async () => {
    // 守规矩的客户端发完请求头后**阻塞等待** 100 Continue 才发体。服务端若忽略
    // Expect 直接 read_exact(body)，双方互等到超时——这是死锁，不只是"少发一个
    // 中间响应"。本用例真实地等 100 再发体，故能抓到忽略 Expect 的实现。
    //
    // 唯一的不变式是"不能死锁"。两种处置都不死锁，均合规（契约"Expect"条 +
    // gateway-http.md §Expect）：
    //   (a) 接受路径：Go/Rust 先发 100 Continue，再读体、再回 201。
    //   (b) 拒绝路径：直接回 417 且不读体——客户端拿到终态后不再等 100，无死锁。
    //       Node 参考实现对所有 Expect 取 (b)。
    // 禁止的是"忽略 Expect 又阻塞读体"。
    const payload = JSON.stringify({ ...vectors.device, id: 'diff-expect' });
    const waitForContinue = (baseUrl, timeoutMs = 3000) => new Promise((resolve) => {
      const socket = net.connect(portOf(baseUrl), '127.0.0.1');
      let buf = '';
      let got100 = false;
      const timer = setTimeout(() => { socket.destroy(); resolve({ got100, finalStatus: null, timedOut: true }); }, timeoutMs);
      socket.setEncoding('latin1');
      socket.on('connect', () => {
        socket.write([
          'POST /api/v1/devices HTTP/1.1',
          `Host: 127.0.0.1:${portOf(baseUrl)}`,
          'Content-Type: application/json',
          `Content-Length: ${Buffer.byteLength(payload)}`,
          'Expect: 100-continue',
          'Connection: close',
          '',
          '',
        ].join('\r\n'));
      });
      socket.on('data', (chunk) => {
        buf += chunk;
        if (!got100 && buf.includes('100 Continue')) {
          got100 = true;
          socket.write(payload);
        }
      });
      socket.on('error', () => {});
      socket.on('close', () => {
        clearTimeout(timer);
        const all = [...buf.matchAll(/HTTP\/1\.[01] (\d{3})/g)].map((m) => m[1]);
        // 处置 (a)：[100, 201]，finalStatus 取第二个；处置 (b)：[417]，取第一个。
        const finalStatus = got100 ? (all[1] ?? null) : (all[0] ?? null);
        resolve({ got100, finalStatus, timedOut: false });
      });
    });

    const ref = await waitForContinue(referenceUrl);
    const target = await waitForContinue(targetUrl);
    // 契约允许 (a) 与 (b) 两种处置，故**不比对两端是否同处置**（参考实现走 417 拒绝路径、
    // Go/Rust 走 100+201 接受路径，两者都合规），只钉死"不得死锁"这一条真正的不变式，
    // 再各自验证所选处置内部自洽。强行要求一致会把一个合规实现判为缺陷——见 ADR 0010 原则 3。
    assert.ok(!ref.timedOut && !target.timedOut, 'a server that ignores Expect and blocks reading the body deadlocks the client');
    for (const [label, result] of [['reference', ref], ['target', target]]) {
      if (result.got100) {
        // 处置 (a)：发了 100，最终必须完成注册。
        assert.equal(result.finalStatus, '201',
          `${label}: after a 100 Continue, a valid registration must succeed, got ${result.finalStatus}`);
      } else {
        // 处置 (b)：未发 100 时直接回 417，客户端不会继续等待。
        assert.equal(result.finalStatus, String(vectors.expectation.status),
          `${label}: without a 100 Continue the final status must be 417, got ${result.finalStatus}`);
      }
    }

    for (const base of [referenceUrl, targetUrl]) {
      await fetchJson(base, '/api/v1/devices/diff-expect', { method: 'DELETE' });
    }
  });

  it('returns 417 for unknown and repeated Expect values without deadlock', { timeout: 15_000 }, async () => {
    const payload = JSON.stringify({ ...vectors.device, id: 'diff-expect-rejected' });
    const cases = [
      ['unknown value', [vectors.expectation.unknown], Buffer.byteLength(payload)],
      ['repeated field lines', vectors.expectation.duplicateLines, Buffer.byteLength(payload)],
      ['valid and unknown field lines', vectors.expectation.mixedLines, Buffer.byteLength(payload)],
      ['comma-list value', [vectors.expectation.commaList], Buffer.byteLength(payload)],
      ['100-continue without a body', [vectors.expectation.validContinue], 0],
    ];
    const requestFor = (baseUrl, values, contentLength) => [
      'POST /api/v1/devices HTTP/1.1',
      `Host: 127.0.0.1:${portOf(baseUrl)}`,
      'Content-Type: application/json',
      `Content-Length: ${contentLength}`,
      ...values.map((value) => `Expect: ${value}`),
      'Connection: close',
      '',
      '',
    ].join('\r\n');

    for (const [label, values, contentLength] of cases) {
      const [ref, target] = await Promise.all([
        rawExchange(portOf(referenceUrl), requestFor(referenceUrl, values, contentLength), 3500),
        rawExchange(portOf(targetUrl), requestFor(targetUrl, values, contentLength), 3500),
      ]);
      for (const [implementation, result] of [['reference', ref], ['target', target]]) {
        const responseHead = result.data.split('\r\n\r\n', 1)[0];
        assert.ok(result.closed, `${label} ${implementation}: connection must close cleanly`);
        assert.equal(Number((result.data.match(/^HTTP\/1\.[01] (\d{3})/) ?? [])[1]), vectors.expectation.status,
          `${label} ${implementation}: expected 417`);
        assert.doesNotMatch(responseHead, /HTTP\/1\.[01] 100 Continue/i,
          `${label} ${implementation}: must not acknowledge an unsupported expectation`);
        assert.match(responseHead, /connection:\s*close/i,
          `${label} ${implementation}: unread request body requires connection close`);
      }
    }
  });

  it('normalizes encoded dot segments (%2e) the same way', async () => {
    // URL Standard 把编码形式 "%2e" 当作点段，故 "/api/v1/%2e/health" 等价于
    // "/api/v1/health"。必须用裸套接字：fetch/new URL 会在**客户端**把 %2e 归一化掉，
    // 服务端根本收不到编码形式——这正是 Go 的缺陷能逃逸固定向量与 fetch 语料的原因。
    // 实现侧的 normalizePath 有个快路径 `!contains('.')`，而 %2e 不含字面点，
    // 故只看字面点的实现会漏掉归一化直接 404。
    const build = ({ port }, path) => [
      `GET ${path} HTTP/1.1`,
      `Host: 127.0.0.1:${port}`,
      'Connection: close',
      '',
      '',
    ];
    for (const [path, expected] of [
      ['/api/v1/%2e/health', 200],
      ['/%2e/app.js', 200],
      ['/api/v1/%2E%2E/api/v1/health', 404],
    ]) {
      const ref = rawStatusAndBody(await rawRequest(portOf(referenceUrl), rawRequestFor(referenceUrl, (ctx) => build(ctx, path))));
      const target = rawStatusAndBody(await rawRequest(portOf(targetUrl), rawRequestFor(targetUrl, (ctx) => build(ctx, path))));
      assert.equal(ref.status, expected, `reference: ${path} should normalize to ${expected}, got ${ref.status}`);
      assert.equal(
        target.status,
        ref.status,
        `encoded-dot-segment divergence on ${path}: reference ${ref.status}, target ${target.status} `
        + `(target likely skipped normalization because %2e has no literal '.')`,
      );
    }
  });

  it('checks Host/Origin boundaries before the body-size limit', async () => {
    // 校验优先级：边界（421/403）先于体积（413）。来自跨源/错 Host 的请求，
    // 连体大小都不该被检视。若先判 413，"既超限又跨源"会返回 413 而非 403。
    const big = 'x'.repeat(20 * 1024);
    const buildOrigin = ({ port }) => [
      `POST /api/v1/devices HTTP/1.1`,
      `Host: 127.0.0.1:${port}`,
      'Origin: https://evil.invalid',
      'Content-Type: application/json',
      `Content-Length: ${big.length}`,
      'Connection: close',
      '',
      big,
    ];
    const refOrigin = rawStatusAndBody(await rawRequest(portOf(referenceUrl), rawRequestFor(referenceUrl, buildOrigin)));
    const targetOrigin = rawStatusAndBody(await rawRequest(portOf(targetUrl), rawRequestFor(targetUrl, buildOrigin)));
    assert.equal(refOrigin.status, 403, 'reference must reject the cross-origin oversize request with 403, not 413');
    assert.equal(targetOrigin.status, refOrigin.status, `boundary-before-size divergence (Origin): reference ${refOrigin.status}, target ${targetOrigin.status}`);

    const buildHost = ({ port }) => [
      `POST /api/v1/devices HTTP/1.1`,
      'Host: evil.invalid',
      'Content-Type: application/json',
      `Content-Length: ${big.length}`,
      'Connection: close',
      '',
      big,
    ];
    const refHost = rawStatusAndBody(await rawRequest(portOf(referenceUrl), rawRequestFor(referenceUrl, buildHost)));
    const targetHost = rawStatusAndBody(await rawRequest(portOf(targetUrl), rawRequestFor(targetUrl, buildHost)));
    assert.equal(refHost.status, 421, 'reference must reject the wrong-Host oversize request with 421, not 413');
    assert.equal(targetHost.status, refHost.status, `boundary-before-size divergence (Host): reference ${refHost.status}, target ${targetHost.status}`);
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
