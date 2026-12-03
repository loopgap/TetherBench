import assert from 'node:assert/strict';
import type { IncomingHttpHeaders, IncomingMessage, ServerResponse } from 'node:http';
import { PassThrough, Readable } from 'node:stream';
import { test } from 'node:test';
import { C5Registry } from '../apps/gateway/c5.ts';
import type { C5Profile } from '../apps/gateway/c5.ts';
import { C5Adapters } from '../apps/gateway/c5-adapters.ts';
import { handleC5, uploadC5, uploadTarget } from '../apps/gateway/c5-routes.ts';
import { P4Bridge } from '../apps/gateway/p4-bridge.ts';
import { P4LinkError } from '../apps/gateway/p4-tblk.ts';
import type { P4SerialPort } from '../apps/gateway/p4-bridge.ts';
import { C5Client, OP } from '../firmware/probe-c5/tools/client.ts';

class MemoryPort extends PassThrough implements P4SerialPort {
  isOpen = true;
  set(_options: { dtr: boolean; rts: boolean }, done: (error: Error | null) => void): void { done(null); }
  close(done?: (error: Error | null) => void): void { this.isOpen = false; this.destroy(); done?.(null); }
}

const identity = 'c5-001122334455';
const info = { id: identity, board: 'esp32c5-n4', version: 'test', idf: '6.1.1', protocol: 1, maxPayload: 4096, dapPacket: 1024,
  leaseActive: false, allowedPins: 0, freeHeap: 1000, minHeap: 900, wifi: { ip: '192.168.4.2', ap: false, channel: 36, rssi: -40, phy: 6, he20: true },
  otaAvailable: true, pendingBoot: false, bandStage: 0, capabilities: [] };

function c5State(job: bigint, phase: number, received: number, total: number, checkpoint = 0): Buffer {
  const data = Buffer.alloc(28); data.writeBigUInt64LE(job); data.writeUInt32LE(phase, 8); data.writeUInt32LE(received, 12);
  data.writeUInt32LE(checkpoint, 16); data.writeUInt32LE(total, 20); return data;
}

function targetState(job: bigint, phase: number, received: number, total: number, checkpoint = received): Buffer {
  const data = Buffer.alloc(64); data.writeBigUInt64LE(job); data[8] = phase;
  data.writeUInt32LE(received, 12); data.writeUInt32LE(checkpoint, 16); data.writeUInt32LE(total, 20); return data;
}

function targetInfo(): Buffer {
  const data = Buffer.alloc(180); data.writeUInt16LE(1); data.writeUInt32LE(0xff, 4); data.writeUInt32LE(0x100000, 8);
  data.writeUInt16LE(983, 12); data.write('test-mcu', 16); data.write('boot-1', 80); data.fill(1, 96, 108); return data;
}

