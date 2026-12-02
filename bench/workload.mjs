// 实现无关的 Gateway 负载与延迟基准，产出 ADR 0001 决策数据。
// 对 TETHERBENCH_TARGET_URL 指向的任意实现跑同一组工作负载。
//
//   node bench/workload.mjs                                   # 自启 Node 参考实现
//   TETHERBENCH_TARGET_URL=http://127.0.0.1:4174 \
//   TETHERBENCH_LABEL=gateway-rs node bench/workload.mjs      # 测外部实现
//
// 结果 JSON 写 stdout；进度写 stderr，便于管道分离。
import { readFile } from 'node:fs/promises';
import { performance } from 'node:perf_hooks';
import { createGatewayServer } from '../apps/gateway/server.mjs';

const externalUrl = process.env.TETHERBENCH_TARGET_URL;
const label = process.env.TETHERBENCH_LABEL ?? (externalUrl ? 'external' : 'node-reference');
// 并发上限必须低于服务端 listen backlog（Node 默认 511），否则连接被拒而非被测。
const CONCURRENCY = Number(process.env.TETHERBENCH_CONCURRENCY ?? 32);
const vectors = JSON.parse(await readFile(new URL('../contracts/test-vectors/conformance.json', import.meta.url), 'utf8'));

let baseUrl;
let server;

function progress(message) {
  process.stderr.write(`[${label}] ${message}\n`);
}

async function api(path, { method = 'GET', body } = {}) {
  const response = await fetch(new URL(path, baseUrl), {
    method,
    headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  if (!response.ok) throw new Error(`${method} ${path} -> ${response.status} ${text.slice(0, 120)}`);
  return text.length ? JSON.parse(text) : null;
}

// 就绪轮询：不用盲目 sleep，绑定后仍可能短暂不可接受连接。
async function waitForHealth(attempts = 50, delayMs = 100) {
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      const health = await api('/api/v1/health');
      progress(`ready after ${attempt} attempt(s)`);
      return health;
    } catch (error) {
      if (attempt === attempts) throw new Error(`gateway never became ready at ${baseUrl}: ${error.message}`);
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }
  throw new Error('unreachable');
}

// 固定大小工作池：真实并发受控，避免压垮 backlog 而误判实现。
async function pool(tasks, limit) {
  const queue = [...tasks];
  const workers = Array.from({ length: Math.min(limit, queue.length) }, async () => {
    while (queue.length > 0) {
      const task = queue.shift();
      await task();
    }
  });
  await Promise.all(workers);
}

function percentile(sorted, p) {
  if (sorted.length === 0) return 0;
  return sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))];
}

function summarize(samples) {
  const sorted = [...samples].sort((a, b) => a - b);
  const total = sorted.reduce((sum, value) => sum + value, 0);
  return {
    count: sorted.length,
    meanMs: round(total / sorted.length),
    minMs: round(sorted[0]),
    p50Ms: round(percentile(sorted, 50)),
    p90Ms: round(percentile(sorted, 90)),
    p99Ms: round(percentile(sorted, 99)),
    maxMs: round(sorted[sorted.length - 1]),
  };
}

function round(value) {
  return Math.round(value * 1000) / 1000;
}

// 场景 1：单设备完整生命周期（注册→会话→交换→释放→删除），串行，测端到端延迟。
async function lifecycleLatency(rounds) {
  const samples = [];
  for (let round = 0; round < rounds; round += 1) {
    const id = `bench-life-${round}`;
    const start = performance.now();
    await api('/api/v1/devices', { method: 'POST', body: { ...vectors.device, id } });
    const session = await api(`/api/v1/devices/${id}/sessions`, { method: 'POST' });
    await api(`/api/v1/sessions/${session.id}/exchange`, { method: 'POST', body: vectors.exchange });
    await api(`/api/v1/sessions/${session.id}`, { method: 'DELETE' });
    await api(`/api/v1/devices/${id}`, { method: 'DELETE' });
    samples.push(performance.now() - start);
  }
  return summarize(samples);
}

