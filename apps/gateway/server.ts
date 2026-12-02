import { randomUUID } from 'node:crypto';
import { isUtf8 } from 'node:buffer';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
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

function json(response: ServerResponse, status: number, value: unknown): void {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  response.end(JSON.stringify(value));
}

function fail(status: number, code: string, message: string): never {
  throw new HttpError(status, code, message);
}

function emptyBody(request: IncomingMessage): void {
  if (request.headers['transfer-encoding'] || Number(request.headers['content-length'] ?? 0) !== 0) {
    fail(400, 'unexpected_body', 'This operation has no request body.');
  }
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
  if (typeof value.name !== 'string' || value.name.trim().length < 1 || value.name.length > 64) {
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

export function createGatewayServer({ heartbeatTimeoutMs = 15_000, sweepIntervalMs = 1_000, c5Registry = new C5Registry(), p4Bridge = new P4Bridge() }: {
  heartbeatTimeoutMs?: number;
  sweepIntervalMs?: number;
  c5Registry?: C5Registry;
  p4Bridge?: P4Bridge;
} = {}): Server {
  const devices = new Map<string, GatewayDevice>();
  const sessions = new Map<string, GatewaySession>();
  const adapters = new C5Adapters(c5Registry);
  let activeRequests = 0;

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
    const address = server.address();
    const port = address && typeof address === 'object' ? address.port : 4173;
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
      const file = new URL(relativePath, import.meta.url);
      const content = await readFile(file);
      response.writeHead(200, { 'Content-Type': contentType, 'Cache-Control': 'no-store' });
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

    fail(404, 'not_found', 'Endpoint was not found.');
  }

  let server: Server;
  function dispatch(request: IncomingMessage, response: ServerResponse): void {
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.setHeader('Referrer-Policy', 'no-referrer');
    response.setHeader('Cache-Control', 'no-store');
    response.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    response.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'");
    if (activeRequests >= MAX_REQUESTS) {
      response.setHeader('Connection', 'close');
      json(response, 429, { error: { code: 'request_limit', message: 'Gateway supports at most 64 active HTTP requests.' } });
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
          ...(error instanceof ControlError && error.sessionReason ? { sessionReason: error.sessionReason } : {}) } });
        return;
      }
      if (error instanceof P4LinkError) {
        const status = ['p4_link_offline', 'p4_disconnected', 'p4_link_not_ready'].includes(error.code) ? 503
          : ['p4_timeout', 'p4_link_timeout'].includes(error.code) ? 504
          : ['p4_link_busy', 'p4_queue_full', 'p4_queue_timeout'].includes(error.code) ? 409 : 502;
        json(response, status, { error: { code: error.code, message: error.message } });
        return;
      }
      if (error instanceof URIError) {
        json(response, 400, { error: { code: 'invalid_path', message: 'Path encoding is invalid.' } });
        return;
      }
      console.error(error);
      json(response, 500, { error: { code: 'internal_error', message: 'Gateway request failed.' } });
    }).finally(async () => { await responseDone; activeRequests--; });
  }
  server = createServer(dispatch);
  server.on('checkContinue', dispatch);
  server.on('checkExpectation', dispatch);
  server.maxConnections = 128;

  const timer = setInterval(() => {
    const cutoff = Date.now() - heartbeatTimeoutMs;
    for (const [id, device] of devices) {
      if (Date.parse(device.lastSeenAt) < cutoff) removeDevice(id);
    }
  }, Math.max(10, Math.min(sweepIntervalMs, heartbeatTimeoutMs)));
  timer.unref();
  server.once('close', () => { clearInterval(timer); adapters.close(); c5Registry.close(); p4Bridge.close(); });
  server.requestTimeout = 200000; server.headersTimeout = 10000;
  return server;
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
    server.once('listening', () => { registry.refresh().catch((error) => console.error(error.message)); });
  }
}
