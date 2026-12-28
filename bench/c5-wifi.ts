// One real loopback DAP TCP connection per STA. Only the test vectors and checks are shared with the P4 run.
import assert, { AssertionError } from 'node:assert/strict';
import { once } from 'node:events';
import { mkdir, writeFile } from 'node:fs/promises';
import { connect, isIPv4 } from 'node:net';
import type { Socket } from 'node:net';
import { parseArgs } from 'node:util';
import { C5Registry, ControlError, loadC5Profiles } from '../apps/gateway/c5.ts';
import type { C5ClientFactory, C5Profile } from '../apps/gateway/c5.ts';
import { C5Adapters } from '../apps/gateway/c5-adapters.ts';
import { isC5HardwareIdentity } from '../apps/gateway/c5-client.ts';
import { dapInfoReply } from '../firmware/bridge-p4/tools/hil-dap.ts';
import { validateChainPreflight } from '../firmware/bridge-p4/tools/hil-preflight.ts';

const RENEW_INTERVAL_MS = 19000;
const frames = [0xf0, 0xfe, 0xff, 1, 2, 4, 0xf1, 3].map((selector) => {
  const reply = Buffer.from(dapInfoReply(selector), 'hex');
  return {
    request: Buffer.from([0x44, 0x41, 0x50, 0, 2, 0, 1, 0, 0, selector]),
    expected: Buffer.concat([Buffer.from([0x44, 0x41, 0x50, 0, reply.length, 0, 2, 0]), reply]),
  };
});

async function exchange(s: Station, index: number) {
  const { request, expected } = frames[index % frames.length];
  const socket = s.socket!;
  s.selector = request[9];
  const timer = setTimeout(() => socket.destroy(new DOMException('DAP TCP reply timed out', 'TimeoutError')), 12000);
  try {
    socket.write(request);
    let offset = 0;
    while (offset < expected.length) {
      const { value, done } = await s.replies!.next();
      assert(!done, 'Incomplete DAP TCP reply');
      assert(value.equals(expected.subarray(offset, offset + value.length)), 'Incorrect DAP TCP reply or ordering');
      offset += value.length;
    }
    s.selector = undefined;
  } finally { clearTimeout(timer); }
}

function latency(samples: number[]) {
  if (!samples.length) return null;
  samples.sort((a, b) => a - b);
  const at = (p: number) => samples[Math.ceil(samples.length * p) - 1];
  return { count: samples.length, p50: at(0.5), p95: samples.length >= 20 ? at(0.95) : null,
    p99: samples.length >= 100 ? at(0.99) : null, max: samples.at(-1), over150: samples.filter(ms => ms > 150).length };
}

interface Snapshot {
  channel: number; rssi: number | null; freeHeap: number; minHeap: number; version: string; idf: string;
}

interface Station {
  id: string;
  before?: Snapshot;
  active?: Snapshot;
  after?: Snapshot;
  completed: number;
  bins: number[];
  samples: number[];
  longestGap?: { atMs: number; durationMs: number; renewMs: number };
  failure?: { stage: string; reason: string; elapsedMs?: number; selector?: number };
  lease: 'untouched' | 'unconfirmed' | 'denied' | 'released';
  session?: string;
  renewAt?: number;
  socket?: Socket;
  replies?: AsyncIterator<Buffer>;
  selector?: number;
}

function failureReason(error: unknown, transport: string | null) {
  if (error instanceof ControlError && error.code !== 'probe_transport') return error.code;
  // Classify known transport errors without echoing device or connection error text.
  if (transport) {
    if (transport === 'C5 certificate does not match provisioned identity.') return 'certificate_mismatch';
    if (/^C5 HTTP status (401|403)/.test(transport)) return 'http_unauthorized';
    if (/timed out|ETIMEDOUT|operation was aborted/i.test(transport)) return 'transport_timeout';
    return 'probe_transport';
  }
  if (error instanceof ControlError) return error.code;
  if (error instanceof AssertionError) return error.generatedMessage ? 'invalid_response' : error.message.split('\n')[0];
  return error instanceof Error ? error.name : 'unknown';
}

