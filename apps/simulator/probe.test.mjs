// Focused regression tests for the simulator's instrument modes. Each test
// starts its own gateway on an ephemeral port, runs probe.mjs as a child
// process with --duration (deterministic exit), and asserts the observable
// contract. `node --test` picks this file up as part of `npm run check`.

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { createGatewayServer } from '../gateway/server.mjs';

const SIMULATOR = fileURLToPath(new URL('probe.mjs', import.meta.url));

async function startGateway() {
  const server = createGatewayServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { server, url: `http://127.0.0.1:${server.address().port}` };
}

function runSimulator(url, args, timeoutMs = 30_000) {
  const env = { ...process.env, TETHERBENCH_URL: url };
  for (const key of ['TETHERBENCH_PROBES', 'TETHERBENCH_DURATION', 'TETHERBENCH_FAULTS', 'TETHERBENCH_QUIET', 'TETHERBENCH_DEVICE_ID']) {
    delete env[key];
  }
  const child = spawn(process.execPath, [SIMULATOR, ...args], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  child.stdout.on('data', (d) => { output += d; });
  child.stderr.on('data', (d) => { output += d; });
  return new Promise((resolve, reject) => {
    const killer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error(`simulator timed out after ${timeoutMs}ms\n${output}`)); }, timeoutMs);
    child.on('exit', (code) => { clearTimeout(killer); resolve({ code, output }); });
  });
}

async function deviceCount(url) {
  const body = await fetch(`${url}/api/v1/health`).then((r) => r.json());
  return body.devices;
}

test('bounded default run registers, heartbeats and unregisters cleanly', async () => {
  const { server, url } = await startGateway();
  try {
    const { code, output } = await runSimulator(url, ['--duration', '2']);
    assert.equal(code, 0, output);
    assert.match(output, /action=register status=201/);
    assert.match(output, /action=unregister status=200/);
    assert.equal(await deviceCount(url), 0, 'simulator must leave no devices behind');
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

test('fleet mode clamps to the 64-device server cap with a warning', async () => {
  const { server, url } = await startGateway();
  try {
    // 15 s ceiling, not the 30 s default: a 2 s bounded run normally exits in
    // ~2.5 s, so this leaves 6x headroom while making a shutdown hang (which
    // prints `result: PASS` and then never terminates) fail roughly twice as
    // fast. This exact test is what caught the orphaned-heartbeat-interval race.
    const { code, output } = await runSimulator(url, ['--probes', '80', '--duration', '2', '--quiet'], 15_000);
    assert.equal(code, 0, output);
    assert.match(output, /clamping to 64/);
    assert.match(output, /spawned=64/);
    assert.doesNotMatch(output, /status=429/, 'clamped fleet must not spam device_limit errors');
    assert.equal(await deviceCount(url), 0);
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

test('fault injection asserts malformed-input and oversize contract checks', async () => {
  const { server, url } = await startGateway();
  try {
    const { code, output } = await runSimulator(url, ['--duration', '8', '--faults', 'malformed,oversize']);
    assert.equal(code, 0, `contract checks failed:\n${output}`);
    for (const name of ['invalid_device_id', 'uppercase_capability', 'duplicate_capability', 'broken_json', 'wrong_content_type', 'exchange_data_too_large', 'body_too_large']) {
      assert.match(output, new RegExp(`check=${name} result=PASS`), `missing PASS for ${name}`);
    }
    assert.match(output, /fail=0/);
    assert.match(output, /result: PASS/);
    assert.equal(await deviceCount(url), 0, 'fault devices must be cleaned up');
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

test('simulator retries a down gateway and registers once it comes up', async () => {
  // Reserve an ephemeral port, start the simulator against it while it is
  // dead, then bring the real gateway up ~1s later. The simulator must retry
  // with bounded backoff (never crash) and register after recovery.
  const probeServer = createGatewayServer();
  await new Promise((resolve) => probeServer.listen(0, '127.0.0.1', resolve));
  const port = probeServer.address().port;
  const url = `http://127.0.0.1:${port}`;
  probeServer.closeAllConnections();
  await new Promise((resolve) => probeServer.close(resolve));

  const running = runSimulator(url, ['--duration', '6']);
  await new Promise((resolve) => setTimeout(resolve, 1000));
  const server = createGatewayServer();
  await new Promise((resolve) => server.listen(port, '127.0.0.1', resolve));
  try {
    const { code, output } = await running;
    assert.equal(code, 0, output);
    assert.match(output, /gateway unavailable/, 'must report the down gateway');
    assert.match(output, /action=register status=201/, 'must register after recovery');
    assert.equal(await deviceCount(url), 0);
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

test('default mode keeps the legacy device id and messages', async () => {
  const { server, url } = await startGateway();
  try {
    const env = { ...process.env, TETHERBENCH_URL: url };
    delete env.TETHERBENCH_DEVICE_ID;
    const child = spawn(process.execPath, [SIMULATOR, '--duration', '2'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    child.stdout.on('data', (d) => { output += d; });
    child.stderr.on('data', (d) => { output += d; });
    const code = await new Promise((resolve) => child.on('exit', resolve));
    assert.equal(code, 0, output);
    // Single-probe runs keep the legacy id format sim-<pid> (no fleet -N suffix),
    // whether or not instrument flags are present.
    assert.match(output, new RegExp(`probe=sim-${child.pid} action=register status=201`));
    assert.doesNotMatch(output, /probe=sim-\d+-0/, 'single-probe mode must not use fleet naming');
    assert.equal(await deviceCount(url), 0);
  } finally {
    server.closeAllConnections();
    server.close();
  }
});
