import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:net';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import type { C5Session } from '../apps/gateway/c5.ts';
import { checkPyocdReport, checkReservedPins, measureDap, renewHilSessions, tcpDap } from '../firmware/bridge-p4/tools/hil-chain.ts';
import type { ChainDetail } from '../firmware/bridge-p4/tools/hil-preflight.ts';
import { HilHttpClient, HilRequestUnknownError } from '../firmware/bridge-p4/tools/hil-recovery.ts';

const devices = [{ id: 'ap', route: 'p4-local' as const }, { id: 'sta', route: 'p4-peer' as const }];
const session = (id: string, deadline: number): C5Session => ({ id: id + '-session', deviceId: id, deadline });

test('an incomplete or malformed DAP INFO reply stops the next exchange and lease cleanup', { timeout: 5000 }, async () => {
  for (const reply of [Buffer.alloc(0), Buffer.from('4441500003000200000201', 'hex'),
    Buffer.from('444150000400020000023000', 'hex')]) { // Right length, wrong capabilities.
    let renewals = 0, requests = 0;
    const http = new HilHttpClient('http://loopback', { fetch: async () => { requests++; throw Error('unexpected cleanup'); } });
    const server = createServer((socket) => socket.once('data', () => socket.end(reply)));
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    try {
      const { port } = server.address() as AddressInfo;
      await assert.rejects(tcpDap(port, http, async () => { renewals++; }), HilRequestUnknownError);
      assert.equal(renewals, 1);
      assert.equal(http.canContinue, false);
      await assert.rejects(http.request('c5/sta/session/owner', 'DELETE'), HilRequestUnknownError);
      assert.equal(requests, 0);
    } finally { await new Promise<void>((resolve) => server.close(() => resolve())); }
  }
});

test('steady DAP timing separates renewal from request latency and includes maintenance in throughput', async () => {
  let clock = 0, calls = 0, renewals = 0;
  const link = { channel: 6, apRssiDbm: -45, staRssiDbm: -47, pingMs: 4 };
  const check = async () => { clock += 50; return link; };
  const result = await measureDap(100, async () => { clock += 2; renewals++; },
    async () => { clock += 100 - calls++; }, check, () => clock);
  assert.equal(renewals, 100);
  assert.equal(calls, 100);
  assert.deepEqual(result.samplesMs, Array.from({ length: 100 }, (_, i) => 100 - i));
  assert.deepEqual(result.latencyMs, { count: 100, min: 1, median: 50, p95: 95, p99: 99, max: 100 });
  assert.deepEqual(result.windows, [{ through: 100, latencyMs: result.latencyMs, ...link }]);
  assert.equal(result.elapsedMs, 5300);
  assert.equal(result.requestsPerSecond, 100000 / 5300);
  await assert.rejects(measureDap(100, async () => {}, async () => { calls++; throw Error('stop'); }, check), /stop/);
  assert.equal(calls, 101);
  const progress: number[][] = [];
  const next = await measureDap(249, async () => {}, async (index) => { clock += index; },
    async (through, latency) => {
      progress.push([through, latency.count, latency.p95, latency.p99]);
      return check();
    }, () => clock);
  assert.deepEqual(next.windows.map(w => [w.through, w.latencyMs.count]), [[100, 100], [249, 149]]);
  assert.deepEqual(progress, [[100, 100, 95, 99], [249, 149, 242, 248]]);
});

test('DAP sampling stops when both radios leave the initial PING channel and still allows cleanup', async () => {
  let requests = 0;
  const sta = detail(false).info.wifi;
  const http = new HilHttpClient('http://loopback', { fetch: async () => ({ status: 200,
    json: async () => ({ role: 'AP C5', linkProfile: 1, wifiReady: true, channel: requests ? sta.channel : 6, rssiDbm: -40 }),
  }) });
  assert.equal((await http.ping()).channel, 6);
  const run = (count: number) => measureDap(count, async () => {}, async () => { requests++; },
    async () => {
      const ping = await http.ping();
      return { channel: ping.channel, apRssiDbm: ping.rssiDbm, staRssiDbm: sta.rssi, pingMs: 4 };
    });
  for (const count of [99, 6001, 101.5]) await assert.rejects(run(count), /dap-samples/);
  assert.equal(requests, 0);
  await assert.rejects(run(200), /P4 PING channel changed/);
  assert.equal(requests, 100);
  assert.equal(http.canContinue, true);
});

