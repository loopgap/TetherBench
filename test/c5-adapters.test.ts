import assert from 'node:assert/strict';
import { once } from 'node:events';
import { connect } from 'node:net';
import { Duplex } from 'node:stream';
import type { Socket } from 'node:net';
import type { TLSSocket } from 'node:tls';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { test } from 'node:test';
import { C5Registry } from '../apps/gateway/c5.ts';
import type { C5ClientOptions, C5Profile } from '../apps/gateway/c5.ts';
import { C5Client, encodeFrame, ProbeError } from '../apps/gateway/c5-client.ts';
import { C5Adapters, startDapTcp } from '../apps/gateway/c5-adapters.ts';
import { handleC5 } from '../apps/gateway/c5-routes.ts';
import { P4Bridge } from '../apps/gateway/p4-bridge.ts';
import { decodeTblkFrame, encodeTblkFrame } from '../apps/gateway/p4-tblk.ts';
import { OP } from '../apps/gateway/c5-client.ts';

const frame = (payload: Buffer): Buffer => { const header = Buffer.alloc(8); header.writeUInt32LE(0x00504144); header.writeUInt16LE(payload.length, 4); header[6] = 1; return Buffer.concat([header, payload]); };
function deviceInfo() {
  return { id: 'c5-001122334455', board: 'esp32c5-n4', version: 'test', idf: '6.1.1', protocol: 1, maxPayload: 4096,
    dapPacket: 1024, leaseActive: false, allowedPins: 0, freeHeap: 1000, minHeap: 900, otaAvailable: true,
    pendingBoot: false, bandStage: 0, capabilities: [],
    wifi: { ip: '192.168.4.2', ap: false, channel: 36, rssi: -40, phy: 6, he20: true } };
}
async function receive(socket: Socket, count: number): Promise<Buffer> {
  const parts = []; let size = 0;
  while (size < count) { const part = socket.read(count - size); if (part) { parts.push(part); size += part.length; } else { if (socket.readableEnded) throw new Error('Disconnected'); await once(socket, 'readable'); } }
  return Buffer.concat(parts);
}
function usbSubmit(sequence: number, direction: number, endpoint: number, length: number, setup: Buffer = Buffer.alloc(8), data: Buffer = Buffer.alloc(0)): Buffer {
  const header = Buffer.alloc(48); header.writeUInt32BE(1); header.writeUInt32BE(sequence, 4); header.writeUInt32BE(0x10001, 8);
  header.writeUInt32BE(direction, 12); header.writeUInt32BE(endpoint, 16); header.writeUInt32BE(length, 24); header.writeInt32BE(-1, 32); setup.copy(header, 40);
  return Buffer.concat([header, data]);
}
async function usbReply(socket: Socket, sequence: number): Promise<Buffer> {
  const header = await receive(socket, 48); assert.equal(header.readUInt32BE(), 3); assert.equal(header.readUInt32BE(4), sequence); assert.equal(header.readInt32BE(20), 0);
  return header.readUInt32BE(12) ? receive(socket, header.readUInt32BE(24)) : Buffer.alloc(0);
}
function usbAdapterFixture(uartConfigured = true) {
  let now = 1000, lease = 0n;
  const calls: Array<{ op: number; data: Buffer }> = [];
  const config = Buffer.alloc(48); for (let index = 0; index < 4; index++) { config[index * 12] = index + 1; config.fill(0xff, index * 12 + 8, index * 12 + 12); }
  if (uartConfigured) { config[13] = 2; config.writeUInt32LE(230400, 16); config[20] = 8; config[21] = 9; }
  const profile: C5Profile = { id: 'test', name: 'C5', host: '127.0.0.1', fingerprint: 'a'.repeat(64), token: 'b'.repeat(64), certificate: Buffer.from('certificate') };
  const registry = new C5Registry([profile], { now: () => now, discovery: async () => [], clientFactory: () => ({
    host: '127.0.0.1', get lease() { return lease; }, set lease(value) { lease = value; }, close() {}, async info() { return deviceInfo(); }, async acquire() { lease = 42n; }, async renew() {},
    async rpc(op: number, data = Buffer.alloc(0), lease?: bigint) {
      calls.push({ op, data: Buffer.from(data) });
      if (op === OP.CONFIG) { assert.equal(lease, 0n); return Buffer.from(config); }
      if (op === OP.DAP) return Buffer.from([0, 1, 1]);
      if (op === OP.PINS) return Buffer.alloc(0);
      assert.equal(op, OP.BUS); return Buffer.alloc(data.readUInt16LE(6), 0x5a);
    },
  } as unknown as InstanceType<typeof C5Client>) });
  const adapters = new C5Adapters(registry);
  return { registry, adapters, calls, advance(ms: number) { now += ms; }, expire() { now += 61000; adapters.sweep(); } };
}

