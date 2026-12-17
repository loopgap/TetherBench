// TetherBench CLI commands (everything except selftest, see selftest.ts).
//
// Each command: (ctx, parsed) => Promise<{ document, exitCode? }>.
// ctx = { baseUrl, timeoutMs, json, signal }. In --json mode the entry point
// prints the returned document and nothing else.

import process from 'node:process';
import { parseArgs } from 'node:util';
import { createReadStream } from 'node:fs';
import type { Readable } from 'node:stream';
import type { ParseArgsOptionsConfig } from 'node:util';
import {
  CliError, EXIT_OK, EXIT_USAGE, EXIT_GATEWAY, EXIT_BAD_RESPONSE,
  gatewayExpect, gatewayRequest, emitText, pad, relativeSeen, sanitizeTerminalText,
  validateDeviceId, validateDeviceName, validateCapabilities, validateExchangeData,
  MAX_DATA_BYTES,
} from './lib.ts';
import type { CommandContext, CommandResult, GatewayObject, GatewayResponse, ParsedCommandArgs, ParsedOptionValue } from './lib.ts';

interface Device {
  id: string;
  name: string;
  capabilities: string[];
  connected: true;
  sessionActive: boolean;
  lastSeenAt: string;
}

interface WatchChange { at?: string; text: string }
interface WatchSummary { polls: number; pollErrors: number; changes: WatchChange[]; truncatedChanges: number }
interface ParseRange { min?: number; max?: number }
interface CommandOption { type: 'string' | 'boolean'; short?: string; multiple?: boolean }
export interface CommandSpec {
  usage: string;
  summary: string;
  detail?: string;
  options: Record<string, CommandOption>;
  run?: (ctx: CommandContext, parsed: ParsedCommandArgs) => Promise<CommandResult>;
}

type PollResult = Omit<GatewayResponse, 'elapsedMs'> & { elapsedMs?: number; interrupted?: boolean; error?: string };

const enc = encodeURIComponent;
const devicePath = (id: string) => `/api/v1/devices/${enc(id)}`;
const sessionPath = (id: string) => `/api/v1/sessions/${enc(id)}`;
const MAX_WATCH_CHANGES = 1000;

// Non-throwing request for the watch loops: transport errors and interrupts
// become result objects ({ status: 0 }) so the loop can retry or stop cleanly
// instead of unwinding. `interrupted` marks a Ctrl+C during an in-flight call.
async function poll(ctx: CommandContext, method: string, path: string, body?: unknown): Promise<PollResult> {
  try {
    return await gatewayRequest(ctx, method, path, body);
  } catch (error) {
    if (!(error instanceof CliError) || (error.exitCode !== EXIT_GATEWAY && !error.interrupted)) throw error;
    return { status: 0, code: null, body: null, interrupted: Boolean(error.interrupted), error: error.message };
  }
}

function requiredArg(value: ParsedOptionValue, flag: string): string {
  if (typeof value !== 'string' || value === '') throw new CliError(`Missing required ${flag}.`, EXIT_USAGE);
  return value;
}

function stringArrayArg(value: ParsedOptionValue, flag: string): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || !value.every((item): item is string => typeof item === 'string')) {
    throw new CliError(`${flag} must be provided as a list of strings.`, EXIT_USAGE);
  }
  return value;
}

function parseUint(raw: ParsedOptionValue, flag: string, { min = 1, max = Number.MAX_SAFE_INTEGER }: ParseRange = {}): number {
  if (!/^\d+$/.test(String(raw))) throw new CliError(`${flag} must be an integer (got "${raw}").`, EXIT_USAGE);
  const value = Number(raw);
  if (value < min || value > max) throw new CliError(`${flag} must be between ${min} and ${max} (got ${value}).`, EXIT_USAGE);
  return value;
}

// Bounded sleep that resolves early (true) when ctx.signal aborts (SIGINT).
export function sleep(ctx: Pick<CommandContext, 'signal'>, ms: number): Promise<boolean> {
  if (ctx.signal?.aborted) return Promise.resolve(true);
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      ctx.signal?.removeEventListener('abort', onAbort);
      resolve(false);
    }, ms);
    function onAbort() {
      clearTimeout(timer);
      resolve(true);
    }
    ctx.signal?.addEventListener('abort', onAbort, { once: true });
  });
}

