import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { C5Client, OP, ProbeError } from '../apps/gateway/c5-client.ts';
import type { C5ClientOptions, C5DeviceInfo, C5Profile } from '../apps/gateway/c5.ts';
import { runMatrix, runWifi } from '../bench/c5-wifi.ts';
import { dapInfoReply } from '../firmware/bridge-p4/tools/hil-dap.ts';

function fixture(count: number, fault = '') {
  const profiles: C5Profile[] = Array.from({ length: count }, (_, i) => ({ id: 'sta' + i, name: 'STA ' + i,
    identity: 'c5-00000000000' + i, host: '192.168.4.' + (2 + i), token: String(i + 1).repeat(64),
    fingerprint: String(i + 5).repeat(64), certificate: Buffer.from([i]) }));
  const clients: Client[] = [];
  const history: Client[] = [];
  let start!: () => void, entered = 0;
  const together = new Promise<void>(resolve => { start = resolve; });
  class Client extends C5Client {
    index: number;
    calls: number[] = [];
    measured = 0;
    constructor(options: C5ClientOptions) {
      super(options); this.index = profiles.findIndex(p => p.id === options.id); clients[this.index] = this;
      history.push(this);
    }
    override async info(): Promise<C5DeviceInfo> {
      this.calls.push(OP.INFO);
      const faultHere = this.index ? '' : fault;
      if (faultHere === 'cert') throw new Error('C5 certificate does not match provisioned identity.');
      const id = faultHere === 'identity' ? 'c5-abcdef123456' : profiles[this.index].identity!;
      const ip = faultHere === 'ip' ? '192.168.4.99' : this.host;
      const channel = faultHere === 'mixed' || (faultHere === 'drift' && this.calls.includes(OP.RELEASE)) ? 36 : 6;
      const changed = faultHere === 'updated' && history.length > count;
      return { id, board: 'esp32c5-n4', version: 'test', idf: changed ? 'new' : 'test', protocol: 1,
        maxPayload: 4096, dapPacket: 1024, leaseActive: Boolean(this.lease), allowedPins: 0, freeHeap: 900, minHeap: 800,
        wifi: { ip, ap: faultHere === 'ap', channel, rssi: faultHere === 'rssi' ? -127 : -40, phy: 6,
          he20: this.index !== 0 || fault !== 'he20' },
        otaAvailable: true, pendingBoot: false, bandStage: 0, capabilities: [] };
    }
    override async acquire() {
      this.calls.push(OP.ACQUIRE);
      if (!this.index && fault === 'busy') throw new ProbeError(3);
      if (!this.index && fault === 'acquire') throw new Error('Lost grant');
      this.lease = BigInt(this.index + 1);
    }
    override async renew() {
      assert(clients.every(c => c.closed || c.calls.filter(op => op === OP.DAP).length >= (fault === 'slow-warmup' ? 5 : 8)));
      this.calls.push(OP.RENEW);
      if (!this.index && fault === 'renew') throw new Error('Lost renewal');
    }
    override async release() { this.calls.push(OP.RELEASE); this.lease = 0n; }
    override async rpc(op: number, data = Buffer.alloc(0), lease = this.lease) {
      this.calls.push(op);
      if (op === OP.OTA_STATUS) return Buffer.alloc(28);
      if (op === OP.CONFIG) {
        const pins = Buffer.alloc(48);
        for (let i = 0; i < 4; i++) { pins[i * 12] = i + 1; pins.fill(255, i * 12 + 8, i * 12 + 12); }
        return pins;
      }
      assert.equal(lease, BigInt(this.index + 1)); assert.equal(op, OP.DAP);
      assert.equal(data.length, 2); assert.equal(data[0], 0);
      if (this.calls.filter(op => op === OP.RENEW).length >= (fault === 'slow-warmup' ? 2 : 1) && ++this.measured === 1) {
        // A serial runner cannot finish the first command until it has started every STA.
        if (++entered === clients.filter(c => !c.closed).length) start();
        await together;
      }
      if (fault !== 'fast' && fault !== 'group-loss') await delay(4);
      if (!this.index && fault === 'wrong') return Buffer.from([0, 0]);
      if (!this.index && fault === 'late' && this.measured) await delay(1010);
      if (!this.index && fault === 'stall' && this.measured === 2) {
        const before = clients.map(c => c.measured);
        await delay(377); // Reproduce the longest gap in the three-station recovery run.
        assert(clients.slice(1).every(c => c.measured > before[c.index] + 1));
      }
      if (!this.index && this.measured === 2 && (fault === 'loss' || (fault === 'group-loss' && clients.every(c => !c.closed)))) {
        throw new Error('Lost reply');
      }
      return Buffer.from(dapInfoReply(data[1]), 'hex');
    }
  }
  const factory = (opts: C5ClientOptions) => new Client(opts);
  return { profiles, clients, history, run: (seconds?: number) => runWifi(profiles, seconds, factory),
    matrix: (seconds = 1) => runMatrix(profiles, seconds, factory) };
}

