import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { Duplex } from 'node:stream';
import { test } from 'node:test';
import { P4LinkError, P4TblkClient, decodeTblkFrame, encodeTblkFrame } from '../apps/gateway/p4-tblk.ts';
import { encodeFrame, OP, ProbeError } from '../apps/gateway/c5-client.ts';

class FakeP4 extends Duplex {
  readonly fragments = new Map<number, Buffer>();
  readonly rpcReplies = new Map<number, Buffer>();
  writes = 0;
  active = 0;
  maxActive = 0;
  linkStatus = 0;
  rpcStatus = 0;
  mismatchRpcId = false;
  dropNext = false;
  corruptNext = false;
  responseData = Buffer.from('response');
  readOffsets: number[] = [];
  cancelled: number[] = [];
  readonly requests: ReturnType<typeof decodeTblkFrame>[] = [];
  rpcDispatches = 0;
  responseOverride?: (request: ReturnType<typeof decodeTblkFrame>) => Buffer | undefined;

  constructor() { super({ objectMode: false }); }

  _read(): void {}

  _write(chunk: Buffer, _encoding: BufferEncoding, callback: (error?: Error | null) => void): void {
    this.writes++;
    this.active++; this.maxActive = Math.max(this.maxActive, this.active);
    let response: Buffer | null = null;
    try {
      const request = decodeTblkFrame(Buffer.from(chunk));
      this.requests.push(request);
      response = this.responseOverride?.(request) ?? this.respond(request);
    }
    catch (error) { this.active--; callback(error instanceof Error ? error : new Error(String(error))); return; }
    callback();
    if (this.dropNext) { this.dropNext = false; this.active--; return; }
    if (!response) { this.active--; return; }
    if (this.corruptNext) { this.corruptNext = false; response[1020] ^= 0xff; }
    const segments = [1, 3, 31, 510, 7, 1024], parts: Buffer[] = [];
    let offset = 0, index = 0;
    while (offset < response.length) {
      const size = segments[index++ % segments.length]; parts.push(response.subarray(offset, offset + size)); offset += size;
    }
    let remaining = parts.length;
    for (const part of parts) setTimeout(() => {
      if (this.destroyed) return;
      this.push(part);
      if (--remaining === 0) this.active--;
    }, 1);
  }

  private respond(request: ReturnType<typeof decodeTblkFrame>): Buffer | null {
    const reply = (op: number, sequence: number, total: number, offset: number, data: Buffer = Buffer.alloc(0), status = 0) =>
      encodeTblkFrame({ op, flags: 0x8000 | status, sequence, total, offset, data });
    if (request.op === 1) {
      return reply(1, request.sequence, 8, 0, Buffer.from([1, 1, 1, 11, 216, 0, 0, 0]), this.linkStatus);
    }
    if (request.op === 2 || request.op === 3) {
      if (this.rpcReplies.size && !this.rpcReplies.has(request.sequence)) return reply(request.op, request.sequence, request.total, 0, Buffer.alloc(0), 2);
      const current = this.fragments.get(request.sequence) ?? Buffer.alloc(request.total);
      request.data.copy(current, request.offset); this.fragments.set(request.sequence, current);
      if (request.offset + request.data.length === request.total) {
        this.rpcDispatches++;
        const rpc = current;
        assert.equal(rpc.toString('ascii', 0, 4), 'TBC5');
        const op = rpc[5], id = rpc.readUInt32LE(8), lease = rpc.readBigUInt64LE(16);
        this.rpcReplies.set(request.sequence, encodeFrame(op, this.mismatchRpcId ? (id + 1) >>> 0 : id, lease, this.responseData, 0x8000 | this.rpcStatus));
      }
      return reply(request.op, request.sequence, request.total, request.offset + request.data.length);
    }
    if (request.op === 4) {
      this.readOffsets.push(request.offset);
      const result = this.rpcReplies.get(request.sequence);
      if (!result) return reply(4, request.sequence, 0, request.offset, Buffer.alloc(0), 6);
      return reply(4, request.sequence, result.length, request.offset, result.subarray(request.offset, request.offset + 1000));
    }
    if (request.op === 5) {
      this.cancelled.push(request.sequence);
      this.rpcReplies.delete(request.sequence);
      return reply(5, request.sequence, 0, 0);
    }
    return reply(request.op, request.sequence, 0, 0);
  }
}

class StalledWriteP4 extends Duplex {
  readonly writes: Buffer[] = [];

  constructor() { super({ objectMode: false }); }

  _read(): void {}

  _write(chunk: Buffer, _encoding: BufferEncoding, _callback: (error?: Error | null) => void): void {
    this.writes.push(Buffer.from(chunk));
  }
}

