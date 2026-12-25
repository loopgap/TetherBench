import assert from 'node:assert/strict';
import { once } from 'node:events';
import { connect, Socket } from 'node:net';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { test } from 'node:test';
import { startDapTcp } from '../apps/gateway/c5-adapters.ts';

function frame(payload: Buffer, kind = 1): Buffer {
  const header = Buffer.alloc(8);
  header.writeUInt32LE(0x00504144); header.writeUInt16LE(payload.length, 4); header[6] = kind;
  return Buffer.concat([header, payload]);
}
const response = (payload: Buffer): Buffer => Buffer.from([...payload].reverse().map((byte) => byte ^ 0xa5));
const packets = Array.from({ length: 12 }, (_, index) => Buffer.from(Array.from(
  { length: [1, 2, 1023, 1024][index % 4] }, (_, offset) => (index * 31 + offset * 17) & 255)));

async function open(port: number): Promise<Socket> {
  const socket = connect(port, '127.0.0.1'); socket.setNoDelay(true); socket.on('error', () => {});
  try { await once(socket, 'connect'); return socket; }
  catch (error) { socket.destroy(); throw error; }
}
function write(socket: Socket, bytes: Buffer): Promise<void> {
  return new Promise((resolve, reject) => socket.write(bytes, (error) => error ? reject(error) : resolve()));
}
async function receive(socket: Socket, count: number): Promise<Buffer> {
  const parts: Buffer[] = []; let received = 0;
  while (received < count) {
    const available = Math.min(count - received, socket.readableLength);
    const part: Buffer | null = available ? socket.read(available) : null;
    if (part) { parts.push(part); received += part.length; }
    else {
      if (socket.destroyed || socket.readableEnded) throw new Error('DAP TCP disconnected before its complete response.');
      await once(socket, 'readable', { signal: AbortSignal.timeout(3000) });
    }
  }
  return Buffer.concat(parts);
}

for (const completion of ['resolved', 'deferred', 'alternating'] as const) {
  test('DAP TCP preserves every byte and request order with ' + completion + ' completion', { timeout: 5000 }, async (t) => {
    const seen: Buffer[] = []; let active = 0, maximumActive = 0;
    const adapter = await startDapTcp((payload) => {
      const index = seen.length; seen.push(Buffer.from(payload)); active++; maximumActive = Math.max(maximumActive, active);
      const result = response(payload);
      if (completion === 'resolved' || completion === 'alternating' && index % 2 === 0) { active--; return Promise.resolve(result); }
      return nextTurn().then(() => { active--; return result; });
    });
    t.after(() => adapter.close());
    const socket = await open(adapter.port);
    try {
      for (const payload of packets.slice(0, 4)) {
        const wire = frame(payload);
        const ends = [...new Set([1, 7, 8, wire.length - 1, wire.length])].sort((a, b) => a - b);
        let offset = 0;
        for (const end of ends) { await write(socket, wire.subarray(offset, end)); offset = end; await nextTurn(); }
        const expected = frame(response(payload), 2);
        assert.deepEqual(await receive(socket, expected.length), expected);
      }
      const combined = packets.slice(4, 8);
      await write(socket, Buffer.concat(combined.map((payload) => frame(payload))));
      const combinedResponse = Buffer.concat(combined.map((payload) => frame(response(payload), 2)));
      assert.deepEqual(await receive(socket, combinedResponse.length), combinedResponse);

      const concurrent = packets.slice(8);
      await Promise.all(concurrent.map((payload) => write(socket, frame(payload))));
      const concurrentResponse = Buffer.concat(concurrent.map((payload) => frame(response(payload), 2)));
      assert.deepEqual(await receive(socket, concurrentResponse.length), concurrentResponse);
      assert.deepEqual(seen, packets);
      assert.equal(maximumActive, 1); assert.equal(active, 0);
    } finally { socket.destroy(); adapter.close(); }
  });
}