// ---------------------------------------------------------------------------
// health
// ---------------------------------------------------------------------------

export async function cmdHealth(ctx: CommandContext): Promise<CommandResult> {
  const { body } = await gatewayExpect(ctx, 'GET', '/api/v1/health');
  // 200 + 可解析 JSON 不代表对端是 TetherBench Gateway。不校验形状时，指向任意
  // 返回 {"foo":1} 的服务会打印四行 undefined 并 exit 0，违反 --help 承诺的
  // "malformed / not a TetherBench Gateway = exit 5"；--json 还会把垃圾体透传。
  if (typeof body?.state !== 'string' || typeof body.version !== 'string'
    || !Number.isInteger(body.devices) || body.devices < 0
    || !Number.isInteger(body.sessions) || body.sessions < 0) {
    throw new CliError('Health response does not look like a TetherBench Gateway response (expected string state/version and non-negative integer devices/sessions counts).', EXIT_BAD_RESPONSE);
  }
  emitText(ctx, `state:     ${body.state}`);
  emitText(ctx, `version:   ${body.version}`);
  emitText(ctx, `devices:   ${body.devices}`);
  emitText(ctx, `sessions:  ${body.sessions}`);
  emitText(ctx, `gateway:   ${ctx.baseUrl}`);
  return { document: body, exitCode: EXIT_OK };
}

// ---------------------------------------------------------------------------
// devices / ls
// ---------------------------------------------------------------------------

const isRecord = (value: unknown): value is GatewayObject => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

// 设备条目的最小形状检查。cmdRegister、cmdHeartbeat、cmdDevices 与 cmdWatch 共用，
// 让畸形成功响应稳定映射到 EXIT_BAD_RESPONSE，而不是透传垃圾字段或意外退出 1。
const isWellFormedDevice = (d: unknown, expectedId?: string): d is Device => isRecord(d)
  && typeof d.id === 'string' && d.id.length > 0
  && (expectedId === undefined || d.id === expectedId)
  && typeof d.name === 'string'
  && Array.isArray(d.capabilities) && d.capabilities.every((capability) => typeof capability === 'string')
  && d.connected === true
  && typeof d.sessionActive === 'boolean'
  && typeof d.lastSeenAt === 'string' && Number.isFinite(Date.parse(d.lastSeenAt))
  && !Object.hasOwn(d, 'sessionId');

function malformedResponse(operation: string): never {
  throw new CliError(`Gateway returned a malformed ${operation} response.`, EXIT_BAD_RESPONSE);
}

export async function cmdDevices(ctx: CommandContext): Promise<CommandResult> {
  const { body } = await gatewayExpect(ctx, 'GET', '/api/v1/devices');
  // `body.devices ?? []` 曾把畸形体（缺字段/非数组）伪装成"无设备"并 exit 0；
  // 与 health 同理，这不是 TetherBench Gateway 的响应，统一归 exit 5。
  if (!Array.isArray(body?.devices)) {
    throw new CliError('Devices response does not look like a TetherBench Gateway response (expected a "devices" array).', EXIT_BAD_RESPONSE);
  }
  const devices = body.devices;
  for (const d of devices) {
    if (!isWellFormedDevice(d)) {
      throw new CliError('Malformed device entry in gateway response; the target does not look like a TetherBench Gateway.', EXIT_BAD_RESPONSE);
    }
  }
  if (devices.length === 0) {
    emitText(ctx, 'No devices registered. Register one with: tetherbench register --id <id> --name <name>');
  } else {
    const idW = Math.max(2, ...devices.map((d) => String(d.id).length));
    const nameW = Math.max(4, ...devices.map((d) => String(d.name).length));
    emitText(ctx, `${pad('ID', idW)}  ${pad('NAME', nameW)}  ${pad('CAPABILITIES', 31)}  SESSION  LAST SEEN`);
    for (const d of devices) {
      emitText(ctx, [
        pad(d.id, idW),
        pad(d.name, nameW),
        pad((d.capabilities ?? []).join(',') || '-', 31),
        pad(d.sessionActive ? 'busy' : 'free', 7),
        relativeSeen(d.lastSeenAt),
      ].join('  '));
    }
    emitText(ctx, `${devices.length} device(s)`);
  }
  return { document: { devices }, exitCode: EXIT_OK };
}

