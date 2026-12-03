import assert from 'node:assert/strict';
import { request as httpRequest } from 'node:http';
import { Socket } from 'node:net';
import type { ClientRequest, IncomingMessage, Server } from 'node:http';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { createGatewayServer } from '../apps/gateway/server.ts';

async function gateway(t: TestContext): Promise<{ server: Server; base: string }> {
  const server = createGatewayServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>((resolve, reject) => {
    server.closeAllConnections();
    server.close((error) => error ? reject(error) : resolve());
  }));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  return { server, base: `http://127.0.0.1:${address.port}` };
}

function send(base: string, path: string, { headers = {}, body, end = true, method = 'POST' }: {
  headers?: Record<string, string>; body?: string | Buffer; end?: boolean; method?: string;
} = {}): { request: ClientRequest; response: Promise<IncomingMessage> } {
  let request!: ClientRequest;
  const response = new Promise<IncomingMessage>((resolve, reject) => {
    request = httpRequest(new URL(path, base), { method, headers, agent: false }, resolve);
    request.on('error', reject);
    // 等待预算有界：错误响应"完整送达"要求网关先排空未消费的请求体再写响应（否则
    // 接收缓冲残留字节触发 RST，实测大体积体 + Connection: close 会零字节），体
    // 永不发完的客户端要等满网关的 2s 排空时限才收到响应。4s = 2s 排空 + CI 抖动
    // 与调度余量；断言的本质从"立即"收紧为"有界且完整"。
    request.setTimeout(4000, () => request.destroy(new Error('HTTP boundary did not reject within the bounded window.')));
    if (body !== undefined) request.write(body);
    if (end) request.end(); else request.flushHeaders();
  });
  return { request, response };
}

async function result(response: IncomingMessage): Promise<{ status: number; code?: string }> {
  const chunks: Buffer[] = [];
  for await (const chunk of response) chunks.push(chunk);
  return { status: response.statusCode!, code: JSON.parse(Buffer.concat(chunks).toString()).error?.code };
}

test('Gateway checks socket peers before trusting a loopback Host header', async (t) => {
  const { server, base } = await gateway(t);
  server.prependListener('request', (request) => {
    Object.defineProperty(request.socket, 'remoteAddress', { value: '192.0.2.1' });
  });
  const response = await fetch(base + '/api/v1/health');
  assert.equal(response.status, 403);
  assert.equal((await response.json()).error.code, 'loopback_required');
});

test('Gateway rejects cross-site and same-site browser requests without Origin', async (t) => {
  const { base } = await gateway(t);
  for (const site of ['cross-site', 'same-site']) {
    const response = await fetch(base + '/api/v1/health', { headers: { 'Sec-Fetch-Site': site } });
    assert.equal(response.status, 403);
    assert.equal((await response.json()).error.code, 'origin_not_allowed');
  }
  for (const site of ['same-origin', 'none']) {
    assert.equal((await fetch(base + '/api/v1/health', { headers: { 'Sec-Fetch-Site': site } })).status, 200);
  }
  assert.equal((await fetch(base + '/api/v1/health')).status, 200);
});

test('Gateway requires Origin to match the actual Host and rejects forged Host names', async (t) => {
  const { base } = await gateway(t);
  const exact = await fetch(base + '/api/v1/health', { headers: { Origin: base } });
  assert.equal(exact.status, 200);
  await exact.arrayBuffer();
  for (const origin of [base.replace('127.0.0.1', 'localhost'), 'null', 'https://attacker.invalid']) {
    const response = await fetch(base + '/api/v1/health', { headers: { Origin: origin } });
    assert.equal(response.status, 403);
    assert.equal((await response.json()).error.code, 'origin_not_allowed');
  }
  const pending = send(base, '/api/v1/health', { method: 'GET', headers: { Host: 'attacker.invalid' } });
  assert.deepEqual(await result(await pending.response), { status: 421, code: 'invalid_host' });
});

test('Gateway responses cannot be cached or embedded by another origin', async (t) => {
  const { base } = await gateway(t);
  for (const path of ['/api/v1/health', '/api/v1/missing']) {
    const response = await fetch(base + path);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.equal(response.headers.get('cross-origin-resource-policy'), 'same-origin');
    await response.arrayBuffer();
  }
});

test('Gateway rejects oversized declared JSON and unsupported bodies before waiting for input', async (t) => {
  const { base } = await gateway(t);
  for (const [headers, status, code] of [
    [{ 'Content-Type': 'application/json', 'Content-Length': '16385' }, 413, 'body_too_large'],
    [{ 'Content-Type': 'text/plain', 'Content-Length': '2' }, 415, 'unsupported_media_type'],
    [{ 'Content-Type': 'application/json', 'Content-Encoding': 'gzip', 'Content-Length': '2' }, 415, 'unsupported_content_encoding'],
  ] as const) {
    const pending = send(base, '/api/v1/devices', { headers, end: false });
    try {
      const response = await pending.response;
      assert.equal(response.headers.connection, 'close');
      assert.deepEqual(await result(response), { status, code });
    } finally { pending.request.destroy(); }
  }
});

test('Gateway sends a complete error for oversized chunked JSON', async (t) => {
  const { base } = await gateway(t);
  const pending = send(base, '/api/v1/devices', {
    headers: { 'Content-Type': 'application/json' }, body: 'x'.repeat(16385), end: false,
  });
  try {
    const response = await pending.response;
    assert.equal(response.headers.connection, 'close');
    assert.deepEqual(await result(response), { status: 413, code: 'body_too_large' });
  } finally { pending.request.destroy(); }
});

