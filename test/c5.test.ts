import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { once } from 'node:events';
import { Duplex, PassThrough, Readable } from 'node:stream';
import type { TLSSocket } from 'node:tls';
import type { Server } from 'node:http';
import { test } from 'node:test';
import { C5Client, OP, ProbeError, encodeFrame, decodeResponse } from '../apps/gateway/c5-client.ts';
import { C5Registry, verifyC5CertificateFingerprint } from '../apps/gateway/c5.ts';
import type { C5ClientOptions, C5DeviceInfo, C5Profile } from '../apps/gateway/c5.ts';
import { uploadC5, uploadTarget } from '../apps/gateway/c5-routes.ts';
import { createGatewayServer } from '../apps/gateway/server.ts';
import { P4Bridge } from '../apps/gateway/p4-bridge.ts';
import type { P4PortDescriptor, P4PortFactory, P4SerialPort } from '../apps/gateway/p4-bridge.ts';

function loopbackUrl(server: Server): string {
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Expected an active TCP listener.');
  return `http://127.0.0.1:${address.port}`;
}

function deviceInfo(id: string, overrides: Partial<C5DeviceInfo> = {}): C5DeviceInfo {
  return { id, board: 'esp32c5-n4', version: 'test', idf: '6.1.1', protocol: 1, maxPayload: 4096, dapPacket: 1024,
    leaseActive: false, allowedPins: 0x1fffffff, freeHeap: 1000, minHeap: 900, otaAvailable: true, pendingBoot: false,
    bandStage: 0, capabilities: [], ...overrides,
    wifi: { ip: '192.168.4.2', ap: false, channel: 36, rssi: -40, phy: 6, he20: true, ...overrides.wifi } };
}
function emptyPins(): Buffer {
  const pins = Buffer.alloc(48);
  for (let index = 0; index < 4; index++) { pins[index * 12] = index + 1; pins.fill(0xff, index * 12 + 8, index * 12 + 12); }
  return pins;
}

function fixtures(discovery: C5Registry['discovery'] = async () => []) {
  let clock = 1000; const clients: Array<Record<string, any>> = [];
  const targetInfo = Buffer.alloc(180); targetInfo.writeUInt16LE(1, 0); targetInfo.writeUInt32LE(0xff, 4); targetInfo.writeUInt32LE(0x100000, 8);
  targetInfo.writeUInt16LE(983, 12); Buffer.from('test-mcu').copy(targetInfo, 16); Buffer.from('boot-1').copy(targetInfo, 80);
  for (let index = 0; index < 12; index++) targetInfo[96 + index] = index + 1;
  const profiles: C5Profile[] = [1, 2].map((number) => ({ id: 'probe-' + number, name: 'C5 ' + number, host: '192.168.137.' + number,
    fingerprint: String(number).repeat(64), token: String(number).repeat(64), certificate: Buffer.from('cert-' + number) }));
  const registry = new C5Registry(profiles, {
    now: () => clock, discovery,
    clientFactory(options: C5ClientOptions) {
      const client: Record<string, any> = { ...options, lease: 0n, pins: emptyPins(), received: 0, phase: 0, job: 0n, targetReceived: 0, targetCheckpoint: 0, targetTotal: 0, targetPhase: 0, targetJob: 0n, targetProtocol: 0, targetStatusProtocol: 0, targetImage: Buffer.alloc(0), targetWriteOffsets: [], targetOverreport: false, closed: false, malformedOta: false,
        close() { this.closed = true; }, async info() { if (this.closed) throw new Error('client is closed'); if (this.fail) throw new Error('connection lost'); return deviceInfo('c5-00000000000' + options.id.slice(-1), { pendingBoot: Boolean(this.pendingBoot) }); },
        async acquire(ttl = 30000) { this.acquireTtl = ttl; this.lease = 42n; }, async renew(ttl = 30000) { this.renewed = true; this.renewTtl = ttl; }, async release() { this.lease = 0n; },
        async rpc(op: number, data: Buffer = Buffer.alloc(0)) {
          if (op === OP.PINS) { data.copy(this.pins, (data[0] - 1) * 12); return Buffer.alloc(0); }
          if (op === OP.CONFIG) return this.pins;
          if (op === OP.BUS) { this.lastBus = Buffer.from(data); return Buffer.alloc(data.readUInt16LE(6), 0x5a); }
          if (op === OP.OTA_BEGIN) { this.job = data.readBigUInt64LE(); this.total = data.readUInt32LE(12); this.phase = 1; }
          if (op === OP.OTA_WRITE) { assert.equal(data.readUInt32LE(8), this.received); this.received += data.length - 12; }
          if (op === OP.OTA_FINISH) { assert.equal(this.received, this.total); this.phase = 2; return Buffer.alloc(0); }
          if (op === OP.OTA_ABORT) { this.job = 0n; this.received = 0; this.total = 0; this.phase = 0; return Buffer.alloc(0); }
          if (op === OP.OTA_ACTIVATE) { this.job = data.readBigUInt64LE(); this.phase = 3; return Buffer.alloc(0); }
          if (op === OP.TARGET_INFO) return targetInfo;
          if (op === OP.TARGET_OTA_BEGIN) {
            this.targetProtocol = data[0];
            const job = data.readBigUInt64LE(1), total = data.readUInt32LE(13);
            if (this.targetJob !== job) {
              this.targetJob = job; this.targetTotal = total; this.targetReceived = 0; this.targetCheckpoint = 0;
              this.targetImage = Buffer.alloc(total); this.targetPhase = 1;
            }
          }
          if (op === OP.TARGET_OTA_WRITE) {
            assert.equal(data.readBigUInt64LE(), this.targetJob);
            const offset = data.readUInt32LE(8), bytes = data.subarray(12); this.targetWriteOffsets.push(offset);
            if (offset < this.targetReceived) {
              assert.ok(offset + bytes.length <= this.targetReceived);
              assert.ok(this.targetImage.subarray(offset, offset + bytes.length).equals(bytes));
            } else {
              assert.equal(offset, this.targetReceived); bytes.copy(this.targetImage, offset);
              this.targetReceived += bytes.length; this.targetCheckpoint = this.targetReceived;
            }
          }
          if (op === OP.TARGET_OTA_FINISH) { assert.equal(data.readBigUInt64LE(), this.targetJob); assert.equal(this.targetReceived, this.targetTotal); this.targetPhase = 2; }
          if (op === OP.TARGET_OTA_ACTIVATE) { this.targetPhase = 3; }
          if (op === OP.TARGET_OTA_ABORT) { this.targetJob = 0n; this.targetReceived = 0; this.targetTotal = 0; this.targetPhase = 0; }
          if (op === OP.TARGET_OTA_STATUS || op === OP.TARGET_OTA_BEGIN || op === OP.TARGET_OTA_WRITE || op === OP.TARGET_OTA_FINISH || op === OP.TARGET_OTA_ACTIVATE || op === OP.TARGET_OTA_ABORT) {
            if (op === OP.TARGET_OTA_STATUS) this.targetStatusProtocol = data.length ? data[0] : 0;
            const state = Buffer.alloc(64); state.writeBigUInt64LE(this.targetJob, 0); state[8] = this.targetPhase;
            const reportedReceived = this.targetOverreport && op === OP.TARGET_OTA_WRITE ? this.targetReceived + 1 : this.targetReceived;
            state.writeUInt32LE(reportedReceived, 12); state.writeUInt32LE(this.targetCheckpoint, 16); state.writeUInt32LE(this.targetTotal, 20); Buffer.from('v1').copy(state, 32); return state;
          }
          if (new Set<number>([OP.OTA_BEGIN, OP.OTA_WRITE, OP.OTA_STATUS]).has(op)) {
            const state = Buffer.alloc(28); state.writeBigUInt64LE(this.job); state.writeUInt32LE(this.phase, 8);
            state.writeUInt32LE(this.malformedOta ? (this.total ?? 0) + 1 : this.received, 12);
            if (this.phase >= 2 && this.phase <= 4) state.writeUInt32LE(this.total ?? 0, 16);
            state.writeUInt32LE(this.total ?? 0, 20); state.writeUInt32LE(this.pendingBoot ? 1 : 0, 24); return state;
          }
          return data;
        } }; clients.push(client); return client as unknown as InstanceType<typeof C5Client>;
    },
  });
  return { registry, clients, advance(ms: number) { clock += ms; } };
}

test('C5 frames reject truncation, mismatched owners and oversized data', () => {
  const wire = encodeFrame(OP.DAP, 42, 51n, Buffer.from([0, 0xf0]), 0x8000);
  assert.deepEqual(decodeResponse(wire, OP.DAP, 42, 51n), Buffer.from([0, 0xf0]));
  for (let index = 0; index < wire.length; index++) assert.throws(() => decodeResponse(wire.subarray(0, index), OP.DAP, 42, 51n));
  assert.throws(() => decodeResponse(wire, OP.DAP, 42, 52n));
  assert.throws(() => encodeFrame(OP.DAP, 1, 0n, Buffer.alloc(4097)));
  assert.throws(() => decodeResponse(encodeFrame(OP.INFO, 1, 0n, Buffer.alloc(0), 0x8004), OP.INFO, 1, 0n), ProbeError);
});