class HangingTlsSocket extends Duplex {
  private readonly onRequest: () => void;
  constructor(onRequest: () => void) { super(); this.onRequest = onRequest; }
  getPeerCertificate() { return { raw: Buffer.from('certificate') }; }
  setTimeout(_timeout: number) { return this; }
  setNoDelay() { return this; }
  setKeepAlive() { return this; }
  _read(): void {}
  _write(_chunk: Buffer, _encoding: BufferEncoding, callback: (error?: Error | null) => void): void {
    this.onRequest(); callback();
  }
}

function directHttpsFixture(profile: C5Profile) {
  let requestStarted!: () => void;
  const request = new Promise<void>((resolve) => { requestStarted = resolve; });
  const socket = new HangingTlsSocket(requestStarted);
  const client = new C5Client({ host: profile.host ?? '127.0.0.1', token: profile.token, certificate: profile.certificate, timeout: 3000, tlsConnect: () => {
    setImmediate(() => socket.emit('secureConnect'));
    return socket as unknown as TLSSocket;
  } });
  client.info = async () => deviceInfo();
  client.acquire = async () => { client.lease = 42n; };
  return { client, socket, request };
}

test('OpenOCD TCP handles segmentation, rejects a second client and closes malformed requests', async () => {
  let calls = 0;
  const adapter = await startDapTcp(async (data) => { calls++; return Buffer.concat([data, Buffer.from([1])]); });
  const socket = connect(adapter.port, '127.0.0.1'); await once(socket, 'connect');
  try {
    const request = frame(Buffer.from([0, 0xf0])); socket.write(request.subarray(0, 3)); socket.write(request.subarray(3));
    const response = await receive(socket, 11); assert.equal(response[6], 2); assert.equal(response.readUInt16LE(4), 3); assert.equal(calls, 1);
    const extra = connect(adapter.port, '127.0.0.1'); await once(extra, 'close');
    socket.write(Buffer.alloc(8)); await once(socket, 'close'); assert.equal(calls, 1);
  } finally { socket.destroy(); adapter.close(); }
});

test('a busy STA scan defers adapter startup until a result or the bounded wait expires', async () => {
  const { registry, adapters, advance } = usbAdapterFixture();
  try {
    await registry.refresh();
    const session = await registry.acquire('test');
    const scan = (busy: boolean) => registry.command('test', session.id, OP.WIFI_SCAN, Buffer.alloc(0), {
      transport: async (op) => {
        assert.equal(op, OP.WIFI_SCAN);
        if (busy) throw new ProbeError(3);
        return Buffer.alloc(4);
      },
    });
    const start = () => adapters.start('test', session.id, 'openocd');
    await assert.rejects(scan(true), { code: 'probe_3' });
    await assert.rejects(start(), { code: 'wifi_scan_busy' });
    await scan(false);
    await start();
    await assert.rejects(scan(true), { code: 'adapter_active' });
    adapters.stop('test');
    await assert.rejects(scan(true), { code: 'probe_3' });
    advance(29999);
    await assert.rejects(start(), { code: 'wifi_scan_busy' });
    advance(1);
    await start();
  } finally { adapters.close(); registry.close(); }
});

