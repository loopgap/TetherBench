import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import type { Server } from 'node:http';
import { fileURLToPath } from 'node:url';
import { createGatewayServer } from '../apps/gateway/server.ts';
import { startSimulator } from '../apps/simulator/probe.ts';

const MAX_TIMER_DELAY_MS = 2_147_483_647;

function loopbackUrl(server: Server): string {
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Expected an active TCP listener.');
  return `http://127.0.0.1:${address.port}`;
}

function publicDevice(id: string) {
  return { id, name: 'Independent mock probe', capabilities: ['cmsis-dap', 'uart'], connected: true,
    lastSeenAt: new Date().toISOString(), sessionActive: false };
}

test('simulator registers again after its device disappears and stops without leaving ownership', async () => {
  const server = createGatewayServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const baseUrl = loopbackUrl(server);
  const errors: unknown[] = [];
  let stop;
  try {
    stop = await startSimulator({ baseUrl, deviceId: 'reconnect', intervalMs: 10,
      timeoutMs: 1000, onError: (error) => errors.push(error) });
    await fetch(baseUrl + '/api/v1/devices/reconnect', { method: 'DELETE' });
    const deadline = Date.now() + 2000;
    let count = 0;
    while (Date.now() < deadline && count !== 1) {
      await delay(15);
      count = ((await (await fetch(baseUrl + '/api/v1/devices')).json()) as { devices: unknown[] }).devices.length;
    }
    assert.equal(count, 1);
    assert.deepEqual(errors, []);
    await stop(); stop = null;
    await delay(25);
    assert.equal((await (await fetch(baseUrl + '/api/v1/devices')).json()).devices.length, 0);
  } finally {
    await stop?.();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
});

test('simulator unregisters before propagating a failed error callback', { timeout: 3000 }, async () => {
  let registered = false;
  let heartbeats = 0;
  let unregisters = 0;
  const server = createServer((request, response) => {
    response.setHeader('Content-Type', 'application/json');
    if (request.url === '/api/v1/devices' && request.method === 'POST') {
      registered = true;
      response.writeHead(201).end(JSON.stringify(publicDevice('reporter-failure')));
    } else if (request.url === '/api/v1/devices/reporter-failure/heartbeat') {
      heartbeats += 1;
      response.writeHead(503).end(JSON.stringify({ error: { message: 'temporary outage' } }));
    } else if (request.url === '/api/v1/devices/reporter-failure' && request.method === 'DELETE') {
      registered = false;
      unregisters += 1;
      response.end(JSON.stringify({ disconnected: true, releasedSession: false }));
    } else {
      response.writeHead(404).end('{}');
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const failure = new Error('error reporter failed');
  let reportError: () => void = () => {};
  const reported = new Promise<void>((resolve) => { reportError = resolve; });
  let stop: (() => Promise<void>) | undefined;
  try {
    stop = await startSimulator({ baseUrl: loopbackUrl(server), deviceId: 'reporter-failure', intervalMs: 10,
      timeoutMs: 1000, onError: () => { reportError(); throw failure; } });
    await reported;
    await delay(30);
    assert.equal(heartbeats, 1);
    await assert.rejects(stop, (error) => error === failure);
    stop = undefined;
    assert.equal(registered, false);
    assert.equal(unregisters, 1);
  } finally {
    await stop?.().catch(() => {});
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
});

test('simulator rejects invalid registration responses and never heartbeats an untrusted device', async (t) => {
  for (const scenario of [
    { name: 'wrong success status', status: 200, body: publicDevice('invalid-registration') },
    { name: 'missing device fields', status: 201, body: {} },
    { name: 'different device identity', status: 201, body: publicDevice('somebody-else') },
  ]) {
    await t.test(scenario.name, async () => {
      let heartbeats = 0;
      const server = createServer((request, response) => {
        response.setHeader('Content-Type', 'application/json');
        if (request.url === '/api/v1/devices' && request.method === 'POST') {
          response.writeHead(scenario.status).end(JSON.stringify(scenario.body));
        } else if (request.url === '/api/v1/devices/invalid-registration/heartbeat') {
          heartbeats += 1;
          response.writeHead(200).end(JSON.stringify(publicDevice('invalid-registration')));
        } else {
          response.writeHead(404).end('{}');
        }
      });
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      try {
        await assert.rejects(startSimulator({ baseUrl: loopbackUrl(server), deviceId: 'invalid-registration',
          intervalMs: 10, timeoutMs: 1000, onError: () => {} }));
        assert.equal(heartbeats, 0);
      } finally {
        server.closeAllConnections();
        await new Promise((resolve) => server.close(resolve));
      }
    });
  }
});

test('simulator reports an invalid heartbeat response and stop unregisters the confirmed device', { timeout: 3000 }, async () => {
  let heartbeats = 0;
  let unregisters = 0;
  const server = createServer((request, response) => {
    response.setHeader('Content-Type', 'application/json');
    if (request.url === '/api/v1/devices' && request.method === 'POST') {
      response.writeHead(201).end(JSON.stringify(publicDevice('invalid-heartbeat')));
    } else if (request.url === '/api/v1/devices/invalid-heartbeat/heartbeat') {
      heartbeats += 1;
      response.writeHead(200).end(JSON.stringify({ ...publicDevice('other-device') }));
    } else if (request.url === '/api/v1/devices/invalid-heartbeat' && request.method === 'DELETE') {
      unregisters += 1;
      response.writeHead(200).end(JSON.stringify({ disconnected: true, releasedSession: false }));
    } else {
      response.writeHead(404).end('{}');
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  let stop: (() => Promise<void>) | undefined;
  let reportError: (error: unknown) => void = () => {};
  const reported = new Promise<unknown>((resolve) => { reportError = resolve; });
  try {
    stop = await startSimulator({ baseUrl: loopbackUrl(server), deviceId: 'invalid-heartbeat', intervalMs: 10,
      timeoutMs: 1000, onError: reportError });
    const error = await reported;
    assert.match(error instanceof Error ? error.message : String(error), /invalid device response from heartbeat/);
    await stop();
    stop = undefined;
    assert.equal(heartbeats, 1);
    assert.equal(unregisters, 1);
  } finally {
    await stop?.().catch(() => {});
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
});

test('simulator retries registration after a failed reconnect without sending another heartbeat', { timeout: 3000 }, async () => {
  let registrations = 0;
  let heartbeats = 0;
  let reportError: (error: unknown) => void = () => {};
  let thirdRegistration: () => void = () => {};
  let secondHeartbeat: () => void = () => {};
  const reported = new Promise<unknown>((resolve) => { reportError = resolve; });
  const registeredAgain = new Promise<void>((resolve) => { thirdRegistration = resolve; });
  const beatAgain = new Promise<void>((resolve) => { secondHeartbeat = resolve; });
  const server = createServer((request, response) => {
    response.setHeader('Content-Type', 'application/json');
    if (request.url === '/api/v1/devices' && request.method === 'POST') {
      registrations += 1;
      if (registrations === 2) response.writeHead(201).end('{}');
      else {
        response.writeHead(201).end(JSON.stringify(publicDevice('reconnect-registration')));
        if (registrations === 3) thirdRegistration();
      }
    } else if (request.url === '/api/v1/devices/reconnect-registration/heartbeat') {
      heartbeats += 1;
      if (heartbeats === 1) response.writeHead(404).end(JSON.stringify({ error: { message: 'Device is not registered.' } }));
      else {
        response.writeHead(200).end(JSON.stringify(publicDevice('reconnect-registration')));
        secondHeartbeat();
      }
    } else if (request.url === '/api/v1/devices/reconnect-registration' && request.method === 'DELETE') {
      response.writeHead(200).end(JSON.stringify({ disconnected: true, releasedSession: false }));
    } else {
      response.writeHead(404).end('{}');
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  let stop: (() => Promise<void>) | undefined;
  try {
    stop = await startSimulator({ baseUrl: loopbackUrl(server), deviceId: 'reconnect-registration', intervalMs: 20,
      timeoutMs: 1000, onError: reportError });
    const error = await reported;
    assert.match(error instanceof Error ? error.message : String(error), /invalid device response from registration/);
    await registeredAgain;
    assert.equal(registrations, 3);
    assert.equal(heartbeats, 1, 'the retry tick must register before it sends another heartbeat');
    await beatAgain;
    assert.equal(heartbeats, 2);
  } finally {
    await stop?.();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
});

test('simulator rejects timer delays that Node would clamp to an immediate timeout', async () => {
  for (const option of [{ intervalMs: MAX_TIMER_DELAY_MS + 1 }, { timeoutMs: MAX_TIMER_DELAY_MS + 1 }]) {
    await assert.rejects(startSimulator({ baseUrl: 'http://127.0.0.1:1', ...option }), RangeError);
  }

  const script = fileURLToPath(new URL('../apps/simulator/probe.ts', import.meta.url));
  const result = spawnSync(process.execPath, [script], {
    encoding: 'utf8',
    timeout: 3000,
    env: {
      ...process.env,
      TETHERBENCH_URL: 'http://127.0.0.1:1',
      TETHERBENCH_DURATION_MS: String(MAX_TIMER_DELAY_MS + 1),
    },
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /TETHERBENCH_DURATION_MS must be an integer/);
});
