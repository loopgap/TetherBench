import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';

const MAX_BODY_BYTES = 16 * 1024;
const MAX_DEVICES = 64;
const MAX_CAPABILITIES = 16;
const MAX_DATA_BYTES = 4096;
const PROJECT_VERSION = (await readFile(new URL('../../VERSION', import.meta.url), 'utf8')).trim();
const DEVICE_ID = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
const CAPABILITY = /^[a-z][a-z0-9._-]{0,63}$/;
const STATIC_FILES = new Map([
  ['/', ['../console/index.html', 'text/html; charset=utf-8']],
  ['/app.js', ['../console/app.js', 'text/javascript; charset=utf-8']],
  ['/styles.css', ['../console/styles.css', 'text/css; charset=utf-8']],
]);

class HttpError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

function json(response, status, value) {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  response.end(JSON.stringify(value));
}

function fail(status, code, message) {
  throw new HttpError(status, code, message);
}

// request.headers 把重复头折叠成首值（host）或逗号串（多数头），无法据此计数。
// rawHeaders 是 [名, 值, 名, 值, ...] 的扁平数组，是拿到真实头个数的唯一途径。
function countHeader(request, name) {
  let count = 0;
  for (let i = 0; i < request.rawHeaders.length; i += 2) {
    if (request.rawHeaders[i].toLowerCase() === name) count += 1;
  }
  return count;
}

async function readJson(request) {
  // 先校验媒体类型，避免为注定 415 的请求缓冲最多 16 KiB。
  if (request.headers['content-type']?.split(';', 1)[0].trim().toLowerCase() !== 'application/json') {
    fail(415, 'unsupported_media_type', 'Content-Type must be application/json.');
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) fail(413, 'body_too_large', 'Request body exceeds 16 KiB.');
    chunks.push(chunk);
  }
  if (size === 0) fail(400, 'empty_body', 'A JSON request body is required.');
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    fail(400, 'invalid_json', 'Request body is not valid JSON.');
  }
}

// Allow 必须只列真正可用的方法：广告一个会返回 404 的方法自相矛盾。
// /api/v1/health 只有 GET 路由。
function allowedMethodsFor(pathname) {
  if (STATIC_FILES.has(pathname)) return ['GET'];
  if (pathname === '/api/v1/health') return ['GET'];
  if (pathname === '/api/v1/devices') return ['GET', 'POST'];
  if (/^\/api\/v1\/devices\/[^/]+$/.test(pathname)) return ['DELETE'];
  if (/^\/api\/v1\/devices\/[^/]+\/heartbeat$/.test(pathname)) return ['POST'];
  if (/^\/api\/v1\/devices\/[^/]+\/sessions$/.test(pathname)) return ['POST'];
  if (/^\/api\/v1\/sessions\/[^/]+\/exchange$/.test(pathname)) return ['POST'];
  if (/^\/api\/v1\/sessions\/[^/]+$/.test(pathname)) return ['DELETE'];
  return [];
}

function validateDevice(value) {
  if (!value || Array.isArray(value) || typeof value !== 'object') {
    fail(400, 'invalid_device', 'Device must be a JSON object.');
  }
  if (typeof value.id !== 'string' || !DEVICE_ID.test(value.id)) {
    fail(400, 'invalid_device_id', 'Device ID has an invalid format.');
  }
  // 按裁剪后长度校验：存储的就是 trim 后的值，避免 64 原始字符裁剪后远小于 64 的不对称。
  const trimmedName = typeof value.name === 'string' ? value.name.trim() : '';
  if (typeof value.name !== 'string' || trimmedName.length < 1 || trimmedName.length > 64) {
    fail(400, 'invalid_device_name', 'Device name must contain 1 to 64 characters.');
  }
  if (!Array.isArray(value.capabilities) || value.capabilities.length > MAX_CAPABILITIES
    || value.capabilities.some((item) => typeof item !== 'string' || !CAPABILITY.test(item))) {
    fail(400, 'invalid_capabilities', 'Capabilities must contain at most 16 valid names.');
  }
  if (new Set(value.capabilities).size !== value.capabilities.length) {
    fail(400, 'duplicate_capability', 'Capabilities must be unique.');
  }
}

