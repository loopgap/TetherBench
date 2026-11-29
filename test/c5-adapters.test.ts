import assert from 'node:assert/strict';
import { once } from 'node:events';
import { connect } from 'node:net';
import type { Socket } from 'node:net';
import { Duplex } from 'node:stream';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { test } from 'node:test';
import { C5Registry } from '../apps/gateway/c5.ts';
import type { C5ClientOptions, C5Profile } from '../apps/gateway/c5.ts';
import { C5Client, encodeFrame } from '../firmware/probe-c5/tools/client.ts';
import { C5Adapters, startDapTcp } from '../apps/gateway/c5-adapters.ts';
import { handleC5 } from '../apps/gateway/c5-routes.ts';
import { P4Bridge } from '../apps/gateway/p4-bridge.ts';
import { decodeTblkFrame, encodeTblkFrame } from '../apps/gateway/p4-tblk.ts';
import { OP } from '../firmware/probe-c5/tools/client.ts';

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
    await assert.rejects(registry.command('test', session.id, OP.DAP, Buffer.from([0, 0xf0])), { code: 'adapter_active' });
    await assert.rejects(adapters.start('test', session.id, 'openocd'), { code: 'adapter_active' });
    let unlock!: () => void; const held = registry.run('test', () => new Promise<void>((resolve) => { unlock = resolve; }));
    socket = connect(info.port, '127.0.0.1'); await once(socket, 'connect'); socket.write(frame(Buffer.from([0, 0xf0])));
    unlock(); await held; assert.equal((await receive(socket, 11))[8], 0); assert.equal(calls, 1);
    now += 61000; const closed = once(socket, 'close'); adapters.sweep(); await closed; assert.equal(adapters.list('test').length, 0);
  } finally { socket?.destroy(); adapters.close(); registry.close(); }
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
      finishInfo(); await maintenance;
      await assert.rejects(started, { code: 'adapter_stopped' });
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