function validateProfiles(profiles: C5Profile[]) {
  assert(profiles.length >= 1 && profiles.length <= 4, 'Select one to four STA profiles');
  for (const p of profiles) {
    assert(isC5HardwareIdentity(p.identity), 'Set an explicit hardware identity for each STA');
    assert(p.host && isIPv4(p.host) && p.host !== '0.0.0.0', 'Set an explicit IPv4 host for each STA');
  }
  for (const key of ['id', 'identity', 'host', 'fingerprint', 'token'] as const) {
    assert(new Set(profiles.map(p => p[key]!.toLowerCase())).size === profiles.length, 'Duplicate STA ' + key);
  }
}

function validateSeconds(seconds: number) {
  assert(Number.isInteger(seconds) && seconds >= 1 && seconds <= 120, 'Use --seconds 1..120');
}

export async function runWifi(profiles: C5Profile[], seconds?: number, clientFactory?: C5ClientFactory,
  reference?: ReadonlyMap<string, Snapshot>) {
  validateProfiles(profiles);
  if (seconds !== undefined) validateSeconds(seconds);
  const stations: Station[] = profiles.map(({ id }) => ({ id, completed: 0, samples: [],
    bins: Array<number>(seconds ?? 0).fill(0), lease: 'untouched' }));
  const registry = new C5Registry(profiles, { discovery: async () => [], clientFactory });
  clearInterval(registry.timer); // No background discovery or renewal after an ambiguous reply.
  const adapters = new C5Adapters(registry);
  let start = 0, windowStartedAt: string | undefined;
  const ok = () => stations.every(s => !s.failure);
  async function renew(s: Station) {
    await registry.renew(s.id, s.session!);
    s.renewAt = performance.now() + RENEW_INTERVAL_MS;
  }
  async function stage(name: string, work: (s: Station, index: number) => Promise<void>) {
    await Promise.all(stations.map(async (s, i) => {
      if (s.failure) return;
      try { await work(s, i); }
      catch (error) {
        if (name === 'acquire' && error instanceof ControlError && /^probe_[0-9]+$/.test(error.code)) s.lease = 'denied';
        const reason = failureReason(error, registry.record(s.id).error);
        s.failure = { stage: name, reason, selector: s.selector,
          elapsedMs: name === 'measure' ? Math.round(performance.now() - start) : undefined };
        s.socket?.destroy();
        adapters.stop(s.id);
      }
    }));
  }
  async function check(s: Station, i: number, phase: 'before' | 'active' | 'after') {
    const detail = await registry.status(s.id, true);
    const { wifi, freeHeap, minHeap, version, idf, id } = detail.info;
    const rssi = wifi.rssi >= -110 && wifi.rssi <= -1 ? wifi.rssi : null;
    s[phase] = { channel: wifi.channel, rssi, freeHeap, minHeap, version, idf };
    validateChainPreflight(detail, profiles[i].identity!, false, phase === 'active' ? 'active' : 'idle');
    assert.equal(wifi.ip, profiles[i].host, 'STA address differs from configured host');
    const expected = phase === 'before' ? reference?.get(id) : s.before;
    if (expected) {
      assert.equal(wifi.channel, expected.channel, 'STA channel changed');
      assert(version === expected.version && idf === expected.idf, 'STA firmware or IDF version changed');
    }
  }
  try {
    await stage('preflight', (s, i) => check(s, i, 'before'));
    if (ok() && stations.some(s => s.before!.channel !== stations[0].before!.channel)) {
      for (const s of stations) s.failure = { stage: 'preflight', reason: 'mixed_channels' };
    }
    if (seconds && ok()) {
      await stage('acquire', async s => {
        s.lease = 'unconfirmed';
        s.session = (await registry.acquire(s.id)).id;
        s.renewAt = performance.now() + RENEW_INTERVAL_MS;
      });
      if (ok()) await stage('active', (s, i) => check(s, i, 'active'));
      if (ok()) await stage('connect', async s => {
        const { port } = await adapters.start(s.id, s.session!, 'openocd');
        const socket = s.socket = connect(port, '127.0.0.1');
        socket.setNoDelay(true); socket.on('error', () => {});
        await once(socket, 'connect', { signal: AbortSignal.timeout(3000) });
        s.replies = socket[Symbol.asyncIterator]();
      });
      // Bound the time a fast station waits for slower peers without an owner renewal.
      for (let n = 0; ok() && n < frames.length; n++) {
        const now = performance.now();
        if (stations.some(s => now >= s.renewAt!)) await stage('renew', renew);
        if (ok()) await stage('warmup', (s, i) => exchange(s, i + n));
      }
      if (ok()) await stage('renew', renew);
      if (ok()) {
        windowStartedAt = new Date().toISOString();
        start = performance.now();
        const end = seconds * 1000;
        const elapsed = () => performance.now() - start;
        await stage('measure', async (s, i) => {
          let lastReply = 0, renewMs = 0;
          function recordGap(until: number) {
            const durationMs = Math.min(until, end) - lastReply;
            if (durationMs > (s.longestGap?.durationMs ?? 0)) s.longestGap = { atMs: lastReply, durationMs, renewMs };
            lastReply = until; renewMs = 0;
          }
          for (;;) {
            let sent = elapsed();
            if (sent >= end) break;
            if (sent >= s.renewAt! - start) {
              await renew(s);
              const renewed = elapsed();
              renewMs = Math.min(renewed, end) - sent;
              sent = renewed;
              if (sent >= end) break;
            }
            assert(s.samples.length < 200000, 'Sample limit reached');
            await exchange(s, i + s.samples.length);
            const received = elapsed();
            s.samples.push(received - sent);
            recordGap(received);
            if (received < end) { s.completed++; s.bins[Math.floor(received / 1000)]++; }
          }
          if (lastReply < end) recordGap(end);
        });
      }
      adapters.close();
      await stage('release', async s => {
        s.socket?.destroy();
        await registry.release(s.id, s.session!);
        s.lease = 'released';
      });
      await stage('postflight', (s, i) => check(s, i, 'after'));
    }
  } finally {
    for (const s of stations) s.socket?.destroy();
    adapters.close(); registry.close();
  }
  const completed = stations.reduce((sum, s) => sum + s.completed, 0);
  const result = !ok() ? 'failed' : windowStartedAt && stations.some(s => !s.completed) ? 'inconclusive' : 'passed';
  return { mode: seconds ? 'wifi-dap-tcp' : 'preflight', seconds, windowStartedAt, targetIo: false, result,
    totalPerSecond: seconds && result === 'passed' ? completed / seconds : null,
    stations: stations.map(({ id, before, active, after, completed, bins, longestGap, samples, failure, lease }, i) => ({
      id, identity: profiles[i].identity!, before, active, after, lease, failure, completed, bins, longestGap,
      perSecond: windowStartedAt ? completed / seconds! : null, latencyMs: latency(samples),
    })) };
}