test('TBLK codec matches the shared byte-level golden vector', () => {
  const vector = JSON.parse(readFileSync(new URL('../contracts/test-vectors/tblk.json', import.meta.url), 'utf8')) as {
    frame: Omit<ReturnType<typeof decodeTblkFrame>, 'data'>; dataHex: string; crc32: string; wireHex: string;
  };
  const frame = { ...vector.frame, data: Buffer.from(vector.dataHex, 'hex') };
  const expected = Buffer.from(vector.wireHex, 'hex');
  assert.equal(expected.length, 1024);
  assert.equal(expected.readUInt32LE(1020), Number.parseInt(vector.crc32, 16));
  assert.deepEqual(encodeTblkFrame(frame), expected);
  assert.deepEqual(decodeTblkFrame(expected), frame);
});

test('TBLK codec follows the shared fixed frame contract and accepts offset READ requests', () => {
  const wire = encodeTblkFrame({ op: 4, flags: 0, sequence: 7, total: 0, offset: 1000, data: Buffer.alloc(0) });
  assert.equal(wire.length, 1024); assert.equal(wire.toString('ascii', 0, 4), 'TBLK');
  assert.deepEqual(decodeTblkFrame(wire), { op: 4, flags: 0, sequence: 7, total: 0, offset: 1000, data: Buffer.alloc(0) });
  assert.throws(() => decodeTblkFrame(Buffer.alloc(1024)), { code: 'p4_frame_invalid' });
  const corrupt = Buffer.from(wire); corrupt[1020] ^= 1;
  assert.throws(() => decodeTblkFrame(corrupt), { code: 'p4_frame_invalid' });
  const padding = Buffer.from(encodeTblkFrame({ op: 1, flags: 0, sequence: 7, total: 0, offset: 0, data: Buffer.alloc(0) }));
  padding[24] = 1; padding.writeUInt32LE(0, 1020);
  assert.throws(() => decodeTblkFrame(padding), { code: 'p4_frame_invalid' });
});

test('P4 TBLK ping validates AP role, active profile, Wi-Fi and signed RSSI', async () => {
  const stream = new FakeP4(), client = new P4TblkClient(stream);
  try { assert.deepEqual(await client.ping(), { role: 'AP C5', linkProfile: 1, wifiReady: true, channel: 11, rssiDbm: -40 }); }
  finally { client.close(); }
  const invalid = new FakeP4(); invalid.linkStatus = 3;
  const offline = new P4TblkClient(invalid);
  try { await assert.rejects(offline.ping(), { code: 'p4_link_offline', outcomeUnknown: false }); }
  finally { offline.close(); }
});

test('RPC fragments writes, reads a 4096-byte response, and validates the C5 response', async () => {
  const stream = new FakeP4(), client = new P4TblkClient(stream), payload = Buffer.from([0, 0xf0]);
  stream.responseData = Buffer.alloc(4096, 0xa5);
  try {
    const result = await client.rpc('peer', OP.DAP, payload, 42n);
    assert.equal(result.length, 4096); assert.ok(result.every((byte) => byte === 0xa5));
    assert.deepEqual(stream.readOffsets, [0, 1000, 2000, 3000, 4000]);
    assert.equal(stream.maxActive, 1);
    const c5 = stream.fragments.values().next().value as Buffer;
    assert.equal(c5.length, 26); assert.equal(c5[5], OP.DAP); assert.equal(c5.readBigUInt64LE(16), 42n);
  } finally { client.close(); }
});

test('a CDC write callback timeout is reported as unknown and never replays the RPC', async () => {
  const stream = new StalledWriteP4(), client = new P4TblkClient(stream, { timeoutMs: 100 });
  try {
    await assert.rejects(client.rpc('local', OP.DAP, Buffer.from([0, 0xf0]), 7n),
      (error: unknown) => error instanceof P4LinkError && error.code === 'p4_timeout' && error.outcomeUnknown);
    assert.equal(stream.writes.length, 1);
    assert.equal(decodeTblkFrame(stream.writes[0]).op, 2);
    assert.equal(stream.destroyed, true);
  } finally { client.close(); }
});