async function fixture() {
  const calls: Array<{ route: string; op: number; data: Buffer }> = [];
  let jsonReads = 0;
  let respond: (op: number, data: Buffer) => Buffer = (op) => op === OP.DAP ? Buffer.from([0, 1, 1]) : Buffer.alloc(0);
  const profile: C5Profile = { id: 'probe', name: 'Probe', identity, host: '192.168.4.2', fingerprint: 'a'.repeat(64), token: 'b'.repeat(64), certificate: Buffer.from('fixture') };
  const reply = (route: string, op: number, data: Buffer): Buffer => {
    calls.push({ route, op, data: Buffer.from(data) });
    if (op === OP.INFO) return Buffer.from(JSON.stringify(info));
    if (op === OP.CONFIG) {
      const pins = Buffer.alloc(48); for (let index = 0; index < 4; index++) { pins[index * 12] = index + 1; pins.fill(0xff, index * 12 + 8, index * 12 + 12); } return pins;
    }
    if (op === OP.OTA_STATUS && !customReply) return Buffer.alloc(28);
    if (op === OP.ACQUIRE) { const grant = Buffer.alloc(12); grant.writeBigUInt64LE(42n); grant.writeUInt32LE(data.readUInt32LE(), 8); return grant; }
    return respond(op, data);
  };
  let customReply = false;
  const client = { host: profile.host!, lease: 0n, closed: false,
    close() { this.closed = true; }, async info() { calls.push({ route: 'wifi', op: OP.INFO, data: Buffer.alloc(0) }); return structuredClone(info); },
    async acquire() { this.lease = 42n; }, async renew() {}, async release() { this.lease = 0n; },
    async rpc(op: number, data: Buffer = Buffer.alloc(0)) { return reply('wifi', op, data); } };
  const registry = new C5Registry([profile], { now: () => 1000, discovery: async () => [], clientFactory: () => client as unknown as C5Client });
  const bridge = new P4Bridge({ ports: { async list() { return [{ path: 'memory-p4' }]; }, async open() { return new MemoryPort(); } },
    createClient: () => ({ async ping() { return { role: 'AP C5', linkProfile: 1, wifiReady: true, channel: 36, rssiDbm: -40 }; },
      async rpc(route, op, data) { return reply(route, op, data); }, close() {} }) });
  await registry.refresh(); const session = await registry.acquire('probe'); await bridge.connect('memory-p4'); await bridge.ping();
  const adapters = new C5Adapters(registry); calls.length = 0;
  return { registry, bridge, adapters, client, calls, session,
    get jsonReads() { return jsonReads; },
    respond(value: typeof respond) { customReply = true; respond = value; },
    async dispatch(method: string, action: string, body?: unknown, headers: IncomingHttpHeaders = {}) {
      const request = Object.assign(Readable.from(Buffer.isBuffer(body) ? [body] : []), { method, headers, setTimeout() { return this; } });
      let result: { status: number; body: unknown } | undefined;
      await handleC5({ request: request as unknown as IncomingMessage, response: {} as ServerResponse,
        pathname: '/api/v1/c5/probe' + (action ? '/' + action : ''), registry, adapters, p4Bridge: bridge,
        readJson: async () => { jsonReads++; return body; }, json: (_response, status, value) => { result = { status, body: value }; } });
      assert.ok(result); return result;
    },
    async close() { adapters.close(); registry.close(); await bridge.disconnect(); },
  };
}

test('invalid actions, methods, sessions and parameters issue no C5 RPC and preserve the selected route', async (t) => {
  const cases: Array<{ name: string; method: string; action: string; body?: Record<string, unknown>; header?: boolean; code: string }> = [
    { name: 'unknown action', method: 'POST', action: 'unknown', body: {}, code: 'not_found' },
    { name: 'wrong pins method', method: 'POST', action: 'pins', body: { protocol: 1, hz: 1000, pins: [2, 3] }, code: 'not_found' },
    { name: 'unknown session method', method: 'PUT', action: 'session/session-id', header: true, body: {}, code: 'not_found' },
    { name: 'wrong renewal method', method: 'DELETE', action: 'session/session-id/renew', header: true, code: 'not_found' },
    { name: 'wrong session owner', method: 'POST', action: 'dap', body: { sessionId: 'wrong-owner', data: '00f0' }, code: 'session_expired' },
    { name: 'invalid DAP data', method: 'POST', action: 'dap', body: { data: '0' }, code: 'invalid_hex' },
    { name: 'invalid pin frequency', method: 'PUT', action: 'pins', body: { protocol: 1, hz: -1, pins: [2, 3] }, code: 'invalid_parameter' },
    { name: 'invalid SPI lengths', method: 'POST', action: 'bus', body: { protocol: 3, data: 'aabb', receive: 1 }, code: 'invalid_bus_transaction' },
    { name: 'invalid adapter', method: 'POST', action: 'adapters', body: { type: 'unknown' }, code: 'adapter_type' },
    { name: 'invalid target protocol', method: 'POST', action: 'target-ota/info', body: { protocol: 'bad' }, code: 'invalid_target_protocol' },
    { name: 'missing target protocol', method: 'POST', action: 'target-ota/info', body: {}, code: 'invalid_target_protocol' },
    { name: 'invalid target job', method: 'POST', action: 'target-ota/activate', body: { jobId: '0' }, code: 'invalid_job' },
    { name: 'invalid C5 job', method: 'POST', action: 'ota/activate', body: { jobId: '0' }, code: 'invalid_job' },
    { name: 'invalid peer', method: 'POST', action: 'wifi/negotiate', body: { peerId: 'probe' }, code: 'invalid_peer' },
  ];
  for (const item of cases) await t.test(item.name, async () => {
    const f = await fixture();
    try {
      const body = item.body ? { sessionId: f.session.id, transport: 'p4-peer', ...item.body } : undefined;
      await assert.rejects(f.dispatch(item.method, item.action, body, item.header ? { 'x-tetherbench-transport': 'p4-peer' } : {}), { code: item.code });
      assert.deepEqual(f.calls, []); assert.equal(f.registry.record('probe').routed, undefined); assert.equal(f.client.closed, false);
      if (item.code === 'not_found') assert.equal(f.jsonReads, 0);
    } finally { await f.close(); }
  });
});