test('manual C5 discovery runs once after an overlapping background recovery', async () => {
  let discoveryCalls = 0;
  let resume!: () => void;
  const backgroundGate = new Promise<void>((resolve) => { resume = resolve; });
  const { registry, advance } = fixtures(async () => {
    if (++discoveryCalls === 2) await backgroundGate;
    return [];
  });
  try {
    await registry.refresh();
    const neighbor = registry.record('probe-2');
    const lastSeen = neighbor.lastSeenAt;
    registry.record('probe-1').connected = false;
    advance(16_000);
    const background = registry.refresh(true);
    const manual = [registry.refresh(), registry.refresh()];
    assert.equal(discoveryCalls, 2);
    resume();
    await Promise.all([background, ...manual]);
    assert.equal(discoveryCalls, 3);
    assert.notEqual(neighbor.lastSeenAt, lastSeen);
  } finally {
    resume();
    registry.close();
  }
});

test('per-probe Wi-Fi refresh reconnects the selected offline profile without probing its neighbor', async (t) => {
  const { registry, clients } = fixtures();
  clearInterval(registry.timer);
  await registry.refresh();
  const session = await registry.acquire('probe-1');
  const first = registry.record('probe-1');
  first.client?.close();
  first.connected = false;
  clients.find(({ id }) => id === 'probe-2')!.info = async () => assert.fail('The other probe must not be queried.');
  const server = createGatewayServer({ c5Registry: registry });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));

  const endpoint = loopbackUrl(server) + '/api/v1/c5/probe-1';
  const headers = { 'X-TetherBench-Transport': 'wifi', 'X-TetherBench-Session': session.id };
  assert.equal((await fetch(endpoint, { headers })).status, 503);
  const response = await fetch(endpoint + '/refresh', { method: 'POST', headers });
  assert.equal(response.status, 200);
  assert.equal((await response.json()).info.id, 'c5-000000000001');
  assert.equal(first.connected, true);
  assert.equal(first.session?.id, session.id);
  assert.equal(first.client?.lease, 42n);
  assert.deepEqual(clients.map(({ id }) => id).sort(), ['probe-1', 'probe-1', 'probe-2']);
  assert.equal(registry.record('probe-2').connected, true);
});

test('P4 provides identity-checked status, leases, DAP and recovery without a host Wi-Fi connection', async () => {
  let directConnections = 0, discoveries = 0, failUnknown = false, failLease = false, wrongIdentity = false, wrongRole = false;
  const profiles: C5Profile[] = [1, 2].map((number) => ({ id: 'probe-' + number, name: 'C5 ' + number,
    identity: 'c5-00000000000' + number, fingerprint: String(number).repeat(64), token: String(number).repeat(64), certificate: Buffer.from('cert-' + number) }));
  const registry = new C5Registry(profiles, { discovery: async () => { discoveries++; return []; }, clientFactory() { directConnections++; throw new Error('Host Wi-Fi must not be used.'); } });
  class Port extends PassThrough implements P4SerialPort {
    isOpen = true;
    set(_options: { dtr: boolean; rts: boolean }, callback: (error: Error | null) => void) { callback(null); }
    close(callback?: (error: Error | null) => void) { this.isOpen = false; this.end(); this.emit('close'); callback?.(null); }
  }
  let port: Port;
  let enumerations = 0, failEnumeration = false;
  const ports: P4PortFactory = {
    async list(): Promise<P4PortDescriptor[]> {
      enumerations++;
      if (failEnumeration) throw new Error('Serial enumeration is unavailable.');
      return [{ path: 'P4-HS-CANDIDATE' }];
    },
    async open() { port = new Port(); return port; },
  };
  const seen: Array<{ route: string; op: number; payload: Buffer; lease: bigint }> = [];
  const bridge = new P4Bridge({ ports, createClient: () => ({
    async ping() { return { role: 'AP C5', linkProfile: 1, wifiReady: true, channel: 36, rssiDbm: -40 }; },
    async rpc(route: 'local' | 'peer', op: number, payload: Buffer, lease: bigint) {
      seen.push({ route, op, payload: Buffer.from(payload), lease });
      if (op === OP.INFO) return Buffer.from(JSON.stringify({ id: wrongIdentity ? 'c5-ffffffffffff' : route === 'local' ? profiles[0].identity : profiles[1].identity,
        board: 'esp32c5-n4', version: 'test', idf: '6.1.1', protocol: 1, maxPayload: 4096, dapPacket: 1024, leaseActive: false, allowedPins: 0,
        freeHeap: 1000, minHeap: 900, wifi: { ip: '192.168.4.2', ap: wrongRole || route === 'local', channel: 36, rssi: -40, phy: 6, he20: true },
        otaAvailable: true, pendingBoot: false, bandStage: 0, capabilities: [] }));
      if (op === OP.ACQUIRE) { assert.equal(lease, 0n); const grant = Buffer.alloc(12); grant.writeBigUInt64LE(route === 'local' ? 41n : 42n); grant.writeUInt32LE(payload.readUInt32LE(), 8); return grant; }
      if (op === OP.OTA_STATUS) return Buffer.alloc(28);
      if (op === OP.CONFIG) return emptyPins();
      if (op === OP.RENEW || op === OP.RELEASE) { assert.equal(lease, route === 'local' ? 41n : 42n); return Buffer.alloc(0); }
      if (failUnknown) throw Object.assign(new Error('CDC reply timed out.'), { code: 'p4_timeout', outcomeUnknown: true });
      if (failLease) throw new ProbeError(4);
      return Buffer.from([0, 0xf0]);
    }, close() { port.destroy(); },
  }) });
  const server = createGatewayServer({ c5Registry: registry, p4Bridge: bridge });
  try {
    server.listen(0, '127.0.0.1'); await once(server, 'listening');
    const address = server.address(); assert.ok(address && typeof address !== 'string');
    const base = `http://127.0.0.1:${address.port}`;
    const peerHeaders = { 'X-TetherBench-Transport': 'p4-peer' }, localHeaders = { 'X-TetherBench-Transport': 'p4-local' };
    const listed = await fetch(`http://127.0.0.1:${address.port}/api/v1/p4`).then((reply) => reply.json()) as { ports: Array<{ path: string; usbSpeed: string }> };
    assert.deepEqual(listed.ports.map(({ path, usbSpeed }) => ({ path, usbSpeed })), [{ path: 'P4-HS-CANDIDATE', usbSpeed: 'not-reported' }]);
    const connected = await fetch(`http://127.0.0.1:${address.port}/api/v1/p4/connect`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ path: 'P4-HS-CANDIDATE' }) });
    assert.equal(connected.status, 200);
    const ping = await fetch(`http://127.0.0.1:${address.port}/api/v1/p4/ping`, { method: 'POST' });
    assert.equal(ping.status, 200);
    const previousEnumerations = enumerations;
    failEnumeration = true;
    const status = await fetch(base + '/api/v1/p4/status');
    assert.equal(status.status, 200);
    assert.deepEqual(await status.json(), bridge.status());
    assert.equal(bridge.status().linkState, 'ready');
    assert.equal(enumerations, previousEnumerations);
    failEnumeration = false;
    assert.equal((await fetch(base + '/api/v1/c5/probe-2', { headers: peerHeaders })).status, 200);
    assert.equal((await fetch(base + '/api/v1/c5/probe-1/refresh', { method: 'POST', headers: localHeaders })).status, 200);
    const acquired = await fetch(base + '/api/v1/c5/probe-2/session', { method: 'POST', headers: peerHeaders });
    assert.equal(acquired.status, 201);
    const session = await acquired.json() as { id: string };
    const localAcquired = await fetch(base + '/api/v1/c5/probe-1/session', { method: 'POST', headers: localHeaders });
    assert.equal(localAcquired.status, 201);
    const localSession = await localAcquired.json() as { id: string };
    await registry.refresh(); await registry.maintain();
    assert.equal(directConnections, 0); assert.equal(discoveries, 0);
    const response = await fetch(base + '/api/v1/c5/probe-2/dap', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId: session.id, data: '00f0', transport: 'p4-peer' }),
    });
    assert.equal(response.status, 200);
    assert.equal((await response.json() as { data: string }).data, '00f0');
    assert.deepEqual(seen.filter((item) => item.op === OP.DAP), [{ route: 'peer', op: OP.DAP, payload: Buffer.from([0, 0xf0]), lease: 42n }]);

    failUnknown = true;
    const unknown = await fetch(base + '/api/v1/c5/probe-2/dap', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId: session.id, data: '00f0', transport: 'p4-peer' }),
    });
    assert.equal(unknown.status, 504);
    assert.equal((await unknown.json() as { error: { code: string } }).error.code, 'p4_outcome_unknown');
    assert.equal(registry.record('probe-2').connected, false);
    assert.equal(registry.session('probe-2', session.id).id, session.id);
    assert.equal(seen.filter((item) => item.op === OP.DAP).length, 2);
    failUnknown = false; await bridge.ping();
    assert.equal((await fetch(base + '/api/v1/c5/probe-2/refresh', { method: 'POST', headers: peerHeaders })).status, 200);

    failLease = true;
    const expired = await fetch(base + '/api/v1/c5/probe-2/dap', { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId: session.id, data: '00f0', transport: 'p4-peer' }) });
    assert.equal(expired.status, 409); assert.equal(registry.record('probe-2').session, null);
    assert.equal(registry.client(registry.record('probe-2')).lease, 0n);
    assert.equal(bridge.status().linkState, 'ready'); failLease = false;

    await bridge.disconnect(); await bridge.connect('P4-HS-CANDIDATE'); await bridge.ping();
    wrongIdentity = true;
    const mismatch = await fetch(base + '/api/v1/c5/probe-2/refresh', { method: 'POST', headers: peerHeaders });
    assert.equal(mismatch.status, 409); assert.equal((await mismatch.json() as { error: { code: string } }).error.code, 'p4_identity_mismatch');
    wrongIdentity = false; wrongRole = true;
    const roleMismatch = await fetch(base + '/api/v1/c5/probe-2/refresh', { method: 'POST', headers: peerHeaders });
    assert.equal(roleMismatch.status, 409); assert.equal((await roleMismatch.json() as { error: { code: string } }).error.code, 'p4_route_target_mismatch');
    wrongRole = false;
    assert.equal((await fetch(base + '/api/v1/c5/probe-2/refresh', { method: 'POST', headers: peerHeaders })).status, 200);
    const reacquired = await fetch(base + '/api/v1/c5/probe-2/session', { method: 'POST', headers: peerHeaders });
    assert.equal(reacquired.status, 201); const recovered = await reacquired.json() as { id: string };
    assert.equal((await fetch(base + '/api/v1/c5/probe-2/session/' + recovered.id + '/renew', { method: 'POST', headers: peerHeaders })).status, 200);
    assert.equal((await fetch(base + '/api/v1/c5/probe-2/session/' + recovered.id, { method: 'DELETE', headers: peerHeaders })).status, 200);
    assert.equal((await fetch(base + '/api/v1/c5/probe-1/session/' + localSession.id, { method: 'DELETE', headers: localHeaders })).status, 200);
    assert.equal(directConnections, 0); assert.equal(discoveries, 0);
  } finally { server.close(); await once(server, 'close'); }
});

