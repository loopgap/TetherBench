// ADR 0001 等价实验编排器：对 Node 参考实现、Rust、Go 三种 Gateway 跑同一组
// 一致性 + 负载测量，输出 docs/adr 决策所需数据。
//
//   node bench/compare.mjs                # 全部已存在的实现
//   node bench/compare.mjs --only node,go # 只跑指定实现
//
// 缺失的实现（目录不存在）记录为 skipped，不视为失败。
import { spawn } from 'node:child_process';
import { existsSync, statSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';

const repoRoot = fileURLToPath(new URL('..', import.meta.url));
const onlyArg = process.argv.find((arg) => arg.startsWith('--only='))?.slice(7)
  ?? (process.argv.includes('--only') ? process.argv[process.argv.indexOf('--only') + 1] : null);
const only = onlyArg ? onlyArg.split(',').map((item) => item.trim()) : null;
const REPEATS = Number(process.env.TETHERBENCH_REPEATS ?? 3);
// 空闲 CPU 采样窗口：须足够长以测出低占用，又不至于拖慢整体基准。
const IDLE_SAMPLE_MS = Number(process.env.TETHERBENCH_IDLE_SAMPLE_MS ?? 3000);

const IMPLEMENTATIONS = [
  {
    key: 'node',
    dir: 'apps/gateway',
    build: null, // 无构建步骤
    binary: null,
    start: { command: 'node', args: ['apps/gateway/server.mjs'], env: {} },
  },
  {
    key: 'go',
    dir: 'gateway-go',
    build: { cold: ['go', 'clean', '-cache'], command: 'go', args: ['build', '-trimpath', '-ldflags=-s -w', '-o', 'bin/gateway-go.exe', '.'] },
    binary: 'gateway-go/bin/gateway-go.exe',
    start: { command: 'gateway-go/bin/gateway-go.exe', args: [], env: {} },
  },
  {
    key: 'rust',
    dir: 'gateway-rs',
    // Git Bash 的 GNU link.exe 遮蔽 MSVC 链接器，Windows 上 cargo 必须经
    // vcvars64 包装脚本构建（见 gateway-rs/README.md）。`cmd /c` 不解析当前目录下
    // 的裸 .bat 名，须带 .\ 前缀。计时含 vcvars 启动开销（约 3-4s），与 Go 的纯
    // `go build` 不完全同口径，报告时注明。
    build: process.platform === 'win32'
      ? { cold: ['cmd', '/c', '.\\cargo-vcvars.bat', 'clean'], command: 'cmd', args: ['/c', '.\\cargo-vcvars.bat', 'build', '--release'] }
      : { cold: ['cargo', 'clean'], command: 'cargo', args: ['build', '--release'] },
    binary: process.platform === 'win32'
      ? 'gateway-rs/target/release/tetherbench-gateway-rs.exe'
      : 'gateway-rs/target/release/tetherbench-gateway-rs',
    start: {
      command: process.platform === 'win32'
        ? 'gateway-rs/target/release/tetherbench-gateway-rs.exe'
        : 'gateway-rs/target/release/tetherbench-gateway-rs',
      args: [],
      env: {},
    },
  },
];

function log(message) {
  process.stderr.write(`[compare] ${message}\n`);
}

function run(command, args, { cwd = repoRoot, env = {}, timeoutMs = 600_000 } = {}) {
  return new Promise((resolve) => {
    // shell:false 让含空格的 argv（如 `-ldflags=-s -w`）原样传递，避免 shell 拆断。
    const child = spawn(command, args, { cwd, env: { ...process.env, ...env }, shell: false });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
    child.on('error', (error) => {
      clearTimeout(timer);
      resolve({ code: -1, stdout, stderr: `${stderr}\nspawn error: ${error.message}` });
    });
  });
}

async function timeCommand(command, args, options) {
  const start = performance.now();
  const result = await run(command, args, options);
  return { ...result, ms: performance.now() - start };
}

async function waitHealthy(baseUrl, child, attempts = 100, delayMs = 100) {
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    if (child.exitCode !== null) throw new Error(`server exited early with code ${child.exitCode}`);
    try {
      const response = await fetch(new URL('/api/v1/health', baseUrl));
      if (response.ok) return attempt;
    } catch {
      // 尚未就绪
    }
    await new Promise((resolve) => setTimeout(resolve, delayMs));
  }
  throw new Error(`server at ${baseUrl} never became healthy`);
}

