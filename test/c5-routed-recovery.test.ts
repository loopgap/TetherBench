import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { C5Registry, ControlError } from '../apps/gateway/c5.ts';
import type { C5ClientOptions, C5DeviceInfo, C5Profile, C5RpcTransport } from '../apps/gateway/c5.ts';
import { C5Client, OP, ProbeError } from '../firmware/probe-c5/tools/client.ts';

type Failure = 'measure' | 'confirm' | 'cancel';

async function fixture(context: TestContext, failure?: Failure, failureError: Error = new Error('Transient P4 RPC failure.')) {
  context.mock.timers.enable({ apis: ['Date'], now: 1000 });
  const profiles: C5Profile[] = [1, 2].map((number) => ({ id: 'band-' + number, name: 'Band C5 ' + number,
    identity: 'c5-00000000000' + number, host: '192.168.137.' + number, fingerprint: String(number).repeat(64),
    token: String(number).repeat(64), certificate: Buffer.from('fixture') }));
  const states = profiles.map((profile): C5DeviceInfo => ({ id: profile.identity!, board: 'esp32c5-n4', version: 'test', idf: '6.1.1',
    protocol: 1, maxPayload: 4096, dapPacket: 1024, leaseActive: false, allowedPins: 0, freeHeap: 1000, minHeap: 900,
    wifi: { ip: profile.host!, ap: false, channel: 6, rssi: -80, phy: 6, he20: true }, otaAvailable: true,
    pendingBoot: false, bandStage: 0, capabilities: [] }));
  const calls: Array<{ device: number; op: number; lease: bigint }> = [];
  const directHosts: string[] = [], replacementHosts: Array<string | undefined> = [];
  let armed = false, failed = false, discoveries = 0, generation = 7;
  const reply = async (device: number, op: number, data: Buffer, lease: bigint): Promise<Buffer> => {
    calls.push({ device, op, lease });
    const state = states[device];
    if (armed && device === 0 && !failed && ((failure === 'measure' && op === OP.INFO && state.bandStage === 0)
      || (failure === 'confirm' && op === OP.INFO && state.bandStage === 3) || (failure === 'cancel' && op === OP.BAND_CANCEL))) {
      failed = true; throw failureError;
    }
    if (op === OP.INFO) return Buffer.from(JSON.stringify(state));
    if (op === OP.ACQUIRE) {
      const grant = Buffer.alloc(12); grant.writeBigUInt64LE(BigInt(device + 41)); grant.writeUInt32LE(data.readUInt32LE(), 8); return grant;
    }
    if (op === OP.CONFIG) {
      const pins = Buffer.alloc(48);
      for (let index = 0; index < 4; index++) { pins[index * 12] = index + 1; pins.fill(0xff, index * 12 + 8, index * 12 + 12); }
      return pins;
    }
    if (op === OP.OTA_STATUS) return Buffer.alloc(28);
    if (op === OP.WIFI_SCAN) {
      const scan = Buffer.alloc(20); scan.writeUInt32LE(1); scan.fill(device + 1, 4, 10);
      scan[10] = 40; scan.writeInt8(-50, 11); scan[12] = 1; scan[13] = 3; scan[14] = 5; scan.writeUInt32LE(50, 16); return scan;
    }
    if (op === OP.BAND_PREPARE) state.bandStage = 1;
    if (op === OP.BAND_COMMIT) { state.wifi.channel = 40; state.bandStage = 3; }
    if (op === OP.BAND_CONFIRM) {
      if (failure === 'cancel' && device === 1) throw new ProbeError(8);
      state.bandStage = 0;
    }
    if (op === OP.BAND_FINALIZE) state.bandStage = 0;
    if (op === OP.BAND_CANCEL) { state.wifi.channel = 6; state.bandStage = 0; }
    return Buffer.alloc(0);
  };
  class DirectClient extends C5Client {
    override async rpc(op: number, data: Buffer = Buffer.alloc(0), lease = this.lease): Promise<Buffer> { return reply(1, op, data, lease); }
  }
  const registry = new C5Registry(profiles, {
    now: () => Date.now(), sleep: async () => { context.mock.timers.tick(1000); },
    discovery: async () => {
      discoveries++;
      return armed ? [{ host: '192.0.2.88', port: 443, identity: profiles[0].identity!, fingerprint: profiles[0].fingerprint }] : [];
    },
    clientFactory(options: C5ClientOptions) {
      if (options.id === profiles[0].id) { directHosts.push(options.host); throw new Error('Routed C5 must not use the direct Wi-Fi client factory.'); }
      return new DirectClient(options);
    },
  });
  clearInterval(registry.timer);
  const connectionId = generation;
  const rpc: C5RpcTransport = async (op, data, lease) => {
    if (generation !== connectionId) throw new ControlError(503, 'p4_connection_changed', 'Refresh the C5 route after reconnecting P4.');
    return reply(0, op, data, lease);
  };
  const route = { name: 'p4-peer' as const, connectionId, rpc };
  await registry.selectTransport(profiles[0].id, route);
  await registry.refresh();
  const sessions = await Promise.all(profiles.map((profile) => registry.acquire(profile.id)));
  const replaceClient = registry.replaceClient.bind(registry);
  registry.replaceClient = (record, host) => { replacementHosts.push(host); replaceClient(record, host); };
  calls.length = 0; discoveries = 0; armed = true;
  return { registry, states, sessions, route, calls, directHosts, replacementHosts,
    get failed() { return failed; }, get discoveries() { return discoveries; }, disconnect() { generation++; } };
}

