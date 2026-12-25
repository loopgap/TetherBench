import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { C5Session } from '../apps/gateway/c5.ts';
import { HilDeadlineError, HilHttpClient, HilHttpError, HilRequestUnknownError, detailWhenReady,
  rebootStaAndRecover } from '../firmware/bridge-p4/tools/hil-recovery.ts';
import type { ChainDetail } from '../firmware/bridge-p4/tools/hil-preflight.ts';

const ap = { id: 'ap', identity: 'c5-001122334455' }, sta = { id: 'sta', identity: 'c5-112233445566' };
const session = (id: string): C5Session => ({ id, deviceId: sta.id, deadline: 60000 });
const ping = { role: 'AP C5', linkProfile: 1, wifiReady: true, channel: 36, rssiDbm: -40 };
function detail(isAp: boolean): ChainDetail {
  return {
    info: { id: isAp ? ap.identity : sta.identity, board: 'esp32c5-n4', version: 'test', idf: '6.1.1', protocol: 1,
      maxPayload: 4096, dapPacket: 1024, leaseActive: false, allowedPins: 0,
      freeHeap: 1000, minHeap: 900, pendingBoot: false, bandStage: 0, otaAvailable: true,
      capabilities: [], wifi: { ip: '192.168.4.2', ap: isAp, he20: isAp ? null : true,
        channel: 36, rssi: -40, phy: isAp ? -1 : 6 } },
    pins: [1, 2, 3, 4].map((protocol) => ({ protocol, count: 0, hz: 0, pins: [-1, -1, -1, -1] })),
    ota: { jobId: '0', phase: 0, received: 0, checkpoint: 0, total: 0, pendingBoot: false },
  };
}

interface Step {
  path: string;
  status?: number;
  data?: unknown;
  headerMs?: number;
  bodyMs?: number;
  failure?: 'network' | 'json' | 'abort';
}

function fixture(steps: Step[]) {
  let now = 0, active = 0, maximumActive = 0;
  const calls: Array<{ path: string; method: string; body: unknown; headers: Headers; started: number }> = [];
  const timeouts: number[] = [], controllers: AbortController[] = [];
  const client = new HilHttpClient('http://loopback', {
    now: () => now,
    timeoutSignal(ms) { timeouts.push(ms); const controller = new AbortController(); controllers.push(controller); return controller.signal; },
    async fetch(url, init) {
      const path = new URL(url).pathname.replace('/api/v1/', '');
      const step = steps[calls.length];
      assert(step, 'No additional HTTP requests are permitted');
      assert.equal(path, step.path);
      calls.push({ path, method: init.method!, body: init.body ? JSON.parse(String(init.body)) : undefined,
        headers: new Headers(init.headers), started: now });
      maximumActive = Math.max(maximumActive, ++active);
      now += step.headerMs ?? 0;
      if (step.failure === 'network') throw new TypeError('Connection ended before the response completed');
      return { status: step.status ?? 200, async json() {
        now += step.bodyMs ?? 0;
        if (step.failure === 'abort') {
          controllers.at(-1)!.abort(new DOMException('Timed out while reading body', 'TimeoutError'));
          throw controllers.at(-1)!.signal.reason;
        }
        if (step.failure === 'json') throw new SyntaxError('Incomplete JSON response');
        active--;
        return step.data ?? (path === 'p4/ping' ? ping : {});
      } };
    },
  });
  return { client, calls, timeouts, get now() { return now; }, get maximumActive() { return maximumActive; },
    async sleep(ms: number) { now += ms; } };
}

const offline = { error: { code: 'p4_link_offline', message: 'P4/C5 link returned OFFLINE' } };

test('P4 PING rejects a wrong AP, unavailable radio or channel drift during a run', async () => {
  for (const change of [{ role: 'STA C5' }, { linkProfile: 0 }, { wifiReady: false }, { channel: 0 }, { channel: 6 }]) {
    const f = fixture([{ path: 'p4/ping' }, { path: 'p4/ping', data: { ...ping, ...change } }]);
    assert.deepEqual(await f.client.ping(), ping);
    await assert.rejects(f.client.ping(), /P4 PING/);
    assert.equal(f.calls.length, 2);
  }
});

test('ready detail consumes refresh directly without a duplicate GET', async () => {
  const expected = detail(false), f = fixture([{ path: 'c5/sta/refresh', data: expected }]);
  assert.equal(await detailWhenReady(f.client, 'sta', 'p4-peer'), expected);
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0].method, 'POST');
  assert.equal(f.calls[0].headers.get('X-TetherBench-Transport'), 'p4-peer');
  assert.equal(f.timeouts[0], 32000);
});

