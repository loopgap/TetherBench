// TetherBench probe simulator.
//
// Default (no args): single mock probe, heartbeat, clean unregister on Ctrl+C
//   (backward compatible with `npm run simulate`).
// Instrument mode:
//   node apps/simulator/probe.mjs --probes 20 --duration 30 --faults all
//
// Zero dependencies; Node >= 24 built-ins only. Contract source of truth:
// contracts/gateway-conformance.md.

import process from 'node:process';

const DEFAULT_URL = 'http://127.0.0.1:4173';
const MAX_DEVICES = 64;
const MAX_DATA_BYTES = 4096;
const MAX_BODY_BYTES = 16 * 1024;
const HEARTBEAT_INTERVAL_MS = 5000;
const HEARTBEAT_JITTER_MS = 1000;
const REGISTRATION_STAGGER_MS = 100;
const REQUEST_TIMEOUT_MS = 5000;
const SHUTDOWN_WAIT_MS = 4000;
const DELETE_TIMEOUT_MS = 3000;
const REGISTER_ATTEMPTS = 5;
// Contract default heartbeat timeout (15 s) plus sweep margin, used to bound
// the starvation watcher.
const SERVER_SWEEP_BUDGET_MS = 25_000;
const DEVICE_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;

// Capability vocabulary from docs/architecture/overview.md and docs/standards/README.md.
const CAPABILITY_PROFILES = [
  ['cmsis-dap'],
  ['cmsis-dap', 'uart'],
  ['cmsis-dap', 'swd', 'jtag'],
  ['uart'],
  ['cmsis-dap', 'swo'],
  ['cmsis-dap', 'swd', 'jtag', 'swo', 'uart'],
  ['ota', 'uart'],
  ['cmsis-dap', 'jtag', 'ota'],
];

const FAULT_ALIASES = {
  starve: 'starve', heartbeat: 'starve', disconnect: 'starve',
  session: 'session', sessions: 'session', churn: 'session',
  oversize: 'oversize', payloads: 'oversize', payload: 'oversize',
  malformed: 'malformed', input: 'malformed',
  storm: 'storm', reconnect: 'storm',
};
const FAULT_CLASSES = ['starve', 'session', 'oversize', 'malformed', 'storm'];

const USAGE = `TetherBench probe simulator

Usage: node apps/simulator/probe.mjs [options]

  --url <base>        Gateway base URL (env TETHERBENCH_URL, default ${DEFAULT_URL})
  --id <id|prefix>    Device id (single mode) or id prefix (fleet mode)
                      (env TETHERBENCH_DEVICE_ID, default sim-<pid>)
  --probes <n>        Run n simulated probes in one process, 1..N (clamped to the
                      64-device server cap) (env TETHERBENCH_PROBES, default 1)
  --duration <sec>    Bounded run: shut down, print summary, exit deterministically
                      (env TETHERBENCH_DURATION, default: run until SIGINT/SIGTERM)
  --faults <list>     Comma-separated fault classes or "all" (env TETHERBENCH_FAULTS,
                      default off): starve|disconnect, session, oversize, malformed,
                      storm|reconnect. Every injected fault is asserted against the
                      contract; the process exits non-zero if any check fails.
  --quiet, -q         Only warnings, failed checks and the summary
  --help, -h          This help

Examples:
  npm run simulate                                    # legacy single probe
  node apps/simulator/probe.mjs --probes 20           # fleet, run until Ctrl+C
  node apps/simulator/probe.mjs --probes 20 --duration 30 --faults all
`;

// ---------------------------------------------------------------------------
// CLI / env configuration
// ---------------------------------------------------------------------------

function die(message) {
  console.error(`simulator: ${message}`);
  process.exit(2);
}

function parseArgs(argv) {
  const cli = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const value = () => {
      i += 1;
      if (i >= argv.length) die(`missing value for ${arg}`);
      return argv[i];
    };
    switch (arg) {
      case '--url': cli.url = value(); break;
      case '--id': cli.id = value(); break;
      case '--probes': cli.probes = value(); break;
      case '--duration': cli.duration = value(); break;
      case '--faults': cli.faults = value(); break;
      case '--quiet': case '-q': cli.quiet = true; break;
      case '--help': case '-h': cli.help = true; break;
      default: die(`unknown argument "${arg}" (see --help)`);
    }
  }
  return cli;
}