// ---------------------------------------------------------------------------
// register
// ---------------------------------------------------------------------------

export async function cmdRegister(ctx: CommandContext, parsed: ParsedCommandArgs): Promise<CommandResult> {
  const id = validateDeviceId(requiredArg(parsed.values.id, '--id <id>'));
  const name = validateDeviceName(requiredArg(parsed.values.name, '--name <name>'));
  const capabilities = validateCapabilities(stringArrayArg(parsed.values.capability, '--capability'));
  const { body } = await gatewayExpect(ctx, 'POST', '/api/v1/devices', { id, name, capabilities }, [201]);
  if (!isWellFormedDevice(body, id)) malformedResponse('register');
  emitText(ctx, `Registered device ${body.id} ("${body.name}").`);
  emitText(ctx, `  capabilities: ${(body.capabilities ?? []).join(', ') || '(none)'}`);
  emitText(ctx, `  lastSeenAt:   ${body.lastSeenAt}`);
  emitText(ctx, 'Note: the gateway removes devices after ~15 s without a heartbeat. Keep it alive with: tetherbench heartbeat --watch');
  return { document: body, exitCode: EXIT_OK };
}

// ---------------------------------------------------------------------------
// heartbeat [--watch [intervalMs]]
// ---------------------------------------------------------------------------

export async function cmdHeartbeat(ctx: CommandContext, parsed: ParsedCommandArgs): Promise<CommandResult> {
  const id = validateDeviceId(requiredArg(parsed.values.id, '--id <id>'));
  if (!parsed.values.watch) {
    const { body } = await gatewayExpect(ctx, 'POST', `${devicePath(id)}/heartbeat`, undefined, [200]);
    if (!isWellFormedDevice(body, id)) malformedResponse('heartbeat');
    emitText(ctx, `Heartbeat sent for ${body.id} at ${body.lastSeenAt}.`);
    return { document: body, exitCode: EXIT_OK };
  }
  const intervalMs = parsed.values.watch === true ? 5000 : parseUint(parsed.values.watch, '--watch', { min: 100, max: 3_600_000 });
  emitText(ctx, `Heartbeating ${id} every ${intervalMs} ms (gateway timeout is ~15 s). Press Ctrl+C to stop.`);
  let sent = 0;
  let failures = 0;
  let lastSeenAt: string | null = null;
  let gaveUp = false;
  while (!ctx.signal?.aborted) {
    const result = await poll(ctx, 'POST', `${devicePath(id)}/heartbeat`, undefined);
    if (result.interrupted) break; // Ctrl+C during the request: clean stop
    if (result.status === 200 && isWellFormedDevice(result.body, id)) {
      sent += 1;
      lastSeenAt = result.body.lastSeenAt;
      emitText(ctx, `[${new Date().toISOString()}] heartbeat ok (lastSeenAt ${lastSeenAt})`);
    } else if (result.status === 200) {
      failures += 1;
      process.stderr.write(`${sanitizeTerminalText('tetherbench: heartbeat failed (malformed response).')}\n`);
    } else if (result.status === 0) {
      failures += 1;
      if (sent === 0) {
        // Gateway was never reachable: fail fast instead of retrying forever
        // (a typo'd port should not look like a hung command).
        throw new CliError(`Gateway unreachable at ${ctx.baseUrl} while heartbeating ${id}. Start it with: npm run dev`, EXIT_GATEWAY);
      }
      process.stderr.write(`${sanitizeTerminalText(`tetherbench: heartbeat failed (unreachable): ${result.error}`)}\n`);
    } else {
      failures += 1;
      process.stderr.write(`${sanitizeTerminalText(`tetherbench: heartbeat failed (${result.code ?? `HTTP ${result.status}`})${result.body?.error?.message ? `: ${result.body.error.message}` : ''}`)}\n`);
      if (result.status === 404 && result.code === 'device_not_found') {
        process.stderr.write('tetherbench: device is no longer registered; stopping. Re-register it first.\n');
        gaveUp = true;
        break;
      }
    }
    if (await sleep(ctx, intervalMs)) break;
  }
  const document = { id, sent, failures, lastSeenAt, stoppedBy: gaveUp ? 'device_not_found' : 'interrupt' };
  if (!ctx.json) process.stdout.write(`Stopped. ${sent} heartbeat(s) sent, ${failures} failure(s).\n`);
  // Ctrl+C is a clean stop (0); giving up because the device vanished is not.
  return { document, exitCode: gaveUp ? 4 : EXIT_OK };
}