test('Adapter owns its C5 resources, waits for maintenance and closes when its session expires', async () => {
  let now = 1000, lease = 0n, calls = 0;
  const profile: C5Profile = { id: 'test', name: 'C5', host: '127.0.0.1', fingerprint: 'a'.repeat(64), token: 'b'.repeat(64), certificate: Buffer.from('certificate') };
  const registry = new C5Registry([profile], { now: () => now, discovery: async () => [], clientFactory: (_options: C5ClientOptions) => ({
    host: '127.0.0.1', get lease() { return lease; }, set lease(value) { lease = value; }, close() {},
    async info() { return deviceInfo(); }, async acquire() { lease = 42n; }, async renew() {}, async release() { lease = 0n; },
    async rpc(op: number, data: Buffer = Buffer.alloc(0)) { assert.equal(op, OP.DAP); calls++; return Buffer.from([data[0] ?? 0, 1, 1]); },
  } as unknown as InstanceType<typeof C5Client>) });
  const adapters = new C5Adapters(registry); let socket: Socket | undefined;
  try {
    await registry.refresh(); const session = await registry.acquire('test');
    const info = await adapters.start('test', session.id, 'openocd'); assert.match(info.configuration, /cmsis-dap tcp host 127/);
    assert.match(info.configuration, /^cmsis-dap tcp min_timeout 150$/m);
    assert.doesNotMatch(info.configuration, /cmsis-dap tcp min_timeout 5500/);
    await assert.rejects(registry.command('test', session.id, OP.DAP, Buffer.from([0, 0xf0])), { code: 'adapter_active' });
    await assert.rejects(adapters.start('test', session.id, 'openocd'), { code: 'adapter_active' });
    let unlock!: () => void; const held = registry.run('test', () => new Promise<void>((resolve) => { unlock = resolve; }));
    socket = connect(info.port, '127.0.0.1'); await once(socket, 'connect'); socket.write(frame(Buffer.from([0, 0xf0])));
    unlock(); await held; assert.equal((await receive(socket, 11))[8], 0); assert.equal(calls, 1);
    now += 61000; const closed = once(socket, 'close'); adapters.sweep(); await closed; assert.equal(adapters.list('test').length, 0);
  } finally { socket?.destroy(); adapters.close(); registry.close(); }
});

