import assert from 'node:assert/strict';
import { Duplex } from 'node:stream';
import { test } from 'node:test';
import { C5Client, OP, encodeFrame } from '../firmware/probe-c5/tools/client.ts';
import { C5Registry, ControlError } from '../apps/gateway/c5.ts';
import type { C5AdapterEntry, C5ClientOptions, C5DeviceInfo, C5Profile, C5RpcTransport } from '../apps/gateway/c5.ts';
import { C5Adapters } from '../apps/gateway/c5-adapters.ts';
import { P4TblkClient, decodeTblkFrame, encodeTblkFrame } from '../apps/gateway/p4-tblk.ts';

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

async function fixture(failInfo = new Set<string>()) {
  let clock = 1000;
  const attempts = new Map<string, number>();
  class Client extends C5Client {
    readonly profileId: string;
    renewCalls = 0;
    infoCalls = 0;
    rpcCalls: number[] = [];
    renewGate: Promise<void> | null = null;
    rpcHook: ((op: number) => Promise<Buffer>) | null = null;
    constructor(options: C5ClientOptions) { super(options); this.profileId = options.id; }
    override async info(): Promise<C5DeviceInfo> {
      this.infoCalls++; attempts.set(this.profileId, (attempts.get(this.profileId) ?? 0) + 1);
      if (failInfo.has(this.profileId)) throw new Error('Connection lost.');
      return { id: 'c5-00000000000' + this.profileId.slice(-1), board: 'esp32c5-n4', version: 'test', idf: '6.1.1',
        protocol: 1, maxPayload: 4096, dapPacket: 1024, leaseActive: this.lease !== 0n, allowedPins: 0,
        freeHeap: 1000, minHeap: 900, otaAvailable: true, pendingBoot: false, bandStage: 0, capabilities: [],
        wifi: { ip: '192.168.4.2', ap: false, channel: 36, rssi: -40, phy: 6, he20: true } };
    }
    override async acquire(): Promise<void> { this.lease = 42n; }
    override async renew(): Promise<void> { this.renewCalls++; if (this.renewGate) await this.renewGate; }
    override async release(): Promise<void> { this.lease = 0n; }
    override async rpc(op: number): Promise<Buffer> {
      this.rpcCalls.push(op);
      if (this.rpcHook) return this.rpcHook(op);
      if (op === OP.CONFIG) {
        const pins = Buffer.alloc(48);
        for (let index = 0; index < 4; index++) { pins[index * 12] = index + 1; pins.fill(0xff, index * 12 + 8, index * 12 + 12); }
        return pins;
      }
      return op === OP.OTA_STATUS ? Buffer.alloc(28) : Buffer.from([0]);
    }
  }
  const clients = new Map<string, Client>();
  const profiles: C5Profile[] = [1, 2].map((number) => ({ id: 'probe-' + number, name: 'C5 ' + number,
    host: '192.168.137.' + number, fingerprint: String(number).repeat(64), token: String(number).repeat(64), certificate: Buffer.from('test') }));
  const registry = new C5Registry(profiles, { now: () => clock, discovery: async () => [],
    clientFactory(options) { const client = new Client(options); clients.set(options.id, client); return client; } });
  clearInterval(registry.timer);
  await registry.refresh();
  return { registry, clients, attempts, advance(ms: number) { clock += ms; } };
}

test('each C5 has an eight-entry FIFO and another device proceeds independently', async () => {
  const { registry } = await fixture(); const gate = deferred(); const order: number[] = [];
  const active = registry.run('probe-1', async () => { await gate.promise; order.push(0); });
  const waiting = Array.from({ length: 8 }, (_, index) => registry.run('probe-1', async () => { order.push(index + 1); }, { wait: true }));
  try {
    await assert.rejects(registry.run('probe-1', async () => {}, { wait: true }), { code: 'device_busy' });
    await assert.rejects(registry.run('probe-1', async () => {}), { code: 'device_busy' });
    await registry.run('probe-2', async () => { order.push(-1); });
    assert.deepEqual(order, [-1]); assert.equal(registry.record('probe-1').waiter, true);
    gate.resolve(); await active; await Promise.all(waiting);
    assert.deepEqual(order, [-1, 0, 1, 2, 3, 4, 5, 6, 7, 8]);
    assert.equal(registry.record('probe-1').busy, false); assert.equal(registry.record('probe-1').waiter, false);
  } finally { gate.resolve(); registry.close(); }
});