for (const route of ['local', 'peer'] as const) for (const payloadSize of [2, 4096]) for (const source of ['p4', 'ap'] as const) {
  test(`${route} ${payloadSize}-byte RPC rejects canonical ${source} final WRITE OFFLINE before dispatch without an unknown result`, async () => {
    const stream = new FakeP4(), client = new P4TblkClient(stream);
    stream.responseOverride = (request) => {
      if ((request.op !== 2 && request.op !== 3) || request.offset + request.data.length !== request.total) return;
      const total = source === 'p4' ? 0 : request.total;
      return encodeTblkFrame({ ...request, flags: 0x8003, total, offset: total, data: Buffer.alloc(0) });
    };
    try {
      await assert.rejects(client.rpc(route, OP.DAP, Buffer.alloc(payloadSize, 0x5a), 7n),
        { code: 'p4_link_offline', outcomeUnknown: false });
      assert.equal(stream.rpcDispatches, 0);
      assert.equal(stream.rpcReplies.size, 0);
      assert.equal(stream.requests.length, Math.ceil((24 + payloadSize) / 1000));
      assert.ok(stream.requests.every((request) => request.op === (route === 'local' ? 2 : 3)));
      assert.equal(new Set(stream.requests.map((request) => request.sequence)).size, 1);
    } finally { client.close(); }
  });
}

for (const op of [4, 5]) {
  test(`${op === 4 ? 'READ' : 'CANCEL'} OFFLINE keeps the dispatched RPC outcome unknown without replay`, async () => {
    const stream = new FakeP4(), client = new P4TblkClient(stream);
    stream.responseOverride = (request) => request.op === op
      ? encodeTblkFrame({ ...request, flags: 0x8003, total: 0, offset: 0, data: Buffer.alloc(0) }) : undefined;
    try {
      await assert.rejects(client.rpc('peer', OP.DAP, Buffer.from([0, 0xf0]), 7n),
        { code: 'p4_link_offline', outcomeUnknown: true });
      assert.equal(stream.rpcDispatches, 1);
      assert.equal(stream.rpcReplies.size, 1);
      assert.deepEqual(stream.requests.map((request) => request.op), op === 4 ? [3, 4] : [3, 4, 5]);
    } finally { client.close(); }
  });
}

for (const status of [4, 7]) for (const source of ['p4', 'ap'] as const) {
  test(`canonical ${source} final WRITE ${status === 4 ? 'TIMEOUT' : 'IO'} remains unknown without replay`, async () => {
    const stream = new FakeP4(), client = new P4TblkClient(stream);
    stream.responseOverride = (request) => {
      const total = source === 'p4' ? 0 : request.total;
      return encodeTblkFrame({ ...request, flags: 0x8000 | status, total, offset: total, data: Buffer.alloc(0) });
    };
    try {
      await assert.rejects(client.rpc('peer', OP.DAP, Buffer.from([0, 0xf0]), 7n),
        { code: status === 4 ? 'p4_link_timeout' : 'p4_link_io', outcomeUnknown: true });
      assert.equal(stream.requests.length, 1);
      assert.equal(stream.rpcDispatches, 0);
    } finally { client.close(); }
  });
}

for (const shape of ['data', 'offset', 'total', 'crc', 'opcode', 'sequence'] as const) {
  test(`final WRITE OFFLINE with invalid ${shape} remains unknown without replay`, async () => {
    const stream = new FakeP4(), client = new P4TblkClient(stream);
    stream.responseOverride = (request) => {
      const response = encodeTblkFrame({ ...request, flags: 0x8003,
        op: shape === 'opcode' ? 2 : request.op,
        sequence: shape === 'sequence' ? (request.sequence % 0xffffffff) + 1 : request.sequence,
        total: shape === 'data' ? 1 : shape === 'total' ? request.total - 1 : request.total,
        offset: shape === 'data' || shape === 'offset' ? 0 : shape === 'total' ? request.total - 1 : request.total,
        data: shape === 'data' ? Buffer.from([1]) : Buffer.alloc(0) });
      if (shape === 'crc') response[1020] ^= 1;
      return response;
    };
    try {
      await assert.rejects(client.rpc('peer', OP.DAP, Buffer.from([0, 0xf0]), 7n),
        { code: shape === 'crc' ? 'p4_frame_invalid' : shape === 'opcode' || shape === 'sequence' ? 'p4_response_mismatch' : 'p4_link_offline', outcomeUnknown: true });
      assert.equal(stream.requests.length, 1);
      assert.equal(stream.rpcDispatches, 0);
    } finally { client.close(); }
  });
}

test('one CDC client serializes concurrent P4 operations', async () => {
  const stream = new FakeP4(), client = new P4TblkClient(stream);
  try {
    const [first, second] = await Promise.all([client.ping(), client.ping()]);
    assert.equal(first.channel, 11); assert.equal(second.channel, 11); assert.equal(stream.maxActive, 1);
  } finally { client.close(); }
});