// 场景 2：稳态吞吐——固定设备数，受控并发 exchange。
async function exchangeThroughput(deviceCount, requestsPerDevice) {
  const devices = [];
  for (let index = 0; index < deviceCount; index += 1) {
    const id = `bench-tput-${deviceCount}-${index}`;
    await api('/api/v1/devices', { method: 'POST', body: { ...vectors.device, id } });
    devices.push({ id, session: await api(`/api/v1/devices/${id}/sessions`, { method: 'POST' }) });
  }

  const latencies = [];
  const failures = [];
  const total = deviceCount * requestsPerDevice;
  const tasks = [];
  for (let index = 0; index < total; index += 1) {
    const device = devices[index % deviceCount];
    const payload = `payload-${index}`;
    tasks.push(async () => {
      const start = performance.now();
      try {
        const result = await api(`/api/v1/sessions/${device.session.id}/exchange`, { method: 'POST', body: { data: payload } });
        if (result.data !== payload) failures.push(`echo mismatch at ${index}`);
        latencies.push(performance.now() - start);
      } catch (error) {
        failures.push(error.message);
      }
    });
  }

  const startedAt = performance.now();
  await pool(tasks, CONCURRENCY);
  const elapsedMs = performance.now() - startedAt;

  for (const { id, session } of devices) {
    await api(`/api/v1/sessions/${session.id}`, { method: 'DELETE' });
    await api(`/api/v1/devices/${id}`, { method: 'DELETE' });
  }

  return {
    deviceCount,
    concurrency: CONCURRENCY,
    totalRequests: total,
    failures: failures.length,
    firstFailures: failures.slice(0, 5),
    elapsedMs: round(elapsedMs),
    requestsPerSecond: round((total / elapsedMs) * 1000),
    latency: summarize(latencies),
  };
}

// 场景 3：注册与列表延迟随设备数增长（1/5/20，ADR 0001 指定档位）。
async function registrationLatency(deviceCount) {
  const ids = [];
  const registerSamples = [];
  for (let index = 0; index < deviceCount; index += 1) {
    const id = `bench-reg-${deviceCount}-${index}`;
    const start = performance.now();
    await api('/api/v1/devices', { method: 'POST', body: { ...vectors.device, id } });
    registerSamples.push(performance.now() - start);
    ids.push(id);
  }

  const listSamples = [];
  for (let probe = 0; probe < 20; probe += 1) {
    const start = performance.now();
    await api('/api/v1/devices');
    listSamples.push(performance.now() - start);
  }

  for (const id of ids) await api(`/api/v1/devices/${id}`, { method: 'DELETE' });
  return { deviceCount, register: summarize(registerSamples), list: summarize(listSamples) };
}

async function run(baselineHealth) {
  const results = {
    label,
    target: baseUrl,
    version: baselineHealth.version,
    state: baselineHealth.state,
    node: process.version,
    platform: process.platform,
    concurrency: CONCURRENCY,
    startedAt: new Date().toISOString(),
  };

  progress('lifecycle latency (200 rounds)');
  results.lifecycle = await lifecycleLatency(200);

  results.throughput = [];
  for (const deviceCount of [1, 5, 20]) {
    progress(`exchange throughput @ ${deviceCount} device(s)`);
    results.throughput.push(await exchangeThroughput(deviceCount, 100));
  }

  results.registration = [];
  for (const deviceCount of [1, 5, 20]) {
    progress(`registration latency @ ${deviceCount} device(s)`);
    results.registration.push(await registrationLatency(deviceCount));
  }

  const finalHealth = await api('/api/v1/health');
  results.leakedDevices = finalHealth.devices - baselineHealth.devices;
  results.leakedSessions = finalHealth.sessions - baselineHealth.sessions;
  results.finishedAt = new Date().toISOString();
  return results;
}

if (externalUrl) {
  baseUrl = externalUrl;
} else {
  server = createGatewayServer();
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  baseUrl = `http://127.0.0.1:${server.address().port}`;
  progress(`started reference server on ${baseUrl}`);
}

try {
  const baseline = await waitForHealth();
  const results = await run(baseline);
  process.stdout.write(`${JSON.stringify(results, null, 2)}\n`);
  const failed = results.throughput.reduce((sum, entry) => sum + entry.failures, 0);
  if (failed > 0 || results.leakedDevices !== 0 || results.leakedSessions !== 0) {
    progress(`INCOMPLETE: ${failed} request failure(s), leaked devices=${results.leakedDevices}, sessions=${results.leakedSessions}`);
    process.exitCode = 1;
  } else {
    progress('ok');
  }
} catch (error) {
  progress(`FAILED: ${error.message}`);
  process.exitCode = 1;
} finally {
  if (server?.listening) {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  }
}
