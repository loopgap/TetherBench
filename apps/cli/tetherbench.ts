#!/usr/bin/env node
// TetherBench CLI — command-line client for the local TetherBench Gateway
// simulation/management API (contracts/gateway-conformance.md).
//
// Zero npm dependencies; Node >= 24.24 built-ins only. This tool talks to the
// local simulator API over loopback HTTP — it has NO hardware capability: no
// real probes, no flashing, no SWD/JTAG.
//
// Usage: node apps/cli/tetherbench.ts [global flags] <command> [command flags]

import process from 'node:process';
import {
  CliError, DEFAULT_URL, DEFAULT_TIMEOUT_MS, EXIT_USAGE,
  resolveBaseUrl, parseTimeoutMs, repoVersion, gatewayRequest, emitJson, sanitizeTerminalText,
} from './lib.ts';
import type { SelftestContext } from './lib.ts';
import { COMMAND_SPECS, commandHelp, parseCommandArgs } from './commands.ts';
import type { CommandSpec } from './commands.ts';
import { SELFTEST_SPEC, runSelftest } from './selftest.ts';

const SPECS: Record<string, CommandSpec> = { ...COMMAND_SPECS, selftest: SELFTEST_SPEC };
const ALIASES: Record<string, string> = { ls: 'devices', rm: 'unregister' };

const USAGE = `tetherbench ${repoVersion()} — CLI client for the local TetherBench Gateway simulation API.

Usage: tetherbench [global flags] <command> [command flags]
       (run as: node apps/cli/tetherbench.ts ...)

Commands:
  health                          Gateway state, version, device/session counts
  devices | ls                    List devices (capabilities, session, "seen Ns ago")
  register --id <id> --name <n>   Register a device; --capability repeatable (<=16)
  heartbeat --id <id>             One heartbeat; --watch [ms] keeps beating until Ctrl+C
  unregister | rm --id <id>       Delete a device; reports force-released sessions
  acquire --id <id>               Acquire the device session; prints the session id
  release --session <sessionId>   Release a session
  exchange --session <id>         Send data (--data | --data-file | stdin); prints echo
  watch [--interval <ms>]         Live-poll device/session changes until Ctrl+C
  selftest                        Full contract lifecycle smoke test; non-zero on FAIL

Global flags (accepted before or after the command):
  --url <base>        Gateway base URL (env TETHERBENCH_URL, default ${DEFAULT_URL}).
                      Non-loopback hosts are refused unless TETHERBENCH_ALLOW_REMOTE=1;
                      the API is unauthenticated, so remote use prints a warning.
  --timeout <ms>      Per-request timeout via AbortController (default ${DEFAULT_TIMEOUT_MS})
  --json              Emit exactly one JSON document on stdout (machine-readable)
  --version           Print the repo VERSION and exit
  --help, -h          Help (also: tetherbench <command> --help)

Exit codes:
  0  success (Ctrl+C during watch modes is a clean stop)
  1  selftest reported at least one FAIL
  2  usage error: bad flags, invalid input, client-side contract validation failed
  3  gateway unreachable (connection refused / timeout) — is it running? npm run dev
  4  gateway answered with a contract error status (400/404/409/413/429/...)
  5  gateway answered but the response was malformed / not a TetherBench Gateway

Notes:
  - The Gateway is an unauthenticated loopback-only prototype (see SECURITY.md).
  - Session exclusivity is a courtesy between cooperating clients, not security.
  - Devices are removed ~15 s after their last heartbeat; exchange echoes
    simulated data only. No hardware is involved anywhere in this tool.

Examples:
  tetherbench health
  tetherbench register --id probe-1 --name "Mock probe" --capability cmsis-dap --capability uart
  tetherbench heartbeat --id probe-1 --watch 5000      # keep-alive until Ctrl+C
  tetherbench acquire --id probe-1
  tetherbench exchange --session <id> --data 'hello'
  tetherbench release --session <id>
  tetherbench rm --id probe-1
  tetherbench --url http://127.0.0.1:4174 selftest     # smoke-test the Go/Rust builds
`;

// Global flags may appear anywhere in argv; extract them first and pass the
// rest to the command parser (parseArgs handles both layers). --help/-h only
// counts as the global help BEFORE the command name; after it, it stays in
// rest so the command prints its own help.
interface GlobalOptions { json?: boolean; version?: boolean; help?: boolean; url?: string; timeout?: string }

function extractGlobals(argv: string[]): { globals: GlobalOptions; rest: string[] } {
  const rest = [];
  const globals: GlobalOptions = {};
  let commandSeen = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--json') globals.json = true;
    else if (arg === '--version') globals.version = true;
    else if ((arg === '--help' || arg === '-h') && !commandSeen) globals.help = true;
    else if (arg === '--url') { globals.url = requireValue(argv, ++i, '--url'); }
    else if (arg.startsWith('--url=')) globals.url = arg.slice(6);
    else if (arg === '--timeout') { globals.timeout = requireValue(argv, ++i, '--timeout'); }
    else if (arg.startsWith('--timeout=')) globals.timeout = arg.slice(10);
    else {
      if (!arg.startsWith('-')) commandSeen = true;
      rest.push(arg);
    }
  }
  return { globals, rest };
}

function requireValue(argv: string[], index: number, flag: string): string {
  if (index >= argv.length) throw new CliError(`Missing value for ${flag}.`, EXIT_USAGE);
  return argv[index];
}

