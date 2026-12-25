import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { connect } from 'node:net';
import type { AddressInfo } from 'node:net';
import { parseArgs, promisify } from 'node:util';
import { C5Registry, loadC5Profiles } from '../../../apps/gateway/c5.ts';
import type { C5OtaState, C5Session } from '../../../apps/gateway/c5.ts';
import { createGatewayServer } from '../../../apps/gateway/server.ts';
import { P4Bridge } from '../../../apps/gateway/p4-bridge.ts';
import type { C5DeviceInfo } from '../../../apps/gateway/c5-client.ts';
import { createC5OtaManifest } from '../../../apps/gateway/c5-ota-manifest.ts';
import { validateChainPreflight } from './hil-preflight.ts';
import { checkUnmappedDap, dapInfoReply } from './hil-dap.ts';
import type { ChainDetail } from './hil-preflight.ts';
import { HilHttpClient, HilHttpError, detailWhenReady, rebootStaAndRecover } from './hil-recovery.ts';
import type { HilRequestOptions } from './hil-recovery.ts';

type Route = 'p4-local' | 'p4-peer';
type Snapshot = { profile: string; route: Route; detail: ChainDetail };
type HilApi = <T>(path: string, method?: string, route?: Route, body?: unknown, expected?: number) => Promise<T>;

export async function renewHilSessions(
  devices: readonly { id: string; route: Route }[], sessions: Map<string, C5Session>,
  renew: (id: string, sessionId: string, route: Route) => Promise<C5Session>,
  force = false, now = Date.now,
): Promise<void> {
  for (const { id, route } of devices) {
    const session = sessions.get(id);
    if (!session || (!force && session.deadline - now() > 40000)) continue;
    sessions.set(id, await renew(id, session.id, route));
  }
}

export async function checkReservedPins(api: HilApi, snapshots: readonly Snapshot[], sessionId: string,
  renew: () => Promise<void>): Promise<void> {
  const ap = snapshots.find((snapshot) => snapshot.route === 'p4-local');
  assert(ap, 'An AP preflight snapshot is required');
  const rejected = await api<{ error?: { code?: string } }>('c5/' + ap.profile + '/pins', 'PUT', undefined,
    { sessionId, transport: 'p4-local', protocol: 2, pins: [0, 1], hz: 115200 }, 409);
  assert.equal(rejected.error?.code, 'probe_3', 'The active AP SPI link must reject its reserved GPIOs as C5 BUSY');
  for (const { profile, route, detail } of snapshots) {
    await renew();
    const after = await api<ChainDetail>('c5/' + profile, 'GET', route);
    assert.deepEqual(after.pins, detail.pins, 'Target CONFIG must remain unchanged for ' + profile);
    validateChainPreflight(after, detail.info.id, route === 'p4-local', 'active', detail.info.wifi.channel);
  }
}