for (const type of ['usb-dap', 'usb-uart', 'usb-spi', 'usb-i2c'] as const) for (const finish of ['stop', 'expire'] as const) {
  test(type + ' starts its USB/IP model, forwards bytes and closes on ' + finish, { timeout: 5000 }, async () => {
    const { registry, adapters, calls, expire } = usbAdapterFixture(); let socket: Socket | undefined;
    try {
      await registry.refresh(); const session = await registry.acquire('test');
      const info = await adapters.start('test', session.id, type);
      assert.equal(info.type, type); assert.equal(info.host, '127.0.0.1'); assert.equal(info.connected, false);
      assert.ok(info.configuration.includes('USB/IP 127.0.0.1:' + info.port + ', busid 1-1'));
      assert.deepEqual(calls.map((call) => call.op), type === 'usb-uart' ? [OP.CONFIG] : []);
      socket = connect(info.port, info.host); socket.on('error', () => {}); socket.setTimeout(2000, () => socket?.destroy(new Error('USB/IP test timed out.'))); await once(socket, 'connect');
      const imported = Buffer.alloc(40); imported.writeUInt16BE(0x0111); imported.writeUInt16BE(0x8003, 2); imported.write('1-1', 8); socket.write(imported);
      const attached = await receive(socket, 320); assert.equal(attached.readUInt16BE(2), 3); assert.equal(attached.readUInt32BE(4), 0);
      assert.equal(attached[314], type === 'usb-uart' ? 0xef : 0); assert.equal(adapters.list('test')[0].connected, true);
      socket.write(usbSubmit(1, 0, 0, 0, Buffer.from([0, 9, 1, 0, 0, 0, 0, 0]))); await usbReply(socket, 1);
      if (type === 'usb-uart') {
        socket.write(usbSubmit(2, 1, 0, 7, Buffer.from([0xa1, 0x21, 0, 0, 0, 0, 7, 0])));
        const coding = await usbReply(socket, 2); assert.equal(coding.readUInt32LE(), 230400); assert.deepEqual([...coding.subarray(4)], [0, 0, 8]);
        coding.writeUInt32LE(115200); socket.write(usbSubmit(3, 0, 0, 7, Buffer.from([0x21, 0x20, 0, 0, 0, 0, 7, 0]), coding)); await usbReply(socket, 3);
      }
      const data = Buffer.from([0x12, 0x34, 0x56]);
      let request: Buffer;
      if (type === 'usb-dap') request = Buffer.from([0, 0xf0]);
      else if (type === 'usb-uart') request = data;
      else {
        request = Buffer.alloc(12 + data.length); request[0] = type === 'usb-spi' ? 3 : 4; request.writeUInt16LE(type === 'usb-i2c' ? 0x52 : 0, 2);
        request.writeUInt16LE(data.length, 4); request.writeUInt16LE(data.length, 6); request.writeUInt16LE(50, 8); data.copy(request, 12);
      }
      socket.write(usbSubmit(4, 0, 1, request.length, Buffer.alloc(8), request)); await usbReply(socket, 4);
      socket.write(usbSubmit(5, 1, 1, 3)); assert.deepEqual(await usbReply(socket, 5), type === 'usb-dap' ? Buffer.from([0, 1, 1]) : Buffer.alloc(3, 0x5a));
      const forwarded = calls.filter((call) => call.op !== OP.CONFIG);
      if (type === 'usb-uart') {
        assert.deepEqual(forwarded.map((call) => call.op), [OP.PINS, OP.BUS, OP.BUS]); assert.deepEqual(forwarded[0].data, Buffer.from([2, 2, 0, 0, 0, 0xc2, 1, 0, 8, 9, 0xff, 0xff]));
        assert.equal(forwarded[1].data[0], 2); assert.equal(forwarded[1].data.readUInt16LE(4), 3); assert.equal(forwarded[1].data.readUInt16LE(6), 0); assert.deepEqual(forwarded[1].data.subarray(12), data);
        assert.equal(forwarded[2].data[0], 2); assert.equal(forwarded[2].data.readUInt16LE(4), 0); assert.equal(forwarded[2].data.readUInt16LE(6), 3);
      } else assert.deepEqual(forwarded, [{ op: type === 'usb-dap' ? OP.DAP : OP.BUS, data: request }]);
      const closed = once(socket, 'close'); if (finish === 'stop') adapters.stop('test', session.id); else expire(); await closed;
      assert.deepEqual(adapters.list('test'), []); assert.equal(registry.record('test').adapter, null);
      await assert.rejects(async () => { const attempt = connect(info.port, info.host); try { await once(attempt, 'connect'); } finally { attempt.destroy(); } }, { code: 'ECONNREFUSED' });
    } finally { socket?.destroy(); adapters.close(); registry.close(); }
  });
}

test('usb-uart rejects an unconfigured UART before publishing a listener or retaining ownership', async () => {
  const { registry, adapters, calls } = usbAdapterFixture(false);
  try {
    await registry.refresh(); const session = await registry.acquire('test');
    await assert.rejects(adapters.start('test', session.id, 'usb-uart'), { code: 'uart_unconfigured', status: 409 });
    assert.deepEqual(calls, [{ op: OP.CONFIG, data: Buffer.alloc(0) }]); assert.deepEqual(adapters.list('test'), []);
    assert.equal(adapters.entries.size, 0); assert.equal(registry.record('test').adapter, null);
  } finally { adapters.close(); registry.close(); }
});

