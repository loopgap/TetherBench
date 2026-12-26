import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import net from 'node:net';
import { after, before, describe, it } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { exchangeAfterRevocation } from './pending-exchange.mjs';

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

async function api(path, { method = 'GET', body, headers = {}, raw, signal } = {}) {
  const response = await fetch(new URL(path, baseUrl), {
    method,
    signal,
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

function assertSecurityHeaders(response, label) {
  assert.equal(response.headers.get('cache-control'), 'no-store', `${label}: cache policy`);
  assert.equal(response.headers.get('cross-origin-resource-policy'), 'same-origin', `${label}: resource policy`);
  assert.equal(response.headers.get('x-content-type-options'), 'nosniff', `${label}: content type policy`);
  assert.equal(response.headers.get('referrer-policy'), 'no-referrer', `${label}: referrer policy`);
  assert.match(response.headers.get('content-security-policy') ?? '', /^default-src 'self'/, `${label}: CSP`);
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
  return rawExchange(Number(port), requestText, timeoutMs).then(({ data }) => data);
}

function rawExchange(port, requestText, timeoutMs = 5000) {
  return new Promise((resolve) => {
    const startedAt = Date.now();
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
      resolve({ data, closed: !timedOut, elapsedMs: Date.now() - startedAt });
    });
  });
}

function closeSocket(socket) {
  if (socket.readyState === 'closed') return Promise.resolve();
  return new Promise((resolve) => {
    socket.once('close', resolve);
    socket.destroy();
  });
}

function dripRequestUntilClose(port, requestText, byte, intervalMs, timeoutMs, maxWrites = Infinity) {
  return new Promise((resolve) => {
    const startedAt = Date.now();
    const socket = net.connect(port, '127.0.0.1');
    let data = '';
    let timedOut = false;
    let drip;
    let writes = 0;
    socket.setEncoding('latin1');
    socket.on('connect', () => {
      socket.write(requestText);
      drip = setInterval(() => {
        if (socket.destroyed) return;
        socket.write(byte);
        writes += 1;
        if (writes >= maxWrites) clearInterval(drip);
      }, intervalMs);
    });
    socket.on('data', (chunk) => { data += chunk; });
    socket.on('error', () => {});
    const timer = setTimeout(() => {
      timedOut = true;
      socket.destroy();
    }, timeoutMs);
    socket.on('close', () => {
      clearTimeout(timer);
      clearInterval(drip);
      resolve({ data, closed: !timedOut, elapsedMs: Date.now() - startedAt, writes });
    });
  });
}

function rawHost() {
  return `Host: 127.0.0.1:${new URL(baseUrl).port}`;
}

// 按响应自己的分帧方式取出体字节。三个实现合法地选不同分帧（Node 对 413 走
// chunked，Go/Rust 给 Content-Length），契约"超限体的处理"只要求错误体完整可达。
// 直接 JSON.parse 头后的原始字节会把 chunked 的长度前缀当成 JSON，故必须先解码。
function rawBodyOf(text) {
  const headerEnd = text.indexOf('\r\n\r\n');
  if (headerEnd < 0) return '';
  const head = text.slice(0, headerEnd);
  const rest = text.slice(headerEnd + 4);
  if (/transfer-encoding:\s*chunked/i.test(head)) {
    let out = '';
    let cursor = 0;
    for (;;) {
      const lineEnd = rest.indexOf('\r\n', cursor);
      if (lineEnd < 0) break;
      const size = Number.parseInt(rest.slice(cursor, lineEnd).trim(), 16);
      if (!Number.isFinite(size) || size === 0) break;
      out += rest.slice(lineEnd + 2, lineEnd + 2 + size);
      cursor = lineEnd + 2 + size + 2;
    }
    return out;
  }
  const declared = Number((head.match(/content-length:\s*(\d+)/i) ?? [])[1] ?? NaN);
  return Number.isFinite(declared) ? rest.slice(0, declared) : rest;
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
      const target = new URL(baseUrl);
      const health = await rawExchange(Number(target.port), [
        'GET /api/v1/health HTTP/1.1',
        `Host: ${target.host}`,
        'Connection: close',
        '',
        '',
      ].join('\r\n'));
      assert.ok(health.closed, `external target at ${baseUrl} did not close its health probe`);
      assert.equal(firstStatus(health.data), 200, `external target at ${baseUrl} did not answer /api/v1/health`);
    } else {
      ({ instance: server, url: baseUrl } = await startNodeServer());
    }
  });
  after(() => stopServer());

  it('closes connections above the shared TCP limit', async () => {
    const port = Number(new URL(baseUrl).port);
    const limit = vectors.transportLimits.maxConnections;
    const sockets = await Promise.all(Array.from({ length: limit + 1 }, () => new Promise((resolve, reject) => {
      const socket = net.connect(port, '127.0.0.1');
      socket.on('connect', () => resolve(socket));
      socket.once('error', () => resolve(socket));
    })));
    try {
      await delay(250);
      const open = sockets.filter((socket) => !socket.destroyed);
      assert.equal(open.length, limit,
        `the gateway should admit exactly ${limit} connections and close the overflow connection, got ${open.length}`);
      assert.ok(sockets.some((socket) => socket.destroyed),
        `the connection above the ${limit}-connection limit must be closed`);
    } finally {
      await Promise.all(sockets.map(closeSocket));
    }
  });

  it('returns 429 before boundary checks at the shared concurrent-request limit and releases capacity', async () => {
    const port = Number(new URL(baseUrl).port);
    const limit = vectors.transportLimits.maxConcurrentRequests;
    const sockets = [];
    const deviceId = uniqueId('request-limit');
    await registerDevice({ ...vectors.device, id: deviceId });
    try {
      try {
        for (let index = 0; index < limit; index += 1) {
          const socket = await new Promise((resolve, reject) => {
            const connection = net.connect(port, '127.0.0.1');
            connection.once('connect', () => resolve(connection));
            connection.once('error', reject);
          });
          socket.on('error', () => {});
          sockets.push(socket);
          socket.write([
            'POST /api/v1/devices HTTP/1.1',
            rawHost(),
            'Content-Type: application/json',
            'Content-Length: 100',
            'Connection: keep-alive',
            '',
            '{',
          ].join('\r\n'));
        }
        await delay(100);
        const rejectedHost = vectors.requestLimitPrecedence;
        const precedence = await rawExchange(port, [
          'GET /api/v1/health HTTP/1.1',
          `Host: ${rejectedHost.invalidHost}`,
          'Connection: close',
          '',
          '',
        ].join('\r\n'));
        assert.ok(precedence.closed, 'request-limit rejection must close the invalid-host connection');
        assert.equal(firstStatus(precedence.data), rejectedHost.status,
          'request admission takes precedence over the invalid Host check');
        assert.equal(JSON.parse(rawBodyOf(precedence.data)).error.code, rejectedHost.errorCode);

        const overflow = await rawExchange(port, [
          `POST /api/v1/devices/${deviceId}/sessions HTTP/1.1`,
          rawHost(),
          'Content-Length: 100',
          'Connection: close',
          '',
          '{',
        ].join('\r\n'), vectors.transportLimits.bodyDrainTimeoutMs + 1000);
        assert.ok(overflow.closed, 'over-limit request connection must close cleanly');
        assert.ok(overflow.elapsedMs <= vectors.transportLimits.bodyDrainTimeoutMs + 1000,
          'over-limit response must arrive within the bounded request-body drain deadline');
        assert.equal(firstStatus(overflow.data), 429);
        assert.match(overflow.data.split('\r\n\r\n', 1)[0], /connection:\s*close/i);
        assert.equal(JSON.parse(rawBodyOf(overflow.data)).error.code, 'request_limit');
      } finally {
        await Promise.all(sockets.map(closeSocket));
      }
      await delay(100);
      const acquired = await api(`/api/v1/devices/${deviceId}/sessions`, { method: 'POST' });
      assert.equal(acquired.status, 201,
        'the over-limit session request must not be routed and create a session');
      await api(`/api/v1/sessions/${acquired.body.id}`, { method: 'DELETE' });
      assert.equal((await api('/api/v1/health')).status, 200, 'request capacity must be returned after disconnect');
    } finally {
      await Promise.all(sockets.map(closeSocket));
      await cleanupDevice(deviceId);
    }
  });

  it('applies absolute header and JSON-body receive deadlines to slow drips', { timeout: 20_000 }, async () => {
    const port = Number(new URL(baseUrl).port);
    const headerTimeoutMs = vectors.transportLimits.headerTimeoutMs;
    const bodyTimeoutMs = vectors.transportLimits.jsonBodyTimeoutMs;
    const headerAllowanceMs = headerTimeoutMs + 2500;
    const bodyAllowanceMs = bodyTimeoutMs + 2500;
    const intervalMs = 200;
    const headerRequest = [
      'GET /api/v1/health HTTP/1.1',
      rawHost(),
      'X-Slow: ',
    ].join('\r\n');
    const bodyRequest = [
      'POST /api/v1/devices HTTP/1.1',
      rawHost(),
      'Content-Type: application/json',
      'Content-Length: 100',
      '',
      ' ',
    ].join('\r\n');
    const [header, body] = await Promise.all([
      dripRequestUntilClose(port, headerRequest, 'a', intervalMs, headerAllowanceMs),
      dripRequestUntilClose(port, bodyRequest, ' ', intervalMs, bodyAllowanceMs),
    ]);
    for (const [label, result, timeoutMs, allowanceMs] of [
      ['header', header, headerTimeoutMs, headerAllowanceMs],
      ['body', body, bodyTimeoutMs, bodyAllowanceMs],
    ]) {
      assert.ok(result.closed, `${label} drip connection must close at its absolute deadline (${result.elapsedMs} ms, ${result.data.length} response bytes)`);
      assert.ok(result.elapsedMs >= timeoutMs - 1500,
        `${label} closed before its deadline (${result.elapsedMs} ms)`);
      assert.ok(result.elapsedMs <= allowanceMs,
        `${label} exceeded its absolute receive budget (${result.elapsedMs} ms)`);
      const status = firstStatus(result.data);
      assert.ok(status === 0 || (status >= 400 && status < 500),
        `${label} timeout must not be reported as success, got ${status}`);
    }
  });

  it('keeps slow-drip oversized-body errors within the shared absolute drain deadline', async () => {
    const port = Number(new URL(baseUrl).port);
    const drainTimeoutMs = vectors.transportLimits.bodyDrainTimeoutMs;
    const result = await dripRequestUntilClose(port, [
      'POST /api/v1/devices HTTP/1.1',
      rawHost(),
      'Content-Type: application/json',
      `Content-Length: ${vectors.limits.maxBodyBytes + 1}`,
      '',
      'x',
    ].join('\r\n'), 'y', 1500, drainTimeoutMs + 1500, 1);
    // The first byte is sent with the headers and the delayed byte arrives before
    // the deadline. A renewed 2s read timeout would wait until after that budget.
    if (!externalUrl) assert.equal(result.writes, 1, 'the reference must receive the delayed drain byte');
    assert.ok(result.closed, 'rejected body connection must close after bounded draining');
    assert.ok(result.elapsedMs <= drainTimeoutMs + 750,
      `body drain exceeded its absolute deadline (${result.elapsedMs} ms)`);
    assert.equal(firstStatus(result.data), 413);
    assert.match(result.data.split('\r\n\r\n', 1)[0], /connection:\s*close/i,
      'an incomplete rejected body must close the connection cleanly');
    assert.equal(JSON.parse(rawBodyOf(result.data)).error.code, 'body_too_large');
  });

  it('reports prototype health from VERSION', async () => {
    const health = await api('/api/v1/health');
    assert.equal(health.status, 200);
    assert.equal(health.body.state, 'prototype');
    assert.equal(health.body.version, projectVersion);
    assert.equal(typeof health.body.devices, 'number');
    assert.equal(typeof health.body.sessions, 'number');
  });

  it('sends security headers on successful and rejected API responses', async () => {
    const health = await api('/api/v1/health');
    assert.equal(health.status, 200);
    assertSecurityHeaders(health, 'health');

    const missing = await api('/api/v1/no-such-route');
    assert.equal(missing.status, 404);
    assert.equal(typeof missing.body.error.message, 'string');
    assert.ok(missing.body.error.message.length > 0);
    assertSecurityHeaders(missing, 'not found');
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

  it('requires Origin to match the actual Host and rejects an explicitly empty Origin', async () => {
    const port = new URL(baseUrl).port;
    for (const host of vectors.originBoundary.hosts) {
      const sendOrigin = (origin) => rawSend([
        'GET /api/v1/health HTTP/1.1',
        `Host: ${host}:${port}`,
        `Origin: ${origin}`,
        'Connection: close', '', '',
      ].join('\r\n'));
      assert.equal(firstStatus(await sendOrigin(`http://${host}:${port}`)), 200);
      const otherHost = vectors.originBoundary.hosts.find((candidate) => candidate !== host);
      for (const origin of ['', 'null', `http://${otherHost}:${port}`]) {
        const response = await sendOrigin(origin);
        assert.equal(firstStatus(response), vectors.originBoundary.status, `${host}: Origin ${JSON.stringify(origin)}`);
        assert.match(response, new RegExp(vectors.originBoundary.errorCode));
      }
    }
  });

  it('completes the device and session lifecycle', async () => {
    const id = uniqueId('lifecycle');
    const secondId = uniqueId('lifecycle-second');
    const registered = await registerDevice({ ...vectors.device, id });
    let secondRegistered;
    const assertPublicDevice = (device, sessionActive) => {
      assert.deepEqual(Object.keys(device).sort(), [...vectors.publicDeviceFields].sort());
      assert.equal(device.id, id);
      assert.equal(device.name, vectors.device.name);
      assert.deepEqual(device.capabilities, vectors.device.capabilities);
      assert.equal(device.connected, true);
      assert.equal(device.sessionActive, sessionActive);
      assert.ok(typeof device.lastSeenAt === 'string');
      assert.ok(Number.isFinite(Date.parse(device.lastSeenAt)), 'lastSeenAt must be a parseable timestamp');
    };
    try {
      secondRegistered = await registerDevice({ ...vectors.secondDevice, id: secondId });
      assertPublicDevice(registered, false);
      assert.equal('sessionId' in registered, false, 'internal session id must not leak');

      const listed = await api('/api/v1/devices');
      assert.equal(listed.status, 200);
      assert.ok(Array.isArray(listed.body.devices));
      const found = listed.body.devices.find((device) => device.id === id);
      assert.ok(found, 'registered device must appear in the list');
      assert.equal('sessionId' in found, false);
      assert.equal(secondRegistered.name, vectors.secondDevice.name);
      const listedIds = listed.body.devices.map((device) => device.id);
      assert.ok(listedIds.indexOf(id) < listedIds.indexOf(secondId), 'devices must retain registration order');

      const duplicate = await api('/api/v1/devices', { method: 'POST', body: { ...vectors.device, id } });
      assert.equal(duplicate.status, 409);
      assert.equal(duplicate.body.error.code, 'device_exists');

      await delay(2);
      const heartbeat = await api(`/api/v1/devices/${id}/heartbeat`, { method: 'POST' });
      assert.equal(heartbeat.status, 200);
      assertPublicDevice(heartbeat.body, false);
      assert.ok(Date.parse(heartbeat.body.lastSeenAt) > Date.parse(registered.lastSeenAt),
        'heartbeat must refresh lastSeenAt');

      const acquired = await api(`/api/v1/devices/${id}/sessions`, { method: 'POST' });
      assert.equal(acquired.status, 201);
      assert.equal(acquired.body.deviceId, id);
      assert.ok(acquired.body.id.length > 0);

      const busy = await api(`/api/v1/devices/${id}/sessions`, { method: 'POST' });
      assert.equal(busy.status, 409);
      assert.equal(busy.body.error.code, 'session_busy');

      const activeHeartbeat = await api(`/api/v1/devices/${id}/heartbeat`, { method: 'POST' });
      assert.equal(activeHeartbeat.status, 200);
      assertPublicDevice(activeHeartbeat.body, true);

      const afterAcquire = await api('/api/v1/devices');
      assert.equal(afterAcquire.body.devices.find((device) => device.id === id).sessionActive, true);

      for (const body of [vectors.exchange, { data: vectors.exchange.lineSeparators }]) {
        const exchanged = await api(`/api/v1/sessions/${acquired.body.id}/exchange`, { method: 'POST', body });
        assert.equal(exchanged.status, 200);
        assert.equal(exchanged.body.data, body.data);
        assert.equal(exchanged.body.byteLength, Buffer.byteLength(body.data, 'utf8'));
      }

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
      await Promise.all([cleanupDevice(id), cleanupDevice(secondId)]);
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
      assert.equal(typeof result.body.error.message, 'string', `${name} error message must be display text`);
      assert.ok(result.body.error.message.length > 0, `${name} error message must not be empty`);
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

  it('preserves U+0085 around device names in the response and device list', async () => {
    const id = uniqueId('name-nel');
    const { input, stored } = vectors.nameTrim.nelWrapped;
    try {
      const registered = await api('/api/v1/devices', {
        method: 'POST', body: { ...vectors.device, id, name: input },
      });
      assert.equal(registered.status, 201);
      assert.equal(registered.body.name, stored);

      const listed = await api('/api/v1/devices');
      assert.equal(listed.body.devices.find((device) => device.id === id)?.name, stored);
    } finally {
      await cleanupDevice(id);
    }
  });

  it('accepts exactly the capability limit', async () => {
    const id = uniqueId('capability-limit');
    const capabilities = Array.from(
      { length: vectors.limits.maxCapabilities },
      (_, index) => 'cap' + index,
    );
    try {
      const registered = await registerDevice({ ...vectors.device, id, capabilities });
      assert.deepEqual(registered.capabilities, capabilities);
    } finally {
      await cleanupDevice(id);
    }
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
    // 不吞 fetch 异常。原写法是 `.catch(() => null)` 加 `if (result)`：网关若对每个
    // 敌意连接直接 RST 而一个字节都不回，三个 fetch 全抛，断言一条不跑，测试照样绿。
    // 而"连接被关掉却没收到响应"恰恰是本套件要抓的缺陷（见 gateway-security.test.ts
    // 的 zero-byte 断言）。契约对每种敌意体都要求给出终态响应。
    // await fetch() 本身不抛即证明每个敌意体都得到了响应而非断链，无需计数。
    for (const [index, raw] of hostile.entries()) {
      const result = await fetch(new URL('/api/v1/devices', baseUrl), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: raw.length === 0 ? undefined : raw,
      });
      assert.ok(result.status >= 400 && result.status < 600,
        `hostile body ${index} expected 4xx/5xx, got ${result.status}`);
      // 体读取失败 = 响应被截断（半关连接 / RST 丢弃发送缓冲），同样是缺陷。
      const text = await result.text();
      assert.ok(text.length > 0, `hostile body ${index} got a status but a truncated body`);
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

  it('expires a silent probe and releases its session', { timeout: 25_000 }, async () => {
    const savedUrl = baseUrl;
    const local = externalUrl ? null : await startNodeServer({ heartbeatTimeoutMs: 120, sweepIntervalMs: 10 });
    if (local) baseUrl = local.url;
    const id = uniqueId('silent');
    try {
      await registerDevice({ ...vectors.device, id });
      const acquired = await api(`/api/v1/devices/${id}/sessions`, { method: 'POST' });
      assert.equal(acquired.status, 201);
      const sessionPath = `/api/v1/sessions/${acquired.body.id}`;
      const deadline = performance.now() + (externalUrl ? 20_000 : 1000);
      while (performance.now() < deadline) {
        const devices = await api('/api/v1/devices', { signal: AbortSignal.timeout(1500) });
        assert.equal(devices.status, 200);
        if (!devices.body.devices.some((device) => device.id === id)) {
          const session = await api(sessionPath, { signal: AbortSignal.timeout(1500) });
          assert.equal(session.status, 404, 'expiring a probe must release its session');
          assert.equal(session.body.error.code, 'session_not_found');
          return;
        }
        await delay(externalUrl ? 250 : 40);
      }
      assert.fail('silent probe must be swept before the test deadline');
    } finally {
      await cleanupDevice(id);
      baseUrl = savedUrl;
      if (local) await stopServer(local.instance);
    }
  });

  it('serves console static files with security headers and no-store', async () => {
    const page = await fetch(new URL('/', baseUrl));
    assert.equal(page.status, 200);
    assert.match(page.headers.get('content-type') ?? '', /text\/html/);
    assertSecurityHeaders(page, '/');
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
      assertSecurityHeaders(asset, path);
      await asset.text();
    }

    const traversal = await fetch(new URL('/../VERSION', baseUrl));
    assert.ok([400, 404].includes(traversal.status), `path traversal must not serve VERSION, got ${traversal.status}`);
    // 不吞体读取异常：`.catch(() => '')` 会让"连接被截断"与"干净的 404"不可区分，
    // 于是空字符串永远不含 'alpha'，这行断言在响应被截断时静默通过。
    const text = await traversal.text();
    assert.ok(!text.includes('alpha'), 'VERSION content must not leak');
  });

  it('answers 405 with Allow for a known path and wrong method', async () => {
    const result = await api('/api/v1/devices', { method: 'DELETE' });
    assert.equal(result.status, 405);
    assert.ok(result.headers.get('allow')?.includes('POST'), 'Allow header must list POST');
  });

  it('rejects cross-site and same-site requests by Sec-Fetch-Site even without Origin', async () => {
    // 校验优先级第 4 步。浏览器发跨站请求时可以不带 Origin（也允许带匹配的 Origin），
    // 只查 Origin 等于没有这道 CSRF 防线。Go/Rust 曾完全缺失这一步：cross-site 的
    // DELETE 能一路走到资源查询，拿到 404 device_not_found 而不是 403。
    for (const site of ['cross-site', 'same-site']) {
      const response = await fetch(new URL('/api/v1/health', baseUrl), { headers: { 'Sec-Fetch-Site': site } });
      assert.equal(response.status, 403, `Sec-Fetch-Site: ${site} must be rejected`);
      assert.equal((await response.json()).error.code, 'origin_not_allowed');
    }
    for (const site of ['same-origin', 'none']) {
      const response = await fetch(new URL('/api/v1/health', baseUrl), { headers: { 'Sec-Fetch-Site': site } });
      assert.equal(response.status, 200, `Sec-Fetch-Site: ${site} must be allowed`);
      await response.arrayBuffer();
    }
    // 缺失 Sec-Fetch-Site（非浏览器客户端）不得被拒。
    assert.equal((await api('/api/v1/health')).status, 200);

    // 状态变更路径同样受保护：被拒必须发生在资源查询之前，故是 403 而非 404。
    const response = await rawSend([
      `DELETE /api/v1/devices/${uniqueId('csrf')} HTTP/1.1`,
      rawHost(),
      'Sec-Fetch-Site: cross-site',
      'Content-Length: 0',
      'Connection: close',
      '',
      '',
    ].join('\r\n'));
    assert.equal(firstStatus(response), 403, 'a cross-site state-changing request must be refused, not routed');
    assert.match(response, /origin_not_allowed/);
  });

  it('refuses a body the client declared compressed, before checking its size', async () => {
    // 校验优先级第 6 步。Go/Rust 曾把客户端声明为 gzip 的体当原始 JSON 解析。
    // 缺失这一步还会静默重排第 6/7 与第 6/10 的优先级，故三种叠加都钉住。
    const payload = JSON.stringify({ ...vectors.device, id: uniqueId('ce') });
    const withEncoding = (encoding) => rawSend([
      'POST /api/v1/devices HTTP/1.1',
      rawHost(),
      'Content-Type: application/json',
      `Content-Encoding: ${encoding}`,
      `Content-Length: ${Buffer.byteLength(payload)}`,
      'Connection: close',
      '',
      payload,
    ].join('\r\n'));

    for (const encoding of ['gzip', 'deflate', 'br', 'IDENTITY']) {
      const response = await withEncoding(encoding);
      assert.equal(firstStatus(response), 415, `Content-Encoding: ${encoding} must be refused`);
      assert.match(response, /unsupported_content_encoding/);
    }
    // 单个小写 identity 是唯一被接受的值。
    const identity = await withEncoding('identity');
    assert.equal(firstStatus(identity), 201, 'a single identity encoding must be accepted');

    // 重复值必须拒绝：只查首个头会把 `identity, identity` 误判为合法。
    const duplicate = await rawSend([
      'POST /api/v1/devices HTTP/1.1',
      rawHost(),
      'Content-Type: application/json',
      `Content-Length: ${Buffer.byteLength(payload)}`,
      'Content-Encoding: identity',
      'Content-Encoding: identity',
      'Connection: close',
      '',
      payload,
    ].join('\r\n'));
    assert.equal(firstStatus(duplicate), 415, 'a repeated Content-Encoding must be refused, not folded to identity');

    // 第 6 步先于第 7 步：既压缩又超限是 415，不是 413。
    const oversize = await rawSend([
      'POST /api/v1/devices HTTP/1.1',
      rawHost(),
      'Content-Type: application/json',
      'Content-Encoding: gzip',
      'Content-Length: 20480',
      'Connection: close',
      '',
      'x'.repeat(20480),
    ].join('\r\n'));
    assert.equal(firstStatus(oversize), 415, 'Content-Encoding must be checked before the size limit');

    await cleanupDevice(JSON.parse(payload).id);
  });

  it('never routes HTTP requests hidden inside a rejected encoded body', async () => {
    const vector = vectors.unsupportedEncodingBody;
    for (const framing of vector.framings) {
      const id = uniqueId('encoded-body');
      await registerDevice({ ...vectors.device, id });
      try {
        const hidden = [
          `DELETE /api/v1/devices/${id} HTTP/1.1`, rawHost(),
          'Connection: keep-alive', '', '',
        ].join('\r\n');
        const body = framing === 'chunked'
          ? `${Buffer.byteLength(hidden).toString(16)}\r\n${hidden}\r\n0\r\n\r\n` : hidden;
        const response = await rawSend([
          'POST /api/v1/devices HTTP/1.1', rawHost(),
          `Content-Encoding: ${vector.encoding}`,
          framing === 'chunked' ? 'Transfer-Encoding: chunked' : `Content-Length: ${Buffer.byteLength(hidden)}`,
          '', body + ['GET /api/v1/health HTTP/1.1', rawHost(), 'Connection: close', '', ''].join('\r\n'),
        ].join('\r\n'));
        const statuses = [...response.matchAll(/HTTP\/1\.[01] (\d{3})/g)].map((match) => Number(match[1]));
        assert.ok(JSON.stringify(statuses) === JSON.stringify([vector.status])
          || JSON.stringify(statuses) === JSON.stringify([vector.status, 200]), `${framing}: unexpected responses ${statuses}`);
        assert.match(response, new RegExp(vector.errorCode));
        const listed = await api('/api/v1/devices');
        assert.ok(listed.body.devices.some((device) => device.id === id), `${framing}: hidden DELETE must never run`);
      } finally { await cleanupDevice(id); }
    }
  });

  it('rejects a pending exchange after its session or owning device is removed', async () => {
    const vector = vectors.exchangeSessionRevocation;
    for (const action of vector.actions) {
      const id = uniqueId('pending-exchange');
      await registerDevice({ ...vectors.device, id });
      try {
        const acquired = await api(`/api/v1/devices/${id}/sessions`, { method: 'POST' });
        assert.equal(acquired.status, 201);
        const sessionPath = `/api/v1/sessions/${acquired.body.id}`;
        const result = await exchangeAfterRevocation(baseUrl, acquired.body.id, vector.data, async () => {
          const revoked = await api(action === 'release-session' ? sessionPath : `/api/v1/devices/${id}`,
            { method: 'DELETE' });
          assert.equal(revoked.status, 200, `${action} must complete before the exchange body`);
        });
        assert.equal(result.status, vector.status, action);
        assert.equal(result.body.error.code, vector.errorCode, action);
        assert.equal((await api(sessionPath)).status, 404, 'an exchange must not restore a revoked session');
        const listed = await api('/api/v1/devices');
        const device = listed.body.devices.find((device) => device.id === id);
        if (action === 'remove-device') assert.equal(device, undefined);
        else assert.equal(device.sessionActive, false);
      } finally { await cleanupDevice(id); }
    }
  });

  it('serves GET /api/v1/sessions/{id} with the full session lifecycle', async () => {
    // 契约端点表曾漏列这条路由，Go/Rust 因而只实现 DELETE——缺口穿过全部门禁，
    // 因为既有用例从不 GET 它。这不是理论问题：控制台 app.ts 每次加载都调它恢复
    // 上次会话，且只容忍 404，收到 405 会直接抛出。
    const id = uniqueId('session-get');
    await registerDevice({ ...vectors.device, id });
    try {
      const acquired = await api(`/api/v1/devices/${id}/sessions`, { method: 'POST' });
      assert.equal(acquired.status, 201);
      const sessionId = acquired.body.id;

      const live = await api(`/api/v1/sessions/${sessionId}`);
      assert.equal(live.status, 200, 'a live session must be readable, not 405');
      assert.deepEqual(live.body, {
        id: sessionId,
        deviceId: id,
        createdAt: acquired.body.createdAt,
      }, 'GET must return the same shape as the 201 that created it');

      // 错误方法必须给出与真实路由一致的 Allow。
      const wrong = await api(`/api/v1/sessions/${sessionId}`, { method: 'PUT' });
      assert.equal(wrong.status, 405);
      const allow = (wrong.headers.get('allow') ?? '').split(',').map((method) => method.trim());
      assert.deepEqual(allow.sort(), ['DELETE', 'GET'], `Allow must list exactly GET and DELETE, got ${allow}`);

      const released = await api(`/api/v1/sessions/${sessionId}`, { method: 'DELETE' });
      assert.equal(released.status, 200);
      assert.equal((await api(`/api/v1/sessions/${sessionId}`)).status, 404, 'a released session must 404');
      assert.equal((await api(`/api/v1/sessions/${randomUUID()}`)).status, 404, 'an unknown session must 404');

      // 设备被删时其会话必须一并消失（不变式 3）。
      const second = await api(`/api/v1/devices/${id}/sessions`, { method: 'POST' });
      assert.equal(second.status, 201);
      await api(`/api/v1/devices/${id}`, { method: 'DELETE' });
      assert.equal((await api(`/api/v1/sessions/${second.body.id}`)).status, 404,
        'deleting a device must cascade to its session');
    } finally {
      await cleanupDevice(id);
    }
  });

  it('rejects invalid UTF-8 inside a JSON string rather than decoding it lossily', async () => {
    // 契约 §JSON 解析的边界语义要求拒绝：有损解码会改写 JSON 文本语义（同一份原始
    // 字节可能被解读成不同字符串，两个不同的非法序列还可能塌缩成同一个 name）。
    // 非法字节必须放在字符串**值**里且 id 合法——放进 id 会先被 id 正则拒绝，
    // 于是测的是 id 校验而不是 UTF-8 校验。
    for (const bytes of [[0xff], [0xff, 0xfe], [0xc3, 0x28]]) {
      const id = uniqueId('utf8');
      const body = Buffer.concat([
        Buffer.from(`{"id":"${id}","name":"a`), Buffer.from(bytes), Buffer.from('","capabilities":[]}'),
      ]);
      const result = await api('/api/v1/devices', { method: 'POST', raw: body });
      assert.equal(result.status, 400,
        `invalid UTF-8 ${JSON.stringify(bytes)} must be rejected, got ${result.status}`);
      assert.equal(result.body?.error?.code, 'invalid_json');
      // 不得留下任何设备：拒绝必须发生在状态变更之前。
      const listed = await api('/api/v1/devices');
      assert.equal(listed.body.devices.some((device) => device.id === id), false,
        'a rejected registration must not create a device');
    }
    // 对照：合法 UTF-8（含多字节字符）必须照常接受，否则上面的断言是空跑。
    const good = uniqueId('utf8-ok');
    const accepted = await api('/api/v1/devices', {
      method: 'POST', body: { ...vectors.device, id: good, name: '探针-✓' },
    });
    assert.equal(accepted.status, 201);
    assert.equal(accepted.body.name, '探针-✓');
    await cleanupDevice(good);
  });

  it('delivers a complete 413 to a closing connection instead of zero bytes', async () => {
    // 不变式 6 + "超限体的处理"。接收缓冲里残留未读字节时关闭连接，TCP 会发 RST 并
    // 丢弃发送缓冲，客户端收零字节。Go 曾把排空 defer 注册在体积检查之后，四条路径
    // 全部可能零字节；keep-alive 下 net/http 自行排空故不复现——既有用例只用 fetch 测
    // 超限体，所以这个缺陷穿过了全部门禁。
    //
    // 这是**竞态**而非必然：RST 与响应写入的先后取决于调度。实测未修复的 Go 对
    // 20 KiB 超限体 40 次采样中 7 次零字节（约 17%），单次采样对已损坏实现有约 83%
    // 概率通过——那正是本套件要消灭的假阴性。未读积压足够大时 RST 必然先于响应：
    // 1 MiB 体实测把未修复 Go 变成 12/12 确定性零字节。故用 1 MiB 体 + 3 次采样，
    // 漏检概率（3 次全过）约 0.03%，而合规实现每次都是确定的 413。
    const id = uniqueId('zero');
    const oversize = JSON.stringify({ ...vectors.device, id, name: 'x'.repeat(1024 * 1024) });
    const SAMPLES = 3;
    for (const path of ['/api/v1/devices', `/api/v1/devices/${id}/heartbeat`, '/api/v1/nope']) {
      const script = [
        `POST ${path} HTTP/1.1`,
        rawHost(),
        'Content-Type: application/json',
        `Content-Length: ${Buffer.byteLength(oversize)}`,
        'Connection: close',
        '',
        oversize,
      ].join('\r\n');

      const statuses = [];
      for (let sample = 0; sample < SAMPLES; sample += 1) {
        const response = await rawSend(script);
        assert.ok(response.length > 0,
          `${path}: oversize body on a closing connection must not yield zero bytes `
          + `(sample ${sample + 1}/${SAMPLES} — this is a race, so it fails intermittently)`);
        assert.equal(firstStatus(response), 413, `${path}: the size limit precedes routing and body checks`);
        statuses.push(response);
      }

      // 错误体必须完整可达且可解析，而不是被 RST 截断。三个实现合法地选不同分帧
      // （Node 对 413 走 chunked，Go/Rust 给 Content-Length），故按响应自己的分帧解码。
      for (const response of statuses) {
        const body = rawBodyOf(response);
        let parsed = null;
        try {
          parsed = JSON.parse(body);
        } catch (error) {
          assert.fail(`${path}: error body is not complete JSON — ${error.message}; got ${JSON.stringify(body)}`);
        }
        assert.deepEqual(parsed.error.code, 'body_too_large');

        // 分帧必须无歧义：定长响应的声明值要等于实际体字节数，chunked 响应要有终止块。
        // 两者都满足不了就是帧错位——下一个复用请求会把尾字节读成响应的开头。
        const head = response.slice(0, response.indexOf('\r\n\r\n'));
        if (/transfer-encoding:\s*chunked/i.test(head)) {
          assert.match(response, /\r\n0\r\n\r\n$/, `${path}: chunked 413 must end with a terminator chunk`);
        } else {
          const declared = Number((head.match(/content-length:\s*(\d+)/i) ?? [])[1] ?? NaN);
          const actual = Buffer.byteLength(response.slice(response.indexOf('\r\n\r\n') + 4));
          assert.equal(declared, actual,
            `${path}: declared ${declared} but sent ${actual} body bytes — ambiguous framing`);
        }
      }
    }
    await cleanupDevice(id);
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

  it('rejects whitespace between a header field name and its colon', async () => {
    const malformed = vectors.malformedHeaders.whitespaceBeforeColon;
    const response = await rawSend([
      'GET /api/v1/health HTTP/1.1',
      `${malformed.fieldName}: 127.0.0.1:${new URL(baseUrl).port}`,
      'Connection: close',
      '',
      '',
    ].join('\r\n'));
    assert.ok(response.length > 0, 'malformed header must produce a response, not a zero-byte close');
    assert.equal(firstStatus(response), malformed.status);
  });

  it('accepts only HTTP OWS around an ASCII decimal Content-Length', { timeout: 15_000 }, async () => {
    const port = Number(new URL(baseUrl).port);
    const makeRequest = (value) => [
      'GET /api/v1/health HTTP/1.1',
      rawHost(),
      `Content-Length: ${value}`,
      'Connection: close',
      '',
      '',
    ].join('\r\n');

    const valid = await rawExchange(port, makeRequest(vectors.malformedContentLength.validOuterOws));
    assert.ok(valid.closed, 'valid Content-Length request must close cleanly');
    assert.equal(firstStatus(valid.data), 200, 'outer SP/HTAB around decimal digits must be accepted');

    for (const malformed of vectors.malformedContentLength.invalidValues) {
      const result = await rawExchange(port, makeRequest(malformed.value));
      assert.ok(result.closed, `${malformed.name}: malformed framing must close cleanly`);
      assert.equal(firstStatus(result.data), vectors.malformedContentLength.status,
        `${malformed.name}: invalid Content-Length must yield 400`);
      assert.match(result.data.split('\r\n\r\n', 1)[0], /connection:\s*close/i,
        `${malformed.name}: invalid framing must not leave the connection reusable`);
    }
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
    //   (b) 拒绝路径：直接回 417 且不读体——既然要拒绝就不发 100，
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
        // 处置 (b)：未发 100，必须直接拒绝 Expect，且不得声称请求成功。
        assert.equal(status, vectors.expectation.status,
          `without a 100 Continue the final status must be 417, got ${status}`);
      }
    } finally {
      await cleanupDevice(id);
    }
  });

  it('rejects unknown and repeated Expect values without waiting for a body', { timeout: 15_000 }, async () => {
    const port = Number(new URL(baseUrl).port);
    const payload = JSON.stringify({ ...vectors.device, id: uniqueId('expect-rejected') });
    const cases = [
      ['unknown value', [vectors.expectation.unknown], Buffer.byteLength(payload)],
      ['repeated field lines', vectors.expectation.duplicateLines, Buffer.byteLength(payload)],
      ['valid and unknown field lines', vectors.expectation.mixedLines, Buffer.byteLength(payload)],
      ['comma-list value', [vectors.expectation.commaList], Buffer.byteLength(payload)],
      ['100-continue without a body', [vectors.expectation.validContinue], 0],
    ];

    for (const [label, values, contentLength] of cases) {
      const request = [
        'POST /api/v1/devices HTTP/1.1',
        rawHost(),
        'Content-Type: application/json',
        `Content-Length: ${contentLength}`,
        ...values.map((value) => `Expect: ${value}`),
        'Connection: close',
        '',
        '',
      ].join('\r\n');
      const result = await rawExchange(port, request, 3500);
      const responseHead = result.data.split('\r\n\r\n', 1)[0];
      assert.ok(result.closed, `${label}: the rejected request must close cleanly`);
      assert.equal(firstStatus(result.data), vectors.expectation.status,
        `${label}: Expect must be rejected with 417`);
      assert.doesNotMatch(responseHead, /HTTP\/1\.[01] 100 Continue/i,
        `${label}: unsupported expectations must not receive 100 Continue`);
      assert.match(responseHead, /connection:\s*close/i,
        `${label}: the unread request body requires a closed connection`);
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

  it('applies the selected CL+TE framing policy before Expect and Content-Encoding', async () => {
    const policy = vectors.clTeCombinedPriority;
    const id = uniqueId('clte-hidden');
    await registerDevice({ ...vectors.device, id });
    try {
      const hidden = [
        `DELETE /api/v1/devices/${id} HTTP/1.1`, rawHost(), 'Connection: keep-alive', '', '',
      ].join('\r\n');
      const chunked = `${Buffer.byteLength(hidden).toString(16)}\r\n${hidden}\r\n0\r\n\r\n`;
      const trailing = ['GET /api/v1/health HTTP/1.1', rawHost(), 'Connection: close', '', ''].join('\r\n');
      const send = async (extraHeaders) => rawExchange(Number(new URL(baseUrl).port), [
        'POST /api/v1/devices HTTP/1.1', rawHost(), 'Content-Length: 30',
        'Transfer-Encoding: chunked', ...extraHeaders, 'Connection: keep-alive', '', '',
      ].join('\r\n') + chunked + trailing);

      const expectation = await send([`Expect: ${policy.unknownExpectation}`]);
      const encoding = await send([`Content-Encoding: ${policy.unsupportedEncoding}`]);
      for (const [label, result] of [['Expect', expectation], ['Content-Encoding', encoding]]) {
        assert.ok(result.closed, `${label}: the rejected request must close cleanly`);
        assert.ok(result.data.length > 0, `${label}: must send a response before closing`);
      }
      const statuses = [firstStatus(expectation.data), firstStatus(encoding.data)];
      assert.ok(
        JSON.stringify(statuses) === JSON.stringify(policy.directRejectStatuses)
          || JSON.stringify(statuses) === JSON.stringify(policy.transferEncodingPriorityStatuses),
        `CL+TE must use one policy consistently; got [${statuses}], expected `
          + `${JSON.stringify(policy.directRejectStatuses)} or ${JSON.stringify(policy.transferEncodingPriorityStatuses)}`,
      );
      assert.doesNotMatch(expectation.data, /HTTP\/1\.[01] 100 Continue/i,
        'an unsupported expectation must never receive 100 Continue');
      assert.match(expectation.data.split('\r\n\r\n', 1)[0], /connection:\s*close/i,
        'the rejected expectation must close with the unread body');
      const encodingStatuses = [...encoding.data.matchAll(/HTTP\/1\.[01] (\d{3})/g)].map((match) => Number(match[1]));
      if (encodingStatuses.length === 1) {
        assert.match(encoding.data.split('\r\n\r\n', 1)[0], /connection:\s*close/i,
          'a single response must close cleanly when the encoded body is not drained');
      } else {
        assert.deepEqual(encodingStatuses, [policy.transferEncodingPriorityStatuses[1], 200],
          'a reused connection may serve only the trailing health request after draining the chunked body');
      }
      const listed = await api('/api/v1/devices');
      assert.ok(listed.body.devices.some((device) => device.id === id),
        'the hidden DELETE inside the chunked request body must never run');
    } finally { await cleanupDevice(id); }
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

  it('handles duplicate identical Content-Length without weakening bodyless-route priority', async () => {
    for (const { body, statuses } of vectors.duplicateContentLength) {
      const length = Buffer.byteLength(body);
      const response = await rawSend([
        'POST /api/v1/devices/ghost/heartbeat HTTP/1.1',
        rawHost(),
        `Content-Length: ${length}`,
        `Content-Length: ${length}`,
        'Connection: close',
        '',
        body,
      ].join('\r\n'));
      assert.ok(response.length > 0, 'must answer, not close with zero bytes');
      assert.ok(statuses.includes(firstStatus(response)),
        `duplicate Content-Length ${length} expected [${statuses}], got ${firstStatus(response)}`);
    }
  });

  it('honors Connection: close in repeated fields and comma-separated options', async () => {
    const headerForms = [
      vectors.connectionClose.fields.map((value) => `Connection: ${value}`),
      [`Connection: ${vectors.connectionClose.combined}`],
    ];
    for (const headers of headerForms) {
      const request = [
        'GET /api/v1/health HTTP/1.1',
        rawHost(),
        ...headers,
        '',
        '',
      ].join('\r\n');
      const { data, closed } = await rawExchange(Number(new URL(baseUrl).port), request);
      const statuses = [...data.matchAll(/HTTP\/1\.[01] (\d{3})/g)].map((match) => Number(match[1]));
      assert.deepEqual(statuses, [200], `valid request with Connection: close must get one response, got ${JSON.stringify(statuses)}`);
      assert.match(data.split('\r\n\r\n', 1)[0], /connection:\s*close/i);
      assert.equal(closed, true, 'the connection must close after the first response');
    }
  });

  it('finishes registration on Connection: close without executing a pipelined DELETE', async () => {
    const id = uniqueId('close');
    const body = JSON.stringify({ ...vectors.device, id });
    const request = [
      'POST /api/v1/devices HTTP/1.1', rawHost(),
      `Connection: ${vectors.connectionClose.single}`,
      'Content-Type: application/json', `Content-Length: ${Buffer.byteLength(body)}`, '',
      body + `DELETE /api/v1/devices/${id} HTTP/1.1`, rawHost(), '', '',
    ].join('\r\n');
    try {
      const { data, closed } = await rawExchange(Number(new URL(baseUrl).port), request);
      assert.deepEqual([...data.matchAll(/HTTP\/1\.[01] (\d{3})/g)].map((match) => Number(match[1])), [201]);
      assert.equal(JSON.parse(rawBodyOf(data)).id, id);
      assert.equal(closed, true);
      const listed = await api('/api/v1/devices');
      assert.ok(listed.body.devices.some((device) => device.id === id), 'pipelined DELETE must not run');
    } finally { await cleanupDevice(id); }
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