test('known HTTP errors retry sequentially and every request uses the remaining total budget', async () => {
  const expected = detail(false), f = fixture([
    { path: 'c5/sta/refresh', status: 503, data: offline, bodyMs: 20000 },
    { path: 'p4/ping', bodyMs: 1000 },
    { path: 'c5/sta/refresh', data: expected, bodyMs: 1000 },
  ]);
  assert.equal(await detailWhenReady(f.client, 'sta', 'p4-peer', { deadline: 45000, sleep: f.sleep }), expected);
  assert.deepEqual(f.timeouts, [32000, 23000, 22000]);
  assert.deepEqual(f.calls.map(({ path }) => path), ['c5/sta/refresh', 'p4/ping', 'c5/sta/refresh']);
  assert.equal(f.maximumActive, 1);
});

test('a complete body received after the deadline cannot pass or start another request', async () => {
  for (const status of [200, 503]) {
    const f = fixture([{ path: 'c5/sta/refresh', status, data: status === 200 ? detail(false) : offline,
      headerMs: 2000, bodyMs: 8001 }]);
    await assert.rejects(detailWhenReady(f.client, 'sta', 'p4-peer', { deadline: 10000, sleep: f.sleep }), HilDeadlineError);
    assert.equal(f.calls.length, 1);
    assert.equal(f.client.canContinue, false);
    await assert.rejects(f.client.request('p4/disconnect', 'POST'), HilDeadlineError);
    assert.equal(f.calls.length, 1);
  }
});

test('each HTTP body must finish before its own timeout even if the abort timer is delayed', async () => {
  const before = fixture([{ path: 'c5/sta/refresh', data: detail(false), headerMs: 1000, bodyMs: 30999 }]);
  await detailWhenReady(before.client, 'sta', 'p4-peer', { deadline: 90000 });
  assert.equal(before.client.canContinue, true);
  const responses = [{ status: 200, data: detail(false) }, { status: 503, data: offline },
    { status: 409, data: { error: { code: 'p4_identity_mismatch' } } }];
  for (const response of responses) for (const bodyMs of [31000, 31001]) {
    const f = fixture([{ path: 'c5/sta/refresh', ...response, headerMs: 1000, bodyMs }]);
    await assert.rejects(detailWhenReady(f.client, 'sta', 'p4-peer', { deadline: 90000, sleep: f.sleep }),
      HilRequestUnknownError);
    assert.equal(f.client.canContinue, false);
    await assert.rejects(f.client.request('c5/sta/session/owner', 'DELETE'), HilRequestUnknownError);
    assert.equal(f.calls.length, 1);
  }
  const custom = fixture([{ path: 'c5/sta/ota', bodyMs: 189999 }, { path: 'c5/sta/ota', bodyMs: 190000 }]);
  const request = () => custom.client.request('c5/sta/ota', 'POST', 'p4-peer', undefined, 200, { timeoutMs: 190000 });
  await request();
  await assert.rejects(request(), HilRequestUnknownError);
  assert.equal(custom.client.canContinue, false);
});

test('deadline expiry during backoff stops before PING or route refresh', async () => {
  const f = fixture([{ path: 'c5/sta/refresh', status: 503, data: offline, bodyMs: 9000 }]);
  await assert.rejects(detailWhenReady(f.client, 'sta', 'p4-peer', { deadline: 10000, sleep: f.sleep }), HilDeadlineError);
  assert.equal(f.now, 10000);
  assert.equal(f.calls.length, 1);
});

test('an already expired deadline never submits HTTP', async () => {
  const f = fixture([]);
  await assert.rejects(detailWhenReady(f.client, 'sta', 'p4-peer', { deadline: 0 }), HilDeadlineError);
  assert.equal(f.calls.length, 0);
});