test('P4 queue rejects its seventeenth operation without a write and recovers after draining', async () => {
  const stream = new FakeP4(), client = new P4TblkClient(stream);
  try {
    const results = await Promise.allSettled(Array.from({ length: 17 }, () => client.ping()));
    for (const result of results.slice(0, 16)) {
      assert.equal(result.status, 'fulfilled');
      if (result.status === 'fulfilled') assert.equal(result.value.channel, 11);
    }
    const overflow = results[16];
    assert.equal(overflow.status, 'rejected');
    if (overflow.status === 'rejected') {
      assert.ok(overflow.reason instanceof P4LinkError);
      assert.equal(overflow.reason.code, 'p4_queue_full');
      assert.equal(overflow.reason.outcomeUnknown, false);
    }
    assert.equal(stream.writes, 16);
    assert.equal(stream.maxActive, 1);
    assert.equal((await client.ping()).channel, 11);
    assert.equal(stream.writes, 17);
  } finally { client.close(); }
});

test('an aborted queued RPC writes nothing and keeps the P4 stream usable', async () => {
  const stream = new FakeP4(), client = new P4TblkClient(stream), controller = new AbortController();
  const reason = new Error('Adapter stopped'); controller.abort(reason);
  try {
    await assert.rejects(client.rpc('peer', OP.DAP, Buffer.from([0, 0xf0]), 42n, controller.signal), (error: unknown) => error === reason);
    assert.equal(stream.fragments.size, 0); assert.equal(stream.cancelled.length, 0);
    assert.equal((await client.ping()).channel, 11); assert.equal(stream.destroyed, false);
  } finally { client.close(); }
});

test('aborting after the first fragment still receives the original RPC result without replay', async () => {
  const stream = new FakeP4(), client = new P4TblkClient(stream), controller = new AbortController();
  const payload = Buffer.alloc(4096, 0x5a); stream.responseData = Buffer.alloc(4096, 0xa5);
  stream.once('data', () => controller.abort(new Error('Adapter stopped after transmission began')));
  try {
    assert.deepEqual(await client.rpc('peer', OP.DAP, payload, 42n, controller.signal), stream.responseData);
    assert.equal(controller.signal.aborted, true); assert.equal(stream.fragments.size, 1);
    assert.deepEqual([...stream.fragments.values()][0].subarray(24), payload);
    assert.equal(stream.cancelled.length, 1); assert.equal(stream.rpcReplies.size, 0);
    assert.equal((await client.ping()).channel, 11); assert.equal(stream.destroyed, false);
  } finally { client.close(); }
});

test('RPC releases the AP result cache before a second transaction, including rejected C5 operations', async () => {
  const stream = new FakeP4(), client = new P4TblkClient(stream);
  try {
    assert.deepEqual(await client.rpc('local', OP.DAP, Buffer.from([0, 0xf0]), 7n), stream.responseData);
    assert.deepEqual(await client.rpc('peer', OP.DAP, Buffer.from([0, 0xf0]), 8n), stream.responseData);
    stream.rpcStatus = 4;
    await assert.rejects(client.rpc('peer', OP.DAP, Buffer.from([0, 0xf0]), 8n), (error: unknown) => error instanceof ProbeError && error.status === 4);
    assert.equal(stream.cancelled.length, 3);
    assert.equal(stream.rpcReplies.size, 0);
    assert.equal(new Set(stream.cancelled).size, 3);
  } finally { client.close(); }
});

test('a mismatched inner C5 response reports an unknown result after releasing its AP cache', async () => {
  const stream = new FakeP4(), client = new P4TblkClient(stream); stream.mismatchRpcId = true;
  try {
    await assert.rejects(client.rpc('peer', OP.DAP, Buffer.from([0, 0xf0]), 8n),
      (error: unknown) => error instanceof P4LinkError && error.code === 'p4_rpc_response_invalid' && error.outcomeUnknown);
    assert.equal(stream.cancelled.length, 1); assert.equal(stream.rpcReplies.size, 0);
  } finally { client.close(); }
});

test('bad C5 status becomes ProbeError and a lost final response is never replayed', async () => {
  const rejectedStream = new FakeP4(), rejected = new P4TblkClient(rejectedStream);
  rejectedStream.rpcStatus = 3;
  try { await assert.rejects(rejected.rpc('local', OP.DAP, Buffer.from([0, 0xf0]), 7n), (error: unknown) => error instanceof ProbeError && error.status === 3); }
  finally { rejected.close(); }

  const droppedStream = new FakeP4(), dropped = new P4TblkClient(droppedStream, { timeoutMs: 100 });
  droppedStream.dropNext = true;
  try {
    await assert.rejects(dropped.rpc('local', OP.DAP, Buffer.from([0, 0xf0]), 7n), (error: unknown) => error instanceof P4LinkError && error.code === 'p4_timeout' && error.outcomeUnknown);
    assert.equal(droppedStream.fragments.size, 1);
    assert.equal(droppedStream.rpcDispatches, 1); assert.equal(droppedStream.requests.length, 1);
  } finally { dropped.close(); }
});
