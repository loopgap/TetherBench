import assert from 'node:assert/strict';
import { once } from 'node:events';
import { connect } from 'node:net';
import type { AddressInfo, Socket } from 'node:net';
import { Duplex } from 'node:stream';
import { test } from 'node:test';
import { C5Registry } from '../apps/gateway/c5.ts';
import type { C5Profile, C5Session } from '../apps/gateway/c5.ts';
import { P4Bridge } from '../apps/gateway/p4-bridge.ts';
import { decodeTblkFrame, encodeTblkFrame } from '../apps/gateway/p4-tblk.ts';
import { createGatewayServer } from '../apps/gateway/server.ts';
import { validateChainPreflight } from '../firmware/bridge-p4/tools/hil-preflight.ts';
import type { ChainDetail } from '../firmware/bridge-p4/tools/hil-preflight.ts';
import { encodeFrame, OP } from '../firmware/probe-c5/tools/client.ts';

const devices = [
  { id: 'ap', route: 'p4-local', wireRoute: 'local', identity: 'c5-000000000001', lease: 42n },
  { id: 'sta', route: 'p4-peer', wireRoute: 'peer', identity: 'c5-000000000002', lease: 77n },
] as const;
type Route = 'local' | 'peer';
const selectors = [0xf0, 0xfe, 0xff, 1, 2, 4, 0xf0, 0xff];

function dapInfo(route: Route, selector: number): Buffer {
  const data = selector === 0xf0 ? Buffer.from([0x31]) : selector === 0xfe ? Buffer.from([1])
    : selector === 0xff ? Buffer.from([0, 4]) : Buffer.from(`fixture-${route}-${selector}\0`);
  return Buffer.concat([Buffer.from([0, data.length]), data]);
}

// The device end is a software responder; HTTP, TCP, routing and TBLK use production code.
class MemoryChain extends Duplex {
  isOpen = true;
  readonly leases = { local: 0n, peer: 0n };
  readonly calls: Array<{ route: Route; op: number; lease: bigint; data: Buffer }> = [];
  readonly fragments = new Map<number, { route: Route; data: Buffer; received: number }>();
  readonly replies = new Map<number, Buffer>();
  readonly delayed: boolean;
  readonly wrong?: 'identity' | 'role';

  constructor(delayed: boolean, wrong?: 'identity' | 'role') { super(); this.delayed = delayed; this.wrong = wrong; }
  _read(): void {}
  set(options: { dtr: boolean; rts: boolean }, done: (error: Error | null) => void): void {
    assert.deepEqual(options, { dtr: false, rts: false }); done(null);
  }
  close(done?: (error: Error | null) => void): void { this.isOpen = false; this.destroy(); done?.(null); }