test('C5 profile identity rejects a certificate whose DER fingerprint differs from credentials', () => {
  const certificateDer = Buffer.from('certificate DER fixture');
  const fingerprint = createHash('sha256').update(certificateDer).digest('hex');
  assert.equal(verifyC5CertificateFingerprint(certificateDer, fingerprint.toUpperCase()), fingerprint);
  assert.throws(() => verifyC5CertificateFingerprint(certificateDer, '0'.repeat(64)), /does not match/);
});

test('an offline profile alias cannot bind a P4 endpoint without a hardware identity pin', async () => {
  const { registry } = fixtures(); let routed = 0;
  try {
    await assert.rejects(registry.selectTransport('probe-1', { name: 'p4-peer', connectionId: 1, rpc: async () => { routed++; return Buffer.alloc(0); } }),
      { code: 'p4_identity_unconfigured' });
    assert.equal(routed, 0); assert.equal(registry.record('probe-1').client, null);
  } finally { registry.close(); }
});

test('HTTPS receives a TLS socket only after the provisioned certificate matches', async () => {
  for (const matches of [false, true]) {
    const socket = Object.assign(new EventEmitter(), { destroyed: false, setTimeout: (_timeout: number) => {},
      destroy() { this.destroyed = true; }, getPeerCertificate: () => ({ raw: Buffer.from(matches ? 'correct' : 'wrong') }) }) as unknown as TLSSocket;
    const client = new C5Client({ host: '127.0.0.1', token: 'a'.repeat(64), certificate: Buffer.from('correct'), tlsConnect: () => socket });
    let delivered = false;
    const result = new Promise<{ error: Error | null; value: Duplex }>((resolve) => client.agent.createConnection({}, (error, value) => { delivered = true; resolve({ error, value }); }));
    assert.equal(delivered, false); socket.emit('secureConnect');
    const value = await result;
    assert.equal(Boolean(value.error), !matches); assert.equal(value.value === socket, true);
    assert.equal(socket.destroyed, !matches); client.close();
  }
});

test('C5 HTTPS rejects a truncated HTTP body containing a complete RPC frame', async () => {
  class TruncatedHttpResponseSocket extends Duplex {
    requestBytes = Buffer.alloc(0);
    responseSent = false;
    getPeerCertificate() { return { raw: Buffer.from('correct') }; }
    setTimeout(_timeout: number) { return this; }
    setNoDelay() { return this; }
    setKeepAlive() { return this; }
    _read(): void {}
    _write(chunk: Buffer, _encoding: BufferEncoding, callback: (error?: Error | null) => void): void {
      this.requestBytes = Buffer.concat([this.requestBytes, chunk]);
      callback();
      if (this.responseSent) return;
      const headerEnd = this.requestBytes.indexOf('\r\n\r\n');
      if (headerEnd < 0) return;
      const headers = this.requestBytes.subarray(0, headerEnd).toString('latin1');
      const contentLength = Number(headers.match(/(?:^|\r\n)content-length:\s*(\d+)/i)?.[1]);
      const bodyStart = headerEnd + 4;
      if (!Number.isInteger(contentLength) || this.requestBytes.length - bodyStart < contentLength) return;
      const requestFrame = this.requestBytes.subarray(bodyStart, bodyStart + contentLength);
      const responseFrame = encodeFrame(requestFrame[5], requestFrame.readUInt32LE(8), requestFrame.readBigUInt64LE(16),
        Buffer.from([0x5a]), 0x8000);
      const responseHeaders = Buffer.from(`HTTP/1.1 200 OK\r\nContent-Type: application/octet-stream\r\nContent-Length: ${responseFrame.length + 1}\r\nConnection: close\r\n\r\n`);
      this.responseSent = true;
      this.push(Buffer.concat([responseHeaders, responseFrame]));
      this.push(null);
    }
  }

  const socket = new TruncatedHttpResponseSocket();
  const client = new C5Client({ host: '127.0.0.1', token: 'a'.repeat(64), certificate: Buffer.from('correct'), timeout: 1000,
    tlsConnect: () => { setImmediate(() => socket.emit('secureConnect')); return socket as unknown as TLSSocket; } });
  try {
    await assert.rejects(client.rpc(OP.CONFIG));
    assert.equal(socket.responseSent, true);
    assert.equal(client.busy, false);
  } finally { client.close(); }
});

test('C5 RPC rejects an already aborted signal without claiming the client', async () => {
  const client = new C5Client({ host: '127.0.0.1', token: 'a'.repeat(64), certificate: Buffer.from('correct') });
  const controller = new AbortController(), reason = new Error('adapter stopped');
  controller.abort(reason);
  await assert.rejects(client.rpc(OP.CONFIG, Buffer.alloc(0), 0n, controller.signal), (error: unknown) => error === reason);
  assert.equal(client.busy, false);
  client.close();
});

test('C5 sessions isolate devices, reject duplicate owners and recover after transport loss', async () => {
  const { registry, clients, advance } = fixtures();
  try {
    await registry.refresh();
    const first = await registry.acquire('probe-1'), second = await registry.acquire('probe-2');
    await assert.rejects(registry.acquire('probe-1'), { code: 'session_busy' });
    await assert.rejects(registry.command('probe-2', first.id, OP.DAP), { code: 'session_expired' });
    clients[0].fail = true;
    await registry.refresh(); assert.equal(registry.record('probe-1').connected, false);
    clients[0].fail = false;
    await registry.refresh(); assert.equal(registry.record('probe-1').connected, true);
    assert.notEqual(registry.record('probe-1').client, clients[0]);
    assert.equal(registry.record('probe-1').client?.lease, 42n);
    assert.equal(registry.session('probe-1', first.id).id, first.id);
    await registry.release('probe-1', first.id); assert.equal(registry.session('probe-2', second.id).id, second.id);
    advance(61000); await registry.maintain(); assert.equal(registry.record('probe-2').session, null);
    assert.equal(JSON.stringify(registry.list()).includes('token'), false);
  } finally { registry.close(); }
});

function bandScan(...records: [channel: number, rssi: number, sightings?: number, auth?: number, age?: number][]): Buffer {
  const scan = Buffer.alloc(4 + records.length * 16);
  scan.writeUInt32LE(records.length);
  records.forEach(([channel, rssi, sightings = 5, auth = 3, age = 50], i) => {
    const offset = 4 + i * 16;
    scan.set([2, 2, 3, 4, 5, 6 + i, channel, rssi, 1, auth, sightings], offset);
    scan.writeUInt32LE(age, offset + 12);
  });
  return scan;
}

