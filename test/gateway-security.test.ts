import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { request as httpRequest } from 'node:http';
import { Socket } from 'node:net';
import type { ClientRequest, IncomingMessage, Server } from 'node:http';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { C5Registry } from '../apps/gateway/c5.ts';
import { P4Bridge } from '../apps/gateway/p4-bridge.ts';
import { createGatewayServer, installShutdownHandlers } from '../apps/gateway/server.ts';

function trackShutdownResources(server: Server, registry: C5Registry, bridge: P4Bridge) {
  let forcedConnections = 0;
  let closeEvents = 0;
  let registryCloses = 0;
  let bridgeCloses = 0;
  const closeAllConnections = server.closeAllConnections.bind(server);
  const registryClose = registry.close.bind(registry);
  const bridgeClose = bridge.close.bind(bridge);
  server.closeAllConnections = () => { forcedConnections++; closeAllConnections(); };
  registry.close = () => { registryCloses++; registryClose(); };
  bridge.close = () => { bridgeCloses++; bridgeClose(); };
  server.once('close', () => { closeEvents++; });
  return () => ({ forcedConnections, closeEvents, registryCloses, bridgeCloses });
}

async function listen(server: Server): Promise<number> {
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => { server.off('error', reject); resolve(); });
  });
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  return address.port;
}

function closeServer(server: Server): Promise<void> {
  server.closeAllConnections();
  if (!server.listening) return Promise.resolve();
  return new Promise<void>((resolve) => server.close(() => resolve()));
}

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

test('Gateway drains unread bodies before sending unexpected error responses', async (t) => {
  const registry = new C5Registry([], { discovery: async () => [] });
  const failure = new Error('Injected registry failure.');
  t.mock.method(registry, 'record', () => { throw failure; });
  const logged = t.mock.method(console, 'error', () => {});
  const server = createGatewayServer({ c5Registry: registry });
  const port = await listen(server);
  t.after(() => closeServer(server));
  let bodyEndedBeforeResponse = false;
  server.prependListener('request', (request, response) => {
    response.once('prefinish', () => { bodyEndedBeforeResponse = request.readableEnded; });
  });
  const base = `http://127.0.0.1:${port}`;
  const pending = send(base, '/api/v1/c5/probe/bus', {
    headers: { 'Content-Type': 'application/json', 'Content-Length': '16384' }, body: 'x'.repeat(16384),
  });
  const response = await pending.response;
  assert.equal(response.headers.connection, 'close');
  assert.deepEqual(await result(response), { status: 500, code: 'internal_error' });
  assert.equal(bodyEndedBeforeResponse, true);
  assert.equal(logged.mock.calls[0]?.arguments[0], failure);
  assert.equal((await fetch(base + '/api/v1/health')).status, 200);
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
  // 在 request 事件派发前关闭监听器，确保请求处理开始时 server.address() 已为 null。
  const server = createGatewayServer();
  const port = await listen(server);
  assert.notEqual(port, 4173, 'this case is only meaningful on a non-default port');
  t.after(() => { server.closeAllConnections(); });

  let addressAfterClose: ReturnType<Server['address']> | undefined;
  server.prependOnceListener('request', () => {
    server.close();
    addressAfterClose = server.address();
  });
  const socket = new Socket();
  await new Promise<void>((resolve, reject) => {
    socket.once('connect', resolve);
    socket.once('error', reject);
    socket.connect(port, '127.0.0.1');
  });
  let received = '';
  socket.setEncoding('latin1');
  const closed = new Promise<void>((resolve, reject) => {
    const deadline = setTimeout(() => reject(new Error('Gateway did not close the HTTP connection.')), 5_000);
    socket.once('close', () => { clearTimeout(deadline); resolve(); });
  });
  socket.on('data', (chunk) => { received += chunk; });

  socket.write(`GET /api/v1/health HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nConnection: close\r\n\r\n`);
  await closed;
  socket.destroy();

  const status = Number((received.match(/^HTTP\/1\.[01] (\d{3})/m) ?? [])[1] ?? 0);
  assert.notEqual(addressAfterClose, undefined, 'the request must be dispatched');
  assert.equal(addressAfterClose, null, 'the request must be dispatched after close() begins');
  assert.equal(status, 200,
    `an in-flight request during graceful shutdown must still be served, got ${status || 'ZERO-BYTE'}`);
});

