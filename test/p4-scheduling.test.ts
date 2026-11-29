import assert from 'node:assert/strict';
import { once } from 'node:events';
import { Duplex, PassThrough } from 'node:stream';
import { test } from 'node:test';
import { P4LinkError, P4TblkClient, decodeTblkFrame, encodeTblkFrame } from '../apps/gateway/p4-tblk.ts';
import type { TblkFrame } from '../apps/gateway/p4-tblk.ts';
import { P4Bridge } from '../apps/gateway/p4-bridge.ts';
import { encodeFrame, OP } from '../firmware/probe-c5/tools/client.ts';

class ScheduledP4 extends Duplex {
  readonly frames: TblkFrame[] = [];
  readonly starts: string[] = [];
  readonly fragments = new Map<number, Buffer>();
  readonly replies = new Map<number, Buffer>();
  readonly cancelled: number[] = [];
  holdNext = false;
  stallWrite = false;
  delayMs = 0;
  responseData = Buffer.from('result');
  release: (() => void) | null = null;
  releaseWrite: ((error?: Error | null) => void) | null = null;

  _read(): void {}

  _write(wire: Buffer, _encoding: BufferEncoding, callback: (error?: Error | null) => void): void {
    const frame = decodeTblkFrame(Buffer.from(wire)); this.frames.push(frame);
    if (frame.op === 1) this.starts.push('ping');
    else if ((frame.op === 2 || frame.op === 3) && frame.offset === 0) this.starts.push(frame.op === 2 ? 'local' : 'peer');
    if (this.stallWrite) { this.stallWrite = false; this.releaseWrite = callback; this.emit('held'); return; }
    const response = this.respond(frame);
    callback();
    const deliver = () => { if (!this.destroyed) this.push(response); };
    if (this.holdNext) { this.holdNext = false; this.release = deliver; this.emit('held'); }
    else if (this.delayMs) setTimeout(deliver, this.delayMs);
    else queueMicrotask(deliver);
  }

  private respond(frame: TblkFrame): Buffer {
    const reply = (total = 0, offset = 0, data: Buffer = Buffer.alloc(0)) => encodeTblkFrame({
      op: frame.op, flags: 0x8000, sequence: frame.sequence, total, offset, data,
    });
    if (frame.op === 1) return reply(8, 0, Buffer.from([1, 1, 1, 36, 216, 0, 0, 0]));
    if (frame.op === 2 || frame.op === 3) {
      assert.equal(this.replies.size, 0, 'The preceding result must be released before starting another RPC.');
      const rpc = this.fragments.get(frame.sequence) ?? Buffer.alloc(frame.total);
      frame.data.copy(rpc, frame.offset); this.fragments.set(frame.sequence, rpc);
      if (frame.offset + frame.data.length === frame.total) {
        this.replies.set(frame.sequence, encodeFrame(rpc[5], rpc.readUInt32LE(8), rpc.readBigUInt64LE(16), this.responseData, 0x8000));
      }
      return reply(frame.total, frame.offset + frame.data.length);
    }
    if (frame.op === 4) {
      const rpc = this.replies.get(frame.sequence); assert.ok(rpc);
      return reply(rpc.length, frame.offset, rpc.subarray(frame.offset, frame.offset + 1000));
    }
    assert.equal(frame.op, 5);
    assert.equal(this.replies.delete(frame.sequence), true);
    this.cancelled.push(frame.sequence);
    return reply();
  }
}

const rpc = (client: P4TblkClient, route: 'local' | 'peer', signal?: AbortSignal) =>
  client.rpc(route, OP.DAP, Buffer.from([0, 0xf0]), 7n, signal);