// ---------------------------------------------------------------------------
// unregister / rm
// ---------------------------------------------------------------------------

export async function cmdUnregister(ctx: CommandContext, parsed: ParsedCommandArgs): Promise<CommandResult> {
  const id = validateDeviceId(requiredArg(parsed.values.id, '--id <id>'));
  const { body } = await gatewayExpect(ctx, 'DELETE', devicePath(id), undefined, [200]);
  if (!isRecord(body) || body.disconnected !== true || typeof body.releasedSession !== 'boolean') {
    malformedResponse('unregister');
  }
  emitText(ctx, `Unregistered device ${id}.`);
  emitText(ctx, body.releasedSession
    ? 'An active session was force-released.'
    : 'No session was active.');
  return { document: { id, ...body }, exitCode: EXIT_OK };
}

// ---------------------------------------------------------------------------
// acquire
// ---------------------------------------------------------------------------

export async function cmdAcquire(ctx: CommandContext, parsed: ParsedCommandArgs): Promise<CommandResult> {
  const id = validateDeviceId(requiredArg(parsed.values.id, '--id <id>'));
  const { body } = await gatewayExpect(ctx, 'POST', `${devicePath(id)}/sessions`, undefined, [201]);
  if (!isRecord(body) || typeof body.id !== 'string' || body.id.length === 0
    || body.deviceId !== id || typeof body.createdAt !== 'string' || body.createdAt.length === 0) {
    malformedResponse('acquire');
  }
  emitText(ctx, `Acquired session on ${body.deviceId}.`);
  emitText(ctx, `  session id: ${body.id}`);
  emitText(ctx, `  createdAt:  ${body.createdAt}`);
  emitText(ctx, 'Exclusivity is a courtesy between cooperating clients, not a security boundary.');
  return { document: body, exitCode: EXIT_OK };
}

// ---------------------------------------------------------------------------
// release
// ---------------------------------------------------------------------------

export async function cmdRelease(ctx: CommandContext, parsed: ParsedCommandArgs): Promise<CommandResult> {
  const sessionId = requiredArg(parsed.values.session, '--session <sessionId>');
  const { body } = await gatewayExpect(ctx, 'DELETE', sessionPath(sessionId), undefined, [200]);
  if (!isRecord(body) || body.released !== true || body.id !== sessionId) malformedResponse('release');
  emitText(ctx, `Released session ${body.id}.`);
  return { document: body, exitCode: EXIT_OK };
}

// ---------------------------------------------------------------------------
// exchange
// ---------------------------------------------------------------------------

// Shell pipes and text files almost always carry a trailing newline; strip
// exactly one so `echo hi | tetherbench exchange` sends "hi" (3 bytes).
// --data is passed verbatim.
const stripTrailingNewline = (text: string) => text.replace(/\r?\n$/, '');

export async function readExchangeData(parsed: ParsedCommandArgs, signal?: AbortSignal): Promise<string> {
  if (parsed.values.data != null) return String(parsed.values.data);
  if (parsed.values['data-file'] != null) {
    const file = String(parsed.values['data-file']);
    try {
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of createReadStream(file, { highWaterMark: MAX_DATA_BYTES + 2, signal })) {
        size += chunk.length;
        if (size > MAX_DATA_BYTES + 2) {
          throw new CliError(`--data-file exceeds ${MAX_DATA_BYTES + 2} raw bytes.`, EXIT_USAGE);
        }
        chunks.push(chunk);
      }
      return stripTrailingNewline(Buffer.concat(chunks).toString('utf8'));
    } catch (error) {
      if (error instanceof CliError) throw error;
      if (signal?.aborted) throw new CliError('Interrupted.', 130);
      const message = error instanceof Error ? error.message : String(error);
      throw new CliError(`Cannot read --data-file "${file}": ${message}`, EXIT_USAGE);
    }
  }
  if (!process.stdin.isTTY) return stripTrailingNewline((await readStdin(signal)).toString('utf8'));
  throw new CliError('No exchange data. Provide --data <text>, --data-file <path>, or pipe it via stdin.', EXIT_USAGE);
}