function bandFixtures({ failConfirm = null, apRole = null, probeLosses = 0 }:
  { failConfirm?: number | null; apRole?: number | null; probeLosses?: number } = {}) {
  const clients: Array<Record<string, any>> = [], events: Array<[string, number]> = []; let registry: C5Registry, transactionId: bigint | null = null;
  const profiles: C5Profile[] = [1, 2].map((number) => ({ id: 'band-' + number, name: 'Band C5 ' + number, host: '192.168.137.' + number,
    fingerprint: String(number).repeat(64), token: String(number).repeat(64), certificate: Buffer.from('cert-' + number) }));
  registry = new C5Registry(profiles, { now: () => 1000, discovery: async () => [], sleep: async () => {}, clientFactory(options: C5ClientOptions) {
    const number = Number(options.id.slice(-1)), currentChannel = 6, identity = 'c5-00000000000' + number;
    const client: Record<string, any> = { ...options, lease: 0n, closed: false, renewCount: 0, wifi: { ap: apRole === number, channel: currentChannel, rssi: number === 1 ? -80 : -78, phy: 6, he20: true }, bandStage: 0,
      close() { this.closed = true; },
      async info() {
        // Keep the loss count across replacement clients and skip the initial discovery read.
        if (number === 1 && this.lease && probeLosses > 0) { probeLosses--; throw new Error('INFO connection lost'); }
        return deviceInfo(identity, { bandStage: this.bandStage, wifi: { ...this.wifi } });
      },
      async acquire() { this.lease = BigInt(number); }, async renew() { this.renewCount++; }, async release() { this.lease = 0n; },
      async rpc(op: number, data: Buffer = Buffer.alloc(0)) {
        if (op === OP.CONFIG) return emptyPins();
        if (op === OP.WIFI_SCAN) {
          if (this.scan) return this.scan();
          const scan = bandScan([40, number === 1 ? -50 : -52]);
          scan[4] = number;
          return scan;
        }
        if (op === OP.BAND_PREPARE) {
          assert.equal(data.length, 60); assert.equal(data[8], 40); assert.equal(data[9], 6);
          const receivedId = data.readBigUInt64LE();
          if (transactionId === null) transactionId = receivedId; else assert.equal(receivedId, transactionId);
          events.push(['prepare', number]); this.transaction = receivedId; this.bandStage = 1;
          await assert.rejects(registry.run('band-' + (number === 1 ? 2 : 1), async () => {}), { code: 'device_busy' });
          return Buffer.alloc(0);
        }
        if (op === OP.BAND_COMMIT) { events.push(['commit', number]); this.wifi.channel = 40; this.bandStage = 3; return Buffer.alloc(0); }
        if (op === OP.BAND_CONFIRM) {
          events.push(['confirm', number]);
          if (failConfirm === number) throw new ProbeError(8);
          this.bandStage = 0; return Buffer.alloc(0);
        }
        if (op === OP.BAND_FINALIZE) { events.push(['finalize', number]); this.bandStage = 0; return Buffer.alloc(0); }
        if (op === OP.BAND_CANCEL) {
          events.push(['cancel', number]); if (this.wifi.channel === 40) this.wifi.channel = currentChannel;
          this.bandStage = 0; return Buffer.alloc(0);
        }
        return Buffer.alloc(0);
      } };
    clients.push(client); return client as unknown as InstanceType<typeof C5Client>;
  } });
  return { registry, clients, events };
}

async function readyBand(probeLosses = 0) {
  const fixture = bandFixtures({ probeLosses }), { registry } = fixture;
  await registry.refresh();
  const a = await registry.acquire('band-1'), b = await registry.acquire('band-2');
  return { ...fixture, negotiate: () => registry.negotiateBand('band-1', a.id, 'band-2', b.id) };
}

test('dual-C5 ranks observations by score in either station order and breaks ties by channel', async () => {
  for (const reverse of [false, true]) {
    const { registry, clients, negotiate } = await readyBand();
    try {
      if (reverse) clients.reverse();
      clients[0].scan = () => bandScan([44, -51], [40, -48]);
      clients[1].scan = () => bandScan([40, -50, 4], [40, -51], [44, -51]);
      const result = await negotiate();
      assert.equal(result.channel, 40);
      assert.equal(result.score.candidate, 78);
    } finally { registry.close(); }
  }
});

test('dual-C5 skips ineligible observations without discarding a usable channel', async () => {
  const { registry, clients, negotiate } = await readyBand();
  try {
    for (const client of clients) client.scan = () => bandScan([149, -40], [44, -41, 5, 9], [44, -42, 5, 5],
      [48, -43, 5, 2], [36, -44, 3], [40, -52, 4, 7]);
    const result = await negotiate();
    assert.equal(result.channel, 40);
    assert.equal(result.score.candidate, 56);
  } finally { registry.close(); }
});

test('dual-C5 skips link probes until both stations see a stable alternative', async (t) => {
  const { registry, clients, events, negotiate } = await readyBand();
  const measure = t.mock.method(registry, 'measureCurrentLink');
  const current = bandScan([6, -30]), stable = bandScan([6, -30], [40, -40, 4]);
  try {
    for (const [a, b] of [[current, current], [stable, current], [bandScan([6, -30], [40, -40, 3]), stable]]) {
      clients[0].scan = () => a;
      clients[1].scan = () => b;
      await assert.rejects(negotiate(), { code: 'no_common_candidate' });
      assert.equal(measure.mock.callCount(), 0);
      assert.deepEqual(events, []);
      assert.deepEqual(clients.map((client) => client.wifi.channel), [6, 6]);
      for (const id of ['band-1', 'band-2']) assert.equal(registry.record(id).busy, false);
    }
    for (const client of clients) client.scan = () => stable;
    assert.equal((await negotiate()).channel, 40);
    assert.equal(measure.mock.callCount(), 2);
  } finally { registry.close(); }
});

test('dual-C5 refuses candidates below the firmware confirmation threshold', async () => {
  const { registry, clients, events, negotiate } = await readyBand();
  try {
    for (const client of clients) {
      client.wifi.rssi = -90;
      client.scan = () => bandScan([40, -81]);
    }
    await assert.rejects(negotiate(), { code: 'no_common_candidate' });
    assert.deepEqual(events, []);
    for (const client of clients) client.scan = () => bandScan([40, -80]);
    assert.equal((await negotiate()).channel, 40);
  } finally { registry.close(); }
});

test('dual-C5 keeps the current channel below ten points of improvement', async () => {
  const { registry, clients, events, negotiate } = await readyBand();
  try {
    // With current score 20, the weaker end scores 28 then 30.
    clients[0].scan = () => bandScan([40, -76]);
    await assert.rejects(negotiate(), { code: 'candidate_not_better' });
    assert.deepEqual(events, []);
    clients[0].scan = () => bandScan([40, -75]);
    assert.deepEqual((await negotiate()).score, { current: 20, candidate: 30 });
  } finally { registry.close(); }
});

test('dual-C5 ignores two latency spikes but responds to a slower median on the weaker link', async (t) => {
  const { registry, clients, events, negotiate } = await readyBand();
  let now = 0, slow = 2;
  t.mock.method(performance, 'now', () => now);
  try {
    // Channel 44 has stronger RSSI but only four sightings on one station. Its weaker score is 18.
    clients[0].scan = () => bandScan([44, -71, 4], [40, -80]);
    clients[1].scan = () => bandScan([44, -45], [40, -60]);
    const info = clients[0].info.bind(clients[0]);
    clients[0].info = () => { if (slow-- > 0) now += 50; return info(); };
    await assert.rejects(negotiate(), { code: 'candidate_not_better' });
    assert.deepEqual(events, []);
    slow = 3;
    const result = await negotiate();
    assert.equal(result.channel, 40);
    assert.deepEqual(result.score, { current: 10, candidate: 20 });
  } finally { registry.close(); }
});

test('dual-C5 penalizes one lost INFO reply but refuses to switch after two losses in five probes', async (t) => {
  t.mock.method(performance, 'now', () => 0);
  for (const losses of [0, 1, 2]) {
    const { registry, clients, events, negotiate } = await readyBand(losses);
    try {
      for (const client of clients) client.scan = () => bandScan([40, -80]);
      if (losses === 1) {
        const result = await negotiate();
        assert.deepEqual(result.score, { current: 0, candidate: 20 });
        assert.equal(result.channel, 40);
        assert.deepEqual(events.filter(([kind]) => kind === 'finalize'), [['finalize', 1], ['finalize', 2]]);
      } else {
        await assert.rejects(negotiate(), { status: 409, code: losses ? 'wifi_link_unstable' : 'candidate_not_better' });
        assert.deepEqual(events, []);
      }
      const records = [registry.record('band-1'), registry.record('band-2')];
      assert.deepEqual(records.map((r) => r.client?.lease), [1n, 2n]);
      assert.ok(records.every((r) => !r.busy && r.connected));
    } finally { registry.close(); }
  }
});