test('explicit HTTP errors have a finite retry count and do not reconnect the port', async () => {
  const f = fixture([
    { path: 'c5/sta/refresh', status: 503, data: offline },
    { path: 'p4/ping' }, { path: 'c5/sta/refresh', status: 503, data: offline },
  ]);
  await assert.rejects(detailWhenReady(f.client, 'sta', 'p4-peer', { maxAttempts: 2, sleep: f.sleep }), HilHttpError);
  assert.equal(f.calls.length, 3);
  assert.equal(f.maximumActive, 1);
  assert.equal(f.client.canContinue, true);
  for (const retry of [false, true]) {
    const denied = fixture([{ path: 'c5/sta/refresh', status: 409, data: { error: { code: 'p4_identity_mismatch' } } }]);
    await assert.rejects(detailWhenReady(denied.client, 'sta', 'p4-peer', { retry, sleep: denied.sleep }), HilHttpError);
    assert.equal(denied.calls.length, 1);
  }
});

test('only explicitly transient P4 errors allow another read-only attempt', async () => {
  for (const [status, code] of [[502, 'p4_link_offline'], [409, 'p4_queue_timeout'], [409, 'p4_link_busy']] as const) {
    const expected = detail(false);
    const f = fixture([
      { path: 'c5/sta/refresh', status, data: { error: { code } } },
      { path: 'p4/ping' }, { path: 'c5/sta/refresh', data: expected },
    ]);
    assert.equal(await detailWhenReady(f.client, 'sta', 'p4-peer', { sleep: f.sleep }), expected);
    assert.equal(f.calls.length, 3);
  }
});

test('timeouts and ambiguous transport errors stop retries and lease cleanup even after a complete HTTP body', async () => {
  for (const [status, code] of [[504, 'p4_timeout'], [502, 'p4_link_timeout'], [422, 'probe_10'],
    [502, 'probe_transport'], [502, 'p4_frame_invalid'], [503, 'p4_disconnected'], [504, undefined]] as const) {
    const f = fixture([{ path: 'c5/sta/refresh', status, data: { error: { code } } }]);
    await assert.rejects(detailWhenReady(f.client, 'sta', 'p4-peer', { sleep: f.sleep }), HilRequestUnknownError);
    assert.equal(f.client.canContinue, false, code);
    await assert.rejects(f.client.request('c5/sta/session/owner', 'DELETE'), HilRequestUnknownError);
    assert.equal(f.now, 0, code);
    assert.equal(f.calls.length, 1, code);
  }
});

test('network, Abort, invalid JSON and unknown device outcomes block all later RPCs', async (t) => {
  for (const failure of ['network', 'abort', 'json', 'outcome'] as const) await t.test(failure, async () => {
    const f = fixture([{ path: 'c5/sta/refresh', ...(failure === 'outcome'
      ? { status: 504, data: { error: { code: 'p4_outcome_unknown' } } } : { failure }) }]);
    await assert.rejects(detailWhenReady(f.client, 'sta', 'p4-peer', { sleep: f.sleep }), HilRequestUnknownError);
    assert.equal(f.client.canContinue, false);
    // Even a caller's finally block cannot add cleanup, renewal, reads or rebinding.
    for (const path of ['c5/sta/refresh', 'c5/sta/session/owner/renew', 'p4/disconnect', 'p4/connect', 'c5/sta/session/owner']) {
      await assert.rejects(f.client.request(path, 'POST'), HilRequestUnknownError);
    }
    assert.equal(f.calls.length, 1);
  });
});

test('a request remains exclusive until its entire response body is consumed', async () => {
  let calls = 0, completeBody!: (value: unknown) => void, bodyStarted!: () => void;
  const entered = new Promise<void>((resolve) => { bodyStarted = resolve; });
  const body = new Promise<unknown>((resolve) => { completeBody = resolve; });
  const client = new HilHttpClient('http://loopback', { fetch: async () => {
    calls++;
    return { status: 200, json() { bodyStarted(); return body; } };
  } });
  const pending = client.request('c5/sta/refresh', 'POST');
  await entered;
  assert.equal(client.canContinue, false);
  await assert.rejects(client.request('c5/ap/refresh', 'POST'), /still in progress/);
  assert.equal(calls, 1);
  completeBody(detail(false));
  await pending;
  assert.equal(client.canContinue, true);
});

test('Abort while awaiting a response body stops cleanup even after the HTTP headers arrived', async () => {
  const controller = new AbortController();
  let bodyStarted!: () => void, calls = 0;
  const entered = new Promise<void>((resolve) => { bodyStarted = resolve; });
  const client = new HilHttpClient('http://loopback', { timeoutSignal: () => controller.signal,
    fetch: async () => {
      calls++;
      return { status: 200, json: () => new Promise((_resolve, reject) => {
        controller.signal.addEventListener('abort', () => reject(controller.signal.reason), { once: true });
        bodyStarted();
      }) };
    } });
  const pending = client.request('c5/sta/refresh', 'POST');
  await entered;
  controller.abort(new DOMException('Body timed out', 'TimeoutError'));
  await assert.rejects(pending, HilRequestUnknownError);
  await assert.rejects(client.request('c5/sta/session/owner', 'DELETE'), HilRequestUnknownError);
  assert.equal(client.canContinue, false);
  assert.equal(calls, 1);
});