test('DAP TCP clears the partial frame timeout during a command and rearms it for the next fragment', { timeout: 5000 }, async (t) => {
  let peer!: Socket, timeoutDuringCommand: number | undefined;
  const adapter = await startDapTcp(async (payload) => {
    timeoutDuringCommand = peer.timeout;
    return response(payload);
  });
  t.after(() => adapter.close());
  let armed!: (socket: Socket) => void;
  const original = Socket.prototype.setTimeout;
  t.mock.method(Socket.prototype, 'setTimeout', function (this: Socket, ...args: Parameters<Socket['setTimeout']>) {
    const result = Reflect.apply(original, this, args);
    if (this.localPort === adapter.port && args[0] === 10000) armed(this);
    return result;
  });
  const socket = await open(adapter.port);
  t.after(() => socket.destroy());
  const wire = frame(packets[1]);
  const partial = new Promise<Socket>((resolve) => { armed = resolve; });
  await write(socket, wire.subarray(0, 5));
  peer = await partial;
  await write(socket, wire.subarray(5));
  assert.deepEqual(await receive(socket, wire.length), frame(response(packets[1]), 2));
  assert.equal(timeoutDuringCommand, 0);

  const next = new Promise<Socket>((resolve) => { armed = resolve; });
  await write(socket, wire.subarray(0, 9));
  assert.equal((await next).timeout, 10000);
  const closed = once(socket, 'close');
  peer.emit('timeout');
  await closed;
});

for (const failure of ['throw', 'reject', 'empty', 'oversized'] as const) {
  test('DAP TCP discards queued commands after ' + failure + ' and accepts a fresh connection', { timeout: 5000 }, async (t) => {
    const seen: Buffer[] = [];
    const adapter = await startDapTcp((payload) => {
      seen.push(Buffer.from(payload));
      if (seen.length > 1) return Promise.resolve(response(payload));
      if (failure === 'throw') throw new Error('Transport stopped.');
      if (failure === 'reject') return Promise.reject(new Error('Transport failed.'));
      return Promise.resolve(Buffer.alloc(failure === 'empty' ? 0 : 1025));
    });
    t.after(() => adapter.close());
    let socket = await open(adapter.port);
    try {
      let received = 0; socket.on('data', (bytes: Buffer) => { received += bytes.length; });
      const closed = once(socket, 'close');
      await write(socket, Buffer.concat([frame(packets[0]), frame(packets[1])])); await closed;
      assert.deepEqual(seen, [packets[0]]); assert.equal(received, 0);

      socket = await open(adapter.port); await write(socket, frame(packets[2]));
      const expected = frame(response(packets[2]), 2);
      assert.deepEqual(await receive(socket, expected.length), expected);
      assert.deepEqual(seen, [packets[0], packets[2]]);
    } finally { socket.destroy(); adapter.close(); }
  });
}

test('DAP TCP rejects each malformed header before invoking its command and remains reconnectable', { timeout: 5000 }, async (t) => {
  const seen: Buffer[] = [];
  const adapter = await startDapTcp((payload) => { seen.push(Buffer.from(payload)); return Promise.resolve(response(payload)); });
  t.after(() => adapter.close());
  let socket: Socket | undefined;
  try {
    for (const invalidate of [
      (wire: Buffer) => { wire[0] ^= 1; },
      (wire: Buffer) => wire.writeUInt16LE(0, 4),
      (wire: Buffer) => wire.writeUInt16LE(1025, 4),
      (wire: Buffer) => { wire[6] = 2; },
      (wire: Buffer) => { wire[7] = 1; },
    ]) {
      socket = await open(adapter.port); const closed = once(socket, 'close');
      const invalid = frame(packets[0]); invalidate(invalid);
      await write(socket, Buffer.concat([invalid, frame(packets[1])])); await closed;
      assert.deepEqual(seen, []);
    }
    socket = await open(adapter.port); await write(socket, frame(packets[3]));
    const expected = frame(response(packets[3]), 2);
    assert.deepEqual(await receive(socket, expected.length), expected); assert.deepEqual(seen, [packets[3]]);
  } finally { socket?.destroy(); adapter.close(); }
});