// stdin 读取发生在任何 HTTP 请求之前，天然不受 --timeout 的 AbortController
// 约束：CI/守护进程 spawn 时若管道打开但无数据（常见于忘设 stdin=DEVNULL），
// 进程会无限挂起，Ctrl+C 也只 abort controller 而不碰 stdin。让外部 signal
// 直接销毁 stdin，使 SIGINT 路径与 HTTP 请求享有同样的可中止性。
// 导出并允许注入 stream，是为了让测试不依赖 OS 信号语义（见 cli.test.ts）。
export function readStdin(
  signal?: AbortSignal,
  stream: Readable & { isTTY?: boolean } = process.stdin,
): Promise<Buffer> {
  if (signal?.aborted) return Promise.reject(new CliError('Interrupted.', 130));
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let settled = false;
    // 注意：onError 不在 cleanup 中移除——destroy() 后仍可能有 error 事件到达，
    // 无监听的 'error' 会让进程崩溃；留着它（由 settled 守卫成 no-op）最安全。
    const cleanup = () => {
      settled = true;
      signal?.removeEventListener('abort', onAbort);
      stream.removeListener('data', onData);
      stream.removeListener('end', onEnd);
    };
    const fail = (error: unknown) => { if (!settled) { cleanup(); reject(error); } };
    const succeed = (value: Buffer) => { if (!settled) { cleanup(); resolve(value); } };
    const onAbort = () => {
      if (settled) return;
      cleanup();
      stream.destroy();
      reject(new CliError('Interrupted.', 130));
    };
    const onData = (chunk: Buffer) => {
      size += chunk.length;
      // Bound memory like the gateway bounds request bodies (16 KiB) — the
      // payload limit is 4096 bytes anyway.
      if (size > 16 * 1024) {
        fail(new CliError(`stdin exceeds 16 KiB; exchange payloads are limited to ${MAX_DATA_BYTES} bytes.`, EXIT_USAGE));
        stream.destroy();
        return;
      }
      chunks.push(chunk);
    };
    const onEnd = () => succeed(Buffer.concat(chunks));
    const onError = (error: Error) => fail(error);
    signal?.addEventListener('abort', onAbort, { once: true });
    stream.on('data', onData);
    stream.on('end', onEnd);
    stream.on('error', onError);
  });
}

export async function cmdExchange(ctx: CommandContext, parsed: ParsedCommandArgs): Promise<CommandResult> {
  const sessionId = requiredArg(parsed.values.session, '--session <sessionId>');
  const data = await readExchangeData(parsed, ctx.signal);
  const byteLength = validateExchangeData(data); // client-side 4096-byte check
  const { body } = await gatewayExpect(ctx, 'POST', `${sessionPath(sessionId)}/exchange`, { data }, [200]);
  // JSON permits unpaired UTF-16 surrogates, which some Gateway runtimes replace with U+FFFD.
  const decodedData = Buffer.from(data, 'utf8').toString('utf8');
  if (!isRecord(body) || (body.data !== data && body.data !== decodedData) || body.byteLength !== byteLength) {
    malformedResponse('exchange');
  }
  emitText(ctx, `Echo (${body.byteLength} UTF-8 bytes, ${data.length} characters):`);
  emitText(ctx, body.data, { preserveLayout: true });
  return { document: { ...body, charLength: data.length }, exitCode: EXIT_OK };
}

// ---------------------------------------------------------------------------
// watch [--interval <ms>]
// ---------------------------------------------------------------------------