test('Wi-Fi benchmark requires distinct pinned STAs and bounded explicit load before connecting', async () => {
  for (const key of ['id', 'identity', 'host', 'token', 'fingerprint'] as const) {
    const f = fixture(2); f.profiles[1][key] = f.profiles[0][key]!;
    await assert.rejects(f.run(), /Duplicate STA/); assert.equal(f.clients.length, 0);
  }
  await assert.rejects(fixture(5).run(), /one to four/);
  for (const seconds of [0, 1.5, 121, NaN]) await assert.rejects(fixture(1).run(seconds), /seconds/);
});

test('Wi-Fi preflight is read-only and one invalid STA blocks every acquisition', async () => {
  for (const fault of ['', 'he20', 'ap', 'ip', 'mixed']) {
    const f = fixture(3, fault), result = await f.run(fault ? 1 : undefined);
    assert.equal(result.result, fault ? 'failed' : 'passed');
    for (const c of f.clients) { assert.deepEqual(c.calls, [OP.INFO, OP.OTA_STATUS, OP.CONFIG]); assert(c.closed); }
    assert(!JSON.stringify(result).includes(f.profiles[0].token));
  }
});

test('Wi-Fi diagnostics distinguish identity, TLS, unavailable RSSI and a confirmed refusal', async () => {
  for (const [fault, reason] of [['identity', 'device_identity_mismatch'], ['cert', 'certificate_mismatch'], ['busy', 'probe_3']]) {
    const f = fixture(2, fault), report = await f.run(1);
    assert.equal(report.result, 'failed'); assert.equal(report.stations[0].failure?.reason, reason);
    assert.equal(report.stations[0].lease, fault === 'busy' ? 'denied' : 'untouched');
    assert(!f.clients.some(c => c.calls.includes(OP.DAP)));
    if (fault === 'busy') assert.equal(report.stations[1].lease, 'released');
  }
  assert.equal((await fixture(1, 'rssi').run()).stations[0].before?.rssi, null);
});

test('A missing grant, wrong warmup reply or lost renewal releases only confirmed healthy owners', async () => {
  for (const fault of ['acquire', 'wrong', 'renew']) {
    const f = fixture(2, fault), report = await f.run(1);
    assert.equal(report.result, 'failed'); assert.equal(report.totalPerSecond, null);
    assert.equal(report.stations[0].lease, 'unconfirmed'); assert.equal(report.stations[1].lease, 'released');
    assert.equal(f.clients[0].calls.at(-1), fault === 'acquire' ? OP.ACQUIRE : fault === 'renew' ? OP.RENEW : OP.DAP);
    assert.equal(f.clients[1].calls.includes(OP.DAP), fault !== 'acquire');
  }
});

