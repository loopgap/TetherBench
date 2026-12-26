import { randomUUID } from 'node:crypto';
import { isUtf8 } from 'node:buffer';
import { readFile, stat } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import type { EventEmitter } from 'node:events';
import type { Socket } from 'node:net';
import { fileURLToPath } from 'node:url';
import { C5Registry, ControlError, loadC5Profiles } from './c5.ts';
import { handleC5 } from './c5-routes.ts';
import { C5Adapters } from './c5-adapters.ts';
import { P4Bridge, P4BridgeError } from './p4-bridge.ts';
import { P4LinkError } from './p4-tblk.ts';

const MAX_BODY_BYTES = 16 * 1024;
const MAX_DEVICES = 64;
const MAX_CAPABILITIES = 16;
const MAX_DATA_BYTES = 4096;
const MAX_REQUESTS = 64;
const SHUTDOWN_GRACE_MS = 5000;
const PROJECT_VERSION = (await readFile(new URL('../../VERSION', import.meta.url), 'utf8')).trim();
const DEVICE_ID = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
const CAPABILITY = /^[a-z][a-z0-9._-]{0,63}$/;
const STATIC_FILES = new Map<string, [string, string]>([
  ['/', ['../console/index.html', 'text/html; charset=utf-8']],
  ['/app.js', ['../../build/console/app.js', 'text/javascript; charset=utf-8']],
  ['/wireless.js', ['../../build/console/wireless.js', 'text/javascript; charset=utf-8']],
  ['/control-model.js', ['../../build/console/control-model.js', 'text/javascript; charset=utf-8']],
  ['/chain-dashboard.js', ['../../build/console/chain-dashboard.js', 'text/javascript; charset=utf-8']],
  ['/styles.css', ['../console/styles.css', 'text/css; charset=utf-8']],
]);

interface GatewayDevice {
  id: string;
  name: string;
  capabilities: string[];
  connected: true;
  lastSeenAt: string;
  sessionId: string | null;
}

interface GatewaySession {
  id: string;
  deviceId: string;
  createdAt: string;
}

interface DeviceRegistration {
  id: string;
  name: string;
  capabilities: string[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

class HttpError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = 'HttpError';
    this.status = status;
    this.code = code;
  }
}

// 错误路径先有界排空未读请求体，避免关闭连接时的 TCP RST 丢失错误响应。
function json(response: ServerResponse, status: number, value: unknown, request?: IncomingMessage): void {
  const payload = JSON.stringify(value);
  if (status < 400 || !request || request.readableEnded) {
    response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
    response.end(payload);
    return;
  }
  // 等待 100 Continue 的客户端不会发体，417 必须直接送达，避免双方互等。
  if (status === 417) {
    response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
    response.end(payload);
    return;
  }
  // 排空结束或 2 秒绝对期限到达后发送响应，持续滴入字节不能延长期限。
  let settled = false;
  const respond = () => {
    if (settled || response.destroyed) return;
    settled = true;
    response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
    response.end(payload);
  };
  const timer = setTimeout(() => { respond(); request.socket.destroy(); }, 2000);
  request.once('end', () => { clearTimeout(timer); respond(); });
  request.once('aborted', () => { clearTimeout(timer); request.socket.destroy(); });
  request.once('error', () => { clearTimeout(timer); request.socket.destroy(); });
  request.resume();
}

function fail(status: number, code: string, message: string): never {
  throw new HttpError(status, code, message);
}

function emptyBody(request: IncomingMessage): void {
  if (request.headers['transfer-encoding'] || Number(request.headers['content-length'] ?? 0) !== 0) {
    fail(400, 'unexpected_body', 'This operation has no request body.');
  }
}

// request.headers 把重复的 host 折叠成首值，无法据此计数。rawHeaders 是
// [名, 值, 名, 值, ...] 的扁平数组，是拿到真实头个数的唯一途径。
function countHeader(request: IncomingMessage, name: string): number {
  let count = 0;
  for (let i = 0; i < request.rawHeaders.length; i += 2) {
    if (request.rawHeaders[i].toLowerCase() === name) count += 1;
  }
  return count;
}