test('a normal mutation cannot bypass an existing foreground request behind maintenance', async () => {
  const { registry } = await fixture(); const gate = deferred(); const order: string[] = [];
  const active = registry.run('probe-1', async () => { await gate.promise; }, { background: true });
  const first = registry.run('probe-1', async () => { order.push('first'); }, { wait: true });
  try {
    await assert.rejects(registry.run('probe-1', async () => { order.push('bypass'); }), { code: 'device_busy' });
    gate.resolve(); await active; await first; assert.deepEqual(order, ['first']);
  } finally { gate.resolve(); registry.close(); }
});

test('foreground requests precede the single waiting background operation', async () => {
  const { registry } = await fixture(); const gate = deferred(); const order: string[] = [];
  const active = registry.run('probe-1', () => gate.promise);
  const background = registry.run('probe-1', async () => { order.push('background'); }, { background: true });
  const foreground = registry.run('probe-1', async () => { order.push('foreground'); }, { wait: true });
  try {
    await assert.rejects(registry.run('probe-1', async () => {}, { background: true }), { code: 'device_busy' });
    gate.resolve(); await Promise.all([active, background, foreground]);
    assert.deepEqual(order, ['foreground', 'background']);
  } finally { gate.resolve(); registry.close(); }
});

test('a waiting operation expires after six seconds without running', async (context) => {
  const { registry } = await fixture(); const gate = deferred(); let executed = false;
  context.mock.timers.enable({ apis: ['setTimeout'] });
  const active = registry.run('probe-1', () => gate.promise);
  const waiting = registry.run('probe-1', async () => { executed = true; }, { wait: true });
  const rejected = assert.rejects(waiting, { code: 'device_busy' });
  try {
    context.mock.timers.tick(5999); assert.equal(registry.record('probe-1').waiter, true);
    context.mock.timers.tick(1); await rejected;
    assert.equal(registry.record('probe-1').waiter, false);
    gate.resolve(); await active; assert.equal(executed, false);
  } finally { gate.resolve(); registry.close(); }
});

test('dispatch rejects expired writes before delayed timer callbacks and continues to a live request', async (context) => {
  const { registry, clients } = await fixture(); const gate = deferred();
  const session = await registry.acquire('probe-1');
  context.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1000 });
  const active = registry.run('probe-1', () => gate.promise);
  const expired = Array.from({ length: 2 }, () => registry.command('probe-1', session.id, OP.DAP, Buffer.from([0]), { wait: true }));
  const rejected = expired.map((operation) => assert.rejects(operation, { code: 'device_busy' }));
  try {
    context.mock.timers.setTime(7000);
    assert.equal(registry.record('probe-1').waiter, true); assert.deepEqual(clients.get('probe-1')!.rpcCalls, []);
    const live = registry.command('probe-1', session.id, OP.DAP, Buffer.from([0]), { wait: true });
    gate.resolve(); await active; await Promise.all(rejected); await live;
    assert.deepEqual(clients.get('probe-1')!.rpcCalls, [OP.DAP]);
    assert.equal(registry.record('probe-1').waiter, false); assert.equal(registry.record('probe-1').busy, false);
  } finally { gate.resolve(); registry.close(); }
});

test('stopping an adapter immediately removes all its waiting commands before the active operation ends', async () => {
  const { registry, clients } = await fixture(); const gate = deferred();
  const session = await registry.acquire('probe-1');
  const adapter: C5AdapterEntry = { type: 'usb-dap', sessionId: session.id, controller: new AbortController(), server: null };
  registry.record('probe-1').adapter = adapter;
  const active = registry.run('probe-1', () => gate.promise);
  const waiting = Array.from({ length: 8 }, () => registry.command('probe-1', session.id, OP.DAP, Buffer.from([0]), { adapter, wait: true }));
  const rejected = waiting.map((operation) => assert.rejects(operation, { code: 'adapter_stopped' }));
  try {
    adapter.controller.abort(new ControlError(409, 'adapter_stopped', 'Adapter stopped.'));
    await Promise.all(rejected);
    assert.equal(registry.record('probe-1').busy, true); assert.equal(registry.record('probe-1').waiter, false);
    const replacement = registry.run('probe-1', async () => 7, { wait: true });
    gate.resolve(); await active; assert.equal(await replacement, 7);
    assert.deepEqual(clients.get('probe-1')!.rpcCalls, []);
  } finally { gate.resolve(); registry.close(); }
});