function publicDevice(device) {
  return {
    id: device.id,
    name: device.name,
    capabilities: device.capabilities,
    connected: true,
    lastSeenAt: device.lastSeenAt,
    sessionActive: Boolean(device.sessionId),
  };
}

export function createGatewayServer({ heartbeatTimeoutMs = 15_000, sweepIntervalMs = 1_000 } = {}) {
  const devices = new Map();
  const sessions = new Map();

  function removeDevice(id) {
    const device = devices.get(id);
    if (!device) return false;
    if (device.sessionId) sessions.delete(device.sessionId);
    devices.delete(id);
    return true;
  }

  // close() 之后 server.address() 返回 null，`?.port` 会得到 undefined，于是白名单
  // 变成 {"127.0.0.1:undefined", ...}，所有请求静默 421 且不留日志。当前不可达
  // （Node 在 close() 后不再派发新请求，且 port 在任何 await 之前同步读取），但一次
  // 把读取下移到 await 之后的重构就会把它变成无日志的全站 421。故在 listening 时
  // 固化端口，并在使用点对 null 显式 fail closed。
  let boundPort = null;

  async function handle(request, response) {
    if (boundPort === null) {
      console.error('Gateway received a request before the listening port was known.');
      json(response, 500, { error: { code: 'internal_error', message: 'Gateway request failed.' } });
      return;
    }
    const port = boundPort;

    // RFC 9112 §3.2 的 MUST：HTTP/1.1 必须恰好一个 Host 头。request.headers.host 只取
    // 首个，于是 "Host: 127.0.0.1:<port>" 后跟 "Host: evil.invalid" 能通过下面的白名单，
    // 把 DNS-rebinding 防线整个绕掉。必须在白名单之前按原始头计数拒绝。
    // 400（传输层拒绝）而非 421：421 只表示"Host 存在但不在允许集合"。
    // 缺失 Host 的 HTTP/1.1 请求由 llhttp 在到达这里之前就 400 拒绝，故只需查重复。
    if (countHeader(request, 'host') > 1) {
      response.writeHead(400, { Connection: 'close' });
      response.end();
      return;
    }

    const allowedHosts = new Set([`127.0.0.1:${port}`, `localhost:${port}`]);
    if (!allowedHosts.has(request.headers.host)) {
      json(response, 421, { error: { code: 'invalid_host', message: 'Use the loopback Gateway address.' } });
      return;
    }
    if (request.headers.origin) {
      const allowedOrigins = new Set([`http://127.0.0.1:${port}`, `http://localhost:${port}`]);
      if (!allowedOrigins.has(request.headers.origin)) {
        json(response, 403, { error: { code: 'origin_not_allowed', message: 'Cross-origin requests are not allowed.' } });
        return;
      }
    }

    // 超限请求体在任何端点、路由之前一律 413（契约不变式 2）。用声明的
    // Content-Length 判定，无需读体：既不为注定失败的请求缓冲 16 KiB，也不像
    // 旧的 drainBody 那样在丢弃前销毁 socket（那会让客户端收到零字节响应）。
    // 响应发出后由 Node 的 _dump() 排空剩余体，keep-alive 连接仍可复用。
    const declaredLength = Number(request.headers['content-length']);
    if (Number.isFinite(declaredLength) && declaredLength > MAX_BODY_BYTES) {
      fail(413, 'body_too_large', 'Request body exceeds 16 KiB.');
    }

    let url;
    try {
      url = new URL(request.url, `http://127.0.0.1:${port}`);
    } catch {
      json(response, 400, { error: { code: 'invalid_url', message: 'Request URL is invalid.' } });
      return;
    }
    const pathname = url.pathname;

    if (request.method === 'GET' && STATIC_FILES.has(pathname)) {
      const [relativePath, contentType] = STATIC_FILES.get(pathname);
      // 先读后发头：读失败时响应头尚未提交，错误处理才能给出 500 而不是挂起套接字。
      const body = await readFile(new URL(relativePath, import.meta.url));
      response.writeHead(200, { 'Content-Type': contentType, 'Cache-Control': 'no-store' });
      response.end(body);
      return;
    }
    if (request.method === 'GET' && pathname === '/api/v1/health') {
      json(response, 200, { state: 'prototype', version: PROJECT_VERSION, devices: devices.size, sessions: sessions.size });
      return;
    }
    if (request.method === 'GET' && pathname === '/api/v1/devices') {
      json(response, 200, { devices: [...devices.values()].map(publicDevice) });
      return;
    }
    if (request.method === 'POST' && pathname === '/api/v1/devices') {
      const body = await readJson(request);
      validateDevice(body);
      if (devices.has(body.id)) fail(409, 'device_exists', 'A device with this ID is already registered.');
      if (devices.size >= MAX_DEVICES) fail(429, 'device_limit', 'The prototype supports at most 64 devices.');
      const now = new Date().toISOString();
      const device = {
        id: body.id,
        name: body.name.trim(),
        capabilities: body.capabilities,
        connected: true,
        lastSeenAt: now,
        sessionId: null,
      };
      devices.set(device.id, device);
      json(response, 201, publicDevice(device));
      return;
    }

    let match = pathname.match(/^\/api\/v1\/devices\/([^/]+)\/heartbeat$/);
    if (request.method === 'POST' && match) {
      const id = decodeURIComponent(match[1]);
      const device = devices.get(id);
      if (!device) fail(404, 'device_not_found', 'Device is not registered.');
      device.lastSeenAt = new Date().toISOString();
      json(response, 200, { id: device.id, lastSeenAt: device.lastSeenAt });
      return;
    }

    match = pathname.match(/^\/api\/v1\/devices\/([^/]+)$/);
    if (request.method === 'DELETE' && match) {
      const id = decodeURIComponent(match[1]);
      const device = devices.get(id);
      if (!device) fail(404, 'device_not_found', 'Device is not registered.');
      const releasedSession = Boolean(device.sessionId);
      removeDevice(id);
      json(response, 200, { disconnected: true, releasedSession });
      return;
    }

    match = pathname.match(/^\/api\/v1\/devices\/([^/]+)\/sessions$/);
    if (request.method === 'POST' && match) {
      const id = decodeURIComponent(match[1]);
      const device = devices.get(id);
      if (!device) fail(404, 'device_not_found', 'Device is not registered.');
      if (device.sessionId) fail(409, 'session_busy', 'Device already has an active session.');
      const session = { id: randomUUID(), deviceId: id, createdAt: new Date().toISOString() };
      device.sessionId = session.id;
      sessions.set(session.id, session);
      json(response, 201, session);
      return;
    }

    match = pathname.match(/^\/api\/v1\/sessions\/([^/]+)\/exchange$/);
    if (request.method === 'POST' && match) {
      const id = decodeURIComponent(match[1]);
      const session = sessions.get(id);
      if (!session) {
        fail(404, 'session_not_found', 'Session is not active.');
      }
      const body = await readJson(request);
      if (!body || Array.isArray(body) || typeof body !== 'object' || typeof body.data !== 'string') {
        fail(400, 'invalid_data', 'Data must be a string.');
      }
      const byteLength = Buffer.byteLength(body.data, 'utf8');
      if (byteLength > MAX_DATA_BYTES) fail(413, 'data_too_large', 'Simulated data exceeds 4096 bytes.');
      json(response, 200, { data: body.data, byteLength });
      return;
    }

    match = pathname.match(/^\/api\/v1\/sessions\/([^/]+)$/);
    if (request.method === 'DELETE' && match) {
      const id = decodeURIComponent(match[1]);
      const session = sessions.get(id);
      if (!session) fail(404, 'session_not_found', 'Session is not active.');
      sessions.delete(id);
      const device = devices.get(session.deviceId);
      if (device?.sessionId === id) device.sessionId = null;
      json(response, 200, { released: true, id });
      return;
    }

    const allowed = allowedMethodsFor(pathname);
    if (allowed.length > 0 && !allowed.includes(request.method)) {
      response.setHeader('Allow', allowed.join(', '));
      json(response, 405, { error: { code: 'method_not_allowed', message: 'Method is not allowed for this endpoint.' } });
      return;
    }

    json(response, 404, { error: { code: 'not_found', message: 'Endpoint was not found.' } });
  }

  const server = createServer((request, response) => {
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.setHeader('Referrer-Policy', 'no-referrer');
    response.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'");
    Promise.resolve(handle(request, response)).catch((error) => {
      if (response.headersSent || response.destroyed) return;
      if (error instanceof HttpError) {
        json(response, error.status, { error: { code: error.code, message: error.message } });
        return;
      }
      if (error instanceof URIError) {
        json(response, 400, { error: { code: 'invalid_path', message: 'Path encoding is invalid.' } });
        return;
      }
      console.error(error);
      json(response, 500, { error: { code: 'internal_error', message: 'Gateway request failed.' } });
    });
  });

  // llhttp 在解析请求行/头部阶段失败时不会进入上面的 handler，而是触发 clientError。
  // Node 的默认处置是 destroy(socket)——客户端收到零字节，无法区分"服务拒绝"与
  // "服务崩溃"（违反契约不变式 6）。这里改为写出状态行再半关闭。
  //
  // 必须 end 而非 destroy：客户端此时可能仍在灌入超大头部，若关闭时接收缓冲仍有
  // 未读字节，内核会发 RST，而 RST 会丢弃发送缓冲里刚写好的 431。resume() 读空
  // 残留字节避免这一点；5 秒兜底防止对端永不关闭时挂住句柄。
  server.once('listening', () => { boundPort = server.address()?.port ?? null; });

  // 一个连接可能触发多次 clientError（llhttp 逐行解析，超限后继续解析下一行又报错）。
  // 只有第一次能写响应；第二次 socket 已不可写，此时 destroy 会发 RST，把刚写好的
  // 431 从发送缓冲里丢掉——客户端于是收到零字节。故对已响应过的 socket 直接返回。
  const answered = new WeakSet();
  server.on('clientError', (error, socket) => {
    if (socket.destroyed || answered.has(socket)) return;
    if (!socket.writable) {
      // 从未写过响应且已不可写：对端已关，无法送达，只能回收句柄。
      socket.destroy();
      return;
    }
    answered.add(socket);
    const status = error?.code === 'HPE_HEADER_OVERFLOW' ? 431 : 400;
    const reason = status === 431 ? 'Request Header Fields Too Large' : 'Bad Request';
    socket.end(`HTTP/1.1 ${status} ${reason}\r\nConnection: close\r\n\r\n`);
    socket.resume();
    const guard = setTimeout(() => socket.destroy(), 5_000);
    socket.once('close', () => clearTimeout(guard));
  });

  const timer = setInterval(() => {
    const cutoff = Date.now() - heartbeatTimeoutMs;
    for (const [id, device] of devices) {
      if (Date.parse(device.lastSeenAt) < cutoff) removeDevice(id);
    }
  }, Math.max(10, Math.min(sweepIntervalMs, heartbeatTimeoutMs)));
  timer.unref();
  server.once('close', () => clearInterval(timer));
  return server;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  // 仅接受纯十进制端口：避免 0x1051/1e3 被 Number() 解释成非预期端口。
  // 用 || 而非 ??：TETHERBENCH_PORT=（已声明但为空，在 compose/CI/.env 中常见）
  // 须回落到默认端口，?? 不捕获空串会让它退化成 exit 2。
  const rawPort = process.env.TETHERBENCH_PORT?.trim() || '4173';
  const port = Number(rawPort);
  if (!/^\d+$/.test(rawPort) || !Number.isInteger(port) || port < 1 || port > 65535) {
    console.error('TETHERBENCH_PORT must be a decimal integer between 1 and 65535.');
    process.exitCode = 2;
  } else {
    const server = createGatewayServer();
    server.listen(port, '127.0.0.1', () => {
      console.log(`TetherBench prototype: http://127.0.0.1:${port}`);
    });
    // 优雅关闭（契约不变式 8）：停止接受新连接，立即回收空闲 keep-alive 连接，
    // 有界等待在途请求。server.close() 会等所有连接结束——慢速客户端（发一半
    // 请求体就停顿）或从未发请求行的空闲 socket 会让它永不返回，故加 5s 上限。
    for (const signal of ['SIGINT', 'SIGTERM', 'SIGBREAK']) {
      process.once(signal, () => {
        const force = setTimeout(() => process.exit(1), 5_000);
        force.unref();
        server.close(() => process.exit(0));
        server.closeIdleConnections?.();
      });
    }
  }
}
