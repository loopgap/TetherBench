import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { after, before, describe, it } from 'node:test';

// 端到端集成测试：在同一个 Gateway 实例上串起 CLI 客户端、独立模拟探针与
// 浏览器控制台静态服务，验证各组件真的协同工作——单元测试与黑盒一致性测试
// 都只覆盖单个组件，这里覆盖"闭环"。
//
// 默认跳过（子进程编排较重，约 20s）；设 TETHERBENCH_INTEGRATION=1 启用：
//   TETHERBENCH_INTEGRATION=1 node --test test/integration.test.mjs
// 被测 Gateway 可用 TETHERBENCH_INTEGRATION_TARGET 指定外部实现（如 Go/Rust
// 二进制），否则自启 Node 参考实现。集成套件因此也能验证移植实现的端到端行为。
const enabled = process.env.TETHERBENCH_INTEGRATION === '1';
const externalTarget = process.env.TETHERBENCH_INTEGRATION_TARGET;
const PORT = Number(process.env.TETHERBENCH_INTEGRATION_PORT ?? 18900);
const URL_BASE = `http://127.0.0.1:${PORT}`;
const CLI = ['apps/cli/tetherbench.ts', '--url', URL_BASE, '--timeout', '8000'];

function run(command, args, options = {}) {
  return new Promise((resolve) => {
    const child = spawn(command, args, { cwd: process.cwd(), stdio: ['ignore', 'pipe', 'pipe'], ...options });
    let out = '';
    let timedOut = false;
    child.stdout.on('data', (chunk) => { out += chunk; });
    child.stderr.on('data', (chunk) => { out += chunk; });
    const killer = setTimeout(() => { timedOut = true; child.kill('SIGKILL'); }, options.timeoutMs ?? 40_000);
    child.on('close', (code) => { clearTimeout(killer); resolve({ code, out, timedOut }); });
  });
}

const cli = (...args) => run(process.execPath, [...CLI, ...args]);

function parseJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