test('close clears every queued request immediately while the active request is still pending', async () => {
  const { registry } = await fixture(); const gate = deferred(); let executed = 0;
  const active = registry.run('probe-1', () => gate.promise);
  const activeRejected = assert.rejects(active, { code: 'gateway_stopping' });
  const waiting = Array.from({ length: 8 }, () => registry.run('probe-1', async () => { executed++; }, { wait: true }));
  const rejected = waiting.map((operation) => assert.rejects(operation, { code: 'gateway_stopping' }));
  registry.close(); await Promise.all(rejected);
  assert.equal(registry.record('probe-1').busy, true); assert.equal(registry.record('probe-1').waiter, false);
  gate.resolve(); await activeRejected; assert.equal(executed, 0);
});

test('a failed active transport rejects and drains its queued requests without replaying a write', async () => {
  const { registry, clients } = await fixture(); const gate = deferred();
  const session = await registry.acquire('probe-1'); const client = clients.get('probe-1')!;
  client.rpcHook = async () => { await gate.promise; throw new Error('Write outcome is unknown.'); };
  const active = registry.command('probe-1', session.id, OP.DAP, Buffer.from([0]));
  const waiting = Array.from({ length: 2 }, () => registry.command('probe-1', session.id, OP.DAP, Buffer.from([0]), { wait: true }));
  const rejected = [assert.rejects(active, { code: 'probe_transport' }), ...waiting.map((operation) => assert.rejects(operation, { code: 'device_offline' }))];
  try {
    gate.resolve(); await Promise.all(rejected);
    assert.deepEqual(client.rpcCalls, [OP.DAP]); assert.equal(registry.record('probe-1').waiter, false);
    await registry.refresh(); assert.equal(registry.record('probe-1').connected, true);
    assert.deepEqual(client.rpcCalls, [OP.DAP]); assert.deepEqual(clients.get('probe-1')!.rpcCalls, []);
  } finally { gate.resolve(); registry.close(); }
});

test('a two-device transaction reserves both devices atomically and cannot pass queued work', async () => {
  const { registry } = await fixture(); const firstGate = deferred(); const pairGate = deferred(); const order: string[] = [];
  const active = registry.run('probe-1', () => firstGate.promise);
  const waiting = registry.run('probe-1', async () => { order.push('first'); }, { wait: true });
  try {
    await assert.rejects(registry.runMany(['probe-1', 'probe-2'], async () => { order.push('bypass'); }), { code: 'device_busy' });
    assert.equal(registry.record('probe-2').busy, false);
    firstGate.resolve(); await Promise.all([active, waiting]);
    const pair = registry.runMany(['probe-1', 'probe-2'], async () => { order.push('pair'); await pairGate.promise; });
    assert.equal(registry.record('probe-1').busy, true); assert.equal(registry.record('probe-2').busy, true);
    const following = [1, 2].map((number) => registry.run('probe-' + number, async () => { order.push('after-' + number); }, { wait: true }));
    await assert.rejects(registry.runMany(['probe-2', 'probe-1'], async () => {}), { code: 'device_busy' });
    pairGate.resolve(); await pair; await Promise.all(following);
    assert.deepEqual(order, ['first', 'pair', 'after-1', 'after-2']);
  } finally { firstGate.resolve(); pairGate.resolve(); registry.close(); }
});