function parsePositiveInt(raw, name) {
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1) die(`${name} must be a positive integer, got "${raw}"`);
  return n;
}

function parseFaults(raw) {
  const wanted = String(raw).split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
  const set = new Set();
  for (const name of wanted) {
    if (name === 'all') { for (const c of FAULT_CLASSES) set.add(c); continue; }
    if (name === 'none' || name === 'off') continue;
    const canonical = FAULT_ALIASES[name];
    if (!canonical) die(`unknown fault class "${name}" (valid: ${FAULT_CLASSES.join(', ')}, all, none)`);
    set.add(canonical);
  }
  return set;
}

const cli = parseArgs(process.argv.slice(2));
if (cli.help) { console.log(USAGE); process.exit(0); }

const baseUrl = cli.url ?? process.env.TETHERBENCH_URL ?? DEFAULT_URL;
const probesRequested = cli.probes != null ? parsePositiveInt(cli.probes, '--probes')
  : process.env.TETHERBENCH_PROBES != null ? parsePositiveInt(process.env.TETHERBENCH_PROBES, 'TETHERBENCH_PROBES')
    : 1;
const durationSec = cli.duration != null ? parsePositiveInt(cli.duration, '--duration')
  : process.env.TETHERBENCH_DURATION != null ? parsePositiveInt(process.env.TETHERBENCH_DURATION, 'TETHERBENCH_DURATION')
    : null;
const faults = cli.faults != null ? parseFaults(cli.faults)
  : process.env.TETHERBENCH_FAULTS != null ? parseFaults(process.env.TETHERBENCH_FAULTS)
    : new Set();
const quiet = Boolean(cli.quiet) || process.env.TETHERBENCH_QUIET === '1';
const idBaseRaw = cli.id ?? process.env.TETHERBENCH_DEVICE_ID ?? `sim-${process.pid}`;

// Legacy single-probe mode: no instrument flags at all. Keeps the exact
// behavior and messages documented for `npm run simulate`.
const legacy = cli.probes == null && cli.duration == null && cli.faults == null
  && !cli.quiet && !quiet && process.env.TETHERBENCH_PROBES == null
  && process.env.TETHERBENCH_DURATION == null && process.env.TETHERBENCH_FAULTS == null
  && process.env.TETHERBENCH_QUIET == null && probesRequested === 1 && faults.size === 0;

// ---------------------------------------------------------------------------
// State, logging, counters
// ---------------------------------------------------------------------------

const state = {
  shutting: false,
  timers: new Set(),
  intervals: new Set(),
  sleepers: new Set(),
  tasks: [],
  idle: [], // resolvers for the run-until-signal wait; resolved on shutdown
  endsAt: durationSec != null ? Date.now() + durationSec * 1000 : null,
};
const stats = { registered: 0, registerFailed: 0, refused429: 0, heartbeats: 0, hbFailed: 0, unclean: 0 };
const checks = {}; // class -> { pass, fail, skip, failures[] }
const probes = [];

function out(text) { console.log(text); }
function warn(text) { console.error(`simulator: WARN ${text}`); }

const ROUTINE = new Set(['heartbeat', 'register', 'unregister', 'recover', 'lifecycle']);
function line(probeId, action, fields = {}) {
  if (quiet && ROUTINE.has(action)) return;
  const parts = Object.entries(fields)
    .filter(([, v]) => v !== undefined && v !== null && v !== '')
    .map(([k, v]) => `${k}=${v}`);
  out(`${new Date().toISOString()} probe=${probeId} action=${action}${parts.length ? ` ${parts.join(' ')}` : ''}`);
}

function record(cls, name, ok, detail) {
  const c = (checks[cls] ??= { pass: 0, fail: 0, skip: 0, failures: [] });
  if (ok) c.pass += 1;
  else { c.fail += 1; c.failures.push(`${name}: ${detail}`); }
  if (!quiet || !ok) {
    out(`${new Date().toISOString()} probe=sim action=check fault=${cls} check=${name} result=${ok ? 'PASS' : 'FAIL'}${ok ? '' : ` detail="${detail}"`}`);
  }
  return ok;
}

