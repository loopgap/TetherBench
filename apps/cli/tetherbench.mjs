#!/usr/bin/env node
// TetherBench CLI — command-line client for the local TetherBench Gateway
// simulation/management API (contracts/gateway-conformance.md).
//
// Zero npm dependencies; Node >= 18.3 built-ins only. This tool talks to the
// local simulator API over loopback HTTP — it has NO hardware capability: no
// real probes, no flashing, no SWD/JTAG.
//
// Usage: node apps/cli/tetherbench.mjs [global flags] <command> [command flags]

import process from 'node:process';
import {
  CliError, DEFAULT_URL, DEFAULT_TIMEOUT_MS, EXIT_USAGE,
  resolveBaseUrl, parseTimeoutMs, repoVersion, gatewayRequest, emitJson,
} from './lib.mjs';
import { COMMAND_SPECS, commandHelp, parseCommandArgs } from './commands.mjs';
import { SELFTEST_SPEC, runSelftest } from './selftest.mjs';

const SPECS = { ...COMMAND_SPECS, selftest: SELFTEST_SPEC };
const ALIASES = { ls: 'devices', rm: 'unregister' };

const USAGE = `tetherbench ${repoVersion()} — CLI client for the local TetherBench Gateway simulation API.

Usage: tetherbench [global flags] <command> [command flags]
       (run as: node apps/cli/tetherbench.mjs ...)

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
function extractGlobals(argv) {
  const rest = [];
  const globals = {};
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

function requireValue(argv, index, flag) {
  if (index >= argv.length) throw new CliError(`Missing value for ${flag}.`, EXIT_USAGE);
  return argv[index];
}

let jsonMode = false;

async function main() {
  const { globals, rest } = extractGlobals(process.argv.slice(2));
  jsonMode = Boolean(globals.json);

  if (globals.version) {
    process.stdout.write(`${repoVersion()}\n`);
    return 0;
  }

  const commandName = rest.length > 0 ? (ALIASES[rest[0]] ?? rest[0]) : null;
  if (globals.help || commandName === null) {
    process.stdout.write(USAGE);
    return commandName === null && !globals.help ? EXIT_USAGE : 0;
  }
  const spec = SPECS[commandName];
  if (!spec) {
    process.stderr.write(`tetherbench: unknown command "${rest[0]}". Run with --help for the command list.\n`);
    return EXIT_USAGE;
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

  const ctx = {
    baseUrl,
    timeoutMs,
    json: jsonMode,
    signal: controller.signal,
    send: (method, path, body) => gatewayRequest({ baseUrl, timeoutMs, signal: controller.signal }, method, path, body),
  };

  try {
    const { document, exitCode } = commandName === 'selftest'
      ? await runSelftest(ctx)
      : await spec.run(ctx, parsed);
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
function reportFailure(error) {
  const expected = error instanceof CliError;
  const message = expected ? error.message : `unexpected error: ${error?.message ?? error}`;
  const exitCode = expected ? error.exitCode : 1;
  if (jsonMode) {
    emitJson(null, { error: { message, exitCode, expected } });
  } else {
    process.stderr.write(`tetherbench: ${message}\n`);
    if (!expected && process.env.TETHERBENCH_DEBUG === '1') process.stderr.write(`${error?.stack ?? ''}\n`);
  }
  return exitCode;
}

try {
  process.exitCode = await main();
} catch (error) {
  process.exitCode = reportFailure(error);
}