test('DAP TCP does not replay buffered commands after a disconnect during an in-flight request', { timeout: 5000 }, async (t) => {
  const seen: Buffer[] = [];
  let entered!: () => void, release!: () => void, finished!: () => void;
  const started = new Promise<void>((resolve) => { entered = resolve; });
  const pending = new Promise<void>((resolve) => { release = resolve; });
  const completed = new Promise<void>((resolve) => { finished = resolve; });
  const adapter = await startDapTcp(async (payload) => {
    seen.push(Buffer.from(payload));
    if (seen.length === 1) { entered(); await pending; finished(); }
    return response(payload);
  });
  t.after(() => { release(); adapter.close(); });
  let socket = await open(adapter.port);
  try {
    await write(socket, Buffer.concat([frame(packets[0]), frame(packets[1])])); await started;
    const closed = once(socket, 'close'); socket.resetAndDestroy(); await closed;
    const deadline = performance.now() + 1500;
    while (adapter.connected && performance.now() < deadline) await nextTurn();
    assert.equal(adapter.connected, false);
    release(); await completed; await nextTurn();
    assert.deepEqual(seen, [packets[0]]);

    socket = await open(adapter.port); await write(socket, frame(packets[2]));
    const expected = frame(response(packets[2]), 2);
    assert.deepEqual(await receive(socket, expected.length), expected);
    assert.deepEqual(seen, [packets[0], packets[2]]);
  } finally { release(); socket.destroy(); adapter.close(); }
});

test('DAP TCP observes FIN behind additional input while a pipelined command is pending', { timeout: 5000 }, async () => {
  const seen: Buffer[] = [];
  let entered!: () => void, release!: () => void;
  const started = new Promise<void>((resolve) => { entered = resolve; });
  const pending = new Promise<void>((resolve) => { release = resolve; });
  const adapter = await startDapTcp(async (payload) => {
    seen.push(payload);
    entered();
    await pending;
    return response(payload);
  });
  const socket = await open(adapter.port);
  try {
    await write(socket, Buffer.concat([frame(packets[0]), frame(packets[1])]));
    await started;
    const closed = once(socket, 'close', { signal: AbortSignal.timeout(1500) });
    socket.end(frame(packets[2]));
    try { await closed; }
    finally {
      release(); await nextTurn();
      assert.deepEqual(seen.map((payload) => payload[0]), [packets[0][0]]);
    }
  } finally { release(); socket.destroy(); adapter.close(); }
});

test('DAP TCP listener shutdown discards buffered commands after an in-flight request completes', { timeout: 5000 }, async (t) => {
  const seen: Buffer[] = [];
  let entered!: () => void, release!: () => void;
  const started = new Promise<void>((resolve) => { entered = resolve; });
  const pending = new Promise<void>((resolve) => { release = resolve; });
  const adapter = await startDapTcp(async (payload) => { seen.push(Buffer.from(payload)); entered(); await pending; return response(payload); });
  t.after(() => { release(); adapter.close(); });
  const socket = await open(adapter.port);
  try {
    await write(socket, Buffer.concat([frame(packets[0]), frame(packets[1])])); await started;
    const closed = once(socket, 'close'); adapter.close(); await closed;
    release(); await nextTurn(); assert.deepEqual(seen, [packets[0]]);
  } finally { release(); socket.destroy(); adapter.close(); }
});

test('DAP TCP preserves a full bounded input queue across fragmented reads during an in-flight request', { timeout: 10000 }, async (t) => {
  const queued = Array.from({ length: 16 }, (_, index) => Buffer.alloc(1024, index + 1));
  const queuedWire = Buffer.concat(queued.map((payload) => frame(payload)));
  const seen: Buffer[] = [];
  let entered!: () => void, release!: () => void, queueRead!: () => void;
  const started = new Promise<void>((resolve) => { entered = resolve; });
  const pending = new Promise<void>((resolve) => { release = resolve; });
  const fullQueueRead = new Promise<void>((resolve) => { queueRead = resolve; });
  const adapter = await startDapTcp(async (payload) => {
    seen.push(Buffer.from(payload));
    if (seen.length === 1) { entered(); await pending; }
    return response(payload);
  });
  t.after(() => { release(); adapter.close(); });

  const originalRead = Socket.prototype.read;
  let collectingQueue = false, bytesReadWhilePending = 0;
  t.mock.method(Socket.prototype, 'read', function (this: Socket, ...args: Parameters<Socket['read']>) {
    const isAcceptedSocket = this.localPort === adapter.port;
    const chunkSize = isAcceptedSocket
      ? collectingQueue ? Math.max(1, Math.min(32, this.readableLength)) : 13
      : args[0];
    const bytes = Reflect.apply(originalRead, this, [chunkSize]) as Buffer | null;
    if (isAcceptedSocket && collectingQueue && bytes) {
      bytesReadWhilePending += bytes.length;
      if (bytesReadWhilePending === queuedWire.length) queueRead();
      if (this.readableLength) queueMicrotask(() => { if (!this.destroyed && this.readableLength) this.emit('readable'); });
    }
    return bytes;
  });

  const socket = await open(adapter.port);
  t.after(() => socket.destroy());
  try {
    await write(socket, Buffer.concat([frame(packets[0]), queuedWire.subarray(0, 4)]));
    await started;
    collectingQueue = true;
    bytesReadWhilePending = 4;
    await write(socket, queuedWire.subarray(4));
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([fullQueueRead, new Promise<never>((_, reject) => { timeout = setTimeout(() => reject(new Error('The complete bounded DAP input queue was not read.')), 5000); })]);
    } finally { if (timeout) clearTimeout(timeout); }
    assert.equal(bytesReadWhilePending, 16 * 1032);
    assert.deepEqual(seen, [packets[0]]);

    release();
    const expected = Buffer.concat([frame(response(packets[0]), 2), ...queued.map((payload) => frame(response(payload), 2))]);
    assert.deepEqual(await receive(socket, expected.length), expected);
    assert.deepEqual(seen, [packets[0], ...queued]);
  } finally { release(); socket.destroy(); adapter.close(); }
});