async function measureRuntime(impl, port) {
  const child = spawn(impl.start.command, impl.start.args, {
    cwd: repoRoot,
    env: { ...process.env, TETHERBENCH_PORT: String(port), ...impl.start.env },
    // shell:false：cmd.exe 不认正斜杠路径，会把 `gateway-go/bin/x.exe` 拆成命令+开关。
    // Node 的 CreateProcess 接受正斜杠相对路径。
    shell: false,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let serverLog = '';
  child.stdout.on('data', (chunk) => { serverLog += chunk; });
  child.stderr.on('data', (chunk) => { serverLog += chunk; });

  const baseUrl = `http://127.0.0.1:${port}`;
  try {
    const attempts = await waitHealthy(baseUrl, child, 100, 100);
    log(`${impl.key}: healthy after ${attempts} poll(s)`);

    const conformance = await run('node', ['--test', 'test/conformance.test.mjs'], {
      env: { TETHERBENCH_TARGET_URL: baseUrl },
    });
    const passMatch = conformance.stdout.match(/pass (\d+)/);
    const failMatch = conformance.stdout.match(/fail (\d+)/);

    const workload = await run('node', ['bench/workload.mjs'], {
      env: { TETHERBENCH_TARGET_URL: baseUrl, TETHERBENCH_LABEL: impl.key },
    });
    let workloadJson = null;
    try {
      workloadJson = JSON.parse(workload.stdout);
    } catch {
      log(`${impl.key}: workload output was not JSON: ${workload.stdout.slice(0, 200)}`);
    }

    // 空闲资源：负载跑完后等待 1s 让启动开销结束，然后在零请求窗口内采样
    // 内存工作集与 CPU 时间增量。空闲 CPU 对常驻本机工具与空闲内存同等重要。
    await new Promise((resolve) => setTimeout(resolve, 1000));
    let idleRssKb = null;
    let idleCpuPercent = null;
    if (process.platform === 'win32') {
      const sample = () => run('powershell', ['-NoProfile', '-Command',
        `$p = Get-Process -Id ${child.pid} -ErrorAction SilentlyContinue; if ($p) { '{0} {1}' -f [int]$p.TotalProcessorTime.TotalMilliseconds, [int]$p.WorkingSet64 } else { 'gone' }`]);
      const readSample = async () => {
        const result = await sample();
        const text = result.stdout.trim();
        if (!text || text === 'gone') return null;
        const [cpuMs, rssBytes] = text.split(/\s+/).map(Number);
        return { cpuMs, rssKb: Math.round(rssBytes / 1024) };
      };
      const before = await readSample();
      const windowStart = Date.now();
      await new Promise((resolve) => setTimeout(resolve, IDLE_SAMPLE_MS));
      const after = await readSample();
      const windowMs = Date.now() - windowStart;
      if (before && after) {
        idleRssKb = after.rssKb;
        idleCpuPercent = Math.round(((after.cpuMs - before.cpuMs) / windowMs) * 10000) / 100;
      } else if (after) {
        idleRssKb = after.rssKb;
      }
    }

    return {
      conformance: { pass: passMatch ? Number(passMatch[1]) : null, fail: failMatch ? Number(failMatch[1]) : null },
      workload: workloadJson,
      idleRssKb,
      idleCpuPercent,
      serverLog: serverLog.slice(-2000),
    };
  } catch (error) {
    return { error: error.message, serverLog: serverLog.slice(-2000) };
  } finally {
    child.kill('SIGTERM');
    await new Promise((resolve) => setTimeout(resolve, 500));
    if (child.exitCode === null) child.kill('SIGKILL');
  }
}

async function measure(impl, port) {
  const result = { key: impl.key };
  if (!existsSync(`${repoRoot}/${impl.dir}`)) {
    result.skipped = `directory ${impl.dir} does not exist`;
    log(`${impl.key}: skipped (${result.skipped})`);
    return result;
  }

  if (impl.build) {
    log(`${impl.key}: cold build`);
    const [coldCommand, ...coldArgs] = impl.build.cold;
    await run(coldCommand, coldArgs, { cwd: `${repoRoot}/${impl.dir}` });
    const cold = await timeCommand(impl.build.command, impl.build.args, { cwd: `${repoRoot}/${impl.dir}` });
    result.coldBuildMs = Math.round(cold.ms);
    result.coldBuildCode = cold.code;
    if (cold.code !== 0) {
      result.buildFailure = cold.stderr.slice(-2000);
      log(`${impl.key}: cold build FAILED`);
      return result;
    }

    const warm = await timeCommand(impl.build.command, impl.build.args, { cwd: `${repoRoot}/${impl.dir}` });
    result.warmBuildMs = Math.round(warm.ms);

    const binaryPath = `${repoRoot}/${impl.binary}`;
    if (existsSync(binaryPath)) {
      result.binaryBytes = statSync(binaryPath).size;
      // Go/Rust 静态链接对照：Node 无产物，记录解释器版本即可。
    }
  } else {
    const version = await run('node', ['--version']);
    result.runtime = version.stdout.trim();
    result.binaryBytes = statSync(`${repoRoot}/apps/gateway/server.mjs`).size; // 源码体积对照
  }

  const runs = [];
  for (let repeat = 1; repeat <= REPEATS; repeat += 1) {
    log(`${impl.key}: runtime run ${repeat}/${REPEATS}`);
    try {
      runs.push(await measureRuntime(impl, port + repeat - 1));
    } catch (error) {
      runs.push({ error: error.message });
    }
  }
  result.runs = runs;
  return result;
}

let port = 4200;
const results = [];
for (const impl of IMPLEMENTATIONS) {
  if (only && !only.includes(impl.key)) continue;
  results.push(await measure(impl, port));
  port += 10;
}

const report = {
  generatedAt: new Date().toISOString(),
  host: { platform: process.platform, node: process.version, repeats: REPEATS },
  implementations: results,
};
const outPath = process.env.TETHERBENCH_BENCH_OUT ?? 'bench/results/latest.json';
await mkdir(`${repoRoot}/bench/results`, { recursive: true });
await writeFile(`${repoRoot}/${outPath}`, JSON.stringify(report, null, 2));
log(`report written to ${outPath}`);

const failed = results.some((entry) => entry.runs?.some((run) => run.conformance?.fail > 0 || run.error || run.buildFailure));
process.stdout.write(JSON.stringify(report.implementations.map(({ key, skipped, coldBuildMs, warmBuildMs, binaryBytes, runtime, runs }) => ({
  key,
  skipped,
  coldBuildMs,
  warmBuildMs,
  binaryBytes,
  runtime,
  conformance: runs?.map((run) => run.conformance ?? run.error ?? run.buildFailure ?? null),
  idleRssKb: runs?.map((run) => run.idleRssKb),
  idleCpuPercent: runs?.map((run) => run.idleCpuPercent),
  lifecycleP99Ms: runs?.map((run) => run.workload?.lifecycle?.p99Ms),
  throughputRps: runs?.map((run) => run.workload?.throughput?.map((entry) => entry.requestsPerSecond)),
})), null, 2));
process.exitCode = failed ? 1 : 0;