export async function cmdWatch(ctx: CommandContext, parsed: ParsedCommandArgs): Promise<CommandResult> {
  const intervalMs = parsed.values.interval != null
    ? parseUint(parsed.values.interval, '--interval', { min: 100, max: 3_600_000 })
    : 1000;
  emitText(ctx, `Watching ${ctx.baseUrl} every ${intervalMs} ms. Press Ctrl+C to stop.`);
  const known = new Map<string, Pick<Device, 'sessionActive' | 'lastSeenAt'>>(); // device id -> observed state
  const changes: WatchChange[] = [];
  let polls = 0;
  let pollErrors = 0;
  let truncatedChanges = 0;
  while (!ctx.signal?.aborted) {
    {
      const result = await poll(ctx, 'GET', '/api/v1/devices'); // awaited: never overlaps
      if (result.interrupted) break;
      polls += 1;
      if (result.status === 200 && Array.isArray(result.body?.devices)
        && result.body.devices.every((device) => isWellFormedDevice(device))) {
        const seenIds = new Set();
        for (const d of result.body.devices) {
          seenIds.add(d.id);
          const prev = known.get(d.id);
          if (!prev) {
            truncatedChanges += note(ctx, changes, `+ device registered: ${d.id} ("${d.name}") capabilities=[${(d.capabilities ?? []).join(',')}]`);
          } else {
            if (prev.sessionActive !== d.sessionActive) {
              truncatedChanges += note(ctx, changes, d.sessionActive ? `* ${d.id}: session acquired` : `* ${d.id}: session released`);
            }
            if (prev.lastSeenAt !== d.lastSeenAt) truncatedChanges += note(ctx, changes, `* ${d.id}: heartbeat (${relativeSeen(d.lastSeenAt)})`);
          }
          known.set(d.id, { sessionActive: d.sessionActive, lastSeenAt: d.lastSeenAt });
        }
        for (const [id] of known) {
          if (!seenIds.has(id)) {
            known.delete(id);
            truncatedChanges += note(ctx, changes, `- device removed: ${id} (unregistered or heartbeat expired)`);
          }
        }
      } else if (result.status === 200) {
        // 200 但设备列表畸形：watch 是长时监视器，记一次轮询错误继续跑，
        // 而非让一个坏响应以 TypeError/exit 1 掀翻整个会话。
        pollErrors += 1;
        process.stderr.write(`${sanitizeTerminalText('tetherbench: watch poll returned a malformed device list; skipping this poll.')}\n`);
      } else if (result.status !== 0) {
        pollErrors += 1;
        process.stderr.write(`${sanitizeTerminalText(`tetherbench: watch poll failed (${result.code ?? `HTTP ${result.status}`})`)}\n`);
      } else {
        if (polls === 1) {
          // Never reachable: fail fast instead of printing errors forever.
          throw new CliError(`Gateway unreachable at ${ctx.baseUrl}. Start it with: npm run dev`, EXIT_GATEWAY);
        }
        pollErrors += 1;
        process.stderr.write(`${sanitizeTerminalText(`tetherbench: watch poll failed (unreachable): ${result.error}`)}\n`);
      }
    }
    if (await sleep(ctx, intervalMs)) break;
  }
  const document = { polls, pollErrors, changes, truncatedChanges };
  if (!ctx.json) process.stdout.write(`${formatWatchSummary(document)}\n`);
  return { document, exitCode: EXIT_OK };
}

export function formatWatchSummary({ polls, pollErrors, changes, truncatedChanges }: WatchSummary): string {
  return `Stopped. ${polls} poll(s), ${changes.length} change(s) retained, ${truncatedChanges} earlier change(s) omitted, ${pollErrors} error(s).`;
}

export function retainWatchChange(changes: WatchChange[], change: WatchChange): number {
  changes.push(change);
  if (changes.length <= MAX_WATCH_CHANGES) return 0;
  changes.shift();
  return 1;
}

function note(ctx: CommandContext, changes: WatchChange[], text: string): number {
  const truncated = retainWatchChange(changes, { at: new Date().toISOString(), text });
  emitText(ctx, `[${new Date().toISOString()}] ${text}`);
  return truncated;
}

// ---------------------------------------------------------------------------
// Per-command option tables and help (used by tetherbench.ts)
// ---------------------------------------------------------------------------