test('stopping or closing usb-uart aborts a direct HTTPS CONFIG request and releases the client', { timeout: 5000 }, async () => {
  for (const action of ['stop', 'close'] as const) {
    const profile: C5Profile = { id: 'test', name: 'C5', host: '127.0.0.1', fingerprint: 'a'.repeat(64), token: 'b'.repeat(64), certificate: Buffer.from('certificate') };
    const { client, socket, request } = directHttpsFixture(profile);
    const registry = new C5Registry([profile], { discovery: async () => [], clientFactory: () => client });
    const record = registry.record('test'); record.client = client; record.connected = true; record.info = deviceInfo();
    const adapters = new C5Adapters(registry);
    try {
      const session = await registry.acquire('test');
      const started = adapters.start('test', session.id, 'usb-uart');
      await request;
      if (action === 'close') adapters.close(); else adapters.stop('test', session.id);
      await assert.rejects(started, { code: 'adapter_stopped' });
      assert.equal(client.busy, false); assert.equal(socket.destroyed, true);
      assert.deepEqual(adapters.list('test'), []); assert.equal(record.adapter, null);
    } finally { adapters.close(); registry.close(); }
  }
});

test('stopping or closing a direct adapter cancels its in-flight HTTPS RPC', { timeout: 5000 }, async () => {
  for (const action of ['stop', 'close'] as const) {
    const profile: C5Profile = { id: 'test', name: 'C5', host: '127.0.0.1', fingerprint: 'a'.repeat(64), token: 'b'.repeat(64), certificate: Buffer.from('certificate') };
    const { client, socket, request } = directHttpsFixture(profile);
    const registry = new C5Registry([profile], { discovery: async () => [], clientFactory: () => client });
    const record = registry.record('test'); record.client = client; record.connected = true; record.info = deviceInfo();
    const adapters = new C5Adapters(registry);
    try {
      const session = await registry.acquire('test');
      await adapters.start('test', session.id, 'openocd');
      const entry = record.adapter; assert.ok(entry);
      const command = registry.command('test', session.id, OP.DAP, Buffer.from([0, 0xf0]), { adapter: entry, wait: true });
      await request;
      if (action === 'close') adapters.close(); else adapters.stop('test', session.id);
      await assert.rejects(command, { code: 'adapter_stopped' });
      assert.equal(client.busy, false); assert.equal(socket.destroyed, true);
      assert.deepEqual(adapters.list('test'), []); assert.equal(record.adapter, null);
    } finally { adapters.close(); registry.close(); }
  }
});

test('stopping or closing an adapter during startup cannot publish a late listener', async () => {
  for (const waitingForMaintenance of [false, true]) for (const action of ['stop', 'close'] as const) {
    let delayInfo = false, finishInfo!: () => void, infoStarted!: () => void;
    const entered = new Promise<void>((resolve) => { infoStarted = resolve; });
    const pendingInfo = new Promise<void>((resolve) => { finishInfo = resolve; });
    const profile: C5Profile = { id: 'test', name: 'C5', host: '127.0.0.1', fingerprint: 'a'.repeat(64), token: 'b'.repeat(64), certificate: Buffer.from('certificate') };
    const registry = new C5Registry([profile], { discovery: async () => [], clientFactory: () => ({
      host: '127.0.0.1', lease: 0n, close() {}, async info() { if (delayInfo) { infoStarted(); await pendingInfo; } return deviceInfo(); },
      async acquire() {}, async renew() {}, async rpc() { return Buffer.alloc(28); },
    } as unknown as InstanceType<typeof C5Client>) });
    const adapters = new C5Adapters(registry);
    let maintenance: Promise<void> | undefined;
    let result: Awaited<ReturnType<C5Adapters['start']>> | undefined;
    try {
      await registry.refresh(); const session = await registry.acquire('test');
      if (waitingForMaintenance) { delayInfo = true; maintenance = registry.maintain(); await entered; }
      const started = adapters.start('test', session.id, 'openocd').then((value) => { result = value; return value; });
      if (action === 'close') adapters.close(); else adapters.stop('test', session.id);
      if (waitingForMaintenance) {
        await assert.rejects(started, { code: 'adapter_stopped' });
        assert.equal(registry.record('test').busy, true);
        assert.equal(registry.record('test').waiter, false);
        assert.deepEqual(adapters.list('test'), []);
      }
      finishInfo(); await maintenance;
      if (!waitingForMaintenance) await assert.rejects(started, { code: 'adapter_stopped' });
      assert.deepEqual(adapters.list('test'), []);
      assert.equal(registry.record('test').adapter, null);
      if (action === 'close') await assert.rejects(adapters.start('test', session.id, 'openocd'), { code: 'gateway_stopping' });
    } finally {
      finishInfo(); await maintenance;
      if (result) adapters.stop('test');
      adapters.close(); registry.close();
    }
  }
});