test('binary OTA requests share the same unknown-completion stop as JSON operations', async () => {
  const image = Buffer.from([0, 1, 2, 3]);
  let calls = 0;
  const client = new HilHttpClient('http://loopback', { fetch: async (url, init) => {
    calls++;
    assert.equal(url, 'http://loopback/api/v1/c5/sta/ota');
    assert.equal(init.body, image);
    assert.equal(new Headers(init.headers).get('Content-Type'), 'application/octet-stream');
    assert.equal(new Headers(init.headers).get('X-TetherBench-Session'), 'ota-owner');
    return { status: 200, json: async () => { throw new SyntaxError('Lost upload acknowledgement'); } };
  } });
  await assert.rejects(client.request('c5/sta/ota', 'POST', 'p4-peer', undefined, 200,
    { timeoutMs: 190000, rawBody: image, headers: { 'Content-Type': 'application/octet-stream',
      'X-TetherBench-Session': 'ota-owner' } }), HilRequestUnknownError);
  await assert.rejects(client.request('c5/sta/ota/abort', 'POST'), HilRequestUnknownError);
  assert.equal(calls, 1);
});

function rebootSteps(): Step[] {
  return [
    { path: 'p4/ping' },
    { path: 'c5/ap/refresh', data: detail(true) }, { path: 'c5/sta/refresh', data: detail(false) },
    { path: 'c5/sta/session', status: 201, data: session('reboot-owner') },
    { path: 'c5/sta/reboot', data: { data: '', byteLength: 0 } },
    { path: 'p4/ping' },
    { path: 'c5/ap/refresh', data: detail(true) },
    { path: 'c5/sta/refresh', status: 503, data: offline },
    { path: 'p4/ping' }, { path: 'c5/sta/refresh', data: detail(false) },
    { path: 'c5/sta/session', status: 201, data: session('recovered-owner') },
    { path: 'c5/sta/dap', data: { data: '00020004', byteLength: 4 } },
    { path: 'c5/sta/session/recovered-owner' }, { path: 'c5/sta/refresh', data: detail(false) },
  ];
}

test('optional STA recovery releases AP first, sends one REBOOT and proves new session/DAP/release within 90 seconds', async () => {
  const f = fixture([{ path: 'c5/ap/session/ap-owner' }, { path: 'c5/sta/session/sta-owner' }, ...rebootSteps()]);
  const sessions = new Map([['ap', session('ap-owner')], ['sta', session('sta-owner')]]);
  const result = await rebootStaAndRecover(f.client, { ap, sta, sessions, sleep: f.sleep });
  assert.equal(f.calls[0].method, 'DELETE');
  assert.equal(f.calls[1].method, 'DELETE');
  assert.equal(f.calls.filter(({ path }) => path.endsWith('/reboot')).length, 1);
  assert.deepEqual(f.calls.find(({ path }) => path.endsWith('/reboot'))?.body,
    { sessionId: 'reboot-owner', transport: 'p4-peer' });
  assert.deepEqual(f.calls.find(({ path }) => path.endsWith('/dap'))?.body,
    { sessionId: 'recovered-owner', transport: 'p4-peer', data: '00ff' });
  assert.equal(f.calls.at(-2)?.method, 'DELETE');
  assert.equal(f.calls.at(-1)?.path, 'c5/sta/refresh');
  assert.equal(f.maximumActive, 1);
  assert.equal(sessions.size, 0);
  assert.equal(result.elapsedMs, 4000);
  assert.equal(result.budgetMs, 90000);
  assert.equal(result.acknowledgedReboots, 1);
  assert.equal(result.dapInfo, '00020004');
});