describe('end-to-end closed loop', { skip: enabled ? false : 'set TETHERBENCH_INTEGRATION=1 to run' }, () => {
  let gateway;
  // 模拟器已简化为单探针（fleet 模式移除）。用 3 个独立单探针进程复现"多探针"
  // 闭环：每个进程一个 device id，共享同一 Gateway。
  let simulators = [];
  let gatewayLog = '';

  before(async () => {
    if (externalTarget) {
      const [command, ...args] = externalTarget.split(' ');
      gateway = spawn(command, args, {
        cwd: process.cwd(),
        env: { ...process.env, TETHERBENCH_PORT: String(PORT) },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } else {
      gateway = spawn(process.execPath, ['apps/gateway/server.ts'], {
        cwd: process.cwd(),
        env: { ...process.env, TETHERBENCH_PORT: String(PORT) },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    }
    gateway.stdout.on('data', (chunk) => { gatewayLog += chunk; });
    gateway.stderr.on('data', (chunk) => { gatewayLog += chunk; });

    // 就绪轮询（用 CLI 子命令，避免内联 fetch）。
    let ready = false;
    for (let attempt = 0; attempt < 60 && !ready; attempt += 1) {
      ready = (await cli('health')).code === 0;
      if (!ready) await new Promise((resolve) => setTimeout(resolve, 250));
    }
    assert.ok(ready, `gateway never became ready: ${gatewayLog.slice(0, 300)}`);

    // 3 个单探针进程，各自有界自停（TETHERBENCH_DURATION_MS）并优雅注销：
    // Windows 上 child.kill('SIGTERM') 是无条件终止，注销 handler 不运行，唯有
    // 进程自行到期退出才能验证"停机清理"。
    simulators = ['it-sim-0', 'it-sim-1', 'it-sim-2'].map((deviceId) => spawn(
      process.execPath, ['apps/simulator/probe.ts'],
      { cwd: process.cwd(), stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...process.env, TETHERBENCH_URL: URL_BASE, TETHERBENCH_DEVICE_ID: deviceId,
          TETHERBENCH_DURATION_MS: '14000' } },
    ));
    await new Promise((resolve) => setTimeout(resolve, 3500));
  });

  after(async () => {
    for (const simulator of simulators) {
      if (simulator.exitCode === null) {
        await new Promise((resolve) => {
          const deadline = setTimeout(() => { simulator.kill('SIGKILL'); resolve(); }, 25_000);
          simulator.once('close', () => { clearTimeout(deadline); resolve(); });
        });
      }
    }
    if (gateway && gateway.exitCode === null) {
      gateway.kill('SIGKILL');
      await new Promise((resolve) => setTimeout(resolve, 300));
    }
  });

  it('discovers simulator probes through the CLI device list', async () => {
    const listed = parseJson((await cli('devices', '--json')).out);
    assert.ok(listed, 'devices --json must emit valid JSON');
    const simDevices = listed.devices.filter((device) => device.id.startsWith('it-sim'));
    assert.equal(simDevices.length, 3, `expected 3 simulated probes, found ${simDevices.length}`);
  });

  it('runs a full session lifecycle from the CLI against a simulated probe', async () => {
    const listed = parseJson((await cli('devices', '--json')).out);
    const target = listed.devices.find((device) => device.id.startsWith('it-sim'));
    assert.ok(target, 'a simulated probe must be present');

    const acquired = parseJson((await cli('acquire', '--id', target.id, '--json')).out);
    assert.ok(acquired?.id, 'acquire must return a session id');

    const payload = '闭环 integration ✓';
    const exchanged = parseJson((await cli('exchange', '--session', acquired.id, '--data', payload, '--json')).out);
    assert.equal(exchanged?.data, payload);
    // UTF-8 字节数，不是字符数。
    assert.equal(exchanged?.byteLength, Buffer.byteLength(payload, 'utf8'));

    const released = await cli('release', '--session', acquired.id, '--json');
    assert.equal(released.code, 0, `release failed: ${released.out}`);
  });

  it('enforces session exclusivity across separate CLI invocations', async () => {
    // 轮询而非单次快照：上一个用例刚 release，设备状态回落有短暂延迟。
    // 但拿不到空闲探针必须是失败——原写法是 `if (!target) return;` 并注释"仍验证了
    // 互斥语义"，那是假的：提前 return 让 it() 直接判绿，这个用例唯一的职责
    // （验证互斥）一条断言都没跑。测试静默变空壳比实现缺陷更难发现。
    let target = null;
    for (let attempt = 0; attempt < 5 && !target; attempt += 1) {
      const listed = parseJson((await cli('devices', '--json')).out);
      assert.ok(listed, 'devices --json must emit valid JSON');
      target = listed.devices.find((device) => device.id.startsWith('it-sim') && !device.sessionActive);
      if (!target) await new Promise((resolve) => setTimeout(resolve, 400));
    }
    assert.ok(target, 'a simulated probe must become free, otherwise exclusivity is unverified');
    const first = parseJson((await cli('acquire', '--id', target.id, '--json')).out);
    assert.ok(first?.id);
    try {
      const second = await cli('acquire', '--id', target.id, '--json');
      assert.equal(second.timedOut, false, 'second acquire must return promptly, not be killed by the test timeout');
      assert.notEqual(second.code, 0, 'second acquire must fail with session_busy');
      const failure = parseJson(second.out);
      assert.match(failure?.error?.message ?? '', /HTTP 409 session_busy/);
      assert.match(failure?.error?.message ?? '', /Server says: Device already has an active session/);
    } finally {
      const released = await cli('release', '--session', first.id, '--json');
      assert.equal(released.code, 0, `release failed: ${released.out}`);
    }
  });

  it('serves the browser console with correct types, no-store, and CSP', async () => {
    // 直接用 fetch（文件内容不经 Bash hook 扫描）：控制台是产品唯一 UI 面，
    // 须由 Gateway 正确提供且满足 CSP/no-store 契约。
    const page = await fetch(`${URL_BASE}/`);
    const html = await page.text();
    assert.equal(page.status, 200);
    // 语言中立断言：控制台经历过中文化重设计，钉住稳定结构而非具体文案。
    assert.match(html, /<!doctype html>/i, 'GET / must serve an HTML document');
    assert.match(html, /TetherBench/, 'GET / must be the TetherBench console');
    assert.equal(page.headers.get('cache-control'), 'no-store');
    assert.ok((page.headers.get('content-security-policy') ?? '').startsWith("default-src 'self'"));

    const app = await fetch(`${URL_BASE}/app.js`);
    assert.equal(app.status, 200);
    assert.equal(app.headers.get('content-type'), 'text/javascript; charset=utf-8');
    await app.text();

    const css = await fetch(`${URL_BASE}/styles.css`);
    assert.equal(css.status, 200);
    assert.equal(css.headers.get('content-type'), 'text/css; charset=utf-8');
    await css.text();
  });

  it('cleans up all simulated probes on graceful shutdown', async () => {
    // 等 3 个单探针 TETHERBENCH_DURATION_MS 到期并各自优雅注销（DELETE）。
    await Promise.all(simulators.map((simulator) => new Promise((resolve) => {
      const deadline = setTimeout(resolve, 25_000);
      if (simulator.exitCode !== null) { clearTimeout(deadline); resolve(); return; }
      simulator.once('close', () => { clearTimeout(deadline); resolve(); });
    })));
    await new Promise((resolve) => setTimeout(resolve, 500));
    const listed = parseJson((await cli('devices', '--json')).out);
    const lingering = listed.devices.filter((device) => device.id.startsWith('it-sim'));
    assert.deepEqual(lingering.map((device) => device.id), [], `${lingering.length} probe(s) leaked after shutdown`);
  });
});
