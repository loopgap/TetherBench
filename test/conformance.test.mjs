import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import net from 'node:net';
import { after, before, describe, it } from 'node:test';

// TETHERBENCH_TARGET_URL 指向外部实现时只发请求；未设置时自启 Node 参考实现。
const externalUrl = process.env.TETHERBENCH_TARGET_URL;
const vectors = JSON.parse(await readFile(new URL('../contracts/test-vectors/conformance.json', import.meta.url), 'utf8'));
const projectVersion = (await readFile(new URL('../VERSION', import.meta.url), 'utf8')).trim();

let baseUrl;
let server;

async function startNodeServer(options = {}) {
  // 惰性加载：指向外部实现时套件不该要求参考实现（及其依赖）存在。
  const { createGatewayServer } = await import('../apps/gateway/server.ts');
  const instance = createGatewayServer({ heartbeatTimeoutMs: 10_000, sweepIntervalMs: 50, ...options });
  await new Promise((resolve, reject) => {
    instance.once('error', reject);
    instance.listen(0, '127.0.0.1', resolve);
  });
  return { instance, url: `http://127.0.0.1:${instance.address().port}` };
}

async function stopServer(instance = server) {
  if (instance?.listening) {
    await new Promise((resolve, reject) => instance.close((error) => error ? reject(error) : resolve()));
  }
  if (instance === server) server = null;
}