type Round = Awaited<ReturnType<typeof runWifi>>;

function summarize(round: Round, solo: ReadonlyMap<string, number>) {
  if (round.result !== 'passed') return null;
  const stations = round.stations.map(({ id, identity, perSecond, latencyMs, bins, longestGap }) => ({
    id, perSecond, retained: perSecond! / solo.get(identity)!, p95Ms: latencyMs!.p95, p99Ms: latencyMs!.p99,
    zeroSeconds: bins.filter(n => !n).length, longestGapMs: longestGap?.durationMs, over150: latencyMs!.over150,
  }));
  const worst = (key: 'p95Ms' | 'p99Ms') => stations.some(s => s[key] === null) ? null : Math.max(...stations.map(s => s[key]!));
  const sum = round.stations.reduce((n, s) => n + solo.get(s.identity)!, 0);
  const lowest = stations.reduce((a, b) => b.retained < a.retained ? b : a);
  return { totalPerSecond: round.totalPerSecond, retained: round.totalPerSecond! / sum, lowestRetainedId: lowest.id,
    worstP95Ms: worst('p95Ms'), worstP99Ms: worst('p99Ms'), stations };
}

export async function runMatrix(profiles: C5Profile[], seconds: number, clientFactory?: C5ClientFactory) {
  validateSeconds(seconds);
  assert(profiles.length >= 2, 'Use --matrix with two to four STAs');
  const preflight = await runWifi(profiles, undefined, clientFactory);
  const rounds: (Round & { summary: ReturnType<typeof summarize> })[] = [];
  const groups = profiles.map(p => [p]);
  for (let size = 2; size <= profiles.length; size++) groups.push(profiles.slice(0, size));
  if (profiles.length === 4) groups.push(profiles.slice(0, 3));
  const reference = new Map(preflight.stations.map(s => [s.identity, s.before!]));
  const solo = new Map<string, number>();
  let result = preflight.result;
  for (const group of groups) {
    if (result !== 'passed') break;
    if (import.meta.main) console.error('[' + (rounds.length + 1) + '/' + groups.length + '] ' + group.map(p => p.id).join(' '));
    const round = await runWifi(group, seconds, clientFactory, reference);
    result = round.result;
    if (group.length === 1 && result === 'passed') solo.set(round.stations[0].identity, round.totalPerSecond!);
    rounds.push({ ...round, summary: summarize(round, solo) });
  }
  let fourVsThree = null;
  if (profiles.length === 4 && result === 'passed') {
    const [threeBefore, four, threeAfter] = rounds.slice(-3).map(r => r.totalPerSecond!);
    fourVsThree = { threeBefore, four, threeAfter, aboveBoth: four > Math.max(threeBefore, threeAfter) };
  }
  return { mode: 'wifi-matrix', seconds, targetIo: false, result, preflight, rounds, fourVsThree };
}