test('close cancels queues on both reserved devices and a late transaction cannot report success', async () => {
  const { registry } = await fixture(); const gate = deferred();
  const active = registry.runMany(['probe-1', 'probe-2'], () => gate.promise);
  const rejected = assert.rejects(active, { code: 'gateway_stopping' });
  const waiting = [1, 2].map((number) => registry.run('probe-' + number, async () => assert.fail('Closed queue ran.'), { wait: true }));
  const queuedRejected = waiting.map((operation) => assert.rejects(operation, { code: 'gateway_stopping' }));
  registry.close(); await Promise.all(queuedRejected); gate.resolve(); await rejected;
  assert.equal(registry.record('probe-1').busy, false); assert.equal(registry.record('probe-2').busy, false);
});

test('continuous debug traffic renews only the remote lease and cannot extend local ownership', async () => {
  const { registry, clients, advance } = await fixture();
  try {
    const session = await registry.acquire('probe-1'); const client = clients.get('probe-1')!;
    advance(19999); await registry.command('probe-1', session.id, OP.DAP);
    assert.equal(client.renewCalls, 0);
    advance(1); await registry.command('probe-1', session.id, OP.DAP);
    advance(20000); await registry.command('probe-1', session.id, OP.DAP);
    assert.equal(client.renewCalls, 2); assert.equal(registry.session('probe-1', session.id).deadline, session.deadline);
    advance(20000);
    await assert.rejects(registry.command('probe-1', session.id, OP.DAP), { code: 'session_expired' });
    assert.equal(client.renewCalls, 2); assert.equal(client.rpcCalls.length, 3);
  } finally { registry.close(); }
});

class LeaseP4 extends Duplex {
  readonly requests: number[] = [];
  pendingPing: Buffer | null = null;
  private holdNextPing = true;
  private result: Buffer | null = null;
  _read(): void {}
  releasePing(): void { const pending = this.pendingPing; this.pendingPing = null; assert.ok(pending); this.push(pending); }
  _write(wire: Buffer, _encoding: BufferEncoding, done: (error?: Error | null) => void): void {
    try {
      const frame = decodeTblkFrame(wire); let total = frame.total, offset = frame.offset;
      let data: Buffer = Buffer.alloc(0);
      if (frame.op === 1) { total = 8; data = Buffer.from([1, 1, 1, 36, 216, 0, 0, 0]); }
      else if (frame.op === 3) {
        const request = frame.data; assert.equal(frame.offset, 0); assert.equal(request.length, frame.total);
        this.requests.push(request[5]); offset += request.length;
        const payload = request[5] === OP.OTA_STATUS ? Buffer.alloc(28) : request[5] === OP.DAP ? Buffer.from([0]) : Buffer.alloc(0);
        this.result = encodeFrame(request[5], request.readUInt32LE(8), request.readBigUInt64LE(16), payload, 0x8000);
      } else if (frame.op === 4) { assert.ok(this.result); total = this.result.length; data = this.result; }
      else { assert.equal(frame.op, 5); this.result = null; total = 0; offset = 0; }
      const response = encodeTblkFrame({ op: frame.op, flags: 0x8000, sequence: frame.sequence, total, offset, data });
      done();
      if (frame.op === 1 && this.holdNextPing) { this.holdNextPing = false; this.pendingPing = response; }
      else queueMicrotask(() => { if (!this.destroyed) this.push(response); });
    } catch (error) { done(error instanceof Error ? error : new Error(String(error))); }
  }
}