test('session validation rejects a wrong or expired owner before a route rebind', async () => {
  for (const expired of [false, true]) {
    const f = await fixture();
    try {
      if (expired) f.registry.record('probe').session!.deadline = 999;
      await assert.rejects(f.dispatch('GET', 'session/' + (expired ? f.session.id : 'wrong-owner'), undefined,
        { 'x-tetherbench-transport': 'p4-peer' }), { code: 'session_expired' });
      assert.deepEqual(f.calls, []); assert.equal(f.registry.record('probe').routed, undefined);
    } finally { await f.close(); }
  }
});

test('a route change waiting for maintenance rechecks the session before sending INFO', async () => {
  const f = await fixture(); let release!: () => void;
  const background = f.registry.run('probe', () => new Promise<void>((resolve) => { release = resolve; }), { background: true });
  try {
    const result = f.dispatch('POST', 'dap', { sessionId: f.session.id, data: '00f0', transport: 'p4-peer' });
    const rejected = assert.rejects(result, { code: 'session_expired' });
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(f.registry.record('probe').waiter, true);
    f.registry.record('probe').session!.deadline = 999; release(); await background; await rejected;
    assert.deepEqual(f.calls, []); assert.equal(f.registry.record('probe').routed, undefined);
  } finally { release(); await background; await f.close(); }
});

test('status, refresh and acquire cannot change the route owned by another live session', async () => {
  for (const [method, action] of [['GET', ''], ['POST', 'refresh'], ['POST', 'session']]) {
    const f = await fixture();
    try {
      await assert.rejects(f.dispatch(method, action, undefined, { 'x-tetherbench-transport': 'p4-peer' }), { status: 409 });
      assert.deepEqual(f.calls, []); assert.equal(f.registry.record('probe').routed, undefined);
    } finally { await f.close(); }
  }
});

test('an explicit refresh rebinds the same P4 route after reconnect without losing the live session', async () => {
  const f = await fixture();
  try {
    await f.dispatch('POST', 'dap', { sessionId: f.session.id, data: '00f0', transport: 'p4-peer' });
    const previousConnection = f.bridge.connectionId; await f.bridge.disconnect(); await f.bridge.connect('memory-p4'); await f.bridge.ping();
    f.registry.record('probe').connected = false; f.registry.client(f.registry.record('probe')).close(); f.calls.length = 0;
    const result = await f.dispatch('POST', 'refresh', undefined, { 'x-tetherbench-transport': 'p4-peer' });
    assert.equal(result.status, 200); assert.ok(f.bridge.connectionId > previousConnection);
    assert.equal(f.registry.record('probe').routed?.connectionId, f.bridge.connectionId);
    assert.equal(f.registry.session('probe', f.session.id).id, f.session.id);
    assert.ok(f.calls.some((call) => call.op === OP.INFO)); assert.ok(f.calls.every((call) => call.route === 'peer'));
  } finally { await f.close(); }
});

test('an explicit refresh permits initial binding with no live session without reviving an expired owner', async () => {
  for (const expired of [false, true]) {
    const f = await fixture();
    try {
      if (expired) f.registry.record('probe').session!.deadline = 999;
      else f.registry.record('probe').session = null;
      const result = await f.dispatch('POST', 'refresh', undefined, { 'x-tetherbench-transport': 'p4-peer' });
      assert.equal(result.status, 200); assert.equal(f.registry.record('probe').routed?.name, 'p4-peer');
      assert.equal(f.registry.record('probe').session?.deadline ?? null, expired ? 999 : null);
    } finally { await f.close(); }
  }
});

test('both upload endpoints reject another session before route selection or target queries', async () => {
  for (const action of ['ota', 'target-ota']) {
    const f = await fixture();
    try {
      await assert.rejects(f.dispatch('POST', action, Buffer.alloc(0), { 'content-type': 'application/octet-stream',
        'content-length': '1000', 'x-tetherbench-session': 'wrong-owner', 'x-tetherbench-transport': 'p4-peer', 'x-tetherbench-protocol': 'uart' }), { code: 'session_expired' });
      assert.deepEqual(f.calls, []); assert.equal(f.registry.record('probe').routed, undefined);
    } finally { await f.close(); }
  }
});

