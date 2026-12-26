import assert from 'node:assert/strict';
import { once } from 'node:events';
import { connect } from 'node:net';
import type { Socket } from 'node:net';
import { test } from 'node:test';
import { C5Adapters } from '../apps/gateway/c5-adapters.ts';
import { C5Registry } from '../apps/gateway/c5.ts';
import type { C5ClientOptions, C5DeviceInfo, C5Profile } from '../apps/gateway/c5.ts';
import { C5Client, OP } from '../apps/gateway/c5-client.ts';

function packet(value: number): Buffer {
  const frame = Buffer.alloc(10); frame.writeUInt32LE(0x00504144); frame.writeUInt16LE(2, 4);
  frame[6] = 1; frame[8] = 0; frame[9] = value; return frame;
}

function responses(socket: Socket, count: number): Promise<number[]> {
  return new Promise((resolve, reject) => {
    let buffer = Buffer.alloc(0);
    const values: number[] = [];
    const close = () => { cleanup(); reject(new Error('DAP connection closed before all responses arrived.')); };
    const data = (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk]);
      while (buffer.length >= 8 && buffer.length >= 8 + buffer.readUInt16LE(4)) {
        assert.equal(buffer.readUInt32LE(), 0x00504144); assert.equal(buffer[6], 2);
        values.push(buffer[9]); buffer = buffer.subarray(8 + buffer.readUInt16LE(4));
      }
      if (values.length === count) { cleanup(); resolve(values); }
    };
    const cleanup = () => { socket.off('data', data); socket.off('close', close); };
    socket.on('data', data); socket.once('close', close);
  });
}

for (const count of [2, 3, 4]) test(count + ' DAP TCP adapters isolate stalls and recover without replay', { timeout: 5000 }, async (t) => {
  const ids = ['a', 'b', 'c', 'd'].slice(0, count);
  let release!: () => void, started!: () => void;
  const hold = new Promise<void>((resolve) => { release = resolve; });
  const entered = new Promise<void>((resolve) => { started = resolve; });
  const calls: Record<string, number[]> = Object.fromEntries(ids.map((id) => [id, []]));
  let failA = false;
  class Client extends C5Client {
    readonly profileId: string;
    readonly deviceNumber: number;
    constructor(options: C5ClientOptions) {
      super(options); this.profileId = options.id; this.deviceNumber = ids.indexOf(options.id) + 1;
    }
    override async info(): Promise<C5DeviceInfo> {
      return { id: 'c5-' + String(this.deviceNumber).padStart(12, '0'), board: 'esp32c5-n4', version: 'test', idf: '6.1.1',
        protocol: 1, maxPayload: 4096, dapPacket: 1024, leaseActive: this.lease !== 0n, allowedPins: 0, freeHeap: 1000, minHeap: 900,
        wifi: { ip: this.host, ap: false, channel: 36, rssi: -40, phy: 6, he20: true }, otaAvailable: true,
        pendingBoot: false, bandStage: 0, capabilities: [] };
    }
    override async acquire(): Promise<void> { this.lease = BigInt(this.deviceNumber); }
    override async renew(): Promise<void> {}
    override async release(): Promise<void> { this.lease = 0n; }
    override async rpc(op: number, data = Buffer.alloc(0), lease = this.lease): Promise<Buffer> {
      if (op === OP.OTA_STATUS) return Buffer.alloc(28);
      assert.equal(lease, this.lease);
      assert.equal(op, OP.DAP); calls[this.profileId].push(data[1]);
      if (this.profileId === 'a' && data[1] === 1) { started(); await hold; }
      if (this.profileId === 'a' && failA) throw new Error('Injected loss after a command was sent.');
      return Buffer.from(data);
    }
  }
  const profiles: C5Profile[] = ids.map((id, index) => ({ id, name: id, host: '192.168.4.' + (index + 2),
    fingerprint: 'a'.repeat(64), token: 'b'.repeat(64), certificate: Buffer.from('fixture') }));
  const registry = new C5Registry(profiles, { discovery: async () => [], clientFactory: (options) => new Client(options) });
  const adapters = new C5Adapters(registry), sockets: Socket[] = [];
  t.after(() => { release(); for (const socket of sockets) socket.destroy(); adapters.close(); registry.close(); });
  await registry.refresh();
  const sessions = await Promise.all(ids.map((id) => registry.acquire(id)));
  const [a] = sessions;
  const ports = await Promise.all(ids.map((id, i) => adapters.start(id, sessions[i].id, 'openocd')));
  async function open(port: number) {
    const socket = connect(port, '127.0.0.1'); sockets.push(socket); socket.on('error', () => {});
    await once(socket, 'connect'); return socket;
  }
  const [socketA, ...others] = await Promise.all(ports.map(({ port }) => open(port)));
  const firstA = responses(socketA, 2); socketA.write(Buffer.concat([packet(1), packet(2)])); await entered;
  await Promise.all(others.map(async (socket, i) => {
    const values = Array.from({ length: 8 }, (_, index) => (i + 1) * 10 + index);
    const replies = responses(socket, values.length); socket.write(Buffer.concat(values.map(packet)));
    assert.deepEqual(await replies, values);
    assert.deepEqual(calls[ids[i + 1]], values);
  }));
  assert.deepEqual(calls.a, [1]);
  release(); assert.deepEqual(await firstA, [1, 2]);

  failA = true;
  const closed = new Promise<void>((resolve) => socketA.once('close', () => resolve()));
  socketA.write(packet(3)); await closed;
  assert.equal(registry.record('a').connected, false);
  adapters.sweep(); assert.equal(adapters.list('a').length, 0);
  await Promise.all(others.map(async (socket, i) => {
    const id = ids[i + 1], value = (i + 1) * 10 + 8;
    assert.equal(registry.record(id).connected, true);
    assert.equal(adapters.list(id).length, 1);
    const reply = responses(socket, 1); socket.write(packet(value)); assert.deepEqual(await reply, [value]);
    assert.equal(calls[id].length, 9);
  }));

  failA = false; await registry.refresh();
  assert.equal(registry.record('a').connected, true);
  assert.equal(registry.session('a', a.id).id, a.id);
  assert.deepEqual(calls.a, [1, 2, 3]);
  assert.equal(adapters.list('a').length, 0, 'Recovery must not publish a new debugger listener without an explicit start.');
  const recovered = await adapters.start('a', a.id, 'openocd'), recoveredSocket = await open(recovered.port);
  const recoveredReply = responses(recoveredSocket, 1); recoveredSocket.write(packet(4));
  assert.deepEqual(await recoveredReply, [4]);
  assert.deepEqual(calls.a, [1, 2, 3, 4]);
});