async function api(path, { method = 'GET', body, headers = {}, raw } = {}) {
  const response = await fetch(new URL(path, baseUrl), {
    method,
    headers: raw === undefined && body === undefined ? headers : { 'Content-Type': 'application/json', ...headers },
    body: raw !== undefined ? raw : body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  let parsed = null;
  if (text.length > 0) {
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = { __raw: text };
    }
  }
  return { status: response.status, headers: response.headers, body: parsed, text };
}

function uniqueId(prefix) {
  return `${prefix}-${randomUUID().slice(0, 8)}`;
}

// 裸套接字请求：fetch/undici 禁止重复头、畸形请求行、手动 Transfer-Encoding，
// 且会在客户端就把 %2e 归一化掉——契约的帧规则只能用原始字节验证。
// error 不 reject：畸形输入下服务端写完响应常紧跟 RST，已收到的响应字节仍有效；
// 以 close 为终止事件（它晚于 data），避免尾部 RST 先到导致拿到空串。
function rawSend(requestText, { timeoutMs = 5000 } = {}) {
  const { port } = new URL(baseUrl);
  return new Promise((resolve) => {
    const socket = net.connect(Number(port), '127.0.0.1', () => socket.write(requestText));
    let data = '';
    socket.setEncoding('latin1');
    socket.on('data', (chunk) => { data += chunk; });
    socket.on('error', () => {});
    socket.on('close', () => resolve(data));
    setTimeout(() => { socket.destroy(); resolve(data); }, timeoutMs);
  });
}

function rawHost() {
  return `Host: 127.0.0.1:${new URL(baseUrl).port}`;
}

function firstStatus(text) {
  return Number((text.match(/^HTTP\/1\.[01] (\d{3})/) ?? [])[1] ?? 0);
}

async function registerDevice(device = vectors.device) {
  const result = await api('/api/v1/devices', { method: 'POST', body: device });
  assert.equal(result.status, 201, `register ${device.id} failed: ${JSON.stringify(result.body)}`);
  return result.body;
}

async function cleanupDevice(id) {
  await api(`/api/v1/devices/${encodeURIComponent(id)}`, { method: 'DELETE' }).catch(() => {});
}

describe(`Gateway conformance (${externalUrl ?? 'node reference'})`, () => {
  before(async () => {
    if (externalUrl) {
      baseUrl = externalUrl;
      const health = await api('/api/v1/health');
      assert.equal(health.status, 200, `external target at ${baseUrl} did not answer /api/v1/health`);
    } else {
      ({ instance: server, url: baseUrl } = await startNodeServer());
    }
  });
  after(() => stopServer());

  it('reports prototype health from VERSION', async () => {
    const health = await api('/api/v1/health');
    assert.equal(health.status, 200);
    assert.equal(health.body.state, 'prototype');
    assert.equal(health.body.version, projectVersion);
    assert.equal(typeof health.body.devices, 'number');
    assert.equal(typeof health.body.sessions, 'number');
  });

  it('sends security headers on every response', async () => {
    const health = await api('/api/v1/health');
    assert.equal(health.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(health.headers.get('referrer-policy'), 'no-referrer');
    assert.match(health.headers.get('content-security-policy') ?? '', /default-src 'self'/);
  });

  it('rejects a foreign Host and a foreign Origin', async () => {
    // fetch 禁止覆盖 Host 头，必须用原始 socket 验证 421。
    const { port } = new URL(baseUrl);
    const statusLine = await new Promise((resolve, reject) => {
      const socket = net.connect(Number(port), '127.0.0.1', () => {
        socket.write('GET /api/v1/health HTTP/1.1\r\nHost: 10.0.0.5:9999\r\nConnection: close\r\n\r\n');
      });
      let data = '';
      socket.on('data', (chunk) => { data += chunk.toString('latin1'); });
      socket.on('end', () => resolve(data.split('\r\n', 1)[0]));
      socket.on('error', reject);
    });
    assert.match(statusLine, / 421 /, `foreign Host must yield 421, got: ${statusLine}`);

    const badOrigin = await api('/api/v1/devices', {
      method: 'POST', body: vectors.device, headers: { Origin: 'https://attacker.invalid' },
    });
    assert.equal(badOrigin.status, 403);
    assert.equal(badOrigin.body.error.code, 'origin_not_allowed');

    const goodOrigin = await api('/api/v1/devices', {
      method: 'POST', body: { ...vectors.device, id: uniqueId('origin-ok') },
      headers: { Origin: baseUrl },
    });
    assert.equal(goodOrigin.status, 201);
    await cleanupDevice(goodOrigin.body.id);
  });

  it('completes the device and session lifecycle', async () => {
    const id = uniqueId('lifecycle');
    const registered = await registerDevice({ ...vectors.device, id });
    try {
      assert.equal(registered.connected, true);
      assert.equal(registered.sessionActive, false);
      assert.equal('sessionId' in registered, false, 'internal session id must not leak');
      assert.deepEqual(registered.capabilities, vectors.device.capabilities);

      const listed = await api('/api/v1/devices');
      assert.equal(listed.status, 200);
      assert.ok(Array.isArray(listed.body.devices));
      const found = listed.body.devices.find((device) => device.id === id);
      assert.ok(found, 'registered device must appear in the list');
      assert.equal('sessionId' in found, false);

      const duplicate = await api('/api/v1/devices', { method: 'POST', body: { ...vectors.device, id } });
      assert.equal(duplicate.status, 409);
      assert.equal(duplicate.body.error.code, 'device_exists');

      const heartbeat = await api(`/api/v1/devices/${id}/heartbeat`, { method: 'POST' });
      assert.equal(heartbeat.status, 200);
      assert.equal(heartbeat.body.id, id);
      assert.ok(typeof heartbeat.body.lastSeenAt === 'string');
      assert.ok(Number.isFinite(Date.parse(heartbeat.body.lastSeenAt)), 'lastSeenAt must be a parseable timestamp');

      const acquired = await api(`/api/v1/devices/${id}/sessions`, { method: 'POST' });
      assert.equal(acquired.status, 201);
      assert.equal(acquired.body.deviceId, id);
      assert.ok(acquired.body.id.length > 0);

      const busy = await api(`/api/v1/devices/${id}/sessions`, { method: 'POST' });
      assert.equal(busy.status, 409);
      assert.equal(busy.body.error.code, 'session_busy');

      const afterAcquire = await api('/api/v1/devices');
      assert.equal(afterAcquire.body.devices.find((device) => device.id === id).sessionActive, true);

      const exchanged = await api(`/api/v1/sessions/${acquired.body.id}/exchange`, { method: 'POST', body: vectors.exchange });
      assert.equal(exchanged.status, 200);
      assert.equal(exchanged.body.data, vectors.exchange.data);
      assert.equal(exchanged.body.byteLength, Buffer.byteLength(vectors.exchange.data, 'utf8'));

      const released = await api(`/api/v1/sessions/${acquired.body.id}`, { method: 'DELETE' });
      assert.equal(released.status, 200);
      assert.deepEqual(released.body, { released: true, id: acquired.body.id });

      const missingSession = await api(`/api/v1/sessions/${acquired.body.id}`, { method: 'DELETE' });
      assert.equal(missingSession.status, 404);
      assert.equal(missingSession.body.error.code, 'session_not_found');

      const reacquired = await api(`/api/v1/devices/${id}/sessions`, { method: 'POST' });
      assert.equal(reacquired.status, 201, 'session must be acquirable again after release');
      await api(`/api/v1/sessions/${reacquired.body.id}`, { method: 'DELETE' });
    } finally {
      await cleanupDevice(id);
    }
  });

  it('releases the session when its device is deleted', async () => {
    const id = uniqueId('cascade');
    await registerDevice({ ...vectors.device, id });
    const acquired = await api(`/api/v1/devices/${id}/sessions`, { method: 'POST' });
    assert.equal(acquired.status, 201);

    const before = await api('/api/v1/health');
    const disconnected = await api(`/api/v1/devices/${id}`, { method: 'DELETE' });
    assert.equal(disconnected.status, 200);
    assert.deepEqual(disconnected.body, { disconnected: true, releasedSession: true });

    const gone = await api(`/api/v1/sessions/${acquired.body.id}`, { method: 'DELETE' });
    assert.equal(gone.status, 404, 'session of a deleted device must be unreachable');

    const after = await api('/api/v1/health');
    assert.equal(after.body.sessions, before.body.sessions - 1, 'session count must drop with the device');
    assert.equal(after.body.devices, before.body.devices - 1);
  });

  it('rejects malformed device payloads', async () => {
    const cases = [
      ['idWithSlash', 400, 'invalid_device_id'],
      ['idEmpty', 400, 'invalid_device_id'],
      ['idTooLong', 400, 'invalid_device_id'],
      ['uppercaseCapability', 400, 'invalid_capabilities'],
      ['duplicateCapability', 400, 'duplicate_capability'],
      ['tooManyCapabilities', 400, 'invalid_capabilities'],
      ['emptyName', 400, 'invalid_device_name'],
      ['longName', 400, 'invalid_device_name'],
      ['notAnObject', 400, 'invalid_device'],
    ];
    for (const [name, status, code] of cases) {
      const result = await api('/api/v1/devices', { method: 'POST', body: vectors.invalid[name] });
      assert.equal(result.status, status, `${name} expected ${status}, got ${result.status}`);
      assert.equal(result.body.error.code, code, `${name} expected code ${code}`);
    }

    const missingBody = await api('/api/v1/devices', { method: 'POST', raw: '' });
    assert.equal(missingBody.status, 400);

    const brokenJson = await api('/api/v1/devices', { method: 'POST', raw: '{"id": ' });
    assert.equal(brokenJson.status, 400);
    assert.equal(brokenJson.body.error.code, 'invalid_json');

    const wrongType = await api('/api/v1/devices', {
      method: 'POST', raw: JSON.stringify(vectors.device), headers: { 'Content-Type': 'text/plain' },
    });
    assert.equal(wrongType.status, 415);
    assert.equal(wrongType.body.error.code, 'unsupported_media_type');
  });

  it('enforces the 16 KiB body limit without buffering unbounded input', async () => {
    const oversize = await api('/api/v1/devices', {
      method: 'POST',
      raw: JSON.stringify({ ...vectors.device, id: uniqueId('big'), name: 'x'.repeat(vectors.limits.maxBodyBytes + 4096) }),
    });
    assert.equal(oversize.status, 413);
    assert.equal(oversize.body?.error?.code, 'body_too_large');

    // 连接必须仍然可用：超限后同一 keep-alive 连接的下一个请求要正常。
    const after = await api('/api/v1/health');
    assert.equal(after.status, 200);
  });

  it('enforces the 4096-byte exchange limit by UTF-8 bytes', async () => {
    const id = uniqueId('datalimit');
    await registerDevice({ ...vectors.device, id });
    try {
      const acquired = await api(`/api/v1/devices/${id}/sessions`, { method: 'POST' });
      const tooLong = 'a'.repeat(vectors.limits.maxDataBytes + 1);
      const result = await api(`/api/v1/sessions/${acquired.body.id}/exchange`, { method: 'POST', body: { data: tooLong } });
      assert.equal(result.status, 413);
      assert.equal(result.body.error.code, 'data_too_large');

      // 多字节字符：4096 字节上限按 UTF-8 计算，不是字符数。
      const multibyte = '字'.repeat(Math.floor(vectors.limits.maxDataBytes / 3));
      const ok = await api(`/api/v1/sessions/${acquired.body.id}/exchange`, { method: 'POST', body: { data: multibyte } });
      assert.equal(ok.status, 200);
      assert.equal(ok.body.byteLength, Buffer.byteLength(multibyte, 'utf8'));

      const notString = await api(`/api/v1/sessions/${acquired.body.id}/exchange`, { method: 'POST', body: { data: 42 } });
      assert.equal(notString.status, 400);
      assert.equal(notString.body.error.code, 'invalid_data');

      const missingSession = await api(`/api/v1/sessions/${randomUUID()}/exchange`, { method: 'POST', body: vectors.exchange });
      assert.equal(missingSession.status, 404);
      await api(`/api/v1/sessions/${acquired.body.id}`, { method: 'DELETE' });
    } finally {
      await cleanupDevice(id);
    }
  });

  it('returns 404 for unknown paths and unknown resources', async () => {
    assert.equal((await api('/api/v1/nope')).status, 404);
    assert.equal((await api(`/api/v1/devices/${randomUUID()}`, { method: 'DELETE' })).status, 404);
    assert.equal((await api(`/api/v1/devices/${randomUUID()}/heartbeat`, { method: 'POST' })).status, 404);
    assert.equal((await api(`/api/v1/devices/${randomUUID()}/sessions`, { method: 'POST' })).status, 404);
    const body = await api('/api/v1/nope');
    assert.equal(body.body.error.code, 'not_found');
  });

  it('rejects invalid percent-encoding without crashing', async () => {
    const result = await api('/api/v1/devices/%E0%A4%A/heartbeat', { method: 'POST' });
    assert.ok([400, 404].includes(result.status), `expected 400 or 404, got ${result.status}`);
    assert.equal((await api('/api/v1/health')).status, 200, 'server must stay up after bad encoding');
  });

  it('survives malformed and hostile request bodies', async () => {
    const deep = `{"a":${'['.repeat(2000)}${']'.repeat(2000)}}`;
    const hostile = [
      Buffer.from([0xff, 0xfe, 0x00, 0x01]),
      Buffer.from(deep),
      Buffer.alloc(0),
    ];
    for (const raw of hostile) {
      const result = await fetch(new URL('/api/v1/devices', baseUrl), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: raw.length === 0 ? undefined : raw,
      }).catch(() => null);
      if (result) {
        assert.ok(result.status >= 400 && result.status < 600, `expected 4xx/5xx, got ${result.status}`);
        await result.text().catch(() => {});
      }
    }
    assert.equal((await api('/api/v1/health')).status, 200);
  });

  it('keeps keep-alive connections usable after body-less endpoints', async () => {
    const id = uniqueId('keepalive');
    await registerDevice({ ...vectors.device, id });
    try {
      // 无体端点要求空请求体（契约 §端点 + 不变式 1）。空体的心跳走 200，
      // 且请求体为空（readableEnded），连接可直接复用。
      for (let index = 0; index < 3; index += 1) {
        const heartbeat = await api(`/api/v1/devices/${id}/heartbeat`, { method: 'POST' });
        assert.equal(heartbeat.status, 200, `empty-body heartbeat ${index} failed`);
      }
      // 错误路径（会话/设备不存在）同样空体：连接仍须可复用。
      const exchangeMissing = await api(`/api/v1/sessions/${randomUUID()}/exchange`, {
        method: 'POST', body: { data: 'orphan' },
      });
      assert.equal(exchangeMissing.status, 404);
      const health = await api('/api/v1/health');
      assert.equal(health.status, 200, 'connection must stay usable after empty-body error responses');
    } finally {
      await cleanupDevice(id);
    }
  });

  it('handles a body sent to a body-less endpoint without corrupting the connection', async () => {
    // 契约不变式 1 的核心：无体端点收到带体请求 → 400 unexpected_body。此时请求体
    // 往往尚未读完，实现有两种合规处置防止残留字节污染 keep-alive：
    //   (a) 排空后复用连接；(b) 干净地关连接（Connection: close）。
    // 唯一禁止的是"既不排空也不关连接"就回响应——那会让下一请求读到体尾字节而帧错位。
    // 用裸套接字在**同一条**连接上验证：带体心跳被拒后，紧接着的 GET 必须要么拿到
    // 干净的 200（处置 a），要么因连接已关而拿到 EOF（处置 b）——绝不能是错位响应。
    const id = uniqueId('bodiless');
    await registerDevice({ ...vectors.device, id });
    try {
      const body = JSON.stringify({ ignored: true });
      const script = [
        `POST /api/v1/devices/${id}/heartbeat HTTP/1.1`,
        rawHost(),
        'Content-Type: application/json',
        `Content-Length: ${Buffer.byteLength(body)}`,
        '',
        body,
        // 紧跟一个合法 GET，复用同一连接：
        'GET /api/v1/health HTTP/1.1',
        rawHost(),
        'Connection: close',
        '',
        '',
      ].join('\r\n');
      const response = await rawSend(script);
      const blocks = response.split(/(?=HTTP\/1\.[01] \d{3})/).filter(Boolean);
      assert.ok(blocks.length >= 1, 'must answer the body-bearing request, not zero bytes');
      assert.equal(firstStatus(blocks[0]), 400, `body to a body-less endpoint must be 400 unexpected_body`);
      const closedCleanly = /connection:\s*close/i.test(blocks[0]);
      if (blocks.length >= 2) {
        // 处置 (a)：连接被复用，第二个响应必须是干净的 health 200，不能是体尾字节错位。
        assert.equal(firstStatus(blocks[1]), 200,
          `after draining, the reused connection must serve a clean 200, got ${firstStatus(blocks[1])}`);
      } else {
        // 处置 (b)：连接在 400 后关闭，GET 得不到响应。必须确系 Connection: close 而非错位吞包。
        assert.ok(closedCleanly,
          'if the connection is not reused it must be closed cleanly (Connection: close), not left framing-corrupt');
      }
    } finally {
      await cleanupDevice(id);
    }
  });

  it('serializes concurrent registration of the same device id', async () => {
    const id = uniqueId('race');
    const payload = { ...vectors.device, id };
    const results = await Promise.all(
      Array.from({ length: 8 }, () => api('/api/v1/devices', { method: 'POST', body: payload })),
    );
    const created = results.filter((result) => result.status === 201);
    const conflicts = results.filter((result) => result.status === 409);
    assert.equal(created.length, 1, `exactly one 201 expected, got ${created.length}`);
    assert.equal(conflicts.length, 7);
    await cleanupDevice(id);
  });

  it('serializes concurrent session acquisition on one device', async () => {
    const id = uniqueId('sessionrace');
    await registerDevice({ ...vectors.device, id });
    try {
      const results = await Promise.all(
        Array.from({ length: 8 }, () => api(`/api/v1/devices/${id}/sessions`, { method: 'POST' })),
      );
      const created = results.filter((result) => result.status === 201);
      const busy = results.filter((result) => result.status === 409);
      assert.equal(created.length, 1, `exactly one session expected, got ${created.length}`);
      assert.equal(busy.length, 7);
      await api(`/api/v1/sessions/${created[0].body.id}`, { method: 'DELETE' });
    } finally {
      await cleanupDevice(id);
    }
  });

  it('enforces the 64-device cap with 429 and recovers after deletion', async () => {
    const ids = [];
    try {
      for (let index = 0; index < vectors.limits.maxDevices; index += 1) {
        const id = uniqueId(`cap${index}`);
        const result = await api('/api/v1/devices', {
          method: 'POST',
          body: { id, name: `Probe ${index}`, capabilities: ['uart'] },
        });
        if (result.status === 429) {
          assert.equal(result.body.error.code, 'device_limit');
          break;
        }
        assert.equal(result.status, 201, `device ${index} failed: ${JSON.stringify(result.body)}`);
        ids.push(id);
      }
      const overflow = await api('/api/v1/devices', {
        method: 'POST', body: { id: uniqueId('overflow'), name: 'Overflow', capabilities: [] },
      });
      assert.equal(overflow.status, 429);

      const victim = ids.pop();
      await api(`/api/v1/devices/${victim}`, { method: 'DELETE' });
      const retry = await api('/api/v1/devices', {
        method: 'POST', body: { id: uniqueId('recovered'), name: 'Recovered', capabilities: [] },
      });
      assert.equal(retry.status, 201, 'capacity must free up after deletion');
      ids.push(retry.body.id);
    } finally {
      await Promise.all(ids.map(cleanupDevice));
    }
  });

  it('expires a silent probe and releases its session', async () => {
    if (externalUrl) {
      // 外部实现的超时由启动方配置；无法断言具体时间时跳过计时部分。
      console.warn('skipping heartbeat timing against external target; start it with a short timeout to cover this');
      return;
    }
    const { instance, url } = await startNodeServer({ heartbeatTimeoutMs: 120, sweepIntervalMs: 10 });
    const savedUrl = baseUrl;
    baseUrl = url;
    try {
      const id = uniqueId('silent');
      await registerDevice({ ...vectors.device, id });
      const acquired = await api(`/api/v1/devices/${id}/sessions`, { method: 'POST' });
      assert.equal(acquired.status, 201);
      await new Promise((resolve) => setTimeout(resolve, 300));
      const health = await api('/api/v1/health');
      const devices = await api('/api/v1/devices');
      assert.equal(devices.body.devices.some((device) => device.id === id), false, 'silent probe must be swept');
      assert.equal(health.body.sessions, 0);
      assert.equal(health.body.devices, 0);
    } finally {
      baseUrl = savedUrl;
      await stopServer(instance);
    }
  });

  it('serves the console static files with no-store', async () => {
    const page = await fetch(new URL('/', baseUrl));
    assert.equal(page.status, 200);
    assert.match(page.headers.get('content-type') ?? '', /text\/html/);
    assert.equal(page.headers.get('cache-control'), 'no-store');
    const html = await page.text();
    // 断言语言中立：控制台经历过中文化重设计，写死英文文案会把一次纯文案改动判为
    // 回归。钉住与语言无关的稳定结构——文档类型、产品名、主挂载点、可跳过链接。
    assert.match(html, /<!doctype html>/i);
    assert.match(html, /TetherBench/);
    assert.match(html, /id="main-content"/);
    assert.match(html, /class="skip-link"/);

    for (const path of ['/app.js', '/styles.css']) {
      const asset = await fetch(new URL(path, baseUrl));
      assert.equal(asset.status, 200, `${path} must be served`);
      assert.equal(asset.headers.get('cache-control'), 'no-store');
      await asset.text();
    }

    const traversal = await fetch(new URL('/../VERSION', baseUrl));
    assert.ok([400, 404].includes(traversal.status), `path traversal must not serve VERSION, got ${traversal.status}`);
    const text = await traversal.text().catch(() => '');
    assert.ok(!text.includes('alpha'), 'VERSION content must not leak');
  });

  it('answers 405 with Allow for a known path and wrong method', async () => {
    const result = await api('/api/v1/devices', { method: 'DELETE' });
    assert.equal(result.status, 405);
    assert.ok(result.headers.get('allow')?.includes('POST'), 'Allow header must list POST');
  });

  it('sustains 300 sequential lifecycle rounds without leaking state', async () => {
    const baseline = await api('/api/v1/health');
    for (let round = 0; round < 300; round += 1) {
      const id = `soak-${round}`;
      const registered = await api('/api/v1/devices', { method: 'POST', body: { ...vectors.device, id } });
      assert.equal(registered.status, 201);
      const acquired = await api(`/api/v1/devices/${id}/sessions`, { method: 'POST' });
      assert.equal(acquired.status, 201);
      await api(`/api/v1/sessions/${acquired.body.id}/exchange`, { method: 'POST', body: vectors.exchange });
      await api(`/api/v1/sessions/${acquired.body.id}`, { method: 'DELETE' });
      const removed = await api(`/api/v1/devices/${id}`, { method: 'DELETE' });
      assert.equal(removed.status, 200);
    }
    const after = await api('/api/v1/health');
    assert.equal(after.body.devices, baseline.body.devices, 'device count must return to baseline');
    assert.equal(after.body.sessions, baseline.body.sessions, 'session count must return to baseline');
  });

  it('handles concurrent exchanges without dropping requests', async () => {
    // 并发数取 48：契约（gateway-http.md「输入与资源限制」）规定在途请求最多 64 个、
    // TCP 连接最多 128 条，超出者得到 429 request_limit 或不被接受。在容量内并发时
    // 实现不得丢请求——每个都必须拿到自己的回显。429/连接上限本身由
    // test/gateway-security.test.ts 覆盖，这里只钉"容量内零丢失"。
    const CONCURRENCY = 48;
    const id = uniqueId('concurrent');
    await registerDevice({ ...vectors.device, id });
    try {
      const acquired = await api(`/api/v1/devices/${id}/sessions`, { method: 'POST' });
      const results = await Promise.all(
        Array.from({ length: CONCURRENCY }, (_, index) => api(`/api/v1/sessions/${acquired.body.id}/exchange`, {
          method: 'POST', body: { data: `payload-${index}` },
        })),
      );
      for (const [index, result] of results.entries()) {
        assert.equal(result.status, 200, `exchange ${index} failed`);
        assert.equal(result.body.data, `payload-${index}`);
      }
      // 并发压力后服务仍须健康——证明没有连接或状态泄漏。
      assert.equal((await api('/api/v1/health')).status, 200, 'gateway must stay healthy after a concurrent burst');
      await api(`/api/v1/sessions/${acquired.body.id}`, { method: 'DELETE' });
    } finally {
      await cleanupDevice(id);
    }
  });

  // --- 请求帧与边界（契约"请求帧与畸形输入"一节）---
  // 这些不变式只能用裸套接字验证：fetch/undici 会拒绝重复头、拒绝手动
  // Transfer-Encoding，并且**在客户端就把 %2e 归一化掉**，服务端根本收不到编码形式。
  // 每条断言都按契约允许的实现集合写，不假设某一种具体处置。

  it('rejects a duplicated Host header instead of trusting the first', async () => {
    // RFC 9112 §3.2：HTTP/1.1 必须恰好一个 Host。取首个放行会让
    // "Host: 127.0.0.1:<port>" 后跟 "Host: evil.invalid" 绕过白名单（DNS-rebinding）。
    const response = await rawSend([
      'GET /api/v1/health HTTP/1.1',
      rawHost(),
      'Host: evil.invalid',
      'Connection: close',
      '',
      '',
    ].join('\r\n'));
    assert.ok(response.length > 0, 'must answer, not close with zero bytes');
    assert.equal(firstStatus(response), 400, `duplicate Host must yield 400, got ${firstStatus(response)}`);
  });

  it('rejects an HTTP/1.1 request with no Host header', async () => {
    // 400（传输层）而非 421：421 只表示"Host 存在但不在允许集合"。
    const response = await rawSend('GET /api/v1/health HTTP/1.1\r\nConnection: close\r\n\r\n');
    assert.ok(response.length > 0, 'must answer, not close with zero bytes');
    assert.equal(firstStatus(response), 400, `missing Host must yield 400, got ${firstStatus(response)}`);
  });

  it('answers oversized headers with 431 and never with zero bytes', async () => {
    // 2 MiB 超过所有实现的上限（Node llhttp ~16 KiB、Go ~1 MiB、Rust 32 KiB）。
    // 零字节响应会让客户端无法区分"服务拒绝"与"服务崩溃"，违反不变式 6。
    const response = await rawSend([
      'GET /api/v1/health HTTP/1.1',
      rawHost(),
      `X-Big: ${'b'.repeat(2 * 1024 * 1024)}`,
      'Connection: close',
      '',
      '',
    ].join('\r\n'));
    assert.ok(response.length > 0, 'oversized header must produce a response, not a zero-byte close');
    assert.equal(firstStatus(response), 431, `oversized header must yield 431, got ${firstStatus(response)}`);
  });

  it('does not send a response body for HEAD', async () => {
    // HEAD 发体会帧错乱：客户端不为 HEAD 读体，多发的字节被当成下一响应开头。
    // 无需攻击者——一个守规矩的 keep-alive 客户端管道化 HEAD+GET 即可触发。
    const response = await rawSend([
      'HEAD /api/v1/health HTTP/1.1',
      rawHost(),
      'Connection: close',
      '',
      '',
    ].join('\r\n'));
    const separator = response.indexOf('\r\n\r\n');
    assert.ok(separator > 0, `HEAD must produce a header block, got ${JSON.stringify(response.slice(0, 60))}`);
    assert.equal(
      response.slice(separator + 4),
      '',
      'HEAD response must carry no body — Content-Length may be present, the bytes must not be',
    );
  });

  it('answers Expect: 100-continue so a compliant client cannot deadlock', async () => {
    // 唯一的不变式是"不能死锁"：守规矩的客户端发完请求头后阻塞等 100 Continue 才发体，
    // 服务端若同时阻塞在读体上，双方互等到超时。两种处置都不死锁，均合规：
    //   (a) 接受路径：先回 100 Continue，再读体、再回最终响应（Node llhttp、Go、Rust）。
    //   (b) 拒绝路径：直接回 417（或 4xx）且不读体——既然要拒绝就不发 100，
    //       客户端拿到最终状态后不会再等 100，同样无死锁（codex gateway-http.md §Expect）。
    // 禁止的是"忽略 Expect 又阻塞读体"——那才会死锁，由差分测试真实等 100 的用例抓。
    const id = uniqueId('expect');
    const payload = JSON.stringify({ ...vectors.device, id });
    try {
      const response = await rawSend([
        'POST /api/v1/devices HTTP/1.1',
        rawHost(),
        'Content-Type: application/json',
        `Content-Length: ${Buffer.byteLength(payload)}`,
        'Expect: 100-continue',
        'Connection: close',
        '',
        payload,
      ].join('\r\n'));
      assert.ok(response.length > 0, 'server must answer, not close with zero bytes (deadlock/timeout)');
      const blocks = response.split(/(?=HTTP\/1\.[01] \d{3})/).filter(Boolean);
      const final = blocks[blocks.length - 1];
      const status = firstStatus(final);
      const sentContinue = /^HTTP\/1\.[01] 100 /.test(response);
      if (sentContinue) {
        // 处置 (a)：发了 100，最终响应必须完成注册。
        assert.equal(status, 201, `after a 100 Continue, registration must succeed, got ${status}`);
        const bodyStart = final.indexOf('{', final.indexOf('\r\n\r\n'));
        assert.ok(bodyStart > 0, 'final response must carry a JSON device object');
        const created = JSON.parse(final.slice(bodyStart, final.lastIndexOf('}') + 1));
        assert.equal(created.id, id, 'the registered device must be the one we sent');
      } else {
        // 处置 (b)：未发 100，必须直接给一个 4xx 终态（417 expectation_not_supported 或其它
        // 拒绝码），且不得是 2xx——没读体就声称成功会留下未消费字节，污染 keep-alive。
        assert.ok(status >= 400 && status < 500,
          `without a 100 Continue the final status must be a 4xx rejection, got ${status}`);
      }
    } finally {
      await cleanupDevice(id);
    }
  });

  it('never frames a CL+TE request so that trailing bytes become a second request', async () => {
    // 两种合规处置（契约"请求帧与畸形输入"）：400 fail-closed，或 TE 优先并丢弃 CL。
    // 禁止的是按 CL 分帧而把 TE 的字节留在流里——那是请求走私。
    // 可观测判据：首个状态必须是 4xx（对不存在设备的 POST 不可能成功），
    // 绝不能是 200，也不能因帧错位而只丢掉尾随请求。
    const response = await rawSend([
      'POST /api/v1/devices/ghost/heartbeat HTTP/1.1',
      rawHost(),
      'Content-Length: 30',
      'Transfer-Encoding: chunked',
      'Connection: keep-alive',
      '',
      '0',
      '',
      `GET /api/v1/health HTTP/1.1\r\n${rawHost()}\r\nConnection: close\r\n\r\n`,
    ].join('\r\n'));
    assert.ok(response.length > 0, 'must answer, not close with zero bytes');
    const first = firstStatus(response);
    assert.ok(
      first === 400 || first === 404,
      `CL+TE must be handled by one conformant disposition (400 fail-closed, or TE-precedence `
      + `yielding 404 for the unknown device); got ${first}. A 200 or a missing response means `
      + `the body-trailing bytes were mis-framed — request smuggling.`,
    );
  });

  it('rejects duplicate conflicting Content-Length values', async () => {
    // RFC 9112 §6.3：两个不同的 Content-Length 必须拒绝，否则帧边界不唯一。
    const response = await rawSend([
      'POST /api/v1/devices/ghost/heartbeat HTTP/1.1',
      rawHost(),
      'Content-Length: 5',
      'Content-Length: 60',
      'Connection: close',
      '',
      'AAAAA',
    ].join('\r\n'));
    assert.ok(response.length > 0, 'must answer, not close with zero bytes');
    assert.equal(firstStatus(response), 400, `conflicting Content-Length must yield 400, got ${firstStatus(response)}`);
  });

  it('rejects a duplicated Origin header rather than checking only the first', async () => {
    // 只查首个 Origin 是 CSRF 绕过：恶意值放第二个头即可。
    const response = await rawSend([
      'GET /api/v1/health HTTP/1.1',
      rawHost(),
      `Origin: ${baseUrl}`,
      'Origin: https://evil.invalid',
      'Connection: close',
      '',
      '',
    ].join('\r\n'));
    assert.ok(response.length > 0, 'must answer, not close with zero bytes');
    assert.equal(firstStatus(response), 403, `duplicate Origin must fail closed with 403, got ${firstStatus(response)}`);
  });

  it('normalizes encoded dot segments (%2e) before routing', async () => {
    // URL Standard 把 "%2e" 当点段（ASCII 大小写不敏感）。手写路由若用
    // `!contains('.')` 快路径跳过归一化，编码点段会逃过去直接 404。
    const health = await rawSend([
      'GET /api/v1/%2e/health HTTP/1.1',
      rawHost(),
      'Connection: close',
      '',
      '',
    ].join('\r\n'));
    assert.equal(
      firstStatus(health),
      200,
      '/api/v1/%2e/health must route like /api/v1/health (200), got '
      + `${firstStatus(health)} — the encoded dot segment was not normalized`,
    );
    // 大写编码形式同样必须归一化。
    const upper = await rawSend([
      'GET /api/v1/%2E/health HTTP/1.1',
      rawHost(),
      'Connection: close',
      '',
      '',
    ].join('\r\n'));
    assert.equal(firstStatus(upper), 200, 'uppercase %2E must normalize the same way');
  });
});