function imageUpload(target: boolean, total = 1000): Buffer {
  const manifest = Buffer.alloc(target ? 184 : 176); manifest.writeBigUInt64LE(42n); manifest[8] = target ? 1 : 0;
  manifest.writeUInt32LE(total, 12); manifest.write(target ? 'test-mcu' : 'esp32c5-n4', 80);
  return Buffer.concat([manifest, Buffer.alloc(total, 0x5a)]);
}

test('C5 upload rejects an unrelated job, unacknowledged write or unverified final status without replay', async (t) => {
  for (const fault of ['begin-job', 'write-job', 'write-offset', 'write-phase', 'finish-ack', 'final-job', 'final-phase'] as const) await t.test(fault, async () => {
    const f = await fixture(), wire = imageUpload(false), total = wire.length - 176;
    f.respond((op, data) => {
      if (op === OP.OTA_BEGIN) return c5State(fault === 'begin-job' ? 43n : 42n, 1, 0, total);
      if (op === OP.OTA_WRITE) return c5State(fault === 'write-job' ? 43n : 42n, fault === 'write-phase' ? 5 : 1,
        fault === 'write-offset' ? data.length - 13 : data.length - 12, total);
      if (op === OP.OTA_FINISH && fault === 'finish-ack') return Buffer.from([0]);
      if (op === OP.OTA_STATUS) return c5State(fault === 'final-job' ? 43n : 42n, fault === 'final-phase' ? 1 : 2, total, total, total);
      return Buffer.alloc(0);
    });
    try {
      await assert.rejects(uploadC5(f.registry, 'probe', f.session.id, Readable.from([wire]), wire.length), { status: 502 });
      assert.ok(f.calls.filter((call) => call.op === OP.OTA_WRITE).length <= 1);
      if (fault.startsWith('begin') || fault.startsWith('write')) assert.equal(f.calls.some((call) => call.op === OP.OTA_FINISH), false);
      if (fault === 'finish-ack') assert.equal(f.calls.some((call) => call.op === OP.OTA_STATUS), false);
    } finally { await f.close(); }
  });
});

test('C5 upload rejects a durable checkpoint that goes backwards after resume', async () => {
  const f = await fixture(), wire = imageUpload(false, 20000), total = wire.length - 176;
  f.respond((op) => op === OP.OTA_BEGIN ? c5State(42n, 1, 16384, total, 16384)
    : op === OP.OTA_WRITE ? c5State(42n, 1, total, total, 0) : op === OP.OTA_STATUS ? c5State(42n, 2, total, total, total) : Buffer.alloc(0));
  try {
    await assert.rejects(uploadC5(f.registry, 'probe', f.session.id, Readable.from([wire]), wire.length), { status: 502 });
    assert.equal(f.calls.some((call) => call.op === OP.OTA_FINISH), false);
  } finally { await f.close(); }
});

test('target upload validates FINISH and STATUS against the current job and complete image', async (t) => {
  for (const stage of [OP.TARGET_OTA_FINISH, OP.TARGET_OTA_STATUS]) for (const fault of ['job', 'phase', 'total', 'received', 'checkpoint', 'boot-result'] as const) await t.test(stage + ':' + fault, async () => {
    const f = await fixture(), wire = imageUpload(true), total = wire.length - 184;
    f.respond((op, data) => {
      if (op === OP.TARGET_INFO) return targetInfo();
      if (op === OP.TARGET_OTA_BEGIN) return targetState(42n, 1, 0, total);
      if (op === OP.TARGET_OTA_WRITE) return targetState(42n, 1, data.readUInt32LE(8) + data.length - 12, total);
      if (op === OP.TARGET_OTA_FINISH || op === OP.TARGET_OTA_STATUS) {
        const bad = op === stage;
        const state = targetState(bad && fault === 'job' ? 43n : 42n, bad && fault === 'phase' ? 1 : 2,
          bad && fault === 'received' ? total - 1 : total, bad && fault === 'total' ? total + 1 : total,
          bad && (fault === 'checkpoint' || fault === 'received') ? total - 1 : total);
        if (bad && fault === 'boot-result') state[9] = 1;
        return state;
      }
      return Buffer.alloc(0);
    });
    try {
      await assert.rejects(uploadTarget(f.registry, 'probe', f.session.id, 2, Readable.from([wire]), wire.length), { status: 502 });
      assert.equal(f.calls.filter((call) => call.op === OP.TARGET_OTA_FINISH).length, 1);
      if (stage === OP.TARGET_OTA_FINISH) assert.equal(f.calls.some((call) => call.op === OP.TARGET_OTA_STATUS), false);
    } finally { await f.close(); }
  });
});