export async function tcpDap(port: number, http: HilHttpClient, renewSessions: (force?: boolean) => Promise<void>) {
  const socket = connect({ host: '127.0.0.1', port });
  socket.on('error', () => {});
  socket.setNoDelay(true);
  try {
    await once(socket, 'connect');
    // INFO only: compare the same ordered requests without driving target pins.
    const requests = [0xf0, 0xfe, 0xff, 1, 2, 4, 0xf1, 3].map((selector) =>
      Buffer.from([0x44, 0x41, 0x50, 0, 2, 0, 1, 0, 0, selector]));
    function exchange(batch: Buffer[], split: boolean): Promise<Buffer[]> {
      return new Promise((resolve, reject) => {
        let data: Buffer = Buffer.alloc(0);
        const replies: Buffer[] = [];
        const cleanup = () => {
          clearTimeout(timer); socket.off('data', read); socket.off('error', fail); socket.off('close', closed);
        };
        const fail = (error: Error) => { cleanup(); socket.destroy(); reject(http.stopUnknown('DAP TCP ' + error.message, error)); };
        const closed = () => fail(new Error('DAP TCP closed before all responses; no requests were replayed'));
        const timer = setTimeout(() => fail(new Error('DAP TCP timed out; no requests were replayed')), 30000);
        const read = (chunk: Buffer) => {
          try {
            data = Buffer.concat([data, chunk]);
            assert(data.length <= batch.length * 1032, 'Oversized DAP TCP response batch');
            while (data.length >= 8) {
              const count = data.readUInt16LE(4);
              assert.equal(data.readUInt32LE(), 0x00504144);
              assert.equal(data[6], 2); assert.equal(data[7], 0);
              assert(count >= 2 && count <= 1024, 'Invalid DAP TCP response length');
              if (data.length < 8 + count) break;
              assert(replies.length < batch.length, 'Duplicate DAP TCP response');
              assert.equal(data.toString('hex', 8, 8 + count), dapInfoReply(batch[replies.length][9]),
                'Unexpected DAP INFO response or order');
              replies.push(Buffer.from(data.subarray(8, 8 + count))); data = data.subarray(8 + count);
            }
            if (replies.length === batch.length) {
              assert.equal(data.length, 0, 'Unexpected trailing DAP TCP bytes'); cleanup(); resolve(replies);
            }
          } catch (error) { fail(error instanceof Error ? error : new Error(String(error))); }
        };
        socket.on('data', read); socket.once('error', fail); socket.once('close', closed);
        const wire = Buffer.concat(batch);
        if (split) { socket.write(wire.subarray(0, 3)); socket.write(wire.subarray(3, 11)); socket.write(wire.subarray(11)); }
        else socket.write(wire);
      });
    }
    const sequential: Buffer[] = [];
    let sequentialMs = 0;
    for (const request of requests) {
      await renewSessions();
      const sequentialStarted = performance.now();
      sequential.push(...await exchange([request], false));
      sequentialMs += performance.now() - sequentialStarted;
    }
    await renewSessions(true);
    const pipelinedStarted = performance.now();
    const pipelined = await exchange(requests, true);
    const pipelinedMs = performance.now() - pipelinedStarted;
    assert.deepEqual(pipelined, sequential, 'Sequential and pipelined DAP INFO must match byte for byte and in order');
    return { requestsPerMode: requests.length, byteIdentical: true, sequentialMs, pipelinedMs, targetIo: false };
  } finally { socket.destroy(); }
}

function timings(samples: number[]) {
  const sorted = [...samples].sort((a, b) => a - b);
  const percentile = (fraction: number) => sorted[Math.ceil(sorted.length * fraction) - 1];
  return { count: sorted.length, min: sorted[0], median: percentile(0.5),
    p95: percentile(0.95), p99: percentile(0.99), max: sorted.at(-1) };
}

function validateSampleCount(count: number) {
  assert(Number.isInteger(count) && count >= 100 && count <= 6000, 'dap-samples must be 100..6000');
}

export async function measureDap(count: number, renew: () => Promise<void>, request: (index: number) => Promise<void>,
  checkLink: (through: number, latencyMs: ReturnType<typeof timings>) =>
    Promise<{ channel: number; apRssiDbm: number; staRssiDbm: number; pingMs: number }>,
  now = () => performance.now()) {
  validateSampleCount(count);
  const windows = [];
  const samples: number[] = [], start = now();
  let offset = 0;
  while (samples.length < count) {
    await renew();
    const before = now();
    await request(samples.length + 1);
    samples.push(now() - before);
    // Keep a short remainder with the preceding window so every P99 has at least 100 samples.
    const left = count - samples.length;
    if (!left || (samples.length - offset === 100 && left >= 100)) {
      const latencyMs = timings(samples.slice(offset));
      windows.push({ through: samples.length, latencyMs, ...await checkLink(samples.length, latencyMs) });
      offset = samples.length;
    }
  }
  const elapsedMs = now() - start;
  return { latencyMs: timings(samples), elapsedMs, requestsPerSecond: count * 1000 / elapsedMs, windows, samplesMs: samples };
}

const pyocdVersion = '0.46.1';
const pyocdScript = new URL('../../probe-c5/tools/hil_pyocd.py', import.meta.url);