  private rpc(route: Route, frame: Buffer): Buffer {
    assert.equal(frame.toString('ascii', 0, 4), 'TBC5'); assert.equal(frame[4], 1);
    assert.equal(frame.readUInt16LE(6), 0); assert.equal(frame.length, 24 + frame.readUInt32LE(12));
    const op = frame[5], lease = frame.readBigUInt64LE(16), data = frame.subarray(24);
    this.calls.push({ route, op, lease, data: Buffer.from(data) });
    const device = devices.find((item) => item.wireRoute === route)!;
    let result: Buffer = Buffer.alloc(0);
    if (op === OP.INFO || op === OP.CONFIG || op === OP.OTA_STATUS) {
      assert.equal(lease, 0n); assert.equal(data.length, 0);
      if (op === OP.INFO) result = Buffer.from(JSON.stringify({
        id: route === 'peer' && this.wrong === 'identity' ? 'c5-000000000003' : device.identity,
        board: 'esp32c5-n4', version: 'fixture', idf: '6.1.1', protocol: 1, maxPayload: 4096, dapPacket: 1024,
        leaseActive: this.leases[route] !== 0n, allowedPins: 0, freeHeap: 1000, minHeap: 900,
        wifi: { ip: route === 'local' ? '192.168.4.1' : '192.168.4.2', ap: route === 'local' || this.wrong === 'role',
          channel: 36, rssi: -40, phy: 6, he20: route === 'local' ? null : true },
        otaAvailable: true, pendingBoot: false, bandStage: 0, capabilities: [],
      }));
      else if (op === OP.CONFIG) {
        result = Buffer.alloc(48);
        for (let index = 0; index < 4; index++) { result[index * 12] = index + 1; result.fill(0xff, index * 12 + 8, index * 12 + 12); }
      } else result = Buffer.alloc(28);
    } else if (op === OP.ACQUIRE) {
      assert.equal(lease, 0n); assert.equal(this.leases[route], 0n); assert.equal(data.length, 4);
      assert.equal(data.readUInt32LE(), 60000); this.leases[route] = device.lease;
      result = Buffer.alloc(12); result.writeBigUInt64LE(device.lease); data.copy(result, 8);
    } else {
      assert.equal(lease, device.lease); assert.equal(this.leases[route], device.lease);
      if (op === OP.RELEASE) { assert.equal(data.length, 0); this.leases[route] = 0n; }
      else if (op === OP.RENEW) { assert.equal(data.length, 4); assert.equal(data.readUInt32LE(), 60000); }
      else {
        assert.equal(op, OP.DAP, 'No target configuration, bus, reset or update operation is permitted.');
        assert.equal(data.length, 2); assert.equal(data[0], 0, 'Only DAP INFO is permitted.');
        assert.ok(selectors.includes(data[1])); result = dapInfo(route, data[1]);
      }
    }
    return encodeFrame(op, frame.readUInt32LE(8), lease, result, 0x8000);
  }

  _write(wire: Buffer, _encoding: BufferEncoding, done: (error?: Error | null) => void): void {
    try {
      const request = decodeTblkFrame(wire);
      let { total, offset } = request;
      let data: Buffer = Buffer.alloc(0);
      if (request.op === 1) { total = 8; data = Buffer.from([1, 1, 1, 36, 216, 0, 0, 0]); }
      else if (request.op === 2 || request.op === 3) {
        const route = request.op === 2 ? 'local' : 'peer';
        const partial = this.fragments.get(request.sequence) ?? { route, data: Buffer.alloc(total), received: 0 };
        assert.equal(partial.route, route); assert.equal(partial.received, offset); assert.equal(partial.data.length, total);
        request.data.copy(partial.data, offset); partial.received += request.data.length; offset = partial.received;
        this.fragments.set(request.sequence, partial);
        if (offset === total) this.replies.set(request.sequence, this.rpc(route, partial.data));
      } else if (request.op === 4) {
        const reply = this.replies.get(request.sequence); assert.ok(reply);
        total = reply.length; data = reply.subarray(offset, offset + 1000);
      } else {
        assert.equal(request.op, 5); assert.ok(this.replies.has(request.sequence));
        this.fragments.delete(request.sequence); this.replies.delete(request.sequence); total = 0; offset = 0;
      }
      const response = encodeTblkFrame({ op: request.op, flags: 0x8000, sequence: request.sequence, total, offset, data });
      done();
      const send = () => { if (!this.destroyed) { this.push(response.subarray(0, 13)); this.push(response.subarray(13)); } };
      if (this.delayed) setImmediate(send); else send();
    } catch (error) { done(error instanceof Error ? error : new Error(String(error))); }
  }
}