test('raw client sampling errors rebuild the bound P4 client and preserve its lease', async (context) => {
  const f = await fixture(context, 'measure');
  try {
    const record = f.registry.record('band-1'), oldClient = record.client!;
    const result = await f.registry.measureCurrentLink(record);
    assert.equal(f.failed, true); assert.equal(result.loss_permille, 200); assert.equal(result.samples, 5);
    assert.equal(oldClient.closed, true); assert.notEqual(record.client, oldClient); assert.equal(record.client!.lease, 41n);
    assert.equal(record.routed, f.route); assert.equal(record.routed.rpc, f.route.rpc); assert.equal(record.routed.connectionId, 7);
    assert.deepEqual(f.directHosts, []); assert.deepEqual(f.replacementHosts, ['p4-peer']);
    assert.equal(f.calls.filter((call) => call.device === 0 && call.op === OP.INFO).length, 5);
  } finally { f.registry.close(); }
});

for (const failure of ['confirm', 'cancel'] as const) {
  test(`band ${failure} handles a raw client error without applying discovered Wi-Fi hosts`, async (context) => {
    const f = await fixture(context, failure);
    try {
      const operation = f.registry.negotiateBand('band-1', f.sessions[0].id, 'band-2', f.sessions[1].id);
      if (failure === 'confirm') {
        assert.equal((await operation).channel, 40); assert.deepEqual(f.states.map((state) => state.wifi.channel), [40, 40]);
      } else {
        await assert.rejects(operation, { code: 'probe_8' }); assert.deepEqual(f.states.map((state) => state.wifi.channel), [6, 6]);
        assert.equal(f.calls.filter((call) => call.device === 0 && call.op === OP.BAND_CANCEL).length, 2);
      }
      assert.equal(f.failed, true); assert.equal(f.discoveries, 1);
      assert.equal(f.registry.record('band-1').routed, f.route); assert.equal(f.registry.record('band-1').client!.lease, 41n);
      assert.deepEqual(f.directHosts, []); assert.deepEqual(f.replacementHosts, ['p4-peer']);
      assert.ok(f.calls.filter((call) => call.device === 0 && call.op !== OP.INFO).every((call) => call.lease === 41n));
    } finally { f.registry.close(); }
  });
}

for (const failure of ['measure', 'confirm'] as const) {
  test(`wrapped P4 errors during band ${failure} fail without replay or a direct Wi-Fi fallback`, async (context) => {
    const error = failure === 'measure' ? new ControlError(502, 'p4_transport', 'P4 bridge RPC failed.')
      : new ControlError(504, 'p4_outcome_unknown', 'P4 operation result is unknown.');
    const f = await fixture(context, failure, error);
    try {
      const record = f.registry.record('band-1'), oldClient = record.client!;
      const operation = failure === 'measure' ? f.registry.measureCurrentLink(record)
        : f.registry.negotiateBand('band-1', f.sessions[0].id, 'band-2', f.sessions[1].id);
      await assert.rejects(operation, (actual) => actual === error);
      const operations = f.calls.filter((call) => call.device === 0).map((call) => call.op);
      if (failure === 'measure') assert.deepEqual(operations, [OP.INFO]);
      else {
        assert.deepEqual(operations, [OP.RENEW, OP.CONFIG, OP.WIFI_SCAN, ...Array<number>(5).fill(OP.INFO),
          OP.BAND_PREPARE, OP.BAND_COMMIT, OP.INFO, OP.BAND_CANCEL, OP.INFO]);
        assert.deepEqual(f.states.map((state) => [state.wifi.channel, state.bandStage]), [[6, 0], [6, 0]]);
        assert.equal(f.calls.filter((call) => call.device === 1 && call.op === OP.BAND_CANCEL).length, 1);
        assert.ok(f.calls.every((call) => call.op !== OP.BAND_CONFIRM && call.op !== OP.BAND_FINALIZE));
      }
      assert.equal(f.failed, true); assert.equal(record.client, oldClient); assert.equal(record.client!.lease, 41n);
      assert.equal(record.routed, f.route); assert.equal(record.routed.rpc, f.route.rpc); assert.equal(record.routed.connectionId, 7);
      assert.deepEqual(f.directHosts, []); assert.deepEqual(f.replacementHosts, []); assert.equal(f.discoveries, 0);
    } finally { f.registry.close(); }
  });
}

test('rebuilding a routed client without a host keeps the original connection generation guard', async (context) => {
  const f = await fixture(context);
  try {
    const record = f.registry.record('band-1'), oldClient = record.client!;
    f.registry.replaceClient(record, undefined);
    assert.equal(oldClient.closed, true); assert.equal(record.client!.lease, 41n); assert.equal(record.routed, f.route);
    f.disconnect();
    await assert.rejects(f.registry.command('band-1', f.sessions[0].id, OP.DAP, Buffer.from([0])), { code: 'p4_connection_changed' });
    assert.deepEqual(f.calls, []); assert.deepEqual(f.directHosts, []); assert.equal(record.routed.connectionId, 7);
    assert.equal(record.connected, false); assert.equal(record.client!.closed, true);
  } finally { f.registry.close(); }
});

test('Wi-Fi client recovery still applies its discovered host and preserves its lease', async (context) => {
  const f = await fixture(context);
  try {
    const record = f.registry.record('band-2'), oldClient = record.client!;
    f.registry.replaceClient(record, '192.0.2.89');
    assert.equal(oldClient.closed, true); assert.notEqual(record.client, oldClient);
    assert.equal(record.client!.host, '192.0.2.89'); assert.equal(record.client!.lease, 42n);
    assert.equal(record.routed, undefined); assert.deepEqual(f.directHosts, []);
  } finally { f.registry.close(); }
});