for (const explicit of [false, true]) {
  test(`adapter stop cancels automatic renewal queued behind P4 PING through ${explicit ? 'explicit transport' : 'the bound route'}`, async () => {
    const { registry, advance } = await fixture(); const adapters = new C5Adapters(registry);
    const stream = new LeaseP4(), link = new P4TblkClient(stream);
    const renewSignals: Array<AbortSignal | undefined> = [];
    const info = registry.record('probe-1').info!;
    const transport: C5RpcTransport = async (op, payload, lease, signal) => {
      if (op === OP.INFO) return Buffer.from(JSON.stringify(info));
      if (op === OP.RENEW) renewSignals.push(signal);
      return link.rpc('peer', op, payload, lease, signal);
    };
    let ping: Promise<unknown> | undefined;
    try {
      const session = await registry.acquire('probe-1');
      await registry.selectTransport('probe-1', { name: 'p4-peer', connectionId: 1, rpc: transport }, session.id);
      const entry: C5AdapterEntry = { type: 'usb-dap', sessionId: session.id, controller: new AbortController(), server: null };
      registry.record('probe-1').adapter = entry; adapters.entries.set('probe-1', entry);
      ping = link.ping(); assert.ok(stream.pendingPing); advance(20000);
      let settled = false;
      const command = registry.command('probe-1', session.id, OP.DAP, Buffer.from([0]), {
        adapter: entry, wait: true, transport: explicit ? transport : undefined,
      }).then(() => { settled = true; return null; }, (error: unknown) => { settled = true; return error; });
      adapters.stop('probe-1', session.id);
      await new Promise<void>((resolve) => setImmediate(resolve));
      assert.equal(settled, true, 'Stopping must reject before the blocked PING is released.');
      const error = await command; assert.ok(error instanceof ControlError); assert.equal(error.code, 'adapter_stopped');
      assert.ok(stream.pendingPing); assert.deepEqual(stream.requests, []); assert.equal(registry.record('probe-1').busy, false);
      assert.equal(renewSignals[0], entry.controller.signal); assert.equal(stream.destroyed, false);
      stream.releasePing(); await ping;
      await registry.renew('probe-1', session.id); await registry.maintain();
      assert.deepEqual(renewSignals.slice(1), [undefined, undefined]);
      assert.deepEqual(stream.requests, [OP.RENEW, OP.RENEW, OP.OTA_STATUS]);
      assert.equal(registry.record('probe-1').connected, true); assert.equal((await link.ping()).channel, 36);
    } finally {
      if (stream.pendingPing) stream.releasePing(); await ping;
      adapters.close(); registry.close(); link.close();
    }
  });
}

test('a queued debug request rechecks its local deadline before any hardware call', async () => {
  const { registry, clients, advance } = await fixture(); const gate = deferred();
  const session = await registry.acquire('probe-1'); const active = registry.run('probe-1', () => gate.promise);
  const waiting = registry.command('probe-1', session.id, OP.DAP, Buffer.from([0]), { wait: true });
  const rejected = assert.rejects(waiting, { code: 'session_expired' });
  try {
    advance(60000); gate.resolve(); await active; await rejected;
    assert.equal(clients.get('probe-1')!.renewCalls, 0); assert.deepEqual(clients.get('probe-1')!.rpcCalls, []);
  } finally { gate.resolve(); registry.close(); }
});

test('an explicit renewal completes in FIFO order during continuous debug traffic and extends ownership', async () => {
  const { registry, clients, advance } = await fixture(); const gate = deferred(); const order: string[] = [];
  const session = await registry.acquire('probe-1'); const client = clients.get('probe-1')!;
  let commands = 0;
  client.rpcHook = async () => { commands++; order.push('dap-' + commands); if (commands === 1) await gate.promise; return Buffer.from([0]); };
  const originalRenew = client.renew.bind(client);
  client.renew = async () => { order.push('renew'); await originalRenew(); };
  const active = registry.command('probe-1', session.id, OP.DAP);
  const before = registry.command('probe-1', session.id, OP.DAP, Buffer.from([0]), { wait: true });
  const renewal = registry.renew('probe-1', session.id);
  const after = registry.command('probe-1', session.id, OP.DAP, Buffer.from([0]), { wait: true });
  try {
    advance(5000); gate.resolve(); await Promise.all([active, before, after]);
    assert.equal((await renewal).deadline, session.deadline + 5000);
    assert.deepEqual(order, ['dap-1', 'dap-2', 'renew', 'dap-3']);
  } finally { gate.resolve(); registry.close(); }
});

test('an explicit renewal queued past its ownership deadline cannot revive the session', async () => {
  const { registry, clients, advance } = await fixture(); const gate = deferred();
  const session = await registry.acquire('probe-1'); const active = registry.run('probe-1', () => gate.promise);
  const renewal = registry.renew('probe-1', session.id); const rejected = assert.rejects(renewal, { code: 'session_expired' });
  try {
    advance(60000); gate.resolve(); await active; await rejected;
    assert.equal(clients.get('probe-1')!.renewCalls, 0); assert.equal(registry.record('probe-1').session!.deadline, session.deadline);
  } finally { gate.resolve(); registry.close(); }
});