test('HTTP 200 with an invalid REBOOT or recovered DAP acknowledgement stops all further RPCs', async () => {
  for (const [index, data] of [[4, {}], [4, { data: '00', byteLength: 0 }], [4, { data: '', byteLength: 1 }],
    [11, { data: '00020004' }], [11, { data: '00020002', byteLength: 4 }]] as const) {
    const steps = rebootSteps();
    steps[index].data = data;
    const f = fixture(steps);
    await assert.rejects(rebootStaAndRecover(f.client, { ap, sta, sessions: new Map(), sleep: f.sleep }), HilRequestUnknownError);
    assert.equal(f.client.canContinue, false);
    await assert.rejects(f.client.request('c5/sta/session/cleanup', 'DELETE'), HilRequestUnknownError);
    assert.equal(f.calls.length, index + 1);
  }
});

test('STA reboot never starts if the fresh target/OTA/lease preflight is unsafe', async () => {
  const changes: Array<(value: ChainDetail) => void> = [
    (value) => { value.pins[0].pins[0] = 2; }, (value) => { value.info.leaseActive = true; },
    (value) => { value.info.pendingBoot = true; }, (value) => { value.ota.phase = 1; },
    (value) => { value.info.wifi.he20 = null; }, (value) => { value.info.id = ap.identity; },
    (value) => { value.info.wifi.channel = 6; }, (value) => { value.info.wifi.ip = '0.0.0.0'; },
  ];
  for (const change of changes) {
    const unsafe = detail(false); change(unsafe);
    const f = fixture([{ path: 'p4/ping' }, { path: 'c5/ap/refresh', data: detail(true) }, { path: 'c5/sta/refresh', data: unsafe }]);
    await assert.rejects(rebootStaAndRecover(f.client, { ap, sta, sessions: new Map(), sleep: f.sleep }));
    assert.equal(f.calls.length, 3);
  }
});

test('after STA reboot a changed PING or INFO channel blocks the next session and DAP', async () => {
  for (const index of [5, 6, 8, 9]) {
    const steps = rebootSteps(), step = steps[index];
    if (step.path === 'p4/ping') step.data = { ...ping, channel: 6 };
    else (step.data as ChainDetail).info.wifi.channel = 6;
    const f = fixture(steps);
    await assert.rejects(rebootStaAndRecover(f.client, { ap, sta, sessions: new Map(), sleep: f.sleep }), /channel/);
    assert.equal(f.calls.length, index + 1);
  }
});

test('a lost REBOOT acknowledgement or later response ends the round without replay or cleanup', async (t) => {
  for (const failureIndex of [4, 5, 6, 8, 9, 10, 11, 12, 13]) await t.test(`response ${failureIndex}`, async () => {
    const steps = rebootSteps().slice(0, failureIndex + 1);
    steps[failureIndex].failure = 'json';
    const f = fixture(steps), sessions = new Map<string, C5Session>();
    await assert.rejects(rebootStaAndRecover(f.client, { ap, sta, sessions, sleep: f.sleep }), HilRequestUnknownError);
    assert.equal(f.calls.length, failureIndex + 1);
    assert.equal(f.calls.filter(({ path }) => path.endsWith('/reboot')).length, 1);
    assert.equal(f.client.canContinue, false);
    await assert.rejects(f.client.request('c5/sta/session/cleanup', 'DELETE'), HilRequestUnknownError);
    assert.equal(f.calls.length, failureIndex + 1);
  });
});

test('the single 90-second budget includes REBOOT acknowledgement and final idle response body', async () => {
  const steps = rebootSteps();
  steps[4].bodyMs = 30000;
  steps.at(-1)!.bodyMs = 56001;
  const f = fixture(steps);
  await assert.rejects(rebootStaAndRecover(f.client, { ap, sta, sessions: new Map(), sleep: f.sleep }), HilDeadlineError);
  assert.equal(f.now, 90001);
  assert.equal(f.timeouts.at(-1), 32000);
  assert.equal(f.calls.filter(({ path }) => path.endsWith('/reboot')).length, 1);
  assert.equal(f.client.canContinue, false);
});

test('preflight-only rejects --reboot-sta before loading credentials or opening a port', () => {
  const script = fileURLToPath(new URL('../firmware/bridge-p4/tools/hil-chain.ts', import.meta.url));
  const child = spawnSync(process.execPath, [script, '--port', 'must-not-open', '--config', 'must-not-load.json',
    '--ap', 'ap', '--sta', 'sta', '--preflight-only', '--reboot-sta'], { encoding: 'utf8', timeout: 5000, windowsHide: true });
  assert.ifError(child.error);
  assert.equal(child.status, 1);
  assert.match(child.stderr, /--preflight-only cannot be combined/);
  assert.doesNotMatch(child.stderr, /ENOENT|no such file/);
});