function check(cls, name, res, expectStatus, expectCode) {
  const ok = res.status === expectStatus && (expectCode === undefined || res.code === expectCode);
  const detail = `expected ${expectStatus}${expectCode !== undefined ? ` ${expectCode}` : ''}, got ${res.status}${res.code ? ` ${res.code}` : ''}${res.error ? ` (${res.error.message})` : ''}`;
  return record(cls, name, ok, detail);
}

function skipCheck(cls, name, reason) {
  const c = (checks[cls] ??= { pass: 0, fail: 0, skip: 0, failures: [] });
  c.skip += 1;
  out(`${new Date().toISOString()} probe=sim action=check fault=${cls} check=${name} result=SKIP detail="${reason}"`);
}

// ---------------------------------------------------------------------------
// Bounded sleep / timers (all tracked so shutdown is prompt and leak-free)
// ---------------------------------------------------------------------------

function sleep(ms) {
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      state.timers.delete(timer);
      state.sleepers.delete(resolve);
      resolve(false);
    }, ms);
    state.timers.add(timer);
    state.sleepers.add(resolve);
  });
}

function interruptSleepers() {
  for (const resolve of state.sleepers) resolve(true);
  state.sleepers.clear();
  for (const resolve of state.idle) resolve();
  state.idle.length = 0;
}

function idleUntilSignal() {
  if (state.shutting) return Promise.resolve();
  return new Promise((resolve) => state.idle.push(resolve));
}

const rand = (n) => Math.floor(Math.random() * n);
const DEADLINE = Symbol('deadline');

function withDeadline(promise, ms) {
  let timer;
  return Promise.race([
    promise,
    new Promise((resolve) => {
      timer = setTimeout(() => resolve(DEADLINE), ms);
      state.timers.add(timer);
    }),
  ]).finally(() => {
    if (timer) { clearTimeout(timer); state.timers.delete(timer); }
  });
}
const enc = encodeURIComponent;
const devicePath = (id) => `/api/v1/devices/${enc(id)}`;

// ---------------------------------------------------------------------------
// HTTP core: never throws, always bounded, returns { status, code, body, ms, error }
// ---------------------------------------------------------------------------