test('valid C5 and target uploads return the verified state and never activate an image', async () => {
  for (const target of [false, true]) {
    const f = await fixture(), wire = imageUpload(target), total = wire.length - (target ? 184 : 176);
    f.respond((op, data) => {
      if (op === OP.TARGET_INFO) return targetInfo();
      if (op === OP.TARGET_OTA_BEGIN) return targetState(42n, 1, 0, total);
      if (op === OP.TARGET_OTA_WRITE) return targetState(42n, 1, data.readUInt32LE(8) + data.length - 12, total);
      if (op === OP.TARGET_OTA_FINISH || op === OP.TARGET_OTA_STATUS) return targetState(42n, 2, total, total);
      if (op === OP.OTA_BEGIN) return c5State(42n, 1, 0, total);
      if (op === OP.OTA_WRITE) return c5State(42n, 1, data.readUInt32LE(8) + data.length - 12, total);
      if (op === OP.OTA_STATUS) return c5State(42n, 2, total, total, total);
      return Buffer.alloc(0);
    });
    try {
      const state = target ? await uploadTarget(f.registry, 'probe', f.session.id, 2, Readable.from([wire]), wire.length)
        : await uploadC5(f.registry, 'probe', f.session.id, Readable.from([wire]), wire.length);
      assert.equal(state.phase, 2); assert.equal(state.jobId, '42'); assert.equal(state.received, total);
      assert.equal(f.calls.some((call) => call.op === OP.OTA_ACTIVATE || call.op === OP.TARGET_OTA_ACTIVATE), false);
    } finally { await f.close(); }
  }
});

test('a result-unknown P4 upload write is not replayed or followed by FINISH', async () => {
  const f = await fixture(), wire = imageUpload(false), total = wire.length - 176;
  f.respond((op) => {
    if (op === OP.OTA_BEGIN) return c5State(42n, 1, 0, total);
    if (op === OP.OTA_WRITE) throw Object.assign(new Error('The P4 write response was lost.'), { code: 'p4_timeout', outcomeUnknown: true });
    return Buffer.alloc(0);
  });
  try {
    await assert.rejects(f.dispatch('POST', 'ota', wire, { 'content-type': 'application/octet-stream', 'content-length': String(wire.length),
      'x-tetherbench-session': f.session.id, 'x-tetherbench-transport': 'p4-peer' }), { code: 'p4_outcome_unknown', status: 504 });
    assert.equal(f.calls.filter((call) => call.op === OP.OTA_WRITE).length, 1);
    assert.equal(f.calls.some((call) => call.op === OP.OTA_FINISH), false);
  } finally { await f.close(); }
});

test('P4 queue pressure rejects only the unsent command without taking the C5 offline', async () => {
  for (const code of ['p4_queue_full', 'p4_queue_timeout']) {
    const f = await fixture();
    f.respond((op) => {
      if (op === OP.DAP) throw new P4LinkError(code, 'The command was not sent.');
      return Buffer.alloc(0);
    });
    try {
      await assert.rejects(f.dispatch('POST', 'dap', { sessionId: f.session.id, transport: 'p4-peer', data: '00f0' }), { code, status: 409 });
      assert.equal(f.registry.record('probe').connected, true);
      assert.equal(f.registry.record('probe').client?.closed, false);
      assert.equal(f.bridge.status().linkState, 'ready');
      assert.equal(f.calls.filter((call) => call.op === OP.DAP).length, 1);
      f.respond((op) => op === OP.DAP ? Buffer.from([0, 1, 1]) : Buffer.alloc(0));
      assert.equal((await f.dispatch('POST', 'dap', { sessionId: f.session.id, transport: 'p4-peer', data: '00f0' })).status, 200);
    } finally { await f.close(); }
  }
});