test('DAP TCP disconnects when input exceeds its bounded queue during an in-flight request', { timeout: 5000 }, async (t) => {
  let entered!: () => void, release!: () => void;
  const started = new Promise<void>((resolve) => { entered = resolve; });
  const pending = new Promise<void>((resolve) => { release = resolve; });
  const adapter = await startDapTcp(async () => { entered(); await pending; return Buffer.from([0]); });
  t.after(() => { release(); adapter.close(); });
  const socket = await open(adapter.port);
  t.after(() => socket.destroy());
  try {
    await write(socket, frame(Buffer.from([1])));
    await started;
    const closed = once(socket, 'close');
    await write(socket, Buffer.concat([Buffer.alloc(16 * 1032, 0x44), Buffer.from([0x45])]));
    await closed;
  } finally { release(); socket.destroy(); adapter.close(); }
});

for (const completion of ['drain', 'close', 'error', 'stop', 'timeout'] as const) {
  test('DAP TCP waits for response backpressure until ' + completion, { timeout: 5000 }, async (t) => {
    const seen: Buffer[] = [];
    let blocked!: Socket, entered!: () => void;
    const waiting = new Promise<void>((resolve) => { entered = resolve; });
    const adapter = await startDapTcp(async (payload) => { seen.push(Buffer.from(payload)); return response(payload); });
    t.after(() => adapter.close());
    const originalWrite = Socket.prototype.write;
    t.mock.method(Socket.prototype, 'write', function (this: Socket, ...args: Parameters<Socket['write']>) {
      const accepted = Reflect.apply(originalWrite, this, args) as boolean;
      if (this.localPort === adapter.port && !blocked) {
        blocked = this; entered(); return false;
      }
      return accepted;
    });
    const socket = await open(adapter.port);
    t.after(() => socket.destroy());
    await write(socket, Buffer.concat([frame(packets[3]), frame(packets[2])]));
    await waiting; await nextTurn();
    assert.equal(seen.length, 1, 'The next command must wait until the response drains.');
    assert.deepEqual(seen[0], packets[3]);
    assert.equal(blocked.isPaused(), true);
    assert.equal(blocked.timeout, 10000);
    if (completion === 'drain') {
      blocked.emit('drain');
      const expected = Buffer.concat([frame(response(packets[3]), 2), frame(response(packets[2]), 2)]);
      assert.deepEqual(await receive(socket, expected.length), expected);
      assert.deepEqual(seen, [packets[3], packets[2]]);
    } else {
      const closed = new Promise<void>((resolve) => blocked.once('close', () => resolve()));
      if (completion === 'close') socket.resetAndDestroy();
      else if (completion === 'error') blocked.emit('error', new Error('Response stream failed.'));
      else if (completion === 'stop') adapter.close();
      else blocked.emit('timeout');
      await closed; await nextTurn();
      assert.deepEqual(seen, [packets[3]]);
      assert.equal(adapter.connected, false);
    }
    assert.equal(blocked.listenerCount('drain'), 0);
  });
}