async function send(method, path, { body, rawBody, contentType } = {}) {
  const started = Date.now();
  const headers = {};
  let payload;
  if (rawBody != null) {
    payload = rawBody;
    headers['Content-Type'] = contentType ?? 'application/json';
  } else if (body !== undefined) {
    payload = JSON.stringify(body);
    headers['Content-Type'] = 'application/json';
  }
  let response;
  try {
    response = await fetch(new URL(path, baseUrl), {
      method,
      headers,
      body: payload,
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch (error) {
    return { status: 0, code: null, body: null, ms: Date.now() - started, error };
  }
  let parsed = null;
  if (response.status !== 204) {
    try { parsed = await response.json(); } catch { /* non-JSON body: keep null */ }
  }
  return {
    status: response.status,
    code: parsed?.error?.code ?? null,
    body: parsed,
    ms: Date.now() - started,
    error: null,
  };
}

const resultFields = (r) => ({
  status: r.status,
  code: r.code ?? undefined,
  elapsedMs: r.ms,
  error: r.error ? r.error.message : undefined,
});

// ---------------------------------------------------------------------------
// Probe lifecycle
// ---------------------------------------------------------------------------

async function registerDevice(p) {
  for (let attempt = 0; attempt <= REGISTER_ATTEMPTS; attempt += 1) {
    if (state.shutting) return false;
    const r = await send('POST', '/api/v1/devices', {
      body: { id: p.id, name: p.name, capabilities: p.capabilities },
    });
    if (r.status === 201) {
      p.state = 'registered';
      stats.registered += 1;
      line(p.id, 'register', resultFields(r));
      // 注册在关闭期间落地：shutdown() 已快照过 registered 集合，不会再注销本探针，
      // 于是网关上残留一个设备。state.shutting 只在循环顶部检查过一次，而 send()
      // 可能跨越整个关闭流程，故必须在此复检并自行注销。
      if (state.shutting) {
        await unregisterDevice(p);
        return false;
      }
      return true;
    }
    if (r.status === 409 && r.code === 'device_exists') {
      line(p.id, 'register', resultFields(r));
      warn(`${p.id}: stale registration (409 device_exists); deleting then re-registering`);
      await send('DELETE', devicePath(p.id));
      continue;
    }
    if (r.status === 429) {
      line(p.id, 'register', resultFields(r));
      warn(`${p.id}: server device limit reached (429 device_limit); probe skipped`);
      stats.refused429 += 1;
      return false;
    }
    line(p.id, 'register', resultFields(r));
    const transient = r.status === 0 || r.status >= 500;
    if (transient && attempt < REGISTER_ATTEMPTS) {
      const backoff = Math.min(4000, 250 * 2 ** attempt) + rand(100);
      warn(`${p.id}: gateway unavailable (${r.error?.message ?? `HTTP ${r.status}`}); retry in ${backoff}ms`);
      if (await sleep(backoff)) return false;
      continue;
    }
    warn(`${p.id}: registration failed (${r.error?.message ?? `HTTP ${r.status} ${r.code ?? ''}`.trim()})`);
    stats.registerFailed += 1;
    return false;
  }
  return false;
}

function startHeartbeat(p) {
  stopHeartbeat(p);
  // 关闭后绝不新建 interval：shutdown() 已清空 state.intervals，此时创建的定时器
  // 永远不会被 clear，事件循环无法排空，进程打印完摘要后挂住不退出。
  // 触发路径：--duration 在交错注册途中到期，已在 await send() 中的探针仍以 201
  // 返回，main() 随后调用本函数。守在这里可同时覆盖所有调用方。
  if (state.shutting) return;
  const interval = legacy ? HEARTBEAT_INTERVAL_MS : HEARTBEAT_INTERVAL_MS + rand(HEARTBEAT_JITTER_MS);
  p.timer = setInterval(() => { void beat(p).catch((e) => warn(`${p.id}: heartbeat task error: ${e.message}`)); }, interval);
  state.intervals.add(p.timer);
}

function stopHeartbeat(p) {
  if (p.timer) {
    clearInterval(p.timer);
    state.intervals.delete(p.timer);
    p.timer = null;
  }
}

async function beat(p) {
  if (state.shutting || p.state !== 'registered' || p.busy) return;
  p.busy = true;
  try {
    const r = await send('POST', `${devicePath(p.id)}/heartbeat`);
    if (r.status === 200) {
      stats.heartbeats += 1;
      line(p.id, 'heartbeat', resultFields(r));
      return;
    }
    if (r.status === 404 && r.code === 'device_not_found') {
      stats.heartbeats += 1;
      line(p.id, 'heartbeat', resultFields(r));
      warn(`${p.id}: heartbeat got 404 (gateway restarted or swept device); re-registering`);
      if (await registerDevice(p)) line(p.id, 'recover', { status: 201 });
      return;
    }
    stats.heartbeats += 1;
    stats.hbFailed += 1;
    line(p.id, 'heartbeat', resultFields(r));
    const now = Date.now();
    if (now - (p.lastWarnAt ?? 0) > 10_000) {
      p.lastWarnAt = now;
      warn(`${p.id}: heartbeat failed (${r.error?.message ?? `HTTP ${r.status}`}); will keep retrying`);
    }
  } finally {
    p.busy = false;
  }
}

async function unregisterDevice(p) {
  const r = await send('DELETE', devicePath(p.id), { rawBody: undefined });
  if (r.status === 200 || r.status === 404) {
    p.state = 'deleted';
    line(p.id, 'unregister', resultFields(r));
    return true;
  }
  warn(`${p.id}: could not unregister (${r.error?.message ?? `HTTP ${r.status}`})`);
  return false;
}

// ---------------------------------------------------------------------------
// Fault injection (each injected fault is asserted against the contract)
// ---------------------------------------------------------------------------

function faultDeviceId(suffix) {
  const base = `sim-${process.pid}-${suffix}`;
  return base.slice(0, 64);
}

// Defensive cleanup for malformed-input probes that a non-conforming gateway
// might accidentally accept.
async function cleanupIfRegistered(r) {
  if (r.status === 201 && r.body?.id) await send('DELETE', devicePath(r.body.id));
}

async function faultMalformed() {
  const cls = 'malformed';
  let r;
  const step = async () => (await sleep(100 + rand(200))) || state.shutting;

  r = await send('POST', '/api/v1/devices', { body: { id: '../escape', name: 'Bad', capabilities: [] } });
  check(cls, 'invalid_device_id', r, 400, 'invalid_device_id');
  await cleanupIfRegistered(r);
  if (await step()) return;

  r = await send('POST', '/api/v1/devices', { body: { id: faultDeviceId('empty-name'), name: '   ', capabilities: [] } });
  check(cls, 'invalid_device_name', r, 400, 'invalid_device_name');
  await cleanupIfRegistered(r);
  if (await step()) return;

  r = await send('POST', '/api/v1/devices', { body: { id: faultDeviceId('upper-cap'), name: 'Bad', capabilities: ['BAD'] } });
  check(cls, 'uppercase_capability', r, 400, 'invalid_capabilities');
  await cleanupIfRegistered(r);
  if (await step()) return;

  r = await send('POST', '/api/v1/devices', { body: { id: faultDeviceId('dup-cap'), name: 'Bad', capabilities: ['uart', 'uart'] } });
  check(cls, 'duplicate_capability', r, 400, 'duplicate_capability');
  await cleanupIfRegistered(r);
  if (await step()) return;

  r = await send('POST', '/api/v1/devices', { rawBody: '{"id": ' });
  check(cls, 'broken_json', r, 400, 'invalid_json');
  await cleanupIfRegistered(r);
  if (await step()) return;

  r = await send('POST', '/api/v1/devices', {
    rawBody: JSON.stringify({ id: faultDeviceId('wrong-ct'), name: 'Wrong CT', capabilities: ['uart'] }),
    contentType: 'text/plain',
  });
  check(cls, 'wrong_content_type', r, 415, 'unsupported_media_type');
  await cleanupIfRegistered(r);
}

async function faultOversize() {
  const cls = 'oversize';
  const id = faultDeviceId('oversize');
  const reg = await send('POST', '/api/v1/devices', { body: { id, name: 'Oversize fault probe', capabilities: ['uart'] } });
  if (reg.status === 429) {
    skipCheck(cls, 'setup_device', 'server already at device limit; no headroom for oversize fault');
    return;
  }
  if (!check(cls, 'setup_device', reg, 201)) return;

  const sess = await send('POST', `${devicePath(id)}/sessions`);
  if (check(cls, 'setup_session', sess, 201)) {
    const tooLong = 'a'.repeat(MAX_DATA_BYTES + 1);
    const big = await send('POST', `/api/v1/sessions/${enc(sess.body.id)}/exchange`, { body: { data: tooLong } });
    check(cls, 'exchange_data_too_large', big, 413, 'data_too_large');

    const ok = await send('POST', `/api/v1/sessions/${enc(sess.body.id)}/exchange`, { body: { data: 'ok' } });
    const okExpected = ok.status === 200 && ok.body?.byteLength === 2;
    record(cls, 'exchange_still_usable', okExpected, `expected 200 with byteLength=2, got ${ok.status}${ok.body ? ` ${JSON.stringify(ok.body).slice(0, 80)}` : ''}`);

    await send('DELETE', `/api/v1/sessions/${enc(sess.body.id)}`);
  }
  await send('DELETE', devicePath(id));

  if (await sleep(200)) return;
  const hugeBody = JSON.stringify({ id: faultDeviceId('bigbody'), name: 'x'.repeat(MAX_BODY_BYTES + 4096), capabilities: [] });
  const huge = await send('POST', '/api/v1/devices', { rawBody: hugeBody });
  check(cls, 'body_too_large', huge, 413, 'body_too_large');
  await cleanupIfRegistered(huge);

  const health = await send('GET', '/api/v1/health');
  check(cls, 'gateway_alive_after_oversize', health, 200);
}

async function faultSession() {
  const cls = 'session';
  const p = probes.find((q) => q.role === 'session' && q.state === 'registered')
    ?? probes.find((q) => !q.role && q.state === 'registered');
  if (!p) {
    skipCheck(cls, 'setup', 'no registered probe available for session churn');
    return;
  }
  for (let i = 1; i <= 3; i += 1) {
    if (state.shutting) return;
    const first = await send('POST', `${devicePath(p.id)}/sessions`);
    if (!check(cls, `acquire_${i}`, first, 201)) {
      if (first.status === 404) return; // probe was swept; stop churning
      await sleep(500);
      continue;
    }
    const busy = await send('POST', `${devicePath(p.id)}/sessions`);
    check(cls, `acquire_busy_${i}`, busy, 409, 'session_busy');

    const data = `churn-${i}`;
    const ex = await send('POST', `/api/v1/sessions/${enc(first.body.id)}/exchange`, { body: { data } });
    const exOk = ex.status === 200 && ex.body?.byteLength === Buffer.byteLength(data, 'utf8');
    record(cls, `exchange_${i}`, exOk, `expected 200 byteLength=${Buffer.byteLength(data, 'utf8')}, got ${ex.status} ${JSON.stringify(ex.body ?? null).slice(0, 80)}`);

    const rel = await send('DELETE', `/api/v1/sessions/${enc(first.body.id)}`);
    check(cls, `release_${i}`, rel, 200);
    const rel2 = await send('DELETE', `/api/v1/sessions/${enc(first.body.id)}`);
    check(cls, `release_gone_${i}`, rel2, 404, 'session_not_found');

    if (await sleep(300 + rand(500))) return;
  }
}

async function faultStorm() {
  const cls = 'storm';
  const p = probes.find((q) => q.role === 'storm' && q.state === 'registered')
    ?? probes.find((q) => !q.role && q.state === 'registered');
  if (!p) {
    skipCheck(cls, 'setup', 'no registered probe available for reconnect storm');
    return;
  }
  stopHeartbeat(p);
  p.role = 'storm';
  try {
    for (let cycle = 1; cycle <= 5; cycle += 1) {
      if (state.shutting) return;
      const del = await send('DELETE', devicePath(p.id));
      p.state = 'deleted';
      if (!check(cls, `unregister_${cycle}`, del, 200)) return;

      const reg = await send('POST', '/api/v1/devices', { body: { id: p.id, name: p.name, capabilities: p.capabilities } });
      if (!check(cls, `register_${cycle}`, reg, 201)) return;
      p.state = 'registered';

      const dup = await send('POST', '/api/v1/devices', { body: { id: p.id, name: p.name, capabilities: p.capabilities } });
      check(cls, `register_exists_${cycle}`, dup, 409, 'device_exists');

      if (await sleep(200 + rand(400))) return;
    }
  } finally {
    if (p.state === 'registered' && !state.shutting) startHeartbeat(p);
  }
}

async function faultStarve() {
  const cls = 'starve';
  const victims = probes.filter((p) => p.role === 'starve' && p.state === 'registered');
  if (victims.length === 0) {
    skipCheck(cls, 'setup', 'no registered probe available to starve');
    return;
  }
  // Abrupt disconnect: stop heartbeating, never unregister (probe "lost Wi-Fi").
  for (const v of victims) {
    if (state.shutting) return;
    stopHeartbeat(v);
    v.state = 'starved';
    stats.unclean += 1;
    line(v.id, 'abrupt-disconnect', { note: 'heartbeat_starvation_no_unregister' });
    if (await sleep(50 + rand(250))) return;
  }

  const deadline = Math.min(state.endsAt ?? Infinity, Date.now() + SERVER_SWEEP_BUDGET_MS);
  const swept = new Set();
  while (swept.size < victims.length) {
    if (state.shutting || Date.now() > deadline) break;
    const list = await send('GET', '/api/v1/devices');
    if (list.status === 200) {
      const present = new Set((list.body?.devices ?? []).map((d) => d.id));
      for (const v of victims) {
        if (present.has(v.id) || swept.has(v.id)) continue;
        swept.add(v.id);
        record(cls, `device_removed:${v.id}`, true, '');
        const hb = await send('POST', `${devicePath(v.id)}/heartbeat`);
        check(cls, `swept_heartbeat_404:${v.id}`, hb, 404, 'device_not_found');
      }
    }
    if (swept.size === victims.length) break;
    if (await sleep(2000 + rand(500))) break;
  }
  for (const v of victims) {
    if (!swept.has(v.id)) {
      skipCheck(cls, `device_removed:${v.id}`, `not swept before run ended (server timeout is ~15 s; use --duration >= 30 to assert starvation)`);
    }
  }
}

const FAULT_RUNNERS = {
  malformed: [500, faultMalformed],
  session: [1000, faultSession],
  oversize: [1500, faultOversize],
  storm: [2000, faultStorm],
  starve: [2000, faultStarve],
};

async function runFaultTask(cls, runner) {
  try {
    await runner();
  } catch (error) {
    record(cls, 'task_crash', false, `simulator fault task threw: ${error.stack?.split('\n')[0] ?? error.message}`);
  }
}

function scheduleFaults() {
  for (const cls of faults) {
    const [delay, runner] = FAULT_RUNNERS[cls];
    const task = (async () => {
      if (await sleep(delay + rand(300))) return;
      await runFaultTask(cls, runner);
    })();
    state.tasks.push(task);
  }
}

// ---------------------------------------------------------------------------
// Fleet construction
// ---------------------------------------------------------------------------

function buildFleet() {
  // Reserve one device slot for the oversize fault's temporary device.
  const cap = faults.has('oversize') ? MAX_DEVICES - 1 : MAX_DEVICES;
  let count = probesRequested;
  if (count > cap) {
    warn(`--probes ${count} exceeds the gateway device cap (${MAX_DEVICES}); clamping to ${cap}${faults.has('oversize') ? ' (1 slot reserved for the oversize fault device)' : ''}`);
    count = cap;
  }
  const prefix = String(idBaseRaw).slice(0, 58);
  for (let i = 0; i < count; i += 1) {
    // Single-probe runs keep the legacy bare id (sim-<pid>); fleets get a suffix.
    const id = count === 1 ? String(idBaseRaw) : `${prefix}-${i}`;
    if (!DEVICE_ID_RE.test(id)) die(`device id "${id}" violates ^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$`);
    probes.push({
      id,
      name: legacy ? 'Independent mock probe' : `Simulated probe #${i}`,
      capabilities: legacy ? ['cmsis-dap', 'uart'] : CAPABILITY_PROFILES[i % CAPABILITY_PROFILES.length],
      state: 'new',
      role: null,
      timer: null,
      busy: false,
      lastWarnAt: 0,
    });
  }
}

function assignRoles() {
  if (probes.length === 0) return;
  if (faults.has('starve')) {
    const n = probes.length >= 2 ? Math.max(1, Math.floor(probes.length * 0.25)) : 1;
    const candidates = probes.filter((p) => !p.role);
    for (let k = 0; k < n && candidates.length; k += 1) candidates.pop().role = 'starve';
  }
  for (const role of ['storm', 'session']) {
    if (!faults.has(role)) continue;
    const p = probes.find((q) => !q.role);
    if (p) p.role = role;
  }
}

// ---------------------------------------------------------------------------
// Shutdown + summary
// ---------------------------------------------------------------------------

function printSummary(reason) {
  let pass = 0; let fail = 0; let skip = 0;
  for (const c of Object.values(checks)) { pass += c.pass; fail += c.fail; skip += c.skip; }
  const lines = [];
  lines.push('== TetherBench simulator summary ==');
  lines.push(`url=${baseUrl} reason=${reason} mode=${legacy ? 'single' : faults.size ? 'fleet+faults' : 'fleet'} faults=${[...faults].join(',') || 'none'} duration=${durationSec ?? 'until-signal'}`);
  lines.push(`probes: requested=${probesRequested} spawned=${probes.length} registered=${stats.registered} registerFailed=${stats.registerFailed} refused429=${stats.refused429}`);
  lines.push(`heartbeats: sent=${stats.heartbeats} failed=${stats.hbFailed}`);
  lines.push(`faults injected: ${pass + fail} asserted, ${skip} skipped`);
  lines.push(`contract checks: pass=${pass} fail=${fail} skip=${skip}`);
  for (const [cls, c] of Object.entries(checks)) {
    lines.push(`  ${cls.padEnd(10)} pass=${String(c.pass).padStart(3)} fail=${String(c.fail).padStart(3)} skip=${String(c.skip).padStart(3)}${c.failures.length ? `  FAILED: ${c.failures.join(' | ')}` : ''}`);
  }
  lines.push(`unclean exits: ${stats.unclean} (abrupt disconnect / failed unregister)`);
  lines.push(`result: ${fail > 0 ? 'FAIL' : 'PASS'} (exit ${fail > 0 ? 1 : 0})`);
  out(lines.join('\n'));
}

let shutdownStarted = false;
async function shutdown(reason) {
  if (shutdownStarted) return;
  shutdownStarted = true;
  state.shutting = true;
  for (const t of state.timers) clearTimeout(t);
  state.timers.clear();
  for (const t of state.intervals) clearInterval(t);
  state.intervals.clear();
  interruptSleepers();
  line('sim', 'shutdown', { reason });

  await withDeadline(Promise.allSettled(state.tasks), SHUTDOWN_WAIT_MS);

  // Best-effort clean unregister for every probe still registered (bounded).
  const registered = probes.filter((p) => p.state === 'registered');
  const results = await withDeadline(
    Promise.allSettled(registered.map(async (p) => {
      const ok = await send('DELETE', devicePath(p.id), {}).then((r) => r.status === 200 || r.status === 404);
      if (ok) { p.state = 'deleted'; line(p.id, 'unregister', { status: 200 }); }
      return ok;
    })),
    SHUTDOWN_WAIT_MS,
  );
  const fulfilled = Array.isArray(results) ? results : [];
  const failedCleanups = registered.length - fulfilled.filter((r) => r.status === 'fulfilled' && r.value === true).length;
  stats.unclean += failedCleanups;
  if (failedCleanups > 0) warn(`${failedCleanups} probe(s) could not be unregistered cleanly`);

  if (legacy) {
    if (failedCleanups === 0 && registered.length > 0) out('Mock probe disconnected.');
    else if (registered.length > 0) {
      console.error('Could not unregister mock probe: gateway did not confirm deletion.');
      process.exitCode = 1;
    }
  } else {
    printSummary(reason);
  }

  // Exit by draining the event loop, never process.exit(): on Windows a forced
  // exit while undici keep-alive sockets are still pooled trips a libuv
  // assertion (src/win/async.c) and kills the process with 0xC0000409 after our
  // output. All intervals/timers are cleared above and undici sockets are
  // unref'd, so the loop drains on its own; in-flight fetches are capped by
  // AbortSignal.timeout(REQUEST_TIMEOUT_MS). Matches the original prototype,
  // which also exited by natural drain.
  if (fail_count() > 0) process.exitCode = 1;
}

function fail_count() {
  let fail = 0;
  for (const c of Object.values(checks)) fail += c.fail;
  return fail;
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main() {
  buildFleet();
  assignRoles();

  process.once('SIGINT', () => { void shutdown('SIGINT'); });
  process.once('SIGTERM', () => { void shutdown('SIGTERM'); });
  if (process.platform === 'win32') {
    // Windows console Ctrl+Break / taskkill flows surface as SIGBREAK in Node.
    process.once('SIGBREAK', () => { void shutdown('SIGBREAK'); });
  }

  if (durationSec != null) {
    const timer = setTimeout(() => { void shutdown('duration-elapsed'); }, durationSec * 1000);
    state.timers.add(timer);
  }

  // Staggered registration; each probe gets its own heartbeat timer on success.
  await Promise.all(probes.map(async (p, i) => {
    if (!legacy && i > 0 && await sleep(i * REGISTRATION_STAGGER_MS + rand(REGISTRATION_STAGGER_MS))) return;
    if (await registerDevice(p)) {
      startHeartbeat(p);
      if (legacy) out(`Mock probe ${p.id} registered at ${baseUrl}. Press Ctrl+C to stop.`);
    }
  }));

  if (state.shutting) { await shutdown('startup-aborted'); return; }

  if (faults.size > 0) {
    scheduleFaults();
    if (durationSec != null && durationSec < 30 && faults.has('starve')) {
      warn(`--duration ${durationSec}s is shorter than the ~15 s server heartbeat timeout plus margin; starvation checks may be reported as SKIP (use --duration >= 30)`);
    }
    // In bounded mode the duration timer ends the run; in signal mode we idle
    // here until SIGINT/SIGTERM (fault tasks run in the background).
    if (durationSec == null) await idleUntilSignal();
  } else if (durationSec == null) {
    await idleUntilSignal(); // run until signal
  }
}

await main();
