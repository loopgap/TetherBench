import assert from 'node:assert/strict';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { C5Adapters } from '../apps/gateway/c5-adapters.ts';
import { handleC5 } from '../apps/gateway/c5-routes.ts';
import { C5Registry } from '../apps/gateway/c5.ts';
import type { C5Session } from '../apps/gateway/c5.ts';
import { P4Bridge } from '../apps/gateway/p4-bridge.ts';
import { OP } from '../firmware/probe-c5/tools/client.ts';

class MemoryPort extends PassThrough {
  isOpen = true;
  set(options: { dtr: boolean; rts: boolean }, done: (error: Error | null) => void): void {
    assert.deepEqual(options, { dtr: false, rts: false }); done(null);
  }
  close(done?: (error: Error | null) => void): void { this.isOpen = false; this.destroy(); done?.(null); }
}

for (const route of ['p4-local', 'p4-peer'] as const) {
  test(`${route} pin configuration rebinds a reconnected P4 before sending one write with the original lease`, async () => {
    const identity = 'c5-001122334455', wireRoute = route === 'p4-local' ? 'local' : 'peer';
    const ports: MemoryPort[] = [], calls: Array<{ connection: number; op: number; lease: bigint; data: Buffer }> = [];
    let remoteLease = 0n, connection = 0;
    const registry = new C5Registry([{ id: 'probe', name: 'Probe', identity,
      token: 'b'.repeat(64), fingerprint: 'a'.repeat(64), certificate: Buffer.from('fixture') }], {
      discovery: async () => [], clientFactory() { throw new Error('Pin recovery must not use direct Wi-Fi.'); },
    });
    clearInterval(registry.timer);
    const bridge = new P4Bridge({ ports: {
      async list() { return [{ path: 'memory-p4' }]; }, async open() { const port = new MemoryPort(); ports.push(port); return port; },
    }, createClient: () => {
      const current = ++connection; let closed = false;
      return {
        async ping() { assert.equal(closed, false); return { role: 'AP C5', linkProfile: 1, wifiReady: true, channel: 36, rssiDbm: -40 }; },
        async rpc(actualRoute, op, data, lease) {
          assert.equal(closed, false); assert.equal(actualRoute, wireRoute);
          calls.push({ connection: current, op, lease, data: Buffer.from(data) });
          if (op === OP.INFO) {
            assert.equal(lease, 0n);
            return Buffer.from(JSON.stringify({ id: identity, board: 'esp32c5-n4', version: 'fixture', idf: '6.1.1', protocol: 1,
              maxPayload: 4096, dapPacket: 1024, leaseActive: remoteLease !== 0n, allowedPins: 20, freeHeap: 1000, minHeap: 900,
              wifi: { ip: '192.168.4.2', ap: route === 'p4-local', channel: 36, rssi: -40, phy: 6, he20: true },
              otaAvailable: true, pendingBoot: false, bandStage: 0, capabilities: [] }));
          }
          if (op === OP.ACQUIRE) {
            assert.equal(lease, 0n); assert.equal(remoteLease, 0n); assert.equal(data.readUInt32LE(), 60000);
            remoteLease = 42n; const grant = Buffer.alloc(12); grant.writeBigUInt64LE(remoteLease); data.copy(grant, 8); return grant;
          }
          assert.equal(lease, 42n); assert.equal(remoteLease, 42n);
          if (op === OP.RELEASE) remoteLease = 0n;
          else assert.equal(op, OP.PINS, 'Recovery must not replay other device commands.');
          return Buffer.alloc(0);
        },
        close() { closed = true; },
      };
    } });
    const adapters = new C5Adapters(registry);
    async function dispatch<T>(method: string, action: string, body?: unknown): Promise<T> {
      let result: { status: number; value: unknown } | undefined;
      await handleC5({ request: { method, headers: { 'x-tetherbench-transport': route } } as unknown as IncomingMessage,
        response: {} as ServerResponse, pathname: '/api/v1/c5/probe/' + action, registry, adapters, p4Bridge: bridge,
        readJson: async () => body, json: (_response, status, value) => { result = { status, value }; } });
      assert.ok(result); assert.equal(result.status, action === 'session' ? 201 : 200); return result.value as T;
    }
    try {
      await bridge.connect('memory-p4'); await bridge.ping();
      const session = await dispatch<C5Session>('POST', 'session');
      const before = registry.record('probe').routed!.connectionId;
      assert.deepEqual(calls.map((call) => call.op), [OP.INFO, OP.ACQUIRE]);
      await bridge.disconnect(); await bridge.connect('memory-p4'); await bridge.ping();
      const result = await dispatch<{ data: string; byteLength: number }>('PUT', 'pins',
        { sessionId: session.id, transport: route, protocol: 1, pins: [2, 4], hz: 1000000 });
      assert.equal(result.data, ''); assert.equal(result.byteLength, 0);
      assert.deepEqual(calls.map((call) => [call.connection, call.op]), [[1, OP.INFO], [1, OP.ACQUIRE], [2, OP.INFO], [2, OP.PINS]]);
      const pinCall = calls[3]; assert.equal(pinCall.lease, 42n);
      assert.equal(pinCall.data.toString('hex'), '0102000040420f000204ffff');
      assert.equal(registry.session('probe', session.id).id, session.id); assert.equal(remoteLease, 42n);
      assert.equal(registry.record('probe').info!.id, identity); assert.equal(registry.record('probe').routed!.name, route);
      assert.ok(registry.record('probe').routed!.connectionId > before); assert.equal(registry.record('probe').connected, true);
      await dispatch('DELETE', 'session/' + session.id); assert.equal(remoteLease, 0n);
      assert.equal(calls.filter((call) => call.op === OP.RELEASE).length, 1);
      await bridge.disconnect(); assert.ok(ports.every((port) => !port.isOpen && port.destroyed));
    } finally { adapters.close(); registry.close(); await bridge.disconnect(); }
  });
}