// 契约要求：路径结构匹配某端点但方法不支持时给 405 + Allow，而非 404。
// Allow 必须只列该路径**真正可用**的方法——广告一个会返回 404 的方法自相矛盾。
// 资源不存在（设备/会话查不到）仍由各路由自己 404，与这里无关。
// C5 路由形状不在表内：handleC5 先于路由兜底自行处置 404。
const METHOD_ROUTES: Array<[RegExp, string[]]> = [
  [/^\/api\/v1\/health$/, ['GET']],
  [/^\/api\/v1\/devices$/, ['GET', 'POST']],
  [/^\/api\/v1\/devices\/[^/]+$/, ['DELETE']],
  [/^\/api\/v1\/devices\/[^/]+\/heartbeat$/, ['POST']],
  [/^\/api\/v1\/devices\/[^/]+\/sessions$/, ['POST']],
  [/^\/api\/v1\/sessions\/[^/]+$/, ['GET', 'DELETE']],
  [/^\/api\/v1\/sessions\/[^/]+\/exchange$/, ['POST']],
  [/^\/api\/v1\/p4$/, ['GET']],
  [/^\/api\/v1\/p4\/status$/, ['GET']],
  [/^\/api\/v1\/p4\/connect$/, ['POST']],
  [/^\/api\/v1\/p4\/disconnect$/, ['POST']],
  [/^\/api\/v1\/p4\/ping$/, ['POST']],
];

function allowedMethodsFor(pathname: string): string[] {
  if (STATIC_FILES.has(pathname)) return ['GET'];
  for (const [pattern, methods] of METHOD_ROUTES) {
    if (pattern.test(pathname)) return methods;
  }
  return [];
}

async function readJson(request: IncomingMessage): Promise<unknown> {
  if (request.headers['content-type']?.split(';', 1)[0].trim().toLowerCase() !== 'application/json') {
    fail(415, 'unsupported_media_type', 'Content-Type must be application/json.');
  }
  if (Number(request.headers['content-length'] ?? 0) > MAX_BODY_BYTES) {
    fail(413, 'body_too_large', 'Request body exceeds 16 KiB.');
  }
  const deadline = setTimeout(() => request.destroy(new Error('JSON request body timed out.')), 10000);
  deadline.unref();
  const chunks: Buffer[] = [];
  let size = 0;
  try {
    for await (const chunk of request.iterator({ destroyOnReturn: false })) {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) fail(413, 'body_too_large', 'Request body exceeds 16 KiB.');
      chunks.push(chunk);
    }
  } catch (error) {
    if (error instanceof HttpError) throw error;
    fail(400, 'incomplete_body', 'JSON request ended before the body completed.');
  } finally { clearTimeout(deadline); }
  if (size === 0) fail(400, 'empty_body', 'A JSON request body is required.');
  const body = Buffer.concat(chunks, size);
  if (!isUtf8(body)) fail(400, 'invalid_json', 'Request body must contain valid UTF-8 JSON.');
  try {
    return JSON.parse(body.toString('utf8')) as unknown;
  } catch {
    fail(400, 'invalid_json', 'Request body is not valid JSON.');
  }
}