test('Gateway drains an active request once on the first shutdown signal and closes resources', { timeout: 3000 }, async (t) => {
  let requestStarted!: () => void;
  const started = new Promise<void>((resolve) => { requestStarted = resolve; });
  let finishPortList!: () => void;
  const waitingForList = new Promise<void>((resolve) => { finishPortList = resolve; });
  const registry = new C5Registry([], { discovery: async () => [] });
  const bridge = new P4Bridge({ ports: {
    async list() { requestStarted(); await waitingForList; return []; },
    async open() { throw new Error('The shutdown test does not open a serial port.'); },
  } });
  const server = createGatewayServer({ c5Registry: registry, p4Bridge: bridge });
  const resources = trackShutdownResources(server, registry, bridge);
  const port = await listen(server);
  t.after(() => closeServer(server));
  const closed = new Promise<void>((resolve) => server.once('close', resolve));
  const signals = new EventEmitter();
  const graceMs = 100;
  installShutdownHandlers(server, signals, graceMs);
  assert.equal(signals.listenerCount('SIGINT'), 1);
  assert.equal(signals.listenerCount('SIGTERM'), 1);

  const pending = send(`http://127.0.0.1:${port}`, '/api/v1/p4', { method: 'GET', headers: { Connection: 'close' } });
  await started;
  signals.emit('SIGINT');
  signals.emit('SIGTERM');
  assert.equal(signals.listenerCount('SIGINT'), 0);
  assert.equal(signals.listenerCount('SIGTERM'), 0);
  finishPortList();

  assert.equal((await result(await pending.response)).status, 200);
  await closed;
  assert.deepEqual(resources(), { forcedConnections: 0, closeEvents: 1, registryCloses: 1, bridgeCloses: 1 });
});

test('Gateway forces an in-flight HTTP request closed after the shutdown grace period', { timeout: 3000 }, async (t) => {
  let requestStarted!: () => void;
  const started = new Promise<void>((resolve) => { requestStarted = resolve; });
  let finishPortList!: () => void;
  const waitingForList = new Promise<void>((resolve) => { finishPortList = resolve; });
  const registry = new C5Registry([], { discovery: async () => [] });
  const bridge = new P4Bridge({ ports: {
    async list() { requestStarted(); await waitingForList; return []; },
    async open() { throw new Error('The shutdown test does not open a serial port.'); },
  } });
  const server = createGatewayServer({ c5Registry: registry, p4Bridge: bridge });
  const resources = trackShutdownResources(server, registry, bridge);
  const port = await listen(server);
  const socket = new Socket();
  t.after(() => { socket.destroy(); return closeServer(server); });
  await new Promise<void>((resolve, reject) => {
    socket.once('connect', resolve);
    socket.once('error', reject);
    socket.connect(port, '127.0.0.1');
  });
  socket.write(`GET /api/v1/p4 HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nConnection: close\r\n\r\n`);
  await started;

  const closed = new Promise<void>((resolve) => server.once('close', resolve));
  const socketClosed = new Promise<void>((resolve) => socket.once('close', resolve));
  const signals = new EventEmitter();
  installShutdownHandlers(server, signals, 40);
  assert.equal(signals.listenerCount('SIGINT'), 1);
  assert.equal(signals.listenerCount('SIGTERM'), 1);
  signals.emit('SIGTERM');
  signals.emit('SIGINT');

  await socketClosed;
  await closed;
  finishPortList();
  assert.deepEqual(resources(), { forcedConnections: 1, closeEvents: 1, registryCloses: 1, bridgeCloses: 1 });
  assert.equal(signals.listenerCount('SIGINT'), 0);
  assert.equal(signals.listenerCount('SIGTERM'), 0);
});