test('stopping an adapter cancels its command waiting for maintenance before hardware RPC', async () => {
  let calls = 0, delayInfo = false, finishInfo!: () => void, infoStarted!: () => void;
  const entered = new Promise<void>((resolve) => { infoStarted = resolve; });
  const pendingInfo = new Promise<void>((resolve) => { finishInfo = resolve; });
  const profile: C5Profile = { id: 'test', name: 'C5', host: '127.0.0.1', fingerprint: 'a'.repeat(64), token: 'b'.repeat(64), certificate: Buffer.from('certificate') };
  const registry = new C5Registry([profile], { discovery: async () => [], clientFactory: () => ({
    host: '127.0.0.1', lease: 0n, close() {}, async info() { if (delayInfo) { infoStarted(); await pendingInfo; } return deviceInfo(); },
    async acquire() {}, async renew() {}, async rpc(op: number) { if (op === OP.DAP) calls++; return Buffer.alloc(28); },
  } as unknown as InstanceType<typeof C5Client>) });
  const adapters = new C5Adapters(registry);
  let maintenance: Promise<void> | undefined;
  try {
    await registry.refresh(); const session = await registry.acquire('test');
    await adapters.start('test', session.id, 'openocd');
    const entry = registry.record('test').adapter; assert.ok(entry);
    delayInfo = true; maintenance = registry.maintain(); await entered;
    const command = registry.command('test', session.id, OP.DAP, Buffer.from([0, 0xf0]), { adapter: entry, wait: true });
    const rejected = assert.rejects(command, { code: 'adapter_stopped' });
    assert.equal(registry.record('test').waiter, true);
    adapters.stop('test', session.id);
    finishInfo(); await maintenance; await rejected;
    assert.equal(calls, 0);
    assert.deepEqual(adapters.list('test'), []);
  } finally { finishInfo(); await maintenance; adapters.close(); registry.close(); }
});

class MemoryP4 extends Duplex {
  isOpen = true;
  holdNextPing = false;
  pendingPing: Buffer | null = null;
  dapCalls = 0;
  private readonly fragments = new Map<number, Buffer>();
  private readonly responses = new Map<number, Buffer>();

  _read(): void {}
  set(_options: { dtr: boolean; rts: boolean }, done: (error: Error | null) => void): void { done(null); }
  close(done?: (error: Error | null) => void): void { this.isOpen = false; this.destroy(); done?.(null); }
  releasePing(): void { const response = this.pendingPing; this.pendingPing = null; assert.ok(response); this.push(response); }