test('dual-C5 aborts before preparation when a current probe loses its original link', async () => {
  for (const change of [{ channel: 11 }, { ip: '0.0.0.0' }, { ip: '192.168.1.250' }, { bandStage: 1 }]) {
    const { registry, clients, events, negotiate } = await readyBand();
    try {
      const info = clients[0].info.bind(clients[0]);
      let calls = 0;
      clients[0].info = async () => {
        const sample = await info();
        if (++calls === 3) Object.assign('bandStage' in change ? sample : sample.wifi, change);
        return sample;
      };
      await assert.rejects(negotiate(), { code: 'wifi6_measurement_invalid' });
      assert.deepEqual(events, []);
    } finally { registry.close(); }
  }
});

for (const phase of ['peer scan', 'current probes']) {
  test('dual-C5 includes time spent on ' + phase + ' in the scan age', async (t) => {
    const { registry, clients, events, negotiate } = await readyBand();
    let now = 1000;
    t.mock.method(registry, 'now', () => now);
    try {
      clients[0].scan = () => bandScan([40, -50, 5, 3, 29900]);
      if (phase === 'peer scan') {
        clients[1].scan = async () => {
          await new Promise<void>((resolve) => setImmediate(resolve));
          now += 1500;
          return bandScan([40, -52]);
        };
      } else {
        const info = clients[0].info.bind(clients[0]);
        clients[0].info = () => { now += 100; return info(); };
      }
      await assert.rejects(negotiate(), { code: /^(stale_measurement|no_common_candidate)$/ });
      assert.ok(!events.some(([kind]) => kind === 'prepare'));
    } finally { registry.close(); }
  });
}

test('dual-C5 prepares only the next best common channel when the leader expires during probing', async (t) => {
  const { registry, clients, events, negotiate } = await readyBand();
  let now = 1000;
  t.mock.method(registry, 'now', () => now);
  try {
    for (const client of clients) client.scan = () => bandScan([44, -41, 5, 3, 29999], [40, -52]);
    const info = clients[0].info.bind(clients[0]);
    clients[0].info = () => { now = 1002; return info(); };
    const result = await negotiate();
    assert.equal(result.channel, 40);
    assert.equal(result.score.candidate, 76);
    assert.deepEqual(events.filter(([kind]) => kind === 'prepare'), [['prepare', 1], ['prepare', 2]]);
  } finally { registry.close(); }
});

test('dual-C5 keeps both reservations through a failed scan and stops further polling', async () => {
  const { registry, clients, negotiate } = await readyBand();
  let resume!: () => void, calls = 0;
  const pending = new Promise<void>((resolve) => { resume = resolve; });
  try {
    clients[0].scan = () => Buffer.alloc(3);
    clients[1].scan = async () => {
      if (++calls > 1) return bandScan([40, -52]);
      await pending;
      throw new ProbeError(3);
    };
    const rejected = assert.rejects(negotiate(), { code: 'invalid_wifi_scan' });
    await new Promise<void>((resolve) => setImmediate(resolve));
    const busy = () => ['band-1', 'band-2'].map((id) => registry.record(id).busy);
    const during = busy();
    resume();
    await rejected;
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.deepEqual({ during, after: busy(), calls }, { during: [true, true], after: [false, false], calls: 1 });
  } finally { registry.close(); }
});

test('dual-C5 HE20 phy6 band change holds both leases and verifies both devices through finalization', async () => {
  const { registry, clients, events } = bandFixtures();
  try {
    await registry.refresh();
    const first = await registry.acquire('band-1'), second = await registry.acquire('band-2');
    const result = await registry.negotiateBand('band-1', first.id, 'band-2', second.id);
    assert.equal(result.channel, 40); assert.deepEqual(result.previousChannels, [6, 6]);
    assert.deepEqual(result.score, { current: 20, candidate: 76 });
    assert.deepEqual(events.filter(([kind]) => ['prepare', 'commit', 'confirm', 'finalize'].includes(kind)).map(([kind, number]) => kind + number),
      ['prepare1', 'prepare2', 'commit1', 'commit2', 'confirm1', 'confirm2', 'finalize1', 'finalize2']);
    assert.deepEqual(clients.map((client) => client.wifi.channel), [40, 40]);
  } finally { registry.close(); }
});

test('dual-C5 channel negotiation rejects either AP-role device before renewing leases or switching', async () => {
  for (const apRole of [1, 2]) {
    const { registry, clients, events } = bandFixtures({ apRole });
    try {
      await registry.refresh();
      const first = await registry.acquire('band-1'), second = await registry.acquire('band-2');
      await assert.rejects(registry.negotiateBand('band-1', first.id, 'band-2', second.id), { code: 'wifi6_sta_required' });
      assert.deepEqual(clients.map((client) => client.renewCount), [0, 0]);
      assert.deepEqual(clients.map((client) => client.wifi.channel), [6, 6]);
      assert.deepEqual(events, []);
      assert.equal(registry.record('band-1').busy, false);
      assert.equal(registry.record('band-2').busy, false);
    } finally { registry.close(); }
  }
});

test('dual-C5 channel negotiation rejects either HT40 phy5 device before renewing leases or switching', async () => {
  for (const ht40 of [[0], [1], [0, 1]]) {
    const { registry, clients, events } = bandFixtures();
    try {
      await registry.refresh();
      for (const index of ht40) Object.assign(clients[index].wifi, { phy: 5, he20: false });
      await registry.refresh();
      const first = await registry.acquire('band-1'), second = await registry.acquire('band-2');
      await assert.rejects(registry.negotiateBand('band-1', first.id, 'band-2', second.id), { code: 'wifi6_sta_required' });
      assert.deepEqual(clients.map((client) => client.renewCount), [0, 0]);
      assert.deepEqual(clients.map((client) => client.wifi.channel), [6, 6]); assert.deepEqual(events, []);
    } finally { registry.close(); }
  }
});

test('current-link sampling accepts HE20 phy6 and rejects HT40 or unreported HE20 status', async () => {
  const { registry, clients } = bandFixtures();
  try {
    await registry.refresh();
    const sample = await registry.measureCurrentLink(registry.record('band-1'));
    assert.equal(sample.rssi, -80); assert.equal(sample.loss_permille, 0); assert.equal(sample.samples, 5);
    for (const he20 of [false, undefined, null]) {
      Object.assign(clients[0].wifi, { phy: 5, he20 });
      await assert.rejects(registry.measureCurrentLink(registry.record('band-1')), { code: 'wifi6_measurement_invalid' });
    }
  } finally { registry.close(); }
});

for (const [fault, change] of [['HT40', { phy: 5, he20: false }], ['lost IPv4', { ip: '0.0.0.0' }]] as const) {
test('dual-C5 finalization compensates both stations after ' + fault, async () => {
  const { registry, clients, events } = bandFixtures();
  try {
    await registry.refresh();
    for (const client of clients) {
      const rpc = client.rpc.bind(client);
      client.rpc = async (op: number, data: Buffer = Buffer.alloc(0)) => {
        const result = await rpc(op, data);
        if (op === OP.BAND_FINALIZE) Object.assign(client.wifi, change);
        if (op === OP.BAND_CANCEL) Object.assign(client.wifi, { phy: 6, he20: true, ip: '192.168.4.2' });
        return result;
      };
    }
    const first = await registry.acquire('band-1'), second = await registry.acquire('band-2');
    await assert.rejects(registry.negotiateBand('band-1', first.id, 'band-2', second.id), { code: 'band_finalize_unverified' });
    assert.equal(events.filter(([kind]) => kind === 'cancel').length, 2);
    assert.deepEqual(clients.map((client) => client.wifi.channel), [6, 6]);
  } finally { registry.close(); }
});
}

test('dual-C5 coordinator compensates both devices after one confirmation fails', async () => {
  const { registry, clients, events } = bandFixtures({ failConfirm: 2 });
  try {
    await registry.refresh();
    const first = await registry.acquire('band-1'), second = await registry.acquire('band-2');
    await assert.rejects(registry.negotiateBand('band-1', first.id, 'band-2', second.id), { code: 'probe_8' });
    assert.deepEqual(clients.map((client) => client.wifi.channel), [6, 6]);
    assert.equal(events.filter(([kind]) => kind === 'cancel').length, 2);
  } finally { registry.close(); }
});

for (const recovered of [true, false]) {
  test('dual-C5 confirmation timeout with ' + (recovered ? 'verified' : 'unverified') + ' rollback', async (t) => {
    const { registry, clients, events, negotiate } = await readyBand();
    let clock = 0;
    t.mock.method(Date, 'now', () => clock);
    t.mock.method(registry, 'sleep', async (ms: number) => { clock += ms; });
    try {
      const second = clients[1], rpc = second.rpc.bind(second);
      second.rpc = async (op: number, data: Buffer) => {
        const result = await rpc(op, data);
        if (op === OP.BAND_COMMIT) second.wifi.ip = '0.0.0.0';
        if (op === OP.BAND_CANCEL && recovered) second.wifi.ip = '192.168.4.2';
        return result;
      };
      await assert.rejects(negotiate(), recovered ? { status: 504, code: 'band_confirm_timeout' }
        : { status: 502, code: 'band_rollback_unconfirmed' });
      assert.ok(clock >= (recovered ? 12000 : 22000));
      assert.deepEqual(events.filter(([kind]) => kind === 'confirm' || kind === 'finalize'), [['confirm', 1]]);
      const cancellations = events.filter(([kind]) => kind === 'cancel').map(([, number]) => number);
      assert.equal(cancellations.filter((number) => number === 1).length, 1);
      assert.ok(recovered ? cancellations.length === 2 : cancellations.length > 2);
      assert.deepEqual(clients.map((client) => client.wifi.channel), [6, 6]);
      for (const id of ['band-1', 'band-2']) assert.equal(registry.record(id).busy, false);
    } finally { registry.close(); }
  });
}