test('pyOCD TCP evidence must match the STA profile and full C5 INFO even after exit zero', () => {
  const report = { pyocd: '0.46.1', identity: 'sta', protocolVersion: [2, 1, 2],
    packetSize: 1024, capabilities: 49, targetIo: false };
  assert.deepEqual(checkPyocdReport(JSON.stringify(report), 'sta'), report);
  for (const value of [{}, null, ...Object.keys(report).map(key => ({ ...report, [key]: null })),
    { ...report, identity: 'ap' }, { ...report, packetSize: 512 }, { ...report, capabilities: 1 }]) {
    assert.throws(() => checkPyocdReport(JSON.stringify(value), 'sta'), /pyOCD TCP/);
  }
});

test('HIL renewal leaves preflight without sessions and fresh owner sessions untouched', async () => {
  let calls = 0;
  const renew = async (): Promise<C5Session> => { calls++; throw new Error('Unexpected renewal'); };
  await renewHilSessions(devices, new Map(), renew, false, () => 10000);
  const current = session('ap', 50001), sessions = new Map([['ap', current]]);
  await renewHilSessions(devices, sessions, renew, false, () => 10000);
  assert.equal(calls, 0);
  assert.equal(sessions.get('ap'), current);
});

test('HIL renewal uses the owner and route at twenty seconds and installs the new deadline', async () => {
  let now = 10000;
  const calls: unknown[] = [], sessions = new Map([['sta', session('sta', 50000)]]);
  const renew = async (id: string, sessionId: string, route: 'p4-local' | 'p4-peer'): Promise<C5Session> => {
    calls.push({ id, sessionId, route });
    return session(id, now + 60000);
  };
  await renewHilSessions(devices, sessions, renew, false, () => now);
  assert.deepEqual(calls, [{ id: 'sta', sessionId: 'sta-session', route: 'p4-peer' }]);
  assert.equal(sessions.get('sta')?.deadline, 70000);
  now = 29999;
  await renewHilSessions(devices, sessions, renew, false, () => now);
  assert.equal(calls.length, 1);
  now = 30000;
  await renewHilSessions(devices, sessions, renew, false, () => now);
  assert.equal(calls.length, 2);
  assert.equal(sessions.get('sta')?.deadline, 90000);
});

test('HIL forced renewal updates both current owners before a long phase', async () => {
  const sessions = new Map(devices.map(({ id }) => [id, session(id, 70000)]));
  const calls: unknown[] = [];
  await renewHilSessions(devices, sessions, async (id, sessionId, route) => {
    calls.push({ id, sessionId, route });
    return session(id, 71000);
  }, true, () => 11000);
  assert.deepEqual(calls, devices.map(({ id, route }) => ({ id, sessionId: id + '-session', route })));
  assert.deepEqual([...sessions.values()].map(({ deadline }) => deadline), [71000, 71000]);
});

test('HIL renewal fails once without retrying or replacing the failed owner', async () => {
  const original = session('ap', 50000), sessions = new Map([['ap', original], ['sta', session('sta', 50000)]]);
  const failure = new Error('p4_connection_changed');
  let calls = 0;
  await assert.rejects(renewHilSessions(devices, sessions, async () => {
    calls++;
    throw failure;
  }, true, () => 10000), (error) => error === failure);
  assert.equal(calls, 1);
  assert.equal(sessions.get('ap'), original);
  assert.equal(sessions.get('sta')?.deadline, 50000);
});

function detail(isAp: boolean): ChainDetail {
  return {
    info: { id: isAp ? 'ap' : 'sta', board: 'esp32c5-n4', version: 'test', idf: '6.1.1', protocol: 1,
      maxPayload: 4096, dapPacket: 1024, leaseActive: false, allowedPins: 0,
      freeHeap: 1000, minHeap: 900, pendingBoot: false, bandStage: 0, otaAvailable: true,
      capabilities: [], wifi: { ip: '192.168.4.2', ap: isAp, he20: isAp ? null : true,
        channel: 36, rssi: -40, phy: isAp ? -1 : 6 } },
    pins: [1, 2, 3, 4].map((protocol) => ({ protocol, count: 0, hz: 0, pins: [-1, -1, -1, -1] })),
    ota: { jobId: '0', phase: 0, received: 0, checkpoint: 0, total: 0, pendingBoot: false },
  };
}