test('shared P4 link fairly rotates local, peer and PING while preserving each route FIFO', async () => {
  const stream = new ScheduledP4(), client = new P4TblkClient(stream); stream.holdNext = true;
  try {
    const held = once(stream, 'held'), first = client.ping(); await held;
    const marked = (route: 'local' | 'peer', marker: number) => client.rpc(route, OP.DAP, Buffer.from([0, marker]), 7n);
    const work = [marked('local', 1), marked('local', 2), marked('peer', 3), marked('peer', 4), client.ping(), client.ping()];
    stream.release?.();
    await Promise.all([first, ...work]);
    assert.deepEqual(stream.starts, ['ping', 'local', 'peer', 'ping', 'local', 'peer', 'ping']);
    assert.deepEqual([...stream.fragments.values()].map((message) => message[25]), [1, 3, 2, 4]);
    assert.equal(stream.cancelled.length, 4);
    assert.equal(stream.replies.size, 0);
  } finally { client.close(); }
});

test('P4 reserves unused route slots within 18 outstanding operations and 16 per route', async () => {
  const stream = new ScheduledP4(), client = new P4TblkClient(stream); stream.holdNext = true;
  try {
    const held = once(stream, 'held'), first = rpc(client, 'local'); await held;
    const local = Array.from({ length: 15 }, () => rpc(client, 'local'));
    await assert.rejects(rpc(client, 'local'), { code: 'p4_queue_full', outcomeUnknown: false });
    const peer = rpc(client, 'peer'), ping = client.ping();
    await assert.rejects(rpc(client, 'peer'), { code: 'p4_queue_full', outcomeUnknown: false });
    await assert.rejects(client.ping(), { code: 'p4_queue_full', outcomeUnknown: false });
    assert.deepEqual(stream.starts, ['local']);
    stream.release?.(); await Promise.all([first, ...local, peer, ping]);
    assert.deepEqual(stream.starts.slice(0, 4), ['local', 'peer', 'ping', 'local']);
    assert.equal(stream.starts.length, 18);
    assert.equal((await client.ping()).channel, 36);
  } finally { client.close(); }
});

test('an unused route keeps its reserved slot even when two other routes fill the link', async () => {
  const stream = new ScheduledP4(), client = new P4TblkClient(stream); stream.holdNext = true;
  try {
    const held = once(stream, 'held'), first = rpc(client, 'local'); await held;
    const queued = [...Array.from({ length: 8 }, () => rpc(client, 'local')), ...Array.from({ length: 8 }, () => client.ping())];
    await assert.rejects(rpc(client, 'local'), { code: 'p4_queue_full', outcomeUnknown: false });
    await assert.rejects(client.ping(), { code: 'p4_queue_full', outcomeUnknown: false });
    const peer = rpc(client, 'peer');
    stream.release?.(); await Promise.all([first, ...queued, peer]);
    assert.equal(stream.starts[1], 'peer');
  } finally { client.close(); }
});

test('aborting a queued RPC immediately rejects it, frees capacity and transmits no fragment', async () => {
  const stream = new ScheduledP4(), client = new P4TblkClient(stream), controller = new AbortController(); stream.holdNext = true;
  const reason = new Error('stopped while queued');
  try {
    const held = once(stream, 'held'), first = rpc(client, 'local'); await held;
    const queued = Array.from({ length: 14 }, () => rpc(client, 'local'));
    const cancelled = rpc(client, 'local', controller.signal), rejected = assert.rejects(cancelled, (error) => error === reason);
    controller.abort(reason); await rejected;
    assert.deepEqual(stream.starts, ['local']);
    const replacement = rpc(client, 'local');
    stream.release?.(); await Promise.all([first, ...queued, replacement]);
    assert.equal(stream.starts.length, 16);
    assert.equal(stream.cancelled.length, 16);
    assert.equal(stream.destroyed, false);
  } finally { client.close(); }
});

test('queued operations expire at timeoutMs without interrupting a progressing multi-fragment RPC', async () => {
  const stream = new ScheduledP4(), client = new P4TblkClient(stream, { timeoutMs: 200 });
  stream.delayMs = 30; stream.responseData = Buffer.alloc(4096, 0xa5);
  try {
    const active = client.rpc('local', OP.DAP, Buffer.alloc(4096, 0x5a), 7n);
    await assert.rejects(rpc(client, 'peer'), { code: 'p4_queue_timeout', outcomeUnknown: false });
    assert.deepEqual(stream.starts, ['local']);
    assert.equal(stream.destroyed, false);
    assert.deepEqual(await active, stream.responseData);
    stream.delayMs = 0;
    assert.equal((await client.ping()).channel, 36);
    assert.equal(stream.cancelled.length, 1);
  } finally { client.close(); }
});