test('A channel change after load preserves the evidence but invalidates throughput', { timeout: 5000 }, async () => {
  const report = await fixture(2, 'drift').run(1);
  assert.equal(report.result, 'failed'); assert.equal(report.totalPerSecond, null);
  assert.equal(report.stations[0].after?.channel, 36); assert.equal(report.stations[0].failure?.stage, 'postflight');
  assert(report.stations.every(s => s.lease === 'released'));
});

test('A reply after the window counts only for latency and cannot establish group throughput', { timeout: 5000 }, async () => {
  const report = await fixture(1, 'late').run(1);
  assert.equal(report.result, 'inconclusive'); assert.equal(report.totalPerSecond, null);
  assert.equal(report.stations[0].completed, 0); assert.equal(report.stations[0].latencyMs?.count, 1);
  assert.deepEqual(report.stations[0].longestGap, { atMs: 0, durationMs: 1000, renewMs: 0 });
  assert.equal(report.stations[0].lease, 'released');
});

test('A stalled STA recovers while both peers continue independently', { timeout: 5000 }, async () => {
  const report = await fixture(3, 'stall').run(1);
  assert.equal(report.result, 'passed');
  const slow = report.stations[0];
  assert(slow.longestGap!.durationMs >= 350 && slow.latencyMs!.over150 >= 1);
  assert(report.stations.every(s => s.completed > 2 && s.lease === 'released'));
});

test('Wi-Fi completion gaps include renewal time without inflating DAP latency', async t => {
  const f = fixture(1, 'fast');
  t.mock.method(performance, 'now', () => {
    const c = f.clients[0];
    return c.measured * 250 + (c.calls.filter(op => op === OP.RENEW).length === 2 ? 2000 : 0);
  });
  const [s] = (await f.run(27)).stations;
  assert.equal(s.completed, 99);
  assert.equal(s.latencyMs?.p99, 250);
  assert.deepEqual(s.longestGap, { atMs: 19000, durationMs: 2250, renewMs: 2000 });
  assert.deepEqual(s.bins.slice(18, 22), [4, 1, 0, 3]); // The reply at exactly 19 s belongs to bin 19.
});

test('Slow warmup renews both local owners before the common measurement window', async t => {
  const f = fixture(2, 'slow-warmup');
  t.mock.method(performance, 'now', () => f.clients[0].calls.filter(op => op === OP.DAP).length * 4000);
  const result = await f.run(5);
  assert.equal(result.result, 'passed');
  for (const c of f.clients) {
    assert.deepEqual(c.calls.filter(op => op === OP.RENEW || op === OP.DAP),
      [...Array(5).fill(OP.DAP), OP.RENEW, ...Array(3).fill(OP.DAP), OP.RENEW, OP.DAP, OP.DAP]);
    assert.equal(c.calls.filter(op => op === OP.RELEASE).length, 1);
  }
});

for (const count of [3, 4]) test('Wi-Fi station measurement with ' + count + ' independent loopback adapters', { timeout: 5000 }, async () => {
  const loss = count === 3, f = fixture(count, loss ? 'loss' : ''), report = await f.run(1);
  assert(f.clients.every(c => c.closed && c.measured > 0));
  assert.equal(report.result, loss ? 'failed' : 'passed');
  if (loss) {
    assert.equal(report.totalPerSecond, null); assert.equal(report.stations[0].failure?.stage, 'measure');
    assert.equal(report.stations[0].failure?.selector, 0xfe);
    assert.equal(report.stations[0].failure?.reason, 'probe_transport');
    assert(report.stations[0].failure!.elapsedMs! >= 0);
    assert.equal(f.clients[0].calls.at(-1), OP.DAP);
    assert.equal(f.clients[0].calls.filter(op => op === OP.DAP).length, 10);
  } else assert.equal(report.totalPerSecond, report.stations.reduce((sum, s) => sum + s.completed, 0));
  for (const s of report.stations.slice(loss ? 1 : 0)) {
    assert.equal(s.lease, 'released'); assert.deepEqual(s.before, s.after);
    assert(s.completed > 2); assert.deepEqual(s.bins, [s.completed]);
    assert(s.latencyMs && s.latencyMs.count >= s.completed && s.latencyMs.count <= s.completed + 1);
  }
});