if (import.meta.main) {
  try {
    const { values, positionals } = parseArgs({ allowPositionals: true, options: {
      config: { type: 'string' }, seconds: { type: 'string' }, matrix: { type: 'boolean' }, 'config-only': { type: 'boolean' },
    } });
    assert(values.config && positionals.length, 'Usage: node bench/c5-wifi.ts --config FILE [--config-only | --seconds 1..120 [--matrix]] STA_ID ...');
    assert(!values['config-only'] || (!values.matrix && values.seconds === undefined), 'Use --config-only without load options');
    assert(!values.matrix || values.seconds !== undefined, '--matrix requires --seconds');
    const profiles = await loadC5Profiles(values.config);
    const selected = positionals.map(id => {
      const p = profiles.find(profile => profile.id === id);
      assert(p, 'Unknown STA profile'); return p;
    });
    if (values['config-only']) {
      validateProfiles(selected);
      console.log(JSON.stringify({ mode: 'config-only', result: 'passed', stations: selected.map(({ id, identity }) => ({ id, identity })) }));
    } else if (values.matrix) {
      const dir = new URL('./results/', import.meta.url);
      const name = 'c5-wifi-' + new Date().toISOString().replaceAll(':', '-') + '.json';
      await mkdir(dir, { recursive: true });
      const report = await runMatrix(selected, Number(values.seconds));
      try { await writeFile(new URL(name, dir), JSON.stringify(report, null, 2), { flag: 'wx' }); }
      catch {
        console.log(JSON.stringify(report));
        assert.fail('Could not save bench/results report. The full result is on stdout.');
      }
      const { result, rounds, preflight, fourVsThree } = report;
      console.log(JSON.stringify({ result, file: 'bench/results/' + name, fourVsThree, summary: rounds.map(r => r.summary),
        stopped: result !== 'passed' ? (rounds.at(-1) ?? preflight).stations.map(({ id, lease, failure, completed }) =>
          ({ id, lease, failure, completed })) : undefined }, null, 2));
      if (result !== 'passed') process.exitCode = 1;
    } else {
      const report = await runWifi(selected, values.seconds === undefined ? undefined : Number(values.seconds));
      console.log(JSON.stringify(report, null, 2));
      if (report.result !== 'passed') process.exitCode = 1;
    }
  } catch (error) {
    console.error(error instanceof AssertionError ? error.message : 'Check the arguments, local profiles and certificates.');
    process.exitCode = 1;
  }
}