test('read-only status waits behind an active transaction instead of repeatedly conflicting', async () => {
  const { registry } = await fixture(); const gate = deferred();
  const active = registry.run('probe-1', () => gate.promise); const status = registry.status('probe-1');
  try {
    assert.equal(registry.record('probe-1').waiter, true); gate.resolve(); await active;
    const result = await status; assert.equal(result.info.id, 'c5-000000000001'); assert.equal(result.pins.length, 4);
  } finally { gate.resolve(); registry.close(); }
});

test('a lease renewal finishing after the local deadline cannot dispatch the debug command', async () => {
  const { registry, clients, advance } = await fixture(); const gate = deferred();
  const session = await registry.acquire('probe-1'); const client = clients.get('probe-1')!;
  client.renewGate = gate.promise; advance(59000);
  const command = registry.command('probe-1', session.id, OP.DAP); const rejected = assert.rejects(command, { code: 'session_expired' });
  try {
    assert.equal(client.renewCalls, 1); advance(1000); gate.resolve(); await rejected;
    assert.equal(registry.record('probe-1').session!.deadline, session.deadline); assert.deepEqual(client.rpcCalls, []);
  } finally { gate.resolve(); registry.close(); }
});

test('maintenance has one execution and yields diagnostics at a completed lease transaction', async () => {
  const { registry, clients } = await fixture(); const gate = deferred();
  const session = await registry.acquire('probe-1'); const client = clients.get('probe-1')!;
  client.renewGate = gate.promise;
  const first = registry.maintain(); const second = registry.maintain();
  const foreground = registry.command('probe-1', session.id, OP.DAP, Buffer.from([0]), { wait: true });
  try {
    assert.equal(client.renewCalls, 1); gate.resolve(); await Promise.all([first, second, foreground]);
    assert.equal(client.renewCalls, 1); assert.equal(client.infoCalls, 1); assert.deepEqual(client.rpcCalls, [OP.DAP]);
    assert.equal(registry.session('probe-1', session.id).deadline, session.deadline);
  } finally { gate.resolve(); registry.close(); }
});

test('automatic recovery backs off each failing C5 for 15, 30 and 60 seconds while another stays usable', async () => {
  const failures = new Set(['probe-1']); const { registry, attempts, advance } = await fixture(failures);
  try {
    const session = await registry.acquire('probe-2'); assert.equal(attempts.get('probe-1'), 1);
    advance(15000); await registry.maintain(); assert.equal(attempts.get('probe-1'), 2);
    advance(15000); await registry.maintain(); assert.equal(attempts.get('probe-1'), 2);
    await registry.command('probe-2', session.id, OP.DAP);
    advance(15000); await registry.maintain(); assert.equal(attempts.get('probe-1'), 3);
    await registry.renew('probe-2', session.id);
    advance(45000); await registry.maintain(); assert.equal(attempts.get('probe-1'), 3);
    advance(15000); await registry.maintain(); assert.equal(attempts.get('probe-1'), 4);
    advance(1000); await registry.refresh(); assert.equal(attempts.get('probe-1'), 5);
    failures.clear(); await registry.refresh(); assert.equal(attempts.get('probe-1'), 6);
    assert.equal(registry.record('probe-1').connected, true); assert.equal(registry.record('probe-2').connected, true);
  } finally { registry.close(); }
});

test('a slow recovery attempt on one C5 does not hold another device command', async () => {
  const { registry, clients, advance } = await fixture(); const gate = deferred(); const entered = deferred();
  const session = await registry.acquire('probe-2'); const first = registry.record('probe-1');
  first.connected = false;
  clients.get('probe-1')!.info = async () => { entered.resolve(); await gate.promise; throw new Error('C5 stayed offline.'); };
  advance(15000); const maintenance = registry.maintain();
  try {
    await entered.promise;
    await registry.command('probe-2', session.id, OP.DAP);
    assert.equal(first.busy, true); assert.deepEqual(clients.get('probe-2')!.rpcCalls, [OP.OTA_STATUS, OP.DAP]);
    gate.resolve(); await maintenance; assert.equal(first.connected, false);
  } finally { gate.resolve(); registry.close(); }
});