test('a started fragmented RPC ignores later abort until its original result is released', async () => {
  const stream = new ScheduledP4(), client = new P4TblkClient(stream), controller = new AbortController();
  stream.holdNext = true; stream.responseData = Buffer.alloc(4096, 0xa5);
  try {
    const held = once(stream, 'held'), active = client.rpc('local', OP.DAP, Buffer.alloc(4096, 0x5a), 7n, controller.signal); await held;
    const peer = rpc(client, 'peer'), ping = client.ping();
    controller.abort(new Error('too late to cancel dispatch')); stream.release?.();
    assert.deepEqual(await active, stream.responseData); await Promise.all([peer, ping]);
    const sequence = stream.frames[0].sequence, boundary = stream.frames.findIndex((frame) => frame.sequence !== sequence);
    assert.equal(boundary, 11);
    assert.equal(stream.frames[boundary - 1].op, 5);
    assert.ok(stream.frames.slice(0, boundary).every((frame) => frame.sequence === sequence));
    assert.equal(stream.fragments.size, 2); assert.equal(stream.cancelled.length, 2);
    assert.equal(stream.replies.size, 0);
    assert.equal(stream.destroyed, false);
  } finally { client.close(); }
});

for (const failure of ['close', 'error', 'end'] as const) {
  test(`${failure} promptly rejects unsent queued work even when the active CDC write callback is stalled`, async () => {
    const stream = new ScheduledP4(), client = new P4TblkClient(stream, { timeoutMs: 1000 }); stream.stallWrite = true;
    const held = once(stream, 'held'), active = assert.rejects(rpc(client, 'local')); await held;
    const waiting = assert.rejects(rpc(client, 'peer'), { code: 'p4_disconnected', outcomeUnknown: false });
    try {
      if (failure === 'close') client.close();
      else if (failure === 'error') stream.emit('error', new Error('USB lost'));
      else stream.emit('end');
      await waiting;
      assert.deepEqual(stream.starts, ['local']);
      await assert.rejects(client.ping(), { code: 'p4_disconnected', outcomeUnknown: false });
    } finally { stream.releaseWrite?.(new Error('write closed')); await active; client.close(); }
  });
}

for (const code of ['p4_queue_full', 'p4_queue_timeout']) {
  test(`P4 bridge keeps ready diagnostics after local ${code} RPC or PING rejection`, async () => {
    const diagnostics = { role: 'AP C5' as const, linkProfile: 1, wifiReady: true, channel: 36, rssiDbm: -40 };
    let reject = false;
    const port = Object.assign(new PassThrough(), {
      isOpen: true,
      set(_value: unknown, done: (error: Error | null) => void) { done(null); },
      close(done?: (error: Error | null) => void) { port.isOpen = false; port.destroy(); done?.(null); },
    });
    const bridge = new P4Bridge({
      ports: { async list() { return [{ path: 'memory-p4' }]; }, async open() { return port; } },
      createClient: () => ({
        async ping() { if (reject) throw new P4LinkError(code, 'not sent'); return diagnostics; },
        async rpc() { throw new P4LinkError(code, 'not sent'); }, close() {},
      }),
    });
    try {
      await bridge.connect('memory-p4'); await bridge.ping(); reject = true;
      await assert.rejects(bridge.rpc('peer', OP.DAP, Buffer.alloc(0), 7n), { code });
      assert.equal(bridge.status().linkState, 'ready'); assert.deepEqual(bridge.status().ap, diagnostics);
      await assert.rejects(bridge.ping(), { code });
      assert.equal(bridge.status().linkState, 'ready'); assert.deepEqual(bridge.status().ap, diagnostics);
    } finally { bridge.close(); }
  });
}