export const COMMAND_SPECS: Record<string, CommandSpec> = {
  health: {
    usage: 'health',
    summary: 'Show gateway state, version, device and session counts.',
    options: {},
    run: cmdHealth,
  },
  devices: {
    usage: 'devices | ls',
    summary: 'List registered devices with capabilities, session state, and relative last-seen.',
    options: {},
    run: cmdDevices,
  },
  register: {
    usage: 'register --id <id> --name <name> [--capability <name>]...',
    summary: 'Register a device. Client-side validation mirrors the gateway contract.',
    detail: `ID: ^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$. Capability: ^[a-z][a-z0-9._-]{0,63}$, repeatable, at most 16, unique.
Name: 1-64 characters after trimming. The gateway removes devices after ~15 s without a heartbeat.`,
    options: {
      id: { type: 'string' },
      name: { type: 'string' },
      capability: { type: 'string', multiple: true },
    },
    run: cmdRegister,
  },
  heartbeat: {
    usage: 'heartbeat --id <id> [--watch [intervalMs]]',
    summary: 'Send one heartbeat, or keep heartbeating until Ctrl+C.',
    detail: '--watch defaults to 5000 ms; minimum 100 ms. The gateway removes a device ~15 s after its last heartbeat.',
    options: {
      id: { type: 'string' },
      watch: { type: 'boolean' }, // optional interval handled in parseCommandArgs
    },
    run: cmdHeartbeat,
  },
  unregister: {
    usage: 'unregister | rm --id <id>',
    summary: 'Delete a device; reports whether an active session was force-released.',
    options: { id: { type: 'string' } },
    run: cmdUnregister,
  },
  acquire: {
    usage: 'acquire --id <id>',
    summary: 'Acquire the exclusive session on a device and print the session id.',
    detail: 'At most one active session per device (409 session_busy otherwise). Exclusivity is a courtesy between cooperating clients, not a security boundary.',
    options: { id: { type: 'string' } },
    run: cmdAcquire,
  },
  release: {
    usage: 'release --session <sessionId>',
    summary: 'Release a session by id.',
    options: { session: { type: 'string' } },
    run: cmdRelease,
  },
  exchange: {
    usage: 'exchange --session <sessionId> (--data <text> | --data-file <path> | stdin)',
    summary: 'Send data on a session; prints the echo plus UTF-8 byte length.',
    detail: `Payload limit: ${MAX_DATA_BYTES} UTF-8 bytes, enforced client-side before the request (multibyte characters count as 2-4 bytes each). This echoes simulated data only — no hardware is involved.`,
    options: {
      session: { type: 'string' },
      data: { type: 'string' },
      'data-file': { type: 'string' },
    },
    run: cmdExchange,
  },
  watch: {
    usage: 'watch [--interval <ms>]',
    summary: 'Live-poll device/session changes until Ctrl+C.',
    detail: 'Polls GET /api/v1/devices (default every 1000 ms, minimum 100 ms) and prints registrations, removals, heartbeat updates, and session acquire/release events. Requests never overlap.',
    options: { interval: { type: 'string' } },
    run: cmdWatch,
  },
};

export function commandHelp(name: string, spec: CommandSpec): void {
  const lines = [`Usage: tetherbench ${spec.usage}`, '', spec.summary, ''];
  if (spec.detail) lines.push(spec.detail, '');
  lines.push('Global flags: --url <base>, --timeout <ms>, --json (see tetherbench --help).');
  process.stdout.write(`${lines.join('\n')}\n`);
}

// Parses argv after the command name. `--watch [interval]` has an optional
// value, which parseArgs cannot express for a string option; pre-scan argv so
// `--watch 3000` keeps its interval in any flag order, and `--watch` alone
// stays boolean (default interval).
export function parseCommandArgs(name: string, spec: CommandSpec, argv: string[]): ParsedCommandArgs {
  try {
    const args = [...argv];
    if (name === 'heartbeat') {
      const at = args.indexOf('--watch');
      const next = at >= 0 ? args[at + 1] : undefined;
      if (at >= 0 && next != null && !next.startsWith('-')) {
        args.splice(at, 2, '--watch-interval', next); // `--watch 3000`
      }
      const eq = args.findIndex((a) => a.startsWith('--watch='));
      if (eq >= 0) {
        const interval = args[eq].slice('--watch='.length);
        args.splice(eq, 1, '--watch', '--watch-interval', interval); // `--watch=3000`
      }
    }
    const options: ParseArgsOptionsConfig = { ...spec.options, help: { type: 'boolean', short: 'h' } };
    if (name === 'heartbeat') options['watch-interval'] = { type: 'string' };
    const parsed = parseArgs({ args, options, allowPositionals: false, strict: true });
    if (name === 'heartbeat' && parsed.values['watch-interval'] != null) {
      parsed.values.watch = parsed.values['watch-interval'];
      delete parsed.values['watch-interval'];
    }
    return parsed as ParsedCommandArgs;
  } catch (error) {
    if (error instanceof CliError) throw error;
    const message = error instanceof Error ? error.message : String(error);
    throw new CliError(`${message}\nSee: tetherbench ${name} --help`, EXIT_USAGE);
  }
}