// jsonMode 必须在任何可能抛错的解析之前确定：extractGlobals 的 requireValue
// 缺值会抛 CliError，若此时 jsonMode 仍为 false，--json 调用者会收到 stderr
// 散文而非 stdout JSON 文档，违反 lib.ts 顶部"failures still emit exactly
// one JSON document"的承诺。先扫一遍 argv 即可，成本 O(n)。
let jsonMode = process.argv.slice(2).includes('--json');

async function main(): Promise<number> {
  const { globals, rest } = extractGlobals(process.argv.slice(2));
  jsonMode = Boolean(globals.json);

  if (globals.version) {
    process.stdout.write(`${repoVersion()}\n`);
    return 0;
  }

  const commandName = rest.length > 0 ? (ALIASES[rest[0]] ?? rest[0]) : null;
  if (globals.help) {
    // 显式 --help：人类主动请求帮助，即使 --json 也输出 usage 散文到 stdout。
    process.stdout.write(USAGE);
    return 0;
  }
  if (commandName === null) {
    // 无命令是用法错误。--json 下 stdout 必须是单一 JSON 文档（由顶层
    // reportFailure 输出），usage 散文改走 stderr 以免污染 JSON.parse(stdout)；
    // 人类调用者（非 --json）仍得到完整 usage 到 stdout，行为不变。
    if (jsonMode) {
      process.stderr.write(USAGE);
      throw new CliError('No command given. Run with --help for the command list.', EXIT_USAGE);
    }
    process.stdout.write(USAGE);
    return EXIT_USAGE;
  }
  const spec = SPECS[commandName];
  if (!spec) {
    // 抛 CliError 走顶层 reportFailure：非 --json 输出与原文一致的 stderr 行，
    // --json 输出单一 JSON 错误文档到 stdout，统一两条路径的输出契约。
    throw new CliError(`unknown command "${rest[0]}". Run with --help for the command list.`, EXIT_USAGE);
  }

  const parsed = parseCommandArgs(commandName, spec, rest.slice(1));
  if (parsed.values.help) {
    commandHelp(commandName, spec);
    return 0;
  }

  const baseUrl = resolveBaseUrl(globals.url);
  const timeoutMs = parseTimeoutMs(globals.timeout);

  // First Ctrl+C aborts in-flight work and stops watch loops cleanly;
  // a second one exits immediately.
  const controller = new AbortController();
  let sigintCount = 0;
  const onSigint = () => {
    sigintCount += 1;
    if (sigintCount > 1) process.exit(130);
    controller.abort(new Error('interrupted'));
  };
  process.once('SIGINT', onSigint);
  process.once('SIGTERM', onSigint);

  const ctx: SelftestContext = {
    baseUrl,
    timeoutMs,
    json: jsonMode,
    signal: controller.signal,
    send: (method: string, path: string, body?: unknown) => gatewayRequest({ baseUrl, timeoutMs, signal: controller.signal }, method, path, body),
  };

  try {
    const { document, exitCode } = commandName === 'selftest'
      ? await runSelftest(ctx)
      : await spec.run!(ctx, parsed);
    if (ctx.json) emitJson(ctx, document);
    return exitCode ?? 0;
  } finally {
    process.removeListener('SIGINT', onSigint);
    process.removeListener('SIGTERM', onSigint);
  }
}

// In --json mode failures still emit exactly one JSON document (on stdout);
// humans get a one-line message on stderr, never a stack trace for expected
// conditions (TETHERBENCH_DEBUG=1 reveals the stack for unexpected ones).
function reportFailure(error: unknown): number {
  const expected = error instanceof CliError;
  const message = expected
    ? error.message
    : `unexpected error: ${error instanceof Error ? error.message : String(error)}`;
  const exitCode = expected ? error.exitCode : 1;
  if (jsonMode) {
    emitJson(null, { error: { message, exitCode, expected } });
  } else {
    process.stderr.write(`tetherbench: ${sanitizeTerminalText(message)}\n`);
    if (!expected && process.env.TETHERBENCH_DEBUG === '1') {
      const stack = error instanceof Error ? String(error.stack ?? '') : '';
      const sanitizedStack = stack.split(/\r?\n/).map((line) => sanitizeTerminalText(line)).join('\n');
      process.stderr.write(`${sanitizedStack}\n`);
    }
  }
  return exitCode;
}

// 退出策略（H-1）：以自然退出为主——事件循环排空即退出，stdout 由循环完整刷出。
// 只补一个 unref 的兜底定时器：undici 在连接建立阶段被 abort 后，处于 CONNECTING
// 的 TCP 句柄会滞留循环直到 OS 连接尝试自然失败（Windows 黑洞 IP 实测约 8.6s），
// 使 --timeout 约束不了进程生命周期；宽限期到点后强制退出一次。
//
// 为什么不无条件 process.exit()：Windows libuv 的信号模拟基于 uv_async 句柄，
// main() 刚移除 SIGINT/SIGTERM 监听器，该句柄可能仍在关闭中
// （UV_HANDLE_CLOSING），此刻强拆事件循环会命中 async.c 的 Assertion failed
// 并以 127 abort（selftest 实测约 3/5 概率）。宽限期让关闭自然完成，消除竞态；
// 句柄本就干净时循环会先自然排空，兜底定时器（unref）根本不触发。
function flush(stream: NodeJS.WriteStream): Promise<void> {
  return new Promise((resolve) => stream.write('', () => resolve()));
}

try {
  process.exitCode = await main();
} catch (error) {
  process.exitCode = reportFailure(error);
}
// 兜底强退会截断管道中未刷出的缓冲（selftest --json 文档可达数 KB），先等
// 空写回调——它保证此前所有写入都已刷出——再起表。
await flush(process.stdout);
await flush(process.stderr);
setTimeout(() => process.exit(process.exitCode), 1000).unref();