test('dual-C5 starts both compensations while one reply is pending and verifies expired cancellations', async (t) => {
  const { registry, clients } = bandFixtures({ failConfirm: 2 });
  let clock = 0;
  t.mock.method(Date, 'now', () => (clock += 250));
  try {
    await registry.refresh();
    const first = await registry.acquire('band-1'), second = await registry.acquire('band-2');
    const firstRpc = clients[0].rpc.bind(clients[0]), secondRpc = clients[1].rpc.bind(clients[1]);
    let secondStarted = false, bothStartedBeforeFirstReply = false;
    clients[0].rpc = async (op: number, data: Buffer) => {
      if (op === OP.BAND_CANCEL) {
        await new Promise<void>((resolve) => setImmediate(resolve));
        bothStartedBeforeFirstReply = secondStarted;
      }
      return firstRpc(op, data);
    };
    clients[1].rpc = async (op: number, data: Buffer) => {
      const result = await secondRpc(op, data);
      if (op === OP.BAND_CANCEL) { secondStarted = true; throw new ProbeError(8); }
      return result;
    };
    await assert.rejects(registry.negotiateBand('band-1', first.id, 'band-2', second.id), { code: 'probe_8' });
    assert.equal(bothStartedBeforeFirstReply, true);
    assert.deepEqual(clients.map((client) => client.wifi.channel), [6, 6]);
  } finally { registry.close(); }
});

test('dual-C5 does not count a cancellation acknowledgment until INFO verifies the old link', async () => {
  const { registry, clients } = bandFixtures({ failConfirm: 2 });
  try {
    await registry.refresh();
    const first = await registry.acquire('band-1'), second = await registry.acquire('band-2');
    const rpc = clients[0].rpc.bind(clients[0]);
    let attempts = 0;
    clients[0].rpc = async (op: number, data: Buffer) => {
      if (op !== OP.BAND_CANCEL) return rpc(op, data);
      attempts++;
      if (attempts === 1) return Buffer.alloc(0);
      if (attempts === 2) {
        clients[0].bandStage = 0;
        Object.assign(clients[0].wifi, { channel: 6, ip: '0.0.0.0' });
        return Buffer.alloc(0);
      }
      if (attempts === 3) throw new ProbeError(3);
      clients[0].wifi.ip = '192.168.137.1';
      return rpc(op, data);
    };
    await assert.rejects(registry.negotiateBand('band-1', first.id, 'band-2', second.id), { code: 'probe_8' });
    assert.equal(attempts, 4);
    assert.equal(clients[0].wifi.channel, 6);
  } finally { registry.close(); }
});

test('C5 Wi-Fi route obtains a temporary peer lease and releases it after negotiation', async () => {
  const { registry, clients } = bandFixtures(); const server = createGatewayServer({ c5Registry: registry });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const base = loopbackUrl(server);
  try {
    await registry.refresh(); const first = await registry.acquire('band-1');
    const response = await fetch(base + '/api/v1/c5/band-1/wifi/negotiate', { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionId: first.id, peerId: 'band-2' }) });
    assert.equal(response.status, 200); assert.equal((await response.json() as { channel: number }).channel, 40);
    assert.equal(clients[1].lease, 0n); assert.equal(registry.record('band-2').session, null);
    assert.equal(clients[0].lease, 1n); assert.equal(registry.record('band-1').session?.id, first.id);
  } finally { server.closeAllConnections(); await new Promise<void>((resolve) => server.close(() => resolve())); }
});