function reservedFixture(rejected: unknown = { error: { code: 'probe_3' } }) {
  const snapshots = devices.map(({ id: profile, route }) => ({ profile, route, detail: detail(route === 'p4-local') }));
  const current = snapshots.map(({ detail }) => structuredClone(detail));
  for (const value of current) value.info.leaseActive = true;
  const calls: unknown[] = [];
  const api: Parameters<typeof checkReservedPins>[0] = async <T>(path: string, method = 'GET',
    route?: 'p4-local' | 'p4-peer', body?: unknown, expected = 200): Promise<T> => {
    calls.push({ path, method, route, body, expected });
    if (method === 'PUT') return rejected as T;
    const index = snapshots.findIndex((snapshot) => 'c5/' + snapshot.profile === path);
    assert.notEqual(index, -1);
    return structuredClone(current[index]) as T;
  };
  return { snapshots, current, calls, api };
}

test('reserved-pin HIL requires C5 BUSY and reads both original CONFIG snapshots back', async () => {
  const { snapshots, calls, api } = reservedFixture();
  const before = structuredClone(snapshots);
  let renewals = 0;
  await checkReservedPins(api, snapshots, 'ap-owner', async () => { renewals++; });
  assert.equal(renewals, 2);
  assert.deepEqual(calls, [
    { path: 'c5/ap/pins', method: 'PUT', route: undefined,
      body: { sessionId: 'ap-owner', transport: 'p4-local', protocol: 2, pins: [0, 1], hz: 115200 }, expected: 409 },
    { path: 'c5/ap', method: 'GET', route: 'p4-local', body: undefined, expected: 200 },
    { path: 'c5/sta', method: 'GET', route: 'p4-peer', body: undefined, expected: 200 },
  ]);
  assert.deepEqual(snapshots, before);
});

test('reserved-pin readback also detects a transient link or lease change on either route', async () => {
  for (const index of [0, 1]) for (const field of ['channel', 'lease', 'ip', 'he20']) {
    if (index === 0 && field === 'he20') continue;
    const { snapshots, current, calls, api } = reservedFixture();
    const { info } = current[index];
    if (field === 'channel') info.wifi.channel = 6;
    if (field === 'lease') info.leaseActive = false;
    if (field === 'ip') info.wifi.ip = '0.0.0.0';
    if (field === 'he20') info.wifi.he20 = false;
    await assert.rejects(checkReservedPins(api, snapshots, 'ap-owner', async () => {}), /channel|lease|IPv4|HE20/);
    assert.equal(calls.length, index + 2);
  }
});

test('unrelated HTTP 409 errors cannot pass reserved-pin HIL', async () => {
  for (const rejected of [{}, { error: {} }, ...['device_busy', 'session_expired', 'p4_queue_full'].map((code) => ({ error: { code } }))]) {
    const { snapshots, calls, api } = reservedFixture(rejected);
    let renewals = 0;
    await assert.rejects(checkReservedPins(api, snapshots, 'ap-owner', async () => { renewals++; }),
      /active AP SPI link must reject its reserved GPIOs as C5 BUSY/);
    assert.equal(calls.length, 1);
    assert.equal(renewals, 0);
  }
});

test('reserved-pin HIL detects every CONFIG field changing on either C5', async () => {
  const changes: Array<(value: ChainDetail) => void> = [
    (value) => { value.pins[0].protocol = 2; },
    (value) => { value.pins[0].count = 1; },
    (value) => { value.pins[0].hz = 115200; },
    (value) => { value.pins[0].pins[0] = 0; },
  ];
  for (const index of [0, 1]) for (const change of changes) {
    const { snapshots, current, api } = reservedFixture();
    change(current[index]);
    await assert.rejects(checkReservedPins(api, snapshots, 'ap-owner', async () => {}),
      new RegExp('Target CONFIG must remain unchanged for ' + devices[index].id));
  }
});
