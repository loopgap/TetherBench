// Compare cached and direct static asset reads in the Node reference Gateway.
import { readFile } from 'node:fs/promises';
import { performance } from 'node:perf_hooks';
import { createGatewayServer } from '../apps/gateway/server.ts';

const ASSET_PATHS = ['/', '/app.js', '/wireless.js', '/control-model.js', '/chain-dashboard.js', '/styles.css'];
const ASSET_FILES = new Map([
  ['/', new URL('../apps/console/index.html', import.meta.url)],
  ['/app.js', new URL('../build/console/app.js', import.meta.url)],
  ['/wireless.js', new URL('../build/console/wireless.js', import.meta.url)],
  ['/control-model.js', new URL('../build/console/control-model.js', import.meta.url)],
  ['/chain-dashboard.js', new URL('../build/console/chain-dashboard.js', import.meta.url)],
  ['/styles.css', new URL('../apps/console/styles.css', import.meta.url)],
]);
const CONCURRENCY = Number(process.env.TETHERBENCH_STATIC_CONCURRENCY ?? 32);
const REQUESTS_PER_ASSET = Number(process.env.TETHERBENCH_STATIC_REQUESTS_PER_ASSET ?? 2000);
const ROUNDS = Number(process.env.TETHERBENCH_STATIC_ROUNDS ?? 6);
const WARMUP_PER_ASSET = 200;

function requirePositiveInteger(name, value) {
  if (!Number.isInteger(value) || value < 1) throw new Error(`${name} must be a positive integer`);
}

for (const [name, value] of Object.entries({ CONCURRENCY, REQUESTS_PER_ASSET, ROUNDS })) {
  requirePositiveInteger(name, value);
}

function percentile(sorted, percentage) {
  return sorted[Math.min(sorted.length - 1, Math.floor((percentage / 100) * sorted.length))];
}

function summarize(samples) {
  const sorted = [...samples].sort((a, b) => a - b);
  return {
    p50Ms: Number(percentile(sorted, 50).toFixed(3)),
    p90Ms: Number(percentile(sorted, 90).toFixed(3)),
    p99Ms: Number(percentile(sorted, 99).toFixed(3)),
  };
}

function median(samples) {
  const sorted = [...samples].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[middle - 1] + sorted[middle]) / 2 : sorted[middle];
}

async function verifyStaticAssets(baseUrl) {
  for (const path of ASSET_PATHS) {
    const response = await fetch(new URL(path, baseUrl));
    const actual = Buffer.from(await response.arrayBuffer());
    const expected = await readFile(ASSET_FILES.get(path));
    if (!response.ok || response.headers.get('cache-control') !== 'no-store' || !actual.equals(expected)) {
      throw new Error(`${path} did not return the current asset with Cache-Control: no-store`);
    }
  }
}

async function serveRequests(baseUrl, requestCount) {
  let nextRequest = 0;
  let failures = 0;
  let bytesServed = 0;
  const firstFailures = [];
  const latencies = [];
  const startedAt = performance.now();
  const workers = Array.from({ length: Math.min(CONCURRENCY, requestCount) }, async () => {
    while (nextRequest < requestCount) {
      const requestIndex = nextRequest++;
      const path = ASSET_PATHS[requestIndex % ASSET_PATHS.length];
      const startedAt = performance.now();
      try {
        const response = await fetch(new URL(path, baseUrl));
        let bodyBytes = 0;
        if (response.body) {
          for await (const chunk of response.body) bodyBytes += chunk.byteLength;
        }
        bytesServed += bodyBytes;
        if (!response.ok || bodyBytes === 0) {
          failures += 1;
          if (firstFailures.length < 5) firstFailures.push(`${path} returned ${response.status} with ${bodyBytes} bytes`);
        }
      } catch (error) {
        failures += 1;
        if (firstFailures.length < 5) firstFailures.push(`${path}: ${error.message}`);
      }
      latencies.push(performance.now() - startedAt);
    }
  });

  await Promise.all(workers);
  const elapsedMs = performance.now() - startedAt;
  return {
    requests: requestCount,
    concurrency: CONCURRENCY,
    bytesServed,
    failures,
    firstFailures,
    elapsedMs: Number(elapsedMs.toFixed(3)),
    requestsPerSecond: Number(((requestCount / elapsedMs) * 1000).toFixed(1)),
    latency: summarize(latencies),
  };
}

const cachedServer = createGatewayServer({ staticAssetCache: true });
const directServer = createGatewayServer({ staticAssetCache: false });
const servers = [cachedServer, directServer];
try {
  const baseUrls = await Promise.all(servers.map(async (server) => {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Gateway did not bind an IPv4 loopback address');
    return `http://127.0.0.1:${address.port}`;
  }));
  await Promise.all(baseUrls.map(verifyStaticAssets));
  for (const baseUrl of baseUrls) {
    const warmup = await serveRequests(baseUrl, WARMUP_PER_ASSET * ASSET_PATHS.length);
    if (warmup.failures > 0) throw new Error(`static asset warmup failed: ${warmup.firstFailures.join('; ')}`);
  }

  const pairs = [];
  for (let round = 0; round < ROUNDS; round += 1) {
    const order = round % 2 === 0 ? [0, 1] : [1, 0];
    const byMode = new Map();
    for (const index of order) {
      byMode.set(index, await serveRequests(baseUrls[index], REQUESTS_PER_ASSET * ASSET_PATHS.length));
    }
    pairs.push({
      round: round + 1,
      first: order[0] === 0 ? 'cached' : 'direct-read',
      cached: byMode.get(0),
      directRead: byMode.get(1),
    });
  }

  const cachedRounds = pairs.map((pair) => pair.cached);
  const directReadRounds = pairs.map((pair) => pair.directRead);
  const throughputChanges = pairs.map(({ cached, directRead }) =>
    ((cached.requestsPerSecond / directRead.requestsPerSecond) - 1) * 100);
  const p50Changes = pairs.map(({ cached, directRead }) =>
    ((cached.latency.p50Ms / directRead.latency.p50Ms) - 1) * 100);
  const p99Changes = pairs.map(({ cached, directRead }) =>
    ((cached.latency.p99Ms / directRead.latency.p99Ms) - 1) * 100);
  process.stdout.write(`${JSON.stringify({
    label: 'node-reference-static-assets-paired',
    node: process.version,
    platform: process.platform,
    assetPaths: ASSET_PATHS,
    requestsPerAsset: REQUESTS_PER_ASSET,
    concurrency: CONCURRENCY,
    pairs,
    pairedMedianChangePercent: {
      throughput: Number(median(throughputChanges).toFixed(2)),
      p50Latency: Number(median(p50Changes).toFixed(2)),
      p99Latency: Number(median(p99Changes).toFixed(2)),
    },
  }, null, 2)}\n`);
  if ([...cachedRounds, ...directReadRounds].some((round) => round.failures > 0)) process.exitCode = 1;
} catch (error) {
  process.stderr.write(`static asset benchmark failed: ${error.message}\n`);
  process.exitCode = 1;
} finally {
  await Promise.all(servers.map(async (server) => {
    if (server.listening) {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
  }));
}