async function fixture(delayed: boolean, wrong?: 'identity' | 'role') {
  const stream = new MemoryChain(delayed, wrong);
  const profiles: C5Profile[] = devices.map((device) => ({ id: device.id, name: device.id, identity: device.identity,
    token: 'b'.repeat(64), fingerprint: 'a'.repeat(64), certificate: Buffer.from('fixture') }));
  const registry = new C5Registry(profiles, { discovery: async () => [], clientFactory() { throw new Error('Direct Wi-Fi is forbidden.'); } });
  const bridge = new P4Bridge({ ports: { async list() { return [{ path: 'memory-p4', usbVendorId: '303a', usbProductId: '4001' }]; }, async open() { return stream; } } });
  const server = createGatewayServer({ c5Registry: registry, p4Bridge: bridge });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1/`;
  return { stream, registry,
    async api<T>(path: string, method = 'GET', route?: string, body?: unknown, expected = 200): Promise<T> {
      const response = await fetch(base + path, { method, signal: AbortSignal.timeout(2000),
        headers: { ...(route ? { 'X-TetherBench-Transport': route } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}) },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
      const result: unknown = await response.json(); assert.equal(response.status, expected, JSON.stringify(result)); return result as T;
    },
    async close() { server.closeAllConnections(); await new Promise<void>((resolve) => server.close(() => resolve())); },
  };
}

function packet(selector: number): Buffer {
  const wire = Buffer.alloc(10); wire.writeUInt32LE(0x00504144); wire.writeUInt16LE(2, 4); wire[6] = 1; wire[9] = selector; return wire;
}

function exchange(socket: Socket, requests: Buffer[], split: boolean): Promise<Buffer[]> {
  return new Promise((resolve, reject) => {
    let data: Buffer = Buffer.alloc(0);
    const replies: Buffer[] = [];
    const cleanup = () => { clearTimeout(timer); socket.off('data', read); socket.off('error', fail); socket.off('close', closed); };
    const fail = (error: Error) => { cleanup(); reject(error); };
    const closed = () => fail(new Error('DAP connection ended before all responses arrived.'));
    const timer = setTimeout(() => fail(new Error('DAP response timed out.')), 2000);
    const read = (chunk: Buffer) => {
      try {
        data = Buffer.concat([data, chunk]); assert.ok(data.length <= requests.length * 1032);
        while (data.length >= 8) {
          assert.equal(data.readUInt32LE(), 0x00504144); assert.equal(data[6], 2); assert.equal(data[7], 0);
          const length = data.readUInt16LE(4); assert.ok(length >= 1 && length <= 1024);
          if (data.length < 8 + length) break;
          replies.push(Buffer.from(data.subarray(0, 8 + length))); data = data.subarray(8 + length);
        }
        assert.ok(replies.length <= requests.length);
        if (replies.length === requests.length) { assert.equal(data.length, 0); cleanup(); resolve(replies); }
      } catch (error) { fail(error instanceof Error ? error : new Error(String(error))); }
    };
    socket.on('data', read); socket.once('error', fail); socket.once('close', closed);
    const wire = Buffer.concat(requests);
    if (split) { socket.write(wire.subarray(0, 3)); socket.write(wire.subarray(3, 11)); socket.write(wire.subarray(11)); }
    else socket.write(wire);
  });
}

test('loopback HTTP and TCP preserve AP/STA identity, leases and ordered INFO bytes through the real P4 codec', { timeout: 10000 }, async () => {
  for (const delayed of [false, true]) {
    const f = await fixture(delayed), sockets: Socket[] = [];
    try {
      await f.api('p4/connect', 'POST', undefined, { path: 'memory-p4' }); await f.api('p4/ping', 'POST');
      for (const device of devices) {
        const detail = await f.api<ChainDetail>('c5/' + device.id, 'GET', device.route);
        validateChainPreflight(detail, device.identity, device.wireRoute === 'local');
      }
      assert.ok(f.stream.calls.every((call) => new Set<number>([OP.INFO, OP.CONFIG, OP.OTA_STATUS]).has(call.op)));
      const sessions = await Promise.all(devices.map((device) => f.api<C5Session>('c5/' + device.id + '/session', 'POST', device.route, undefined, 201)));
      assert.notEqual(sessions[0].id, sessions[1].id); assert.deepEqual(f.stream.leases, { local: 42n, peer: 77n });
      const callsBeforeWrongOwner = f.stream.calls.length;
      const wrongOwner = await f.api<{ error: { code: string } }>('c5/ap/dap', 'POST', undefined,
        { sessionId: sessions[1].id, transport: 'p4-local', data: '00f0' }, 409);
      assert.equal(wrongOwner.error.code, 'session_expired'); assert.equal(f.stream.calls.length, callsBeforeWrongOwner);
      await Promise.all(devices.map(async (device, index) => {
        const sessionId = sessions[index].id;
        await f.api('c5/' + device.id + '/session', 'POST', device.route, undefined, 409);
        const adapter = await f.api<{ port: number }>('c5/' + device.id + '/adapters', 'POST', undefined,
          { sessionId, transport: device.route, type: 'openocd' }, 201);
        const socket = connect(adapter.port, '127.0.0.1'); sockets.push(socket); socket.on('error', () => {}); await once(socket, 'connect');
        const requests = selectors.map(packet), sequential: Buffer[] = [];
        for (const request of requests) sequential.push(...await exchange(socket, [request], false));
        const pipelined = await exchange(socket, requests, true); assert.deepEqual(pipelined, sequential);
        assert.deepEqual(sequential.map((reply) => reply.subarray(8)), selectors.map((selector) => dapInfo(device.wireRoute, selector)));
        await f.api('c5/' + device.id + '/adapters/stop', 'POST', undefined, { sessionId });
        assert.deepEqual(await f.api('c5/' + device.id + '/adapters'), { adapters: [] });
        await f.api('c5/' + device.id + '/session/' + sessionId + '/renew', 'POST', device.route);
        await f.api('c5/' + device.id + '/session/' + sessionId, 'DELETE', device.route);
      }));
      for (const device of devices) {
        const calls = f.stream.calls.filter((call) => call.route === device.wireRoute);
        assert.deepEqual(calls.filter((call) => call.op === OP.DAP).map((call) => call.data), [...selectors, ...selectors].map((selector) => Buffer.from([0, selector])));
        for (const op of [OP.ACQUIRE, OP.RENEW, OP.RELEASE]) assert.equal(calls.filter((call) => call.op === op).length, 1);
        validateChainPreflight(await f.api<ChainDetail>('c5/' + device.id, 'GET', device.route), device.identity, device.wireRoute === 'local');
      }
      assert.deepEqual(f.stream.leases, { local: 0n, peer: 0n }); assert.equal(f.stream.fragments.size, 0); assert.equal(f.stream.replies.size, 0);
      assert.deepEqual(await f.api('p4/disconnect', 'POST'), { disconnected: true });
      assert.equal((await f.api<{ portOpen: boolean }>('p4')).portOpen, false); assert.equal(f.stream.isOpen, false);
    } finally { for (const socket of sockets) socket.destroy(); await f.close(); }
  }
});

test('a wrong peer identity or role is rejected before ACQUIRE and cannot affect the AP route', { timeout: 5000 }, async () => {
  for (const wrong of ['identity', 'role'] as const) {
    const f = await fixture(true, wrong);
    try {
      await f.api('p4/connect', 'POST', undefined, { path: 'memory-p4' }); await f.api('p4/ping', 'POST');
      const expected = wrong === 'identity' ? 'p4_identity_mismatch' : 'p4_route_target_mismatch';
      for (const [path, method] of [['c5/sta', 'GET'], ['c5/sta/session', 'POST']]) {
        const error = await f.api<{ error: { code: string } }>(path, method, 'p4-peer', undefined, 409); assert.equal(error.error.code, expected);
      }
      assert.ok(f.stream.calls.every((call) => call.route === 'peer' && call.op === OP.INFO));
      assert.equal(f.registry.record('sta').session, null); assert.equal(f.stream.leases.peer, 0n);
      const ap = await f.api<C5Session>('c5/ap/session', 'POST', 'p4-local', undefined, 201);
      await f.api('c5/ap/session/' + ap.id, 'DELETE', 'p4-local');
      assert.deepEqual(f.stream.leases, { local: 0n, peer: 0n });
      assert.ok(f.stream.calls.filter((call) => call.route === 'peer').every((call) => call.op === OP.INFO));
      await f.api('p4/disconnect', 'POST');
    } finally { await f.close(); }
  }
});
