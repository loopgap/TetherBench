import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { after, before, describe, it } from 'node:test';
import { createGatewayServer } from '../apps/gateway/server.ts';

// 稳定性/压力测试：契约套件验证单点行为，本套件验证持续并发混合负载下
// 不漏状态、不崩、不挂连接。对任意实现生效（设 TETHERBENCH_TARGET_URL）。
const externalUrl = process.env.TETHERBENCH_TARGET_URL;
const vectors = JSON.parse(await readFile(new URL('../contracts/test-vectors/conformance.json', import.meta.url), 'utf8'));
// 默认每档负载规模适中以保持 CI 快；设 TETHERBENCH_SOAK=high 跑更深。
const SOAK = process.env.TETHERBENCH_SOAK === 'high';
const WORKERS = SOAK ? 60 : 24; // 并发探针数，低于设备上限 64
const ROUNDS = SOAK ? 12 : 5; // 每个探针的生命周期轮数
const CONCURRENCY = Number(process.env.TETHERBENCH_CONCURRENCY ?? 32);

let baseUrl;
let server;

async function startNode() {
  const instance = createGatewayServer({ heartbeatTimeoutMs: 10_000, sweepIntervalMs: 50 });
  await new Promise((resolve, reject) => {
    instance.once('error', reject);
    instance.listen(0, '127.0.0.1', resolve);
  });
  return { instance, url: `http://127.0.0.1:${instance.address().port}` };
}