test('Gateway rejects invalid UTF-8 instead of changing JSON text during decoding', async (t) => {
  const { base } = await gateway(t);
  const body = Buffer.concat([
    Buffer.from('{"id":"utf8","name":"'), Buffer.from([0xc3, 0x28]), Buffer.from('","capabilities":[]}'),
  ]);
  const pending = send(base, '/api/v1/devices', { headers: { 'Content-Type': 'application/json' }, body });
  assert.deepEqual(await result(await pending.response), { status: 400, code: 'invalid_json' });
  assert.deepEqual(await (await fetch(base + '/api/v1/devices')).json(), { devices: [] });
});

test('Gateway enforces empty bodies before simulated mutations', async (t) => {
  const { base } = await gateway(t);
  const registration = await fetch(base + '/api/v1/devices', { method: 'POST',
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: 'bodyless', name: 'bodyless', capabilities: [] }) });
  assert.equal(registration.status, 201);
  await registration.arrayBuffer();
  for (const [path, method] of [
    ['/api/v1/devices/bodyless/heartbeat', 'POST'],
    ['/api/v1/devices/bodyless/sessions', 'POST'],
    ['/api/v1/devices/bodyless', 'DELETE'],
    ['/api/v1/health', 'GET'],
  ]) {
    const pending = send(base, path, { method, body: '{}', headers: { 'Content-Length': '2' } });
    assert.deepEqual(await result(await pending.response), { status: 400, code: 'unexpected_body' });
  }
  const health = await (await fetch(base + '/api/v1/health')).json();
  assert.equal(health.devices, 1);
  assert.equal(health.sessions, 0);
});

test('Gateway rejects Expect requests without starting an operation or accepting a body', async (t) => {
  const { base } = await gateway(t);
  const pending = send(base, '/api/v1/devices', { end: false,
    headers: { Expect: '100-continue', 'Content-Type': 'application/json', 'Content-Length': '100' } });
  let continued = false;
  pending.request.on('continue', () => { continued = true; });
  try {
    assert.deepEqual(await result(await pending.response), { status: 417, code: 'expectation_not_supported' });
    assert.equal(continued, false);
  } finally { pending.request.destroy(); }
});

test('Gateway closes a rejected unread body instead of retaining its connection', async (t) => {
  const { base } = await gateway(t);
  const pending = send(base, '/api/v1/unknown', { end: false,
    headers: { 'Content-Type': 'application/json', 'Content-Length': '100' } });
  try {
    const response = await pending.response;
    assert.equal(response.headers.connection, 'close');
    assert.deepEqual(await result(response), { status: 404, code: 'not_found' });
  } finally { pending.request.destroy(); }
});

test('Gateway bounds concurrent HTTP work while preserving completed request capacity', async (t) => {
  const { server, base } = await gateway(t);
  const stalled: ClientRequest[] = [];
  try {
    for (let index = 0; index < 64; index++) {
      const started = new Promise<void>((resolve) => server.once('request', () => resolve()));
      const pending = send(base, '/api/v1/devices', { end: false,
        headers: { 'Content-Type': 'application/json' }, body: '{' });
      pending.request.setTimeout(0);
      void pending.response.catch(() => {});
      stalled.push(pending.request);
      await started;
    }
    const response = await fetch(base + '/api/v1/health');
    assert.equal(response.status, 429);
    assert.equal((await response.json()).error.code, 'request_limit');
    assert.equal(server.maxConnections, 128);
  } finally { for (const request of stalled) request.destroy(); }
  const released = new Promise<void>((resolve) => server.once('request', () => resolve()));
  const response = fetch(base + '/api/v1/health');
  await released;
  assert.equal((await response).status, 200);
});

test('in-flight requests during graceful shutdown still pass the Host allow-list', async (t) => {
  // server.address() 在 close() 之后返回 null。若每个请求都现读它，优雅关闭期间
  // 已建立连接上派发的 in-flight 请求会回落到硬编码的 4173，于是 Host 白名单校验
  // 整个失效——实测症状是非默认端口上得到一条没有任何日志的 421 invalid_host。
  // 修复是 listening 时把端口固化进 boundPort。本用例用一条真实的、在 close() 之后
  // 才发出请求的 keep-alive 连接来钉住这一点。
  //
  // 不复用 gateway() helper：它的 t.after 会对已 close 的 server 再 close 一次，
  // 而 Node 对此回 ERR_SERVER_NOT_RUNNING，会让一个本该通过的用例报错。
  const server = createGatewayServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const port = address.port;
  assert.notEqual(port, 4173, 'this case is only meaningful on a non-default port');
  t.after(() => { server.closeAllConnections(); });

  const socket = new Socket();
  await new Promise<void>((resolve, reject) => {
    socket.once('connect', resolve);
    socket.once('error', reject);
    socket.connect(port, '127.0.0.1');
  });
  let received = '';
  socket.setEncoding('latin1');
  const closed = new Promise<void>((resolve) => socket.once('close', () => resolve()));
  socket.on('data', (chunk) => { received += chunk; });

  // 连接已建立但请求未发；此刻 close() —— 停止接受新连接，但已建立的连接仍会被服务。
  server.close();
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.equal(server.address(), null, 'address() must be null after close() for this to be a real regression test');

  socket.write(`GET /api/v1/health HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nConnection: close\r\n\r\n`);
  await Promise.race([closed, new Promise((resolve) => setTimeout(resolve, 5_000))]);
  socket.destroy();

  const status = Number((received.match(/^HTTP\/1\.[01] (\d{3})/m) ?? [])[1] ?? 0);
  assert.equal(status, 200,
    `an in-flight request during graceful shutdown must still be served, got ${status || 'ZERO-BYTE'} — `
    + 'a 421 means the bound port was re-read after close() and fell back to the hardcoded default');
});