export function checkPyocdReport(stdout: string, identity: string) {
  const report = JSON.parse(stdout);
  assert.deepEqual(report, { pyocd: pyocdVersion, identity, protocolVersion: [2, 1, 2],
    packetSize: 1024, capabilities: 0x31, targetIo: false }, 'Unexpected pyOCD TCP identity or DAP capabilities');
  return report;
}

async function main() {
const { values } = parseArgs({ options: {
  port: { type: 'string' }, config: { type: 'string' }, ap: { type: 'string' }, sta: { type: 'string' },
  cycles: { type: 'string', default: '20' },
  'dap-samples': { type: 'string' },
  'preflight-only': { type: 'boolean', default: false },
  'reboot-sta': { type: 'boolean', default: false },
  'pyocd-python': { type: 'string' },
  'ota-image': { type: 'string' }, 'ota-key': { type: 'string' },
} });
const cycles = Number(values.cycles);
const dapSamples = values['dap-samples'] === undefined ? 0 : Number(values['dap-samples']);
if (values['dap-samples'] !== undefined) {
  assert(!values['preflight-only'], '--dap-samples requires active HIL');
  validateSampleCount(dapSamples);
}
assert(values.port && values.config && values.ap && values.sta && values.ap !== values.sta,
  'Use --port COMx --config local-gateway.json --ap profile-id --sta profile-id [--preflight-only | --cycles 20 [--reboot-sta]]');
assert(Number.isInteger(cycles) && cycles >= 1 && cycles <= 1000, 'cycles must be 1..1000');
assert(Boolean(values['ota-image']) === Boolean(values['ota-key']), 'OTA HIL requires both --ota-image and --ota-key');
const pyocdPython = values['pyocd-python'];
assert(!values['preflight-only'] || !(values['ota-image'] || pyocdPython !== undefined || values['reboot-sta']),
  '--preflight-only cannot be combined with OTA or debugger checks or --reboot-sta');
if (pyocdPython !== undefined) {
  try {
    assert(pyocdPython.trim());
    // Registering an empty TCP endpoint list loads the adapter without opening a connection.
    const { stdout } = await promisify(execFile)(pyocdPython, ['-B', '-c',
      'import sys; sys.path.insert(0, sys.argv[1]); from hil_pyocd import register; register({}); import pyocd; print(pyocd.__version__)',
      fileURLToPath(new URL('.', pyocdScript)),
    ], { windowsHide: true, timeout: 10000, maxBuffer: 65536 });
    assert.equal(stdout.trim(), pyocdVersion);
  } catch {
    console.error('--pyocd-python requires a working Python interpreter with pyOCD ' + pyocdVersion + ' and the TCP adapter modules');
    process.exitCode = 1;
    return;
  }
}
const profiles = await loadC5Profiles(values.config);
for (const id of [values.ap, values.sta]) assert(profiles.find((profile) => profile.id === id)?.identity, 'A provisioned hardware identity is required for ' + id);
const registry = new C5Registry(profiles, {
  discovery: async () => [],
  clientFactory() { throw new Error('Direct computer Wi-Fi is forbidden during P4 chain HIL'); },
});
// This private HIL instance explicitly sequences both routes on one shared P4.
// Automatic maintenance would add concurrent INFO/renewal RPCs every five seconds.
clearInterval(registry.timer);
const bridge = new P4Bridge();
const server = createGatewayServer({ c5Registry: registry, p4Bridge: bridge });
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const base = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
const http = new HilHttpClient(base);
type Detail = ChainDetail;
const devices = [{ id: values.ap, route: 'p4-local' as Route }, { id: values.sta, route: 'p4-peer' as Route }];
const sessions = new Map<string, C5Session>();
const dapTimes: number[] = [];
let otaCleanup: { id: string; jobId: string } | null = null;
let stage = 'open P4 CDC';
async function api<T>(path: string, method = 'GET', route?: Route, body?: unknown, expected = 200,
  options?: HilRequestOptions): Promise<T> {
  return http.request<T>(path, method, route, body, expected, options);
}
async function renewSessions(force = false): Promise<void> {
  await renewHilSessions(devices, sessions, (id, sessionId, route) =>
    api<C5Session>('c5/' + id + '/session/' + sessionId + '/renew', 'POST', route), force);
}
async function dapInfo(id: string, route: Route, record = true): Promise<void> {
  const started = performance.now();
  const result = await api<{ data: string; byteLength: number }>('c5/' + id + '/dap', 'POST', undefined,
    { sessionId: sessions.get(id)!.id, transport: route, data: '00ff' });
  if (result?.data !== dapInfoReply(0xff) || result.byteLength !== 4)
    throw http.stopUnknown('Expected a 1024-byte DAP packet', result);
  if (record && route === 'p4-peer') dapTimes.push(performance.now() - started);
}

const started = performance.now();
try {
  await api('p4/connect', 'POST', undefined, { path: values.port });
  stage = 'P4 to AP PING';
  const initialPing = await http.ping();
  const hardware: C5DeviceInfo[] = [];
  const snapshots: Snapshot[] = [];
  for (const { id, route } of devices) {
    stage = 'identity/session/' + id;
    console.error(stage);
    const detail = await detailWhenReady(http, id, route, { retry: !values['preflight-only'] });
    validateChainPreflight(detail, profiles.find((profile) => profile.id === id)!.identity!, route === 'p4-local', 'idle', initialPing.channel);
    hardware.push(detail.info);
    snapshots.push({ profile: id, route, detail });
    console.error(JSON.stringify({ stage: 'identity', profile: id, route, info: detail.info }));
  }
  if (values['preflight-only']) {
    console.log(JSON.stringify({ result: 'passed', mode: 'preflight-only', initialPing, snapshots, targetIo: false,
      checks: ['identity/role', 'PING/AP/STA channel and IPv4', 'STA HE20', 'idle lease/band/OTA', 'four unconfigured target pin maps'],
      notTested: ['target wiring/voltage', 'target SWD/UART/SPI', 'DAP adapter', 'USB negotiated speed'],
    }, null, 2));
  } else {
    for (const { id, route } of devices) {
      await renewSessions();
      stage = 'session/DAP/' + id;
      sessions.set(id, await api<C5Session>('c5/' + id + '/session', 'POST', route, undefined, 201));
      const duplicate = await api<{ error?: { code?: string } }>('c5/' + id + '/session', 'POST', route, undefined, 409);
      assert.equal(duplicate.error?.code, 'session_busy', 'Only a competing session proves lease exclusivity');
      await renewSessions();
      await dapInfo(id, route);
      await renewSessions(true);
    }
    const sta = devices[1];
    stage = 'DAP commands with unmapped target pins';
    const dapCoverage = await checkUnmappedDap(http, sta.id, hardware[1].id, sessions.get(sta.id)!.id,
      renewSessions, initialPing.channel);
    stage = 'steady wireless DAP_Info';
    const steadyDap = dapSamples ? await measureDap(dapSamples, renewSessions,
      (index) => {
        stage = 'wireless DAP_Info ' + index + '/' + dapSamples;
        return dapInfo(sta.id, sta.route, false);
      }, async (through, latencyMs) => {
        stage = 'link check after DAP_Info ' + through + '/' + dapSamples;
        await renewSessions();
        const start = performance.now();
        const ping = await http.ping();
        const pingMs = performance.now() - start;
        const detail = await api<Detail>('c5/' + sta.id, 'GET', sta.route);
        validateChainPreflight(detail, hardware[1].id, false, 'active', ping.channel);
        const link = { channel: ping.channel, apRssiDbm: ping.rssiDbm, staRssiDbm: detail.info.wifi.rssi, pingMs };
        console.error(JSON.stringify({ stage: 'DAP_Info', through, total: dapSamples, latencyMs, ...link }));
        return link;
      }) : null;
    stage = 'DAP TCP adapter';
    await renewSessions(true);
    const adapter = await api<{ port: number }>('c5/' + sta.id + '/adapters', 'POST', undefined,
      { sessionId: sessions.get(sta.id)!.id, transport: sta.route, type: 'openocd' }, 201);
    await renewSessions(true);
    const tcpCrossCheck = await tcpDap(adapter.port, http, renewSessions);
    await renewSessions(true);
    let pyocd: unknown = null;
    if (pyocdPython !== undefined) {
      stage = 'pyOCD INFO via P4/wireless';
      try {
        const { stdout } = await promisify(execFile)(pyocdPython, [
          '-B', fileURLToPath(pyocdScript),
          '--identity', sta.id, '--port', String(adapter.port),
        ], { windowsHide: true, timeout: 30000, maxBuffer: 65536 });
        pyocd = checkPyocdReport(stdout, sta.id);
      } catch (error) { throw http.stopUnknown('pyOCD INFO', error); }
      await renewSessions(true);
    }
    await api('c5/' + sta.id + '/adapters/stop', 'POST', undefined, { sessionId: sessions.get(sta.id)!.id });

    let ota: unknown = null;
    if (values['ota-image'] && values['ota-key']) {
      await renewSessions(true);
      stage = 'signed inactive-slot OTA upload/verify/abort';
      const before = await api<Detail>('c5/' + sta.id, 'GET', sta.route);
      assert.equal(before.ota.phase, 0, 'OTA HIL requires an empty journal');
      const image = await readFile(values['ota-image']);
      const manifest = createC5OtaManifest(image, await readFile(values['ota-key']), before.info);
      const wire = Buffer.concat([manifest, image]), jobId = manifest.readBigUInt64LE().toString();
      // The AP owns no target operation during a long STA upload; let its lease go.
      const ap = devices[0];
      await api('c5/' + ap.id + '/session/' + sessions.get(ap.id)!.id, 'DELETE', ap.route);
      sessions.delete(ap.id);
      otaCleanup = { id: sta.id, jobId };
      const uploadStarted = performance.now();
      // One upload attempt: an ambiguous failure must be inspected, never replayed.
      const state = await api<C5OtaState>('c5/' + sta.id + '/ota', 'POST', sta.route, undefined, 200,
        { timeoutMs: 190000, rawBody: wire, headers: { 'Content-Type': 'application/octet-stream',
          'Content-Length': String(wire.length), 'X-TetherBench-Session': sessions.get(sta.id)!.id } });
      assert.equal(state.jobId, jobId); assert.equal(state.phase, 2);
      assert.equal(state.received, image.length); assert.equal(state.checkpoint, image.length);
      assert.equal(state.total, image.length); assert.equal(state.pendingBoot, false);
      const uploadMs = performance.now() - uploadStarted;
      await renewSessions(true);
      const verified = await api<Detail>('c5/' + sta.id, 'GET', sta.route);
      assert.deepEqual(verified.ota, state);
      await renewSessions();
      await api('c5/' + sta.id + '/ota/abort', 'POST', undefined,
        { sessionId: sessions.get(sta.id)!.id, transport: sta.route, jobId });
      const after = await api<Detail>('c5/' + sta.id, 'GET', sta.route);
      assert.equal(after.ota.phase, 0); assert.equal(after.ota.jobId, '0');
      assert.equal(after.info.id, before.info.id); assert.equal(after.info.version, before.info.version);
      assert.equal(after.info.pendingBoot, false);
      otaCleanup = null;
      ota = { imageBytes: image.length, uploadMs, bytesPerSecond: image.length * 1000 / uploadMs,
        verified: true, aborted: true, activated: false };
      console.error(JSON.stringify({ stage: 'inactive-slot OTA', result: ota }));
      sessions.set(ap.id, await api<C5Session>('c5/' + ap.id + '/session', 'POST', ap.route, undefined, 201));
    }

    stage = 'SPI reserved pins';
    await renewSessions(true);
    await checkReservedPins(api, snapshots, sessions.get(values.ap)!.id, renewSessions);
    stage = 'sustained PING and wireless DAP';
    const times: number[] = [];
    for (let i = 0; i < cycles; i++) {
      await renewSessions();
      const before = performance.now();
      await http.ping();
      times.push(performance.now() - before);
      if (i % 50 === 0) { await renewSessions(); await dapInfo(sta.id, sta.route); }
    }
    stage = 'serial disconnect/reconnect';
    await renewSessions(true);
    await api('p4/disconnect', 'POST');
    await api('p4/connect', 'POST', undefined, { path: values.port });
    const reconnectPing = await http.ping();
    const afterHardware: C5DeviceInfo[] = [];
    for (const { profile: id, route, detail: before } of snapshots) {
      const rebound = await api<Detail>('c5/' + id + '/refresh', 'POST', route);
      validateChainPreflight(rebound, before.info.id, route === 'p4-local', 'active', reconnectPing.channel);
      sessions.set(id, await api<C5Session>('c5/' + id + '/session/' + sessions.get(id)!.id + '/renew', 'POST', route));
      await dapInfo(id, route);
      await api('c5/' + id + '/session/' + sessions.get(id)!.id, 'DELETE', route);
      sessions.delete(id);
      const detail = await api<Detail>('c5/' + id, 'GET', route);
      validateChainPreflight(detail, before.info.id, route === 'p4-local', 'idle', reconnectPing.channel);
      afterHardware.push(detail.info);
    }
    let staRebootRecovery: unknown = null;
    if (values['reboot-sta']) {
      stage = 'STA single reboot and 90-second recovery';
      staRebootRecovery = await rebootStaAndRecover(http, {
        ap: { id: values.ap, identity: profiles.find((profile) => profile.id === values.ap)!.identity! },
        sta: { id: values.sta, identity: profiles.find((profile) => profile.id === values.sta)!.identity! }, sessions,
      });
    }
    console.log(JSON.stringify({ result: 'passed', cycles, elapsedMs: Math.round(performance.now() - started),
      initialPing, reconnectPing, dapCoverage, steadyDap, pingMs: timings(times), wirelessDapInfoMs: timings(dapTimes),
      hardware, afterHardware, tcpCrossCheck, pyocd, ota, staRebootRecovery, checks: ['identity', 'PING/AP/STA channel and IPv4', 'Wi-Fi HE20', 'status/OTA status/CONFIG', 'lease exclusivity/renew/release',
        'CMSIS-DAP INFO', '3 DAP opcodes executed and 13 rejected with unmapped pins', 'DAP TCP adapter',
        'reserved pin rejection', 'serial reconnect'],
      notTested: ['USB negotiated speed', 'native USB CMSIS-DAP enumeration', 'target SWD/UART/SPI transactions',
        'OTA install or power-cut recovery', 'AP/STA band switching'],
    }, null, 2));
  }
} catch (error) {
  console.error(JSON.stringify({ result: 'failed', stage, port: values.port,
    ...(error instanceof HilHttpError ? { status: error.status, code: error.code } : {}),
    error: error instanceof Error ? error.message : String(error) }));
  process.exitCode = 1;
} finally {
  if (!http.canContinue) console.error('HIL stopped; no cleanup RPCs will be sent. Inspect device state and wait for lease expiry before another run.');
  if (http.canContinue && otaCleanup) {
    try {
      const { id, jobId } = otaCleanup, detail = await api<Detail>('c5/' + id, 'GET', 'p4-peer');
      if (detail.ota.jobId === jobId && [1, 2].includes(detail.ota.phase)) {
        await api('c5/' + id + '/ota/abort', 'POST', undefined,
          { sessionId: sessions.get(id)!.id, transport: 'p4-peer', jobId });
      }
    } catch { console.error('OTA cleanup unconfirmed; inspect the device journal before another update'); }
  }
  for (const { id, route } of devices) {
    if (!http.canContinue) break;
    const session = sessions.get(id);
    if (session) {
      try { await api('c5/' + id + '/session/' + session.id, 'DELETE', route); }
      catch { console.error('Lease cleanup unconfirmed for ' + id + '; wait for the device lease timeout'); }
    }
  }
  // Local teardown sends no device RPCs and prevents an aborted HTTP handler
  // from continuing with subsequent INFO/CONFIG/OTA steps during shutdown.
  registry.close();
  bridge.close();
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
}
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) await main();