function validateDevice(value: unknown): asserts value is DeviceRegistration {
  if (!isRecord(value)) {
    fail(400, 'invalid_device', 'Device must be a JSON object.');
  }
  if (typeof value.id !== 'string' || !DEVICE_ID.test(value.id)) {
    fail(400, 'invalid_device_id', 'Device ID has an invalid format.');
  }
  // 契约 §设备名长度按裁剪后计：先按 ECMAScript String.prototype.trim 的空白集裁剪
  // 首尾，再对**裁剪后**的字符串校验 1–64 个 UTF-16 码元。存储的就是裁剪后的值，
  // 所以校验值与存储值必须是同一个字符串——不能拿原始长度做上限判定（原始 67 字符、
  // 裁剪后 63 字符的名字必须接受）。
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

function publicDevice(device: GatewayDevice) {
  return {
    id: device.id,
    name: device.name,
    capabilities: device.capabilities,
    connected: true,
    lastSeenAt: device.lastSeenAt,
    sessionActive: Boolean(device.sessionId),
  };
}

export function createGatewayServer({ heartbeatTimeoutMs = 15_000, sweepIntervalMs = 1_000,
  c5Registry = new C5Registry(), p4Bridge = new P4Bridge(), staticAssetFiles, staticAssetCache = true }: {
  heartbeatTimeoutMs?: number;
  sweepIntervalMs?: number;
  c5Registry?: C5Registry;
  p4Bridge?: P4Bridge;
  staticAssetFiles?: ReadonlyMap<string, URL>;
  staticAssetCache?: boolean;
} = {}): Server {
  const devices = new Map<string, GatewayDevice>();
  const sessions = new Map<string, GatewaySession>();
  const adapters = new C5Adapters(c5Registry);
  let activeRequests = 0;
  const staticAssets = new Map<string, { modifiedAtNs: bigint; changedAtNs: bigint; inode: bigint; size: bigint; content: Buffer }>();

  async function readStaticAsset(pathname: string, file: URL): Promise<Buffer> {
    const details = await stat(file, { bigint: true });
    const cached = staticAssets.get(pathname);
    if (cached?.modifiedAtNs === details.mtimeNs && cached.changedAtNs === details.ctimeNs
      && cached.inode === details.ino && cached.size === details.size) return cached.content;

    const content = await readFile(file);
    staticAssets.set(pathname, { modifiedAtNs: details.mtimeNs, changedAtNs: details.ctimeNs,
      inode: details.ino, size: details.size, content });
    return content;
  }
  function removeDevice(id: string): boolean {
    const device = devices.get(id);
    if (!device) return false;
    if (device.sessionId) sessions.delete(device.sessionId);
    devices.delete(id);
    return true;
  }

  async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const peer = request.socket.remoteAddress ?? '';
    if (peer !== '::1' && !peer.startsWith('127.') && !peer.startsWith('::ffff:127.')) {
      fail(403, 'loopback_required', 'Gateway accepts only loopback connections.');
    }
    // 端口在 listening 时固化，不在每个请求里读 server.address()。后者在 close()
    // 之后返回 null，而优雅关闭期间已建立的连接上仍会派发 in-flight 请求——那时
    // 回落到硬编码的 4173 会让 Host 白名单校验整个失效（实测：非默认端口启动、
    // close() 后请求得到无日志的 421）。对 null 显式 fail closed，不猜端口。
    if (boundPort === null) {
      console.error('Gateway received a request before the listening port was known.');
      json(response, 500, { error: { code: 'internal_error', message: 'Gateway request failed.' } }, request);
      return;
    }
    const port = boundPort;
    // RFC 9112 §3.2 的 MUST：HTTP/1.1 必须恰好一个 Host 头。headers.host 只取首个，
    // 于是 "Host: 127.0.0.1:<port>" 后跟 "Host: evil.invalid" 能通过下面的白名单，
    // 把 DNS-rebinding 防线整个绕掉。必须在白名单之前按原始头计数拒绝。
    // 400（传输层拒绝）而非 421：421 只表示"Host 存在但不在允许集合"。
    // 缺失 Host 的 HTTP/1.1 请求由 llhttp 在到达这里之前就 400 拒绝，故只需查重复。
    if (countHeader(request, 'host') > 1) {
      response.writeHead(400, { Connection: 'close' });
      response.end();
      return;
    }
    const host = request.headers.host;
    if (host !== `127.0.0.1:${port}` && host !== `localhost:${port}`) {
      fail(421, 'invalid_host', 'Use the loopback Gateway address.');
    }
    const site = request.headers['sec-fetch-site'];
    if ((request.headers.origin !== undefined && request.headers.origin !== `http://${host}`)
      || site === 'cross-site' || site === 'same-site') {
      fail(403, 'origin_not_allowed', 'Cross-origin requests are not allowed.');
    }
    if (request.headers.expect !== undefined) fail(417, 'expectation_not_supported', 'Expect requests are not supported.');
    if (request.headers['content-encoding'] !== undefined && request.headers['content-encoding'] !== 'identity') {
      fail(415, 'unsupported_content_encoding', 'Compressed request bodies are not supported.');
    }
    // 体积上限先于路由、媒体类型与空体校验，适用于所有端点，包括 404/405 路径。
    // 因此既超限又错 Content-Type 的请求是 413（不是 415），超限打到未知路径是 413
    // （不是 404），超限打到无体端点是 413（不是 400 unexpected_body）。
    // 按声明的 Content-Length 判定，无需读体：既不为注定失败的请求缓冲 16 KiB，
    // 也不在读体途中断链。响应发出后由 dispatch 的 Connection: close 或 Node 的
    // 排空处理剩余字节，不会污染 keep-alive。
    const declaredLength = Number(request.headers['content-length']);
    if (Number.isFinite(declaredLength) && declaredLength > MAX_BODY_BYTES) {
      fail(413, 'body_too_large', 'Request body exceeds 16 KiB.');
    }
    if (request.method === 'GET' || request.method === 'HEAD' || request.method === 'DELETE') emptyBody(request);

    let url;
    try {
      url = new URL('http://127.0.0.1:' + port + (request.url ?? '/'), 'http://127.0.0.1');
    } catch {
      fail(400, 'invalid_url', 'Request URL is invalid.');
    }
    const pathname = url.pathname;
    if (request.method === 'GET' && pathname === '/api/v1/p4/status') {
      json(response, 200, p4Bridge.status()); return;
    }
    if (request.method === 'GET' && pathname === '/api/v1/p4') {
      const listed = await p4Bridge.listPorts();
      json(response, 200, { ...p4Bridge.status(), ...listed }); return;
    }
    if (request.method === 'POST' && pathname === '/api/v1/p4/connect') {
      const body = await readJson(request);
      if (!isRecord(body) || typeof body.path !== 'string') fail(400, 'invalid_port', 'Select a serial port path explicitly.');
      json(response, 200, await p4Bridge.connect(body.path)); return;
    }
    if (request.method === 'POST' && pathname === '/api/v1/p4/disconnect') {
      emptyBody(request);
      json(response, 200, await p4Bridge.disconnect()); return;
    }
    if (request.method === 'POST' && pathname === '/api/v1/p4/ping') {
      emptyBody(request);
      json(response, 200, await p4Bridge.ping()); return;
    }
    if (await handleC5({ request, response, pathname, registry: c5Registry, adapters, p4Bridge, readJson, json })) return;

    const staticFile = STATIC_FILES.get(pathname);
    if (request.method === 'GET' && staticFile) {
      const [relativePath, contentType] = staticFile;
      const file = staticAssetFiles?.get(pathname) ?? new URL(relativePath, import.meta.url);
      const content = staticAssetCache ? await readStaticAsset(pathname, file) : await readFile(file);
      response.writeHead(200, { 'Content-Type': contentType });
      response.end(content);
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
      const device: GatewayDevice = {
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
      emptyBody(request);
      const id = decodeURIComponent(match[1]);
      const device = devices.get(id);
      if (!device) fail(404, 'device_not_found', 'Device is not registered.');
      device.lastSeenAt = new Date().toISOString();
      json(response, 200, publicDevice(device));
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
      emptyBody(request);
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
      if (!session) fail(404, 'session_not_found', 'Session is not active.');
      const body = await readJson(request);
      if (!isRecord(body) || typeof body.data !== 'string') {
        fail(400, 'invalid_data', 'Data must be a string.');
      }
      const byteLength = Buffer.byteLength(body.data, 'utf8');
      if (byteLength > MAX_DATA_BYTES) fail(413, 'data_too_large', 'Simulated data exceeds 4096 bytes.');
      if (sessions.get(id) !== session) fail(404, 'session_not_found', 'Session is not active.');
      json(response, 200, { data: body.data, byteLength });
      return;
    }

    match = pathname.match(/^\/api\/v1\/sessions\/([^/]+)$/);
    if (request.method === 'GET' && match) {
      const session = sessions.get(decodeURIComponent(match[1]));
      if (!session) fail(404, 'session_not_found', 'Session is not active.');
      json(response, 200, session);
      return;
    }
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
    if (allowed.length > 0 && !allowed.includes(request.method ?? '')) {
      response.setHeader('Allow', allowed.join(', '));
      fail(405, 'method_not_allowed', 'Method is not allowed for this endpoint.');
    }
    fail(404, 'not_found', 'Endpoint was not found.');
  }

  let server: Server;
  // 监听端口在 listening 时固化；见 handle() 里的注释为何不能每请求读 address()。
  let boundPort: number | null = null;

  // 契约"超限体的处理"：413/415/403 必须完整送达，不得断链或零字节。错误路径往往
  function dispatch(request: IncomingMessage, response: ServerResponse): void {
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.setHeader('Referrer-Policy', 'no-referrer');
    response.setHeader('Cache-Control', 'no-store');
    response.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    response.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'");
    if (activeRequests >= MAX_REQUESTS) {
      response.setHeader('Connection', 'close');
      json(response, 429, { error: { code: 'request_limit', message: 'Gateway supports at most 64 active HTTP requests.' } }, request);
      return;
    }
    activeRequests++;
    const responseDone = new Promise<void>((resolve) => {
      response.once('finish', resolve);
      response.once('close', resolve);
    });
    void handle(request, response).catch((error: unknown) => {
      if (response.destroyed) return;
      if (response.headersSent) { response.destroy(); return; }
      if (!request.readableEnded) {
        request.pause();
        response.setHeader('Connection', 'close');
      }
      if (error instanceof HttpError || error instanceof ControlError || error instanceof P4BridgeError) {
        json(response, error.status, { error: { code: error.code, message: error.message,
          ...(error instanceof ControlError && error.sessionReason ? { sessionReason: error.sessionReason } : {}) } }, request);
        return;
      }
      if (error instanceof P4LinkError) {
        const status = ['p4_link_offline', 'p4_disconnected', 'p4_link_not_ready'].includes(error.code) ? 503
          : ['p4_timeout', 'p4_link_timeout'].includes(error.code) ? 504
          : ['p4_link_busy', 'p4_queue_full', 'p4_queue_timeout'].includes(error.code) ? 409 : 502;
        json(response, status, { error: { code: error.code, message: error.message } }, request);
        return;
      }
      if (error instanceof URIError) {
        json(response, 400, { error: { code: 'invalid_path', message: 'Path encoding is invalid.' } }, request);
        return;
      }
      console.error(error);
      json(response, 500, { error: { code: 'internal_error', message: 'Gateway request failed.' } }, request);
    }).finally(async () => { await responseDone; activeRequests--; });
  }
  server = createServer({ connectionsCheckingInterval: 1000, requestTimeout: 200000, headersTimeout: 10000 }, dispatch);
  server.on('checkContinue', dispatch);
  server.on('checkExpectation', dispatch);
  // 连接数上限见 gateway-http.md「输入与资源限制」：最多 128 条连接，超额不再接受
  // （Node TCP 层直接 destroy，属既定策略，gateway-security.test.ts 钉住该值）。
  // 注意这与"应用层过载必须给出可解析响应"（不变式 6）不同：那一条由 dispatch 里的
  // activeRequests 上限承担，超限答 429 request_limit 而非静默断连。
  server.maxConnections = 128;
  // 固化监听端口；close() 之后 address() 返回 null，见 handle() 里的注释。
  server.once('listening', () => {
    const address = server.address();
    boundPort = address && typeof address === 'object' ? address.port : null;
  });

  // llhttp 在解析请求行/头部阶段失败时不进入 dispatch，而是触发 clientError。
  // Node 的默认处置是 destroy(socket)——零字节，同样违反不变式 6。改为写出状态行。
  // 必须 end 而非 destroy：客户端此时可能仍在灌入超大头部，若关闭时接收缓冲仍有
  // 未读字节，内核会发 RST，而 RST 会丢弃发送缓冲里刚写好的 431。resume() 读空
  // 残留字节避免这一点；5 秒兜底防止对端永不关闭时挂住句柄。
  // 一个连接可能触发多次 clientError（llhttp 逐行解析，超限后继续解析下一行又报错）。
  // 只有第一次能写响应；第二次 socket 已不可写，destroy 会发 RST 把 431 丢掉。
  const answered = new WeakSet<Socket>();
  server.on('clientError', (error: Error & { code?: string }, socket: Socket) => {
    if (socket.destroyed || answered.has(socket)) return;
    // close 后的尾随字节由 llhttp 拒绝，当前请求仍需自行发完响应并关闭连接。
    if (error.code === 'HPE_CLOSED_CONNECTION') return;
    if (!socket.writable) {
      socket.destroy();
      return;
    }
    answered.add(socket);
    const status = error?.code === 'HPE_HEADER_OVERFLOW' ? 431 : 400;
    const reason = status === 431 ? 'Request Header Fields Too Large' : 'Bad Request';
    socket.end(`HTTP/1.1 ${status} ${reason}\r\nConnection: close\r\n\r\n`);
    socket.resume();
    const guard = setTimeout(() => socket.destroy(), 5_000);
    guard.unref();
    socket.once('close', () => clearTimeout(guard));
  });

  const timer = setInterval(() => {
    const cutoff = Date.now() - heartbeatTimeoutMs;
    for (const [id, device] of devices) {
      if (Date.parse(device.lastSeenAt) < cutoff) removeDevice(id);
    }
  }, Math.max(10, Math.min(sweepIntervalMs, heartbeatTimeoutMs)));
  timer.unref();
  server.once('close', () => { clearInterval(timer); adapters.close(); c5Registry.close(); p4Bridge.close(); });
  return server;
}

export function installShutdownHandlers(
  server: Server,
  signalTarget: Pick<EventEmitter, 'once' | 'off'> = process,
  shutdownGraceMs = SHUTDOWN_GRACE_MS,
): void {
  let shuttingDown = false;
  const shutdown = () => {
    if (shuttingDown) return;
    shuttingDown = true;
    signalTarget.off('SIGINT', shutdown);
    signalTarget.off('SIGTERM', shutdown);
    const deadline = setTimeout(() => server.closeAllConnections(), shutdownGraceMs);
    deadline.unref();
    server.once('close', () => clearTimeout(deadline));
    server.close((error) => {
      if (error) {
        console.error(`Graceful shutdown failed: ${error.message}`);
        process.exitCode = 1;
      }
    });
  };
  signalTarget.once('SIGINT', shutdown);
  signalTarget.once('SIGTERM', shutdown);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const port = Number(process.env.TETHERBENCH_PORT ?? 4173);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    console.error('TETHERBENCH_PORT must be an integer between 1 and 65535.');
    process.exitCode = 2;
  } else {
    const registry = new C5Registry(await loadC5Profiles(process.env.TETHERBENCH_C5_CONFIG));
    const server = createGatewayServer({ c5Registry: registry });
    server.listen(port, '127.0.0.1', () => {
      console.log(`TetherBench prototype: http://127.0.0.1:${port}`);
    });
    installShutdownHandlers(server);
    server.once('listening', () => { registry.refresh().catch((error) => console.error(error.message)); });
  }
}