async function api(path, { method = 'GET', body, raw } = {}) {
  const response = await fetch(new URL(path, baseUrl), {
    method,
    headers: raw === undefined && body === undefined ? undefined : { 'Content-Type': 'application/json' },
    body: raw !== undefined ? raw : body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  return { status: response.status, body: text.length ? safeParse(text) : null };
}

function safeParse(text) {
  try {
    return JSON.parse(text);
  } catch {
    return { __raw: text };
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function pool(tasks, limit) {
  const queue = [...tasks];
  await Promise.all(Array.from({ length: Math.min(limit, queue.length) }, async () => {
    while (queue.length > 0) {
      const task = queue.shift();
      await task();
    }
  }));
}

describe(`Gateway stability (${externalUrl ?? 'node reference'})`, () => {
  before(async () => {
    if (externalUrl) {
      baseUrl = externalUrl;
    } else {
      ({ instance: server, url: baseUrl } = await startNode());
    }
    const health = await api('/api/v1/health');
    assert.equal(health.status, 200, 'gateway must be healthy before the stability run');
  });
  after(async () => {
    if (server?.listening) {
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
      server = null;
    }
  });

  it('sustains concurrent mixed lifecycles with faults, without leaking state', async () => {
    const baseline = (await api('/api/v1/health')).body;
    const errors = [];
    let okOps = 0;
    let faultOps = 0;

    // 每个 worker 跑 ROUNDS 轮完整生命周期，途中混入契约允许的故障，
    // 断言每个操作的实际状态码符合契约。
    const tasks = [];
    for (let worker = 0; worker < WORKERS; worker += 1) {
      tasks.push(async () => {
        const id = `soak-w${worker}-${randomUUID().slice(0, 6)}`;
        for (let round = 0; round < ROUNDS; round += 1) {
          const deviceId = round === 0 ? id : `${id}-r${round}`;
          const registered = await api('/api/v1/devices', {
            method: 'POST', body: { ...vectors.device, id: deviceId, name: `Soak ${worker}.${round}` },
          });
          if (registered.status !== 201) {
            errors.push(`register ${deviceId} -> ${registered.status}`);
            continue;
          }
          okOps += 1;

          // 心跳：正常（空体）+ 一次带体。无体端点要求空请求体（契约 §端点 +
          // 不变式 1）：空体走 200，带体一律 400 unexpected_body。带体被拒后
          // 连接被干净关闭或排空——下一轮的注册仍能成功即证明无残留字节污染。
          const hb1 = await api(`/api/v1/devices/${deviceId}/heartbeat`, { method: 'POST' });
          if (hb1.status !== 200) errors.push(`heartbeat ${deviceId} -> ${hb1.status}`);
          const hb2 = await api(`/api/v1/devices/${deviceId}/heartbeat`, { method: 'POST', raw: '{"ignored":1}' });
          if (hb2.status !== 400) errors.push(`heartbeat-with-body ${deviceId} -> ${hb2.status} (want 400 unexpected_body)`);
          okOps += 2;

          const acquired = await api(`/api/v1/devices/${deviceId}/sessions`, { method: 'POST' });
          if (acquired.status !== 201) {
            errors.push(`session ${deviceId} -> ${acquired.status}`);
            await api(`/api/v1/devices/${deviceId}`, { method: 'DELETE' });
            continue;
          }
          okOps += 1;

          // 故障注入：占用时再取会话必须 409。
          const busy = await api(`/api/v1/devices/${deviceId}/sessions`, { method: 'POST' });
          if (busy.status !== 409) errors.push(`expected 409 session_busy, got ${busy.status}`);
          else faultOps += 1;

          // 正常交换。
          const exchanged = await api(`/api/v1/sessions/${acquired.body.id}/exchange`, {
            method: 'POST', body: vectors.exchange,
          });
          if (exchanged.status !== 200) errors.push(`exchange -> ${exchanged.status}`);
          else okOps += 1;

          // 故障注入：超限数据必须 413。
          const tooBig = await api(`/api/v1/sessions/${acquired.body.id}/exchange`, {
            method: 'POST', body: { data: 'x'.repeat(vectors.limits.maxDataBytes + 1) },
          });
          if (tooBig.status !== 413) errors.push(`expected 413 data_too_large, got ${tooBig.status}`);
          else faultOps += 1;

          // 故障注入：坏 JSON 必须 400。
          const badJson = await api(`/api/v1/sessions/${acquired.body.id}/exchange`, { method: 'POST', raw: '{bad' });
          if (badJson.status !== 400) errors.push(`expected 400 invalid_json, got ${badJson.status}`);
          else faultOps += 1;

          const released = await api(`/api/v1/sessions/${acquired.body.id}`, { method: 'DELETE' });
          if (released.status !== 200) errors.push(`release -> ${released.status}`);
          else okOps += 1;

          const removed = await api(`/api/v1/devices/${deviceId}`, { method: 'DELETE' });
          if (removed.status !== 200) errors.push(`delete ${deviceId} -> ${removed.status}`);
          else okOps += 1;

          // 轻微错峰，制造真实的交错时序。
          if ((worker + round) % 3 === 0) await sleep(1);
        }
      });
    }

    await pool(tasks, CONCURRENCY);

    assert.deepEqual(errors.slice(0, 10), [], `${errors.length} contract violation(s) under load`);
    assert.ok(okOps > WORKERS * ROUNDS, `expected substantial successful ops, got ${okOps}`);
    assert.ok(faultOps > 0, 'fault injection must have run');

    // 状态必须回落到基线：并发 churn 不得泄漏设备或会话。
    const after = (await api('/api/v1/health')).body;
    assert.equal(after.devices, baseline.devices, `device leak: ${baseline.devices} -> ${after.devices}`);
    assert.equal(after.sessions, baseline.sessions, `session leak: ${baseline.sessions} -> ${after.sessions}`);
  });

  it('stays responsive after a burst of hostile input', async () => {
    // 以基线增量断言，而非绝对归零：被测网关可能由其他套件共享（差分语料会注册
    // 设备），本用例要保证的是"敌意输入自身不产生脏状态"。
    const baseline = (await api('/api/v1/health')).body;
    // 受控并发：一次性发起数百个 TCP 连接测的是 OS listen backlog，不是网关健壮性。
    const hostile = [];
    for (let index = 0; index < 100; index += 1) {
      hostile.push(async () => api('/api/v1/devices', {
        method: 'POST',
        raw: index % 4 === 0
          ? JSON.stringify({ id: '../x'.repeat(50), name: 'bad', capabilities: [] })
          : index % 4 === 1
            ? '{"unclosed": '
            : index % 4 === 2
              ? JSON.stringify({ id: `hostile-${index}`, name: 'ok', capabilities: ['BAD'] })
              : JSON.stringify({ id: `hostile-${index}`, name: 'x'.repeat(20_000), capabilities: [] }),
      }));
      hostile.push(async () => api(`/api/v1/sessions/${randomUUID()}/exchange`, { method: 'POST', body: { data: 'x'.repeat(5000) } }));
      hostile.push(async () => api('/api/v1/devices/%E0%A4%A/heartbeat', { method: 'POST' }));
      hostile.push(async () => api('/api/v1/devices', { method: 'DELETE' }));
      // 原型污染必须用原始 JSON 文本：JS 对象字面量里的 __proto__ 会被 JSON.stringify 丢弃。
      // id 故意非法，使其被 400 拒绝而不留下真实设备，同时仍完整经过 JSON.parse。
      hostile.push(async () => api('/api/v1/devices', {
        method: 'POST',
        raw: `{"__proto__":{"polluted":true},"constructor":{"prototype":{"y":1}},"id":"../pp-${index}","name":"p","capabilities":[]}`,
      }));
      // 非法 UTF-8 字节：不得 500，服务须存活。
      hostile.push(async () => api('/api/v1/devices', { method: 'POST', raw: Buffer.from([0xff, 0xfe, 0x7b, index & 0x7f]) }));
    }
    const results = [];
    await pool(hostile.map((task) => async () => { results.push(await task()); }), CONCURRENCY);

    for (const result of results) {
      assert.ok(result.status >= 400 && result.status < 600, `hostile input must yield 4xx/5xx, got ${result.status}`);
      assert.notEqual(result.status, 500, `hostile input must not cause 500: ${JSON.stringify(result.body)}`);
    }
    // 服务必须仍然健康可用，且敌意输入自身未新增任何脏状态。
    const health = await api('/api/v1/health');
    assert.equal(health.status, 200);
    assert.equal(health.body.devices, baseline.devices, `hostile burst left stray devices: ${baseline.devices} -> ${health.body.devices}`);
    assert.equal(health.body.sessions, baseline.sessions, `hostile burst left stray sessions: ${baseline.sessions} -> ${health.body.sessions}`);
    assert.equal({}.polluted, undefined, 'prototype must not be polluted by hostile JSON keys');
  });

  it('holds latency within a sane envelope under concurrent load', async () => {
    const id = `latency-${randomUUID().slice(0, 6)}`;
    await api('/api/v1/devices', { method: 'POST', body: { ...vectors.device, id } });
    const acquired = await api(`/api/v1/devices/${id}/sessions`, { method: 'POST' });
    const sessionId = acquired.body.id;

    const latencies = [];
    const tasks = Array.from({ length: 400 }, (_, index) => async () => {
      const start = performance.now();
      const result = await api(`/api/v1/sessions/${sessionId}/exchange`, {
        method: 'POST', body: { data: `p-${index}` },
      });
      latencies.push(performance.now() - start);
      if (result.status !== 200) throw new Error(`exchange ${index} -> ${result.status}`);
    });
    await pool(tasks, CONCURRENCY);

    latencies.sort((a, b) => a - b);
    const p99 = latencies[Math.floor(latencies.length * 0.99)];
    // 本机回环、并发 32：p99 应远低于 1s；超过即视为退化/挂起征兆。
    assert.ok(p99 < 1000, `p99 exchange latency ${p99.toFixed(1)}ms exceeds 1000ms under load`);

    await api(`/api/v1/sessions/${sessionId}`, { method: 'DELETE' });
    await api(`/api/v1/devices/${id}`, { method: 'DELETE' });
  });
});
