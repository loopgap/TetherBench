import assert from 'node:assert/strict';
import { test } from 'node:test';
import { C5Client, OP, decodeResponse, decodeTargetInfo, decodeTargetOta, encodeFrame } from '../firmware/probe-c5/tools/client.ts';
import type { C5DeviceInfo } from '../firmware/probe-c5/tools/client.ts';

const expectedBootResult = [0, 0, 0, 1, 2, 0, 3, 0];

function targetInfo(): Buffer {
  const data = Buffer.alloc(180);
  data.writeUInt16LE(1); data.writeUInt32LE(0xff, 4); data.writeUInt32LE(65536, 8);
  data.writeUInt16LE(983, 12); data.write('test-mcu', 16); data.write('target-1', 48);
  data.write('boot-1', 80); data.fill(0x5a, 96, 108);
  return data;
}

function targetState(phase: number, bootResult = expectedBootResult[phase], total = 1024): Buffer {
  const data = Buffer.alloc(64); data[8] = phase; data[9] = bootResult;
  if (phase !== 0) {
    data.writeBigUInt64LE(42n); data.writeUInt32LE(total, 12);
    data.writeUInt32LE(total, 16); data.writeUInt32LE(total, 20); data.write('target-1', 32);
  }
  return data;
}

test('target HELLO keeps major 1 minor versions compatible and bounds write chunks', async (t) => {
  for (const minor of [0, 1, 65535]) await t.test(`minor ${minor}`, () => {
    const data = targetInfo(); data.writeUInt16LE(minor, 2);
    assert.equal(decodeTargetInfo(data).protocolMinor, minor);
  });
  for (const chunk of [1, 983]) await t.test(`supported chunk ${chunk}`, () => {
    const data = targetInfo(); data.writeUInt16LE(chunk, 12);
    assert.equal(decodeTargetInfo(data).maxChunk, chunk);
  });
  for (const chunk of [0, 984, 65535]) await t.test(`invalid chunk ${chunk}`, () => {
    const data = targetInfo(); data.writeUInt16LE(chunk, 12);
    assert.throws(() => decodeTargetInfo(data), /Invalid target information/);
  });
});

test('target HELLO rejects unknown protocol majors and capability bits', async (t) => {
  for (const major of [0, 2, 65535]) await t.test(`major ${major}`, () => {
    const data = targetInfo(); data.writeUInt16LE(major);
    assert.throws(() => decodeTargetInfo(data), /Invalid target information/);
  });
  for (const capabilities of [0x100, 0xffffffff]) await t.test(`capabilities ${capabilities}`, () => {
    const data = targetInfo(); data.writeUInt32LE(capabilities, 4);
    assert.throws(() => decodeTargetInfo(data), /Invalid target information/);
  });
});

test('target OTA accepts only the eight contract phase and boot-result pairs', async (t) => {
  for (let phase = 0; phase <= 7; phase++) for (let bootResult = 0; bootResult <= 3; bootResult++) {
    await t.test(`phase ${phase}, result ${bootResult}`, () => {
      const data = targetState(phase, bootResult);
      if (bootResult === expectedBootResult[phase]) {
        assert.equal(decodeTargetOta(data).phase, phase);
      } else {
        assert.throws(() => decodeTargetOta(data), /Invalid .*target OTA/);
      }
    });
  }
});

test('a job-bearing target OTA state requires a nonzero image length', async (t) => {
  for (let phase = 1; phase <= 7; phase++) await t.test(`phase ${phase}`, () => {
    assert.throws(() => decodeTargetOta(targetState(phase, expectedBootResult[phase], 0)), /Invalid target OTA/);
  });
});

test('complete target OTA phases require every byte to be received and durable', async (t) => {
  for (const phase of [2, 3, 4, 6]) for (const offset of ['received', 'checkpoint'] as const) {
    await t.test(`phase ${phase}, incomplete ${offset}`, () => {
      const data = targetState(phase);
      if (offset === 'received') data.writeUInt32LE(1023, 12);
      data.writeUInt32LE(1023, 16);
      assert.throws(() => decodeTargetOta(data), /Invalid target OTA/);
    });
  }
});

test('receiving, aborted and failed target OTA states retain partial progress', () => {
  for (const phase of [1, 5, 7]) {
    const data = targetState(phase); data.writeUInt32LE(700, 12); data.writeUInt32LE(500, 16);
    const state = decodeTargetOta(data);
    assert.equal(state.received, 700); assert.equal(state.checkpoint, 500); assert.equal(state.total, 1024);
  }
});

test('target HELLO applies the same status validation as standalone target OTA replies', () => {
  const data = targetInfo(); targetState(4, 0).copy(data, 116);
  assert.throws(() => decodeTargetInfo(data), /Invalid target OTA/);
  targetState(4).copy(data, 116);
  assert.equal(decodeTargetInfo(data).status.bootResult, 2);
});