  _write(wire: Buffer, _encoding: BufferEncoding, done: (error?: Error | null) => void): void {
    try {
      const request = decodeTblkFrame(wire);
      let total = request.total, offset = request.offset;
      let data: Buffer = Buffer.alloc(0);
      if (request.op === 1) { total = 8; data = Buffer.from([1, 1, 1, 36, 216, 0, 0, 0]); }
      else if (request.op === 2 || request.op === 3) {
        const rpc = this.fragments.get(request.sequence) ?? Buffer.alloc(total);
        request.data.copy(rpc, offset); this.fragments.set(request.sequence, rpc); offset += request.data.length;
        if (offset === total) {
          const op = rpc[5], payload = rpc.subarray(24); let result = Buffer.alloc(0);
          if (op === OP.INFO) result = Buffer.from(JSON.stringify({ id: 'c5-001122334455', board: 'esp32c5-n4', version: 'test', idf: '6.1.1', protocol: 1,
            maxPayload: 4096, dapPacket: 1024, leaseActive: false, allowedPins: 0, freeHeap: 1000, minHeap: 900,
            wifi: { ip: '192.168.4.2', ap: false, channel: 36, rssi: -40, phy: 6, he20: true }, otaAvailable: true, pendingBoot: false, bandStage: 0, capabilities: [] }));
          else if (op === OP.ACQUIRE) { result = Buffer.alloc(12); result.writeBigUInt64LE(42n); result.writeUInt32LE(payload.readUInt32LE(), 8); }
          else if (op === OP.DAP) { this.dapCalls++; result = Buffer.from([0, 0xf0]); }
          this.responses.set(request.sequence, encodeFrame(op, rpc.readUInt32LE(8), rpc.readBigUInt64LE(16), result, 0x8000));
        }
      } else if (request.op === 4) {
        const result = this.responses.get(request.sequence); assert.ok(result);
        total = result.length; data = result.subarray(offset, offset + 1000);
      } else if (request.op === 5) { this.fragments.delete(request.sequence); this.responses.delete(request.sequence); total = 0; offset = 0; }
      const response = encodeTblkFrame({ op: request.op, flags: 0x8000, sequence: request.sequence, total, offset, data });
      done();
      if (request.op === 1 && this.holdNextPing) { this.holdNextPing = false; this.pendingPing = response; this.emit('heldPing'); }
      else queueMicrotask(() => { if (!this.destroyed) this.push(response); });
    } catch (error) { done(error instanceof Error ? error : new Error(String(error))); }
  }
}

test('adapter stop or close cancels an RPC queued behind P4 PING without disconnecting the link', async () => {
  for (const explicitTransport of [false, true]) for (const action of ['stop', 'close'] as const) {
    const stream = new MemoryP4();
    const bridge = new P4Bridge({ ports: { async list() { return [{ path: 'memory-p4' }]; }, async open() { return stream; } } });
    const profile: C5Profile = { id: 'test', name: 'C5', identity: 'c5-001122334455', fingerprint: 'a'.repeat(64), token: 'b'.repeat(64), certificate: Buffer.from('certificate') };
    const registry = new C5Registry([profile], { discovery: async () => [], clientFactory() { throw new Error('Direct C5 transport is forbidden.'); } });
    const adapters = new C5Adapters(registry);
    let ping: ReturnType<P4Bridge['ping']> | undefined;
    try {
      await bridge.connect('memory-p4'); await bridge.ping();
      let sessionId = '';
      await handleC5({ request: { method: 'POST', headers: { 'x-tetherbench-transport': 'p4-peer' } } as unknown as IncomingMessage,
        response: {} as ServerResponse, pathname: '/api/v1/c5/test/session', registry, adapters, p4Bridge: bridge,
        readJson: async () => ({}), json: (_response, status, value) => { assert.equal(status, 201); sessionId = (value as { id: string }).id; } });
      const transport = explicitTransport ? registry.record('test').routed!.rpc : undefined;
      await adapters.start('test', sessionId, 'openocd', transport);
      const entry = registry.record('test').adapter; assert.ok(entry);
      stream.holdNextPing = true; const entered = once(stream, 'heldPing'); ping = bridge.ping(); await entered;
      const command = registry.command('test', sessionId, OP.DAP, Buffer.from([0, 0xf0]), { adapter: entry, wait: true, transport });
      const rejected = assert.rejects(command, { code: 'adapter_stopped', status: 409 });
      assert.equal(registry.record('test').busy, true); assert.equal(stream.dapCalls, 0);
      if (action === 'close') adapters.close(); else adapters.stop('test', sessionId);
      stream.releasePing(); await ping; await rejected;
      assert.equal(stream.dapCalls, 0); assert.equal(stream.destroyed, false);
      assert.equal(bridge.status().linkState, 'ready'); assert.equal(registry.record('test').connected, true);
      assert.deepEqual(await registry.command('test', sessionId, OP.DAP, Buffer.from([0, 0xf0])), Buffer.from([0, 0xf0]));
      assert.equal(stream.dapCalls, 1);
    } finally {
      if (stream.pendingPing) stream.releasePing(); await ping;
      adapters.close(); registry.close(); await bridge.disconnect();
    }
  }
});