test('Gateway routes encode bounded GPIO and bus transactions and enforce ownership', async () => {
  const { registry, clients, advance } = fixtures(); await registry.refresh();
  const server = createGatewayServer({ c5Registry: registry }); server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const base = loopbackUrl(server);
  const api = async (path: string, method = 'GET', body?: unknown): Promise<{ status: number; body: any }> => {
    const response = await fetch(base + '/api/v1/c5' + path, { method,
      headers: body ? { 'Content-Type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined });
    return { status: response.status, body: await response.json() };
  };
  try {
    const session = (await api('/probe-1/session', 'POST')).body;
    assert.equal((await api('/probe-1/pins', 'PUT', { sessionId: session.id, protocol: 1, hz: 1000000, pins: [2, 3] })).status, 200);
    assert.equal(clients[0].pins.readInt8(10), -1);
    const reply = await api('/probe-1/bus', 'POST', { sessionId: session.id, protocol: 2, data: 'aabb', receive: 2 });
    assert.equal(reply.body.data, '5a5a');
    assert.deepEqual([...clients[0].lastBus.subarray(0, 10)], [2, 0, 0, 0, 2, 0, 2, 0, 50, 0]);
    assert.equal(clients[0].lastBus.subarray(12).toString('hex'), 'aabb');
    const spi = await api('/probe-1/bus', 'POST', { sessionId: session.id, protocol: 3, data: '010203', receive: 3 });
    assert.equal(spi.status, 200); assert.equal(spi.body.data, '5a5a5a');
    assert.equal(clients[0].lastBus[0], 3); assert.equal(clients[0].lastBus.readUInt16LE(4), 3); assert.equal(clients[0].lastBus.readUInt16LE(6), 3);
    assert.equal((await api('/probe-1/bus', 'POST', { sessionId: session.id, protocol: 3, data: '010203', receive: 2 })).status, 400);
    assert.equal((await api('/probe-1/bus', 'POST', { sessionId: session.id, protocol: 4, address: 1, data: '01' })).status, 400);
    assert.equal((await api('/probe-1/bus', 'POST', { sessionId: session.id, protocol: 2 })).status, 400);
    assert.equal((await api('/probe-1/bus', 'POST', { sessionId: session.id, protocol: 2, data: 'abc' })).status, 400);
    for (const [path, reason] of [['/probe-2/session/old', 'missing'], ['/probe-1/session/other', 'owner_mismatch']]) {
      const result = await api(path!);
      assert.equal(result.status, 409);
      assert.equal(result.body.error.code, 'session_expired');
      assert.equal(result.body.error.sessionReason, reason);
    }
    assert.equal((await api('/probe-2/dap', 'POST', { sessionId: session.id, data: '00f0' })).status, 409);
    advance(60000);
    assert.equal((await api('/probe-1/session/' + session.id)).body.error.sessionReason, 'expired');
    const listing = (await api('')).body; assert.equal(listing.devices.length, 2);
    assert.equal('session' in listing.devices[0], false);
  } finally { server.closeAllConnections(); await new Promise<void>((resolve) => server.close(() => resolve())); }
});

test('OTA upload streams bounded blocks and resumes from the device offset', async () => {
  const { registry, clients } = fixtures();
  try {
    await registry.refresh(); const session = await registry.acquire('probe-1');
    const manifest = Buffer.alloc(176), image = Buffer.alloc(20000, 0x33);
    manifest.writeBigUInt64LE(42n); manifest.writeUInt32LE(image.length, 12); clients[0].received = 4000;
    const wire = Buffer.concat([manifest, image]);
    const chunks = []; for (let offset = 0; offset < wire.length; offset += 777) chunks.push(wire.subarray(offset, offset + 777));
    const state = await uploadC5(registry, 'probe-1', session.id, Readable.from(chunks), wire.length);
    assert.equal(state.phase, 2); assert.equal(state.received, image.length);
    await assert.rejects(uploadC5(registry, 'probe-1', 'wrong-owner', Readable.from([]), wire.length), { code: 'session_expired' });
    await assert.rejects(uploadC5(registry, 'probe-1', session.id, Readable.from([wire.subarray(0, 100)]), wire.length), { code: 'ota_truncated' });
  } finally { registry.close(); }
});

for (const afterFirstWrite of [false, true]) {
  test(`C5 OTA rejects expired ownership ${afterFirstWrite ? 'between image blocks' : 'before BEGIN'}`, async () => {
    const { registry, clients, advance } = fixtures();
    try {
      await registry.refresh();
      const session = await registry.acquire('probe-1');
      const wire = Buffer.alloc(176 + 5000);
      wire.writeBigUInt64LE(42n); wire.writeUInt32LE(5000, 12);
      const split = afterFirstWrite ? 176 + 4084 : 100;
      const input = {
        async *[Symbol.asyncIterator]() {
          yield wire.subarray(0, split);
          advance(60000);
          yield wire.subarray(split);
        },
        destroy() { assert.fail('unexpected upload timeout'); },
      };
      await assert.rejects(uploadC5(registry, 'probe-1', session.id, input, wire.length), { code: 'session_expired' });
      assert.equal(clients[0].phase, afterFirstWrite ? 1 : 0);
      assert.equal(clients[0].received, afterFirstWrite ? 4084 : 0);
      assert.equal(registry.record('probe-1').session!.deadline, session.deadline);
    } finally { registry.close(); }
  });
}

test('C5 OTA renews the device lease before dispatch after an input pause', async () => {
  const { registry, clients, advance } = fixtures();
  try {
    await registry.refresh();
    const session = await registry.acquire('probe-1');
    const manifest = Buffer.alloc(176), image = Buffer.alloc(500);
    manifest.writeBigUInt64LE(42n); manifest.writeUInt32LE(image.length, 12);
    const operations: number[] = [];
    const input = {
      async *[Symbol.asyncIterator]() { yield manifest; advance(15000); yield image; },
      destroy() { assert.fail('unexpected upload timeout'); },
    };
    const state = await uploadC5(registry, 'probe-1', session.id, input, manifest.length + image.length, async (op, payload) => {
      operations.push(op);
      return op === OP.RENEW ? Buffer.alloc(0) : clients[0].rpc(op, payload);
    });
    assert.equal(state.phase, 2);
    assert.deepEqual(operations, [OP.RENEW, OP.OTA_BEGIN, OP.RENEW, OP.OTA_WRITE, OP.OTA_FINISH, OP.OTA_STATUS]);
    assert.equal(registry.record('probe-1').session!.deadline, 76000);
  } finally { registry.close(); }
});

test('C5 lease renewal extends the Gateway session by the same interval', async () => {
  const { registry, clients, advance } = fixtures();
  try {
    await registry.refresh(); const session = await registry.acquire('probe-1');
    advance(5000);
    const renewed = await registry.renew('probe-1', session.id);
    assert.equal(clients[0].renewTtl, 60000);
    assert.equal(renewed.deadline, 66000);
  } finally { registry.close(); }
});

test('C5 acquire and maintenance use the session TTL without extending an idle session', async () => {
  const { registry, clients, advance } = fixtures();
  try {
    await registry.refresh(); const session = await registry.acquire('probe-1');
    assert.equal(clients[0].acquireTtl, 60000);
    assert.equal(session.deadline, 61000);
    advance(5000); await registry.maintain();
    assert.equal(clients[0].renewTtl, 60000);
    assert.equal(registry.session('probe-1', session.id).deadline, session.deadline);
    advance(55000); await registry.maintain();
    assert.equal(registry.record('probe-1').session, null);
    assert.equal(clients[0].lease, 0n);
  } finally { registry.close(); }
});

test('a foreground session waits for background maintenance without admitting another waiter', async () => {
  const { registry, clients } = fixtures();
  try {
    await registry.refresh();
    let finishInfo!: () => void, infoStarted!: () => void;
    const entered = new Promise<void>((resolve) => { infoStarted = resolve; });
    const pendingInfo = new Promise<void>((resolve) => { finishInfo = resolve; });
    const info = clients[0].info.bind(clients[0]);
    clients[0].info = async () => { infoStarted(); await pendingInfo; return info(); };
    const maintenance = registry.maintain();
    await entered;
    const acquisition = registry.acquire('probe-1').then((session) => ({ session, error: null }), (error: unknown) => ({ session: null, error }));
    await assert.rejects(registry.acquire('probe-1'), { code: 'device_busy' });
    assert.equal(clients[0].lease, 0n);
    finishInfo(); await maintenance;
    const result = await acquisition;
    assert.equal(result.error, null);
    assert.equal(result.session?.deviceId, 'probe-1');
    assert.equal(clients[0].lease, 42n);
  } finally { registry.close(); }
});

test('target OTA upload validates target capabilities and streams resumable UART blocks', async () => {
  const { registry, clients } = fixtures();
  try {
    await registry.refresh(); const session = await registry.acquire('probe-1');
    const manifest = Buffer.alloc(184), image = Buffer.alloc(2500, 0x5a);
    manifest.writeBigUInt64LE(77n, 0); manifest[8] = 1; manifest.writeUInt32LE(image.length, 12); Buffer.from('test-mcu').copy(manifest, 80);
    const wire = Buffer.concat([manifest, image]); const chunks = [];
    for (let offset = 0; offset < wire.length; offset += 311) chunks.push(wire.subarray(offset, offset + 311));
    const state = await uploadTarget(registry, 'probe-1', session.id, 2, Readable.from(chunks), wire.length);
    assert.equal(state.jobId, '77'); assert.equal(state.phase, 2); assert.equal(state.received, image.length);
    assert.equal(clients[0].targetProtocol, 2); assert.equal(clients[0].targetReceived, image.length);
  } finally { registry.close(); }
});

test('target OTA renews a near-expiry session and keeps the local deadline current between writes', async () => {
  const { registry, clients, advance } = fixtures();
  try {
    await registry.refresh();
    const session = await registry.acquire('probe-1');
    const client = clients[0];
    let remoteDeadline = session.deadline;
    const renew = client.renew.bind(client);
    let renewals = 0;
    client.renew = async (ttl = 30000) => {
      assert.ok(registry.now() < remoteDeadline, 'the device lease must still be live');
      await renew(ttl);
      renewals++;
      remoteDeadline = registry.now() + ttl;
    };
    const rpc = client.rpc.bind(client);
    let writes = 0, targetInfoCalls = 0;
    const targetOps = new Set<number>([OP.TARGET_INFO, OP.TARGET_OTA_BEGIN, OP.TARGET_OTA_WRITE, OP.TARGET_OTA_FINISH, OP.TARGET_OTA_STATUS]);
    client.rpc = async (op: number, data: Buffer = Buffer.alloc(0)) => {
      if (targetOps.has(op)) {
        assert.ok(registry.now() < remoteDeadline, 'target RPC must start with a live device lease');
      }
      if (op === OP.TARGET_INFO) targetInfoCalls++;
      if (op === OP.TARGET_OTA_WRITE) { writes++; advance(6000); }
      return rpc(op, data);
    };

    advance(58000);
    await registry.maintain();
    assert.equal(session.deadline, 61000, 'maintenance must not extend the local session');
    assert.equal(remoteDeadline, 119000, 'maintenance keeps the remote lease alive');

    const manifest = Buffer.alloc(184), image = Buffer.alloc(2500, 0x5a);
    manifest.writeBigUInt64LE(77n); manifest[8] = 1; manifest.writeUInt32LE(image.length, 12);
    Buffer.from('test-mcu').copy(manifest, 80);
    const wire = Buffer.concat([manifest, image]);
    const state = await uploadTarget(registry, 'probe-1', session.id, 2, Readable.from([wire]), wire.length);
    assert.equal(state.phase, 2);
    assert.equal(state.received, image.length);
    assert.equal(writes, 3);
    assert.equal(registry.session('probe-1', session.id).deadline, 137000,
      'each successful target write extends local ownership');
    assert.equal(renewals, 3, 'maintenance, upload startup and the ten-second write boundary renew the device lease');
    assert.ok(registry.now() < remoteDeadline, 'the remote lease remains live through FINISH and STATUS');

    const targetInfoCallsBeforeExpiredOwner = targetInfoCalls;
    registry.record('probe-1').session!.deadline = registry.now();
    await assert.rejects(uploadTarget(registry, 'probe-1', session.id, 2, Readable.from([wire]), wire.length), { code: 'session_expired' });
    assert.equal(targetInfoCalls, targetInfoCallsBeforeExpiredOwner, 'an expired owner must be rejected before TARGET_INFO');
  } finally { registry.close(); }
});

test('a stalled target upload cannot revive expired ownership or dispatch its next write', async () => {
  const { registry, clients, advance } = fixtures();
  try {
    await registry.refresh();
    const session = await registry.acquire('probe-1');
    const manifest = Buffer.alloc(184), image = Buffer.alloc(983, 0x5a);
    manifest.writeBigUInt64LE(77n); manifest[8] = 1; manifest.writeUInt32LE(image.length, 12);
    Buffer.from('test-mcu').copy(manifest, 80);
    const input = {
      async *[Symbol.asyncIterator]() { yield manifest; advance(60000); yield image; },
      destroy() { assert.fail('the deterministic input must not time out'); },
    };
    await assert.rejects(uploadTarget(registry, 'probe-1', session.id, 2, input, manifest.length + image.length), { code: 'session_expired' });
    assert.equal(clients[0].targetPhase, 1, 'only BEGIN may reach the target before the input stalls');
    assert.deepEqual(clients[0].targetWriteOffsets, []);
    assert.equal(registry.record('probe-1').session!.deadline, 61000, 'expired ownership must not be extended');
  } finally { registry.close(); }
});

test('target OTA rejects a manifest for a different board before BEGIN', async () => {
  const { registry } = fixtures();
  try {
    await registry.refresh(); const session = await registry.acquire('probe-1');
    const manifest = Buffer.alloc(184), image = Buffer.alloc(8);
    manifest.writeBigUInt64LE(79n, 0); manifest[8] = 1; manifest.writeUInt32LE(image.length, 12); Buffer.from('other-mcu').copy(manifest, 80);
    await assert.rejects(uploadTarget(registry, 'probe-1', session.id, 2, Readable.from([Buffer.concat([manifest, image])]), manifest.length + image.length), { code: 'target_board_mismatch' });
  } finally { registry.close(); }
});

test('target OTA replays bytes after the durable checkpoint and resumes safely', async () => {
  const { registry, clients } = fixtures();
  try {
    await registry.refresh(); const session = await registry.acquire('probe-1');
    const image = Buffer.alloc(2500, 0x5a), manifest = Buffer.alloc(184);
    manifest.writeBigUInt64LE(77n); manifest[8] = 1; manifest.writeUInt32LE(image.length, 12); Buffer.from('test-mcu').copy(manifest, 80);
    const client = clients[0]; client.targetJob = 77n; client.targetTotal = image.length; client.targetReceived = 1600; client.targetCheckpoint = 1000;
    client.targetPhase = 1; client.targetImage = Buffer.from(image);
    const wire = Buffer.concat([manifest, image]), chunks = [];
    for (let offset = 0; offset < wire.length; offset += 311) chunks.push(wire.subarray(offset, offset + 311));
    const state = await uploadTarget(registry, 'probe-1', session.id, 2, Readable.from(chunks), wire.length);
    assert.equal(state.received, image.length);
    assert.equal(client.targetImage.equals(image), true);
    assert.equal(client.targetWriteOffsets[0], 1000);
  } finally { registry.close(); }
});

test('target OTA accepts an already verified job without rewriting its image', async () => {
  const { registry, clients } = fixtures();
  try {
    await registry.refresh(); const session = await registry.acquire('probe-1');
    const image = Buffer.alloc(64, 0x2a), manifest = Buffer.alloc(184);
    manifest.writeBigUInt64LE(81n); manifest[8] = 1; manifest.writeUInt32LE(image.length, 12); Buffer.from('test-mcu').copy(manifest, 80);
    const client = clients[0]; client.targetJob = 81n; client.targetTotal = image.length; client.targetReceived = image.length;
    client.targetCheckpoint = image.length; client.targetPhase = 2; client.targetImage = Buffer.from(image);
    const state = await uploadTarget(registry, 'probe-1', session.id, 2, Readable.from([Buffer.concat([manifest, image])]), manifest.length + image.length);
    assert.equal(state.phase, 2); assert.deepEqual(client.targetWriteOffsets, []);
  } finally { registry.close(); }
});

test('target OTA rejects a write acknowledgment beyond the requested range', async () => {
  const { registry, clients } = fixtures();
  try {
    await registry.refresh(); const session = await registry.acquire('probe-1');
    const manifest = Buffer.alloc(184), image = Buffer.alloc(2500, 0x5a);
    manifest.writeBigUInt64LE(82n); manifest[8] = 1; manifest.writeUInt32LE(image.length, 12); Buffer.from('test-mcu').copy(manifest, 80);
    clients[0].targetOverreport = true;
    await assert.rejects(uploadTarget(registry, 'probe-1', session.id, 2, Readable.from([Buffer.concat([manifest, image])]), manifest.length + image.length), { code: 'target_ota_state' });
  } finally { registry.close(); }
});

test('Gateway exposes target OTA upload and status routes with protocol selection', async () => {
  const { registry, clients } = fixtures(); const server = createGatewayServer({ c5Registry: registry });
  server.listen(0, '127.0.0.1'); await once(server, 'listening'); const base = loopbackUrl(server);
  try {
    await registry.refresh(); const session = await registry.acquire('probe-1');
    const manifest = Buffer.alloc(184), image = Buffer.alloc(64, 0x2a);
    manifest.writeBigUInt64LE(78n, 0); manifest[8] = 1; manifest.writeUInt32LE(image.length, 12); Buffer.from('test-mcu').copy(manifest, 80);
    const response = await fetch(base + '/api/v1/c5/probe-1/target-ota', { method: 'POST', headers: {
      'content-type': 'application/octet-stream', 'content-length': String(manifest.length + image.length),
      'x-tetherbench-session': session.id, 'x-tetherbench-protocol': 'uart',
    }, body: Buffer.concat([manifest, image]) });
    assert.equal(response.status, 200); assert.equal((await response.json() as { phase: number }).phase, 2);
    const legacyStatus = await fetch(base + '/api/v1/c5/probe-1/target-ota/status', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ sessionId: session.id }) });
    assert.equal(legacyStatus.status, 200); assert.equal((await legacyStatus.json() as { total: number }).total, image.length);
    assert.equal(clients[0].targetStatusProtocol, 0);
    const status = await fetch(base + '/api/v1/c5/probe-1/target-ota/status', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ sessionId: session.id, protocol: 'uart' }) });
    assert.equal(status.status, 200); assert.equal((await status.json() as { total: number }).total, image.length);
    assert.equal(clients[0].targetStatusProtocol, 2);
  } finally { server.closeAllConnections(); await new Promise<void>((resolve) => server.close(() => resolve())); registry.close(); }
});