test('Wi-Fi matrix checks the full set first, stops at version drift, lost grants or no valid samples', async () => {
  const invalid = fixture(2);
  await assert.rejects(invalid.matrix(0), /seconds/); assert.equal(invalid.history.length, 0);
  for (const fault of ['mixed', 'updated', 'acquire', 'late']) {
    const f = fixture(3, fault), report = await f.matrix();
    assert.equal(report.result, fault === 'late' ? 'inconclusive' : 'failed');
    assert.equal(report.rounds.length, fault === 'mixed' ? 0 : 1);
    assert.equal(report.fourVsThree, null);
    assert(f.history.every(c => c.closed));
    assert.equal(f.history.filter(c => c.calls.includes(OP.ACQUIRE)).length, ['acquire', 'late'].includes(fault) ? 1 : 0);
    if (fault === 'acquire') assert.equal(f.history.at(-1)?.calls.at(-1), OP.ACQUIRE);
  }
});

test('Wi-Fi matrix lets healthy stations finish a failed four-way round and skips the final trio', async t => {
  let tick = 0;
  t.mock.method(performance, 'now', () => tick += 12);
  const f = fixture(4, 'group-loss'), report = await f.matrix();
  const last = report.rounds.at(-1)!;
  assert.equal(report.result, 'failed'); assert.equal(report.fourVsThree, null);
  assert.equal(last.stations.length, 4); assert.equal(last.summary, null); assert.equal(last.totalPerSecond, null);
  assert.equal(last.stations[0].failure?.stage, 'measure'); assert.equal(last.stations[0].lease, 'unconfirmed');
  assert.equal(f.clients[0].calls.at(-1), OP.DAP);
  for (const s of last.stations.slice(1)) {
    assert(s.completed > 2); assert.equal(s.lease, 'released'); assert.deepEqual(s.before, s.after);
  }
  assert(f.history.every(c => c.closed));
});

test('Wi-Fi matrix compares the same three before and after four, using each STA’s own baseline', { timeout: 8000 }, async t => {
  let tick = 0;
  t.mock.method(performance, 'now', () => tick += 12);
  for (const count of [2, 3, 4]) {
    const f = fixture(count, 'fast'), report = await f.matrix();
    assert.equal(report.result, 'passed');
    const plan = ['0', '1', ...(count >= 3 ? ['2'] : []), ...(count === 4 ? ['3'] : []), '01',
      ...(count >= 3 ? ['012'] : []), ...(count === 4 ? ['0123', '012'] : [])];
    assert.deepEqual(report.rounds.map(r => r.stations.map(s => s.id.slice(3)).join('')), plan);
    assert(f.history.every(c => c.closed && c.lease === 0n));
    for (const r of report.rounds.slice(count)) {
      const solo = report.rounds.slice(0, r.stations.length).map(b => b.totalPerSecond!);
      assert.equal(r.summary!.retained, r.totalPerSecond! / solo.reduce((a, b) => a + b));
      assert.equal(r.summary!.worstP99Ms, null);
      assert.deepEqual(r.summary!.stations.map(s => s.retained), r.stations.map((s, i) => s.perSecond! / solo[i]));
    }
    if (count < 4) assert.equal(report.fourVsThree, null);
    else {
      const [first, four, last] = report.rounds.slice(-3).map(r => r.totalPerSecond!);
      assert.deepEqual(report.fourVsThree, { threeBefore: first, four, threeAfter: last, aboveBoth: four > Math.max(first, last) });
    }
    const json = JSON.stringify(report);
    assert(!f.profiles.some(p => json.includes(p.token) || json.includes(p.fingerprint)));
  }
});
