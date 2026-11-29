import assert from 'node:assert/strict';
import { setImmediate as later } from 'node:timers/promises';
import { test } from 'node:test';
import { OP } from '../firmware/probe-c5/tools/client.ts';
import { C5UsbModel } from '../firmware/probe-c5/tools/usbip.ts';

const configured = Buffer.from([0, 9, 1, 0, 0, 0, 0, 0]);
const pattern = (length: number, seed = 0): Buffer => Buffer.from(Array.from({ length }, (_, index) => (index * 73 + seed) & 255));

for (const kind of ['dap', 'spi', 'i2c'] as const) for (const deferred of [false, true]) {
  test(`USB ${kind} preserves maximum-size bytes with ${deferred ? 'deferred' : 'immediate'} completion and both read orders`, { timeout: 5000 }, async () => {
    const calls: Array<{ op: number; data: Buffer }> = [];
    const reply = pattern(1024, 19);
    const model = new C5UsbModel(kind, 'accuracy-model', async (op, data) => {
      calls.push({ op, data: Buffer.from(data) });
      if (deferred) await later();
      return Buffer.from(reply);
    });
    const controller = new AbortController();
    try {
      await model.control(configured, Buffer.alloc(0));
      for (const readFirst of [false, true]) {
        const packet = kind === 'dap' ? Buffer.alloc(1024) : Buffer.alloc(1036);
        let expected: Buffer;
        if (kind === 'dap') {
          packet.set([6, 0, 254, 0, 0x0d]); pattern(1016, Number(readFirst)).copy(packet, 5);
          expected = packet.subarray(0, 1021);
        } else {
          packet[0] = kind === 'spi' ? 3 : 4;
          if (kind === 'i2c') packet.writeUInt16LE(0x52, 2);
          packet.writeUInt16LE(1024, 4); packet.writeUInt16LE(1024, 6); packet.writeUInt16LE(100, 8);
          pattern(1024, Number(readFirst)).copy(packet, 12); expected = packet;
        }
        let pending: Promise<Buffer | number> | undefined;
        if (readFirst) {
          pending = model.transfer(1, 1, Buffer.alloc(0), 1024, controller.signal);
          await assert.rejects(model.transfer(1, 1, Buffer.alloc(0), 1024, controller.signal), /Only one bulk read/);
        }
        assert.equal(await model.transfer(1, 0, packet, packet.length, controller.signal), packet.length);
        if (!readFirst) {
          await assert.rejects(model.transfer(1, 0, packet, packet.length, controller.signal), /not consumed/);
          pending = model.transfer(1, 1, Buffer.alloc(0), 1024, controller.signal);
        }
        assert.deepEqual(await pending, reply);
        assert.deepEqual(calls.at(-1), { op: kind === 'dap' ? OP.DAP : OP.BUS, data: expected });
      }
      assert.equal(calls.length, 2, 'Rejected duplicate operations must not reach the device');
      assert.equal(model.response, null);
    } finally { controller.abort(); model.close(); }
  });
}

for (const deferred of [false, true]) {
  test(`USB UART preserves concurrent chunked writes with ${deferred ? 'deferred' : 'immediate'} completion`, { timeout: 5000 }, async () => {
    const sent: Buffer[] = [], lengths: number[] = [];
    let active = 0, maximumActive = 0;
    const model = new C5UsbModel('uart', 'accuracy-model', async (op, packet) => {
      active++; maximumActive = Math.max(maximumActive, active);
      try {
        assert.equal(op, OP.BUS); assert.equal(packet[0], 2);
        assert.equal(packet.length, 12 + packet.readUInt16LE(4));
        if (deferred) await later();
        const receive = packet.readUInt16LE(6);
        if (receive) return pattern(receive, 11);
        sent.push(Buffer.from(packet.subarray(12))); lengths.push(packet.length - 12);
        return Buffer.alloc(0);
      } finally { active--; }
    }, { count: 2, hz: 115200, pins: [8, 9, -1, -1] });
    const controller = new AbortController();
    try {
      await model.control(configured, Buffer.alloc(0));
      const packets = [1, 1024, 1025, 2500].map((length, index) => pattern(length, index));
      const writes = packets.map((packet) => model.transfer(1, 0, packet, packet.length, controller.signal));
      await assert.rejects(model.transfer(1, 0, Buffer.from([0xff]), 1, controller.signal), /queue is full/);
      assert.deepEqual(await Promise.all(writes), packets.map((packet) => packet.length));
      assert.deepEqual(Buffer.concat(sent), Buffer.concat(packets));
      assert.deepEqual(lengths, [1, 1024, 1024, 1, 1024, 1024, 452]);
      assert.equal(maximumActive, 1);
      assert.deepEqual(await model.transfer(1, 1, Buffer.alloc(0), 4096, controller.signal), pattern(1024, 11));
      assert.equal(await model.transfer(1, 0, Buffer.from([0, 255]), 2, controller.signal), 2);
      assert.deepEqual(sent.at(-1), Buffer.from([0, 255]), 'Queue must recover after the rejected write');
    } finally { controller.abort(); model.close(); }
  });
}

test('USB DAP rejects a short receive buffer without consuming or repeating its response', { timeout: 5000 }, async () => {
  let calls = 0;
  const model = new C5UsbModel('dap', 'accuracy-model', async () => { calls++; return pattern(1024); });
  const controller = new AbortController();
  try {
    await model.control(configured, Buffer.alloc(0));
    await model.transfer(1, 0, Buffer.from([0, 0xff]), 2, controller.signal);
    await assert.rejects(model.transfer(1, 1, Buffer.alloc(0), 1023, controller.signal), /too small/);
    assert.deepEqual(await model.transfer(1, 1, Buffer.alloc(0), 1024, controller.signal), pattern(1024));
    assert.equal(calls, 1);
  } finally { controller.abort(); model.close(); }
});