test('OTA action routes reject invalid job IDs before sending a C5 command', async () => {
  const { registry, clients } = fixtures(); const server = createGatewayServer({ c5Registry: registry });
  server.listen(0, '127.0.0.1'); await once(server, 'listening'); const base = loopbackUrl(server);
  try {
    await registry.refresh(); const session = await registry.acquire('probe-1');
    let commands = 0; const rpc = clients[0].rpc.bind(clients[0]);
    clients[0].rpc = (...args: unknown[]) => { commands++; return rpc(...args); };
    for (const action of ['ota/activate', 'ota/abort', 'target-ota/activate', 'target-ota/abort']) {
      for (const jobId of ['0', 'not-decimal', '18446744073709551616']) {
        const response = await fetch(`${base}/api/v1/c5/probe-1/${action}`, {
          method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ sessionId: session.id, jobId }),
        });
        assert.equal(response.status, 400, `${action} with ${jobId}`);
        assert.equal((await response.json() as { error: { code: string } }).error.code, 'invalid_job');
        assert.equal(commands, 0, `${action} with ${jobId} sent a C5 command`);
      }
    }
  } finally { server.closeAllConnections(); await new Promise<void>((resolve) => server.close(() => resolve())); registry.close(); }
});

test('OTA upload rejects an inconsistent checkpoint from the C5', async () => {
  const { registry, clients } = fixtures();
  try {
    await registry.refresh(); const session = await registry.acquire('probe-1');
    const manifest = Buffer.alloc(176), image = Buffer.alloc(288);
    manifest.writeBigUInt64LE(43n); manifest.writeUInt32LE(image.length, 12); clients[0].malformedOta = true;
    await assert.rejects(uploadC5(registry, 'probe-1', session.id, Readable.from([Buffer.concat([manifest, image])]), manifest.length + image.length), { code: 'probe_transport' });
    assert.equal(registry.record('probe-1').connected, false);
  } finally { registry.close(); }
});

test('an interrupted OTA request preserves the healthy C5 connection and session', async () => {
  const { registry, clients } = fixtures();
  try {
    await registry.refresh(); const session = await registry.acquire('probe-1');
    const input = Readable.from((async function* () { yield Buffer.from([0]); throw new Error('request disconnected'); })());
    await assert.rejects(uploadC5(registry, 'probe-1', session.id, input, 464), { code: 'ota_input_interrupted' });
    assert.equal(registry.record('probe-1').connected, true);
    assert.equal(registry.record('probe-1').session?.id, session.id);
    assert.equal(clients[0].closed, false);
  } finally { registry.close(); }
});

test('OTA commands refresh cached state and maintenance reconciles a pending boot or rollback', async () => {
  const { registry, clients } = fixtures();
  try {
    await registry.refresh(); const session = await registry.acquire('probe-1');
    const record = registry.record('probe-1');
    clients[0].job = 41n; clients[0].phase = 1; clients[0].received = 4096; clients[0].total = 8192;
    await registry.maintain();
    assert.deepEqual(record.ota, { jobId: '41', phase: 1, received: 4096, checkpoint: 0, total: 8192, pendingBoot: false });

    record.ota = { jobId: '42', phase: 1, received: 4096, checkpoint: 4096, total: 8192, pendingBoot: false };
    const job = Buffer.alloc(8); job.writeBigUInt64LE(42n);
    await registry.command('probe-1', session.id, OP.OTA_ABORT, job);
    assert.deepEqual(record.ota, { jobId: '0', phase: 0, received: 0, checkpoint: 0, total: 0, pendingBoot: false });

    record.ota = { jobId: '42', phase: 2, received: 8192, checkpoint: 8192, total: 8192, pendingBoot: false };
    clients[0].received = 8192; clients[0].total = 8192;
    await registry.command('probe-1', session.id, OP.OTA_ACTIVATE, job);
    assert.equal(record.ota.phase, 3);
    clients[0].pendingBoot = true;
    await registry.maintain();
    assert.equal(record.ota?.phase, 3); assert.equal(record.ota?.pendingBoot, true);

    clients[0].pendingBoot = false; clients[0].phase = 5;
    await registry.maintain();
    assert.equal(record.ota?.phase, 5); assert.equal(record.ota?.pendingBoot, false);
  } finally { registry.close(); }
});