function c5Info(): C5DeviceInfo {
  return { id: 'c5-001122334455', board: 'esp32c5-n4', version: 'future-product-version', idf: '6.1.1',
    protocol: 1, maxPayload: 4096, dapPacket: 1024, leaseActive: false, allowedPins: 0,
    freeHeap: 1000, minHeap: 900, otaAvailable: true, pendingBoot: false, bandStage: 0,
    capabilities: ['cmsis-dap-swd'], wifi: { ip: '192.168.4.2', ap: false, channel: 36, rssi: -40, phy: 6 } };
}

async function directInfo(info: unknown): Promise<C5DeviceInfo> {
  const client = new C5Client({ host: '192.168.4.2', token: 'b'.repeat(64), certificate: Buffer.from('fixture') });
  client.rpc = async (op, payload, lease) => {
    assert.equal(op, OP.INFO); assert.equal(payload?.length, 0); assert.equal(lease, 0n);
    return Buffer.from(JSON.stringify(info));
  };
  try { return await client.info(); }
  finally { client.close(); }
}

test('legacy C5 INFO without HE20 remains compatible independently of its product version', async () => {
  const info = await directInfo(c5Info());
  assert.equal(info.wifi.he20, undefined); assert.equal(info.version, 'future-product-version'); assert.equal(info.protocol, 1);
});

test('C5 INFO permits new capability strings and unknown JSON fields', async () => {
  const info = { ...c5Info(), futureField: { enabled: true },
    wifi: { ...c5Info().wifi, he20: true, futureMetric: 99 }, capabilities: ['cmsis-dap-swd', 'future-feature-v2'] };
  const decoded = await directInfo(info);
  assert.deepEqual(decoded.capabilities, info.capabilities); assert.equal(decoded.wifi.he20, true);
});

test('direct C5 INFO rejects malformed known fields before exposing them to callers', async (t) => {
  const cases: Array<[string, string, unknown]> = [
    ['HE20 is a string', 'wifi.he20', 'true'],
    ['capability is a number', 'capabilities', [3]],
    ['too many capabilities', 'capabilities', Array(65).fill('uart')],
    ['empty capability', 'capabilities', ['']],
    ['capability contains a control character', 'capabilities', ['uart\u0000hidden']],
    ['capability exceeds its bound', 'capabilities', ['x'.repeat(129)]],
    ['empty product version', 'version', ''],
    ['product version exceeds its bound', 'version', 'x'.repeat(33)],
    ['IDF version exceeds its bound', 'idf', 'x'.repeat(65)],
    ['negative pin mask', 'allowedPins', -1],
    ['fractional free heap', 'freeHeap', 1.5],
    ['heap exceeds uint32', 'minHeap', 0x100000000],
    ['boolean is not a heap size', 'freeHeap', true],
    ['unknown band stage', 'bandStage', 5],
    ['URL is not an IP address', 'wifi.ip', 'http://192.168.4.2'],
    ['IPv6 is not an IPv4 address', 'wifi.ip', '::1'],
    ['fractional channel', 'wifi.channel', 36.5],
    ['RSSI below its range', 'wifi.rssi', -129],
    ['PHY below its range', 'wifi.phy', -2],
  ];
  for (const [name, field, value] of cases) await t.test(name, async () => {
    const info = c5Info() as unknown as Record<string, unknown>;
    if (field.startsWith('wifi.')) (info.wifi as Record<string, unknown>)[field.slice(5)] = value;
    else info[field] = value;
    await assert.rejects(directInfo(info), /Invalid C5 information response/);
  });
});

test('direct C5 INFO preserves optional HE20 and accepts bounded numeric and string values', async (t) => {
  for (const he20 of [undefined, null, false, true]) await t.test(`HE20 ${he20}`, async () => {
    const info = c5Info(); info.wifi.he20 = he20;
    assert.equal((await directInfo(info)).wifi.he20, he20);
  });
  for (const upperBound of [false, true]) await t.test(upperBound ? 'upper bounds' : 'lower bounds', async () => {
    const info = c5Info();
    info.allowedPins = info.freeHeap = info.minHeap = upperBound ? 0xffffffff : 0;
    info.bandStage = upperBound ? 4 : 0; info.wifi.channel = upperBound ? 255 : 0;
    info.wifi.rssi = upperBound ? 127 : -128; info.wifi.phy = upperBound ? 0x7fffffff : -1;
    info.version = 'x'.repeat(upperBound ? 32 : 1); info.idf = 'x'.repeat(upperBound ? 64 : 1);
    info.capabilities = upperBound ? Array(64).fill('x'.repeat(128)) : [];
    assert.deepEqual(await directInfo(info), info);
  });
});

test('unknown TBC5 frame versions fail before returning response payloads', () => {
  for (const version of [0, 2, 255]) {
    const wire = encodeFrame(OP.INFO, 42, 0n, Buffer.from('untrusted'), 0x8000); wire[4] = version;
    assert.throws(() => decodeResponse(wire, OP.INFO, 42, 0n), /Invalid C5 response frame/);
  }
});
