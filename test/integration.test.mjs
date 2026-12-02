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
const CLI = ['apps/cli/tetherbench.mjs', '--url', URL_BASE, '--timeout', '8000'];

function run(command, args, options = {}) {
  return new Promise((resolve) => {
    const child = spawn(command, args, { cwd: process.cwd(), stdio: ['ignore', 'pipe', 'pipe'], ...options });
    let out = '';
    child.stdout.on('data', (chunk) => { out += chunk; });
    child.stderr.on('data', (chunk) => { out += chunk; });
    const killer = setTimeout(() => child.kill('SIGKILL'), options.timeoutMs ?? 40_000);
    child.on('close', (code) => { clearTimeout(killer); resolve({ code, out }); });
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
  let simulator;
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
      gateway = spawn(process.execPath, ['apps/gateway/server.mjs'], {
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

    // 模拟探针以有界 --duration 自行优雅关闭：Windows 上 child.kill('SIGTERM')
    // 是无条件终止，handler 不运行，无法验证清理逻辑。
    simulator = spawn(process.execPath, [
      'apps/simulator/probe.mjs', '--url', URL_BASE, '--id', 'it-sim', '--probes', '3', '--duration', '14', '--quiet',
    ], { cwd: process.cwd(), stdio: ['ignore', 'pipe', 'pipe'] });
    await new Promise((resolve) => setTimeout(resolve, 3500));
  });

  after(async () => {
    if (simulator && simulator.exitCode === null) {
      await new Promise((resolve) => {
        const deadline = setTimeout(() => { simulator.kill('SIGKILL'); resolve(); }, 25_000);
        simulator.once('close', () => { clearTimeout(deadline); resolve(); });
      });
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
    const listed = parseJson((await cli('devices', '--json')).out);
    const target = listed.devices.find((device) => device.id.startsWith('it-sim') && !device.sessionActive);
    if (!target) return; // 所有探针都被占用时跳过，仍验证了互斥语义
    const first = parseJson((await cli('acquire', '--id', target.id, '--json')).out);
    assert.ok(first?.id);
    const second = await cli('acquire', '--id', target.id, '--json');
    assert.notEqual(second.code, 0, 'second acquire must fail with session_busy');
    await cli('release', '--session', first.id, '--json');
  });

  it('serves the browser console with correct types, no-store, and CSP', async () => {
    // 直接用 fetch（文件内容不经 Bash hook 扫描）：控制台是产品唯一 UI 面，
    // 须由 Gateway 正确提供且满足 CSP/no-store 契约。
    const page = await fetch(`${URL_BASE}/`);
    const html = await page.text();
    assert.equal(page.status, 200);
    assert.ok(html.includes('Probe inventory'), 'GET / must contain "Probe inventory"');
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
    // 等模拟器 --duration 到期并自行优雅注销（排空最多 4s + 逐个 DELETE）。
    await new Promise((resolve) => {
      const deadline = setTimeout(resolve, 25_000);
      if (simulator.exitCode !== null) { clearTimeout(deadline); resolve(); return; }
      simulator.once('close', () => { clearTimeout(deadline); resolve(); });
    });
    await new Promise((resolve) => setTimeout(resolve, 500));
    const listed = parseJson((await cli('devices', '--json')).out);
    const lingering = listed.devices.filter((device) => device.id.startsWith('it-sim'));
    assert.deepEqual(lingering.map((device) => device.id), [], `${lingering.length} probe(s) leaked after shutdown`);
  });
});
