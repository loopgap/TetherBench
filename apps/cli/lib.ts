// TetherBench CLI shared library: validation, HTTP client, error mapping, output.
//
// Zero dependencies; Node built-ins only. Behavior source of truth:
// contracts/gateway-conformance.md. This CLI talks to the local simulation /
// management Gateway API — it has no hardware capability of any kind.

import process from 'node:process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

// Contract constants (must mirror contracts/gateway-conformance.md).
export const DEFAULT_URL = 'http://127.0.0.1:4173';
export const MAX_DATA_BYTES = 4096;
export const MAX_CAPABILITIES = 16;
export const DEVICE_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
export const CAPABILITY_RE = /^[a-z][a-z0-9._-]{0,63}$/;
export const DEFAULT_TIMEOUT_MS = 5000;

// Fits 64 devices with 16 maximum-length capabilities each, including JSON escaping.
const MAX_RESPONSE_BYTES = 128 * 1024;

// Exit codes (documented in top-level --help).
export const EXIT_OK = 0;
export const EXIT_GATEWAY = 3; // unreachable or timed out
export const EXIT_CONTRACT = 4; // server answered with a contract error status
export const EXIT_USAGE = 2; // bad flags/arguments or client-side validation failure
export const EXIT_BAD_RESPONSE = 5; // HTTP answered but body is malformed/unexpected

export interface GatewayRequestContext {
  baseUrl: string;
  timeoutMs: number;
  signal?: AbortSignal;
  json?: boolean;
}

// JSON received from the Gateway is validated by the command before it is
// presented. Keep this dynamic shape at the HTTP boundary only.
export type GatewayObject = Record<string, any>;

export interface GatewayResponse {
  status: number;
  code: string | null;
  body: GatewayObject | null;
  elapsedMs: number;
}

export interface CommandContext extends GatewayRequestContext {
  json: boolean;
}

export interface SelftestContext extends CommandContext {
  send(method: string, path: string, body?: unknown): Promise<GatewayResponse>;
}

export type ParsedOptionValue = string | boolean | string[] | undefined;
export interface ParsedCommandArgs {
  values: Record<string, ParsedOptionValue>;
}

export interface CommandResult {
  document: GatewayObject;
  exitCode?: number;
}

// User errors carry an exit code and must never print a stack trace.
export class CliError extends Error {
  exitCode: number;
  interrupted?: boolean;

  constructor(message: string, exitCode: number) {
    super(message);
    this.exitCode = exitCode;
  }
}

const usageError = (message: string) => new CliError(message, EXIT_USAGE);

// Human-readable guidance per Gateway error code (contracts/gateway-conformance.md).
const ERROR_GUIDANCE: Record<string, string> = {
  device_exists: 'A device with this ID is already registered. Choose a different ID, or unregister it first.',
  device_not_found: 'No such device. It may have been unregistered, or its heartbeat expired (~15 s without one).',
  session_busy: 'The device already has an active session (at most 1 per device). Release it, or unregister the device to force-release. Note: session exclusivity is a courtesy between cooperating clients, not a security boundary.',
  session_not_found: 'No such session. It may have been released, or its device was disconnected.',
  data_too_large: 'Exchange data exceeds the 4096 UTF-8-byte limit (multibyte characters count as 2-4 bytes each).',
  body_too_large: 'The JSON request body exceeds 16 KiB.',
  device_limit: 'The prototype supports at most 64 devices. Unregister one first.',
  invalid_device_id: 'Device ID must match ^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$.',
  invalid_device_name: 'Device name must be 1-64 characters after trimming.',
  invalid_capabilities: `At most ${MAX_CAPABILITIES} capabilities, each matching ^[a-z][a-z0-9._-]{0,63}$.`,
  duplicate_capability: 'Capabilities must be unique per device.',
  invalid_data: 'The exchange payload must be a JSON string in the "data" field.',
  unsupported_media_type: 'The Gateway expects Content-Type: application/json.',
  origin_not_allowed: 'Cross-origin requests are rejected; this CLI sends no Origin header, so the target may not be a TetherBench Gateway.',
  invalid_host: 'The Gateway only accepts Host 127.0.0.1:<port> or localhost:<port>.',
  invalid_url: 'The request URL was rejected by the Gateway.',
  invalid_path: 'The request path encoding was rejected by the Gateway.',
  method_not_allowed: 'The endpoint does not accept this HTTP method.',
  empty_body: 'The Gateway requires a JSON body on this endpoint.',
  invalid_json: 'The Gateway could not parse the JSON body.',
  not_found: 'Unknown endpoint. Check the Gateway URL.',
  internal_error: 'The Gateway reported an internal error.',
};

export function describeCode(code: string): string | null {
  return ERROR_GUIDANCE[code] ?? null;
}

// ---------------------------------------------------------------------------
// Gateway URL / loopback policy
// ---------------------------------------------------------------------------

export function resolveBaseUrl(flagUrl?: string): string {
  // 用 || 而非 ??：TETHERBENCH_URL=（已声明但为空，在 compose/CI/.env 中常见）
  // 须回落到默认 URL，与 apps/gateway/server.ts 对 TETHERBENCH_PORT 的同一约定
  // 一致（见该文件底部监听入口处的注释）。?? 不捕获空串，会让空声明退化成 exit 2。
  const raw = flagUrl ?? (process.env.TETHERBENCH_URL?.trim() || undefined) ?? DEFAULT_URL;
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw usageError(`Invalid gateway URL "${raw}".`);
  }
  if (url.protocol !== 'http:') throw usageError(`Only http:// gateway URLs are supported (got "${url.protocol}").`);
  const host = url.hostname.toLowerCase();
  if (host !== '127.0.0.1' && host !== 'localhost' && host !== '[::1]') {
    // The Gateway API is unauthenticated and documented as loopback-only.
    // Refuse by default; require an explicit, informed override.
    if (process.env.TETHERBENCH_ALLOW_REMOTE !== '1') {
      throw usageError(`Refusing to target non-loopback host "${host}". The TetherBench Gateway API is unauthenticated and loopback-only (see SECURITY.md). If you really mean it, set TETHERBENCH_ALLOW_REMOTE=1.`);
    }
    process.stderr.write(`tetherbench: WARNING — "${host}" is not loopback. The Gateway API is UNAUTHENTICATED: any host that can reach it can register, hijack, or delete devices and sessions. Do not expose it to a LAN or the Internet.\n`);
  }
  return url.origin;
}

// ---------------------------------------------------------------------------
// HTTP client: one bounded request; classifies transport / HTTP / parse errors
// ---------------------------------------------------------------------------

/**
 * @param {{ baseUrl: string, timeoutMs: number, signal?: AbortSignal }} ctx
 * @returns {Promise<{ status: number, code: string|null, body: any, elapsedMs: number }>}
 */
export async function gatewayRequest(
  ctx: GatewayRequestContext,
  method: string,
  path: string,
  body?: unknown,
): Promise<GatewayResponse> {
  const started = Date.now();
  if (ctx.signal?.aborted) {
    const error = new CliError('Interrupted.', 130);
    error.interrupted = true;
    throw error;
  }
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort(new Error(`timed out after ${ctx.timeoutMs} ms`));
  }, ctx.timeoutMs);
  // An external signal (SIGINT shutdown) aborts the same controller.
  const onOuterAbort = () => controller.abort(new Error('interrupted'));
  ctx.signal?.addEventListener('abort', onOuterAbort, { once: true });
  if (ctx.signal?.aborted) onOuterAbort();
  const headers: HeadersInit = body === undefined ? {} : { 'Content-Type': 'application/json' };
  try {
    try {
      const response = await fetch(`${ctx.baseUrl}${path}`, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: controller.signal,
      });
      const chunks: Uint8Array[] = [];
      let size = 0;
      for await (const chunk of response.body ?? []) {
        size += chunk.byteLength;
        if (size > MAX_RESPONSE_BYTES) {
          throw new CliError(`Gateway response exceeds ${MAX_RESPONSE_BYTES} bytes.`, EXIT_BAD_RESPONSE);
        }
        chunks.push(chunk);
      }
      let parsed: GatewayObject | null = null;
      try {
        parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, size)));
      } catch (error) {
        if (controller.signal.aborted) throw error;
      }
      const code = typeof parsed?.error?.code === 'string' ? parsed.error.code : null;
      return { status: response.status, code, body: parsed, elapsedMs: Date.now() - started };
    } catch (error) {
      if (ctx.signal?.aborted) {
        // Ctrl+C during an in-flight request: mark it so watch loops can stop
        // cleanly (exit 0) instead of reporting a gateway error.
        const interruptError = new CliError('Interrupted.', 130);
        interruptError.interrupted = true;
        throw interruptError;
      }
      if (error instanceof CliError) throw error;
      const cause = error instanceof Error ? error.cause : undefined;
      const detail = timedOut
        ? `timed out after ${ctx.timeoutMs} ms`
        : (cause as NodeJS.ErrnoException | undefined)?.code
          ?? (cause instanceof Error ? cause.message : undefined)
          ?? (error instanceof Error ? error.message : String(error));
      if (!timedOut && /refused|ECONNREFUSED/i.test(String(detail))) {
        throw new CliError(`Gateway unreachable at ${ctx.baseUrl} (connection refused). Start it with: npm run dev`, EXIT_GATEWAY);
      }
      throw new CliError(`Gateway request failed (${method} ${path}): ${detail}`, EXIT_GATEWAY);
    }
  } finally {
    clearTimeout(timer);
    ctx.signal?.removeEventListener('abort', onOuterAbort);
  }
}

/** Like gatewayRequest but throws a classified CliError on any non-2xx answer. */
export async function gatewayExpect(
  ctx: GatewayRequestContext,
  method: string,
  path: string,
  body?: unknown,
  okStatuses: number[] = [200],
): Promise<GatewayResponse> {
  const result = await gatewayRequest(ctx, method, path, body);
  if (okStatuses.includes(result.status)) {
    if (result.body === null) throw new CliError(`Gateway returned HTTP ${result.status} with a non-JSON body for ${method} ${path}.`, EXIT_BAD_RESPONSE);
    return result;
  }
  if (result.status === 0) throw new CliError('Gateway did not answer.', EXIT_GATEWAY);
  const guidance = result.code ? describeCode(result.code) : null;
  const rawServerCode = result.code;
  const serverCode = ctx.json || !rawServerCode ? rawServerCode : sanitizeTerminalText(rawServerCode);
  const rawServerMessage = result.body?.error?.message;
  const serverMessage = ctx.json || !rawServerMessage ? rawServerMessage : sanitizeTerminalText(rawServerMessage);
  const parts = [`Gateway returned HTTP ${result.status}${serverCode ? ` ${serverCode}` : ''} for ${method} ${path}.`];
  if (serverMessage) parts.push(`Server says: ${serverMessage}`);
  if (guidance) parts.push(guidance);
  else if (result.body === null) parts.push('The response body was not valid JSON — the target may not be a TetherBench Gateway.');
  throw new CliError(parts.join('\n  '), EXIT_CONTRACT);
}

// ---------------------------------------------------------------------------
// Client-side validation (mirrors server rules so users get instant feedback)
// ---------------------------------------------------------------------------

export function validateDeviceId(id: string): string {
  if (typeof id !== 'string' || !DEVICE_ID_RE.test(id)) {
    throw usageError(`Invalid device ID "${id}": must start with a letter or digit, contain only letters, digits, ".", "_", "-", and be at most 64 characters (^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$).`);
  }
  return id;
}

export function validateDeviceName(name: string): string {
  if (typeof name !== 'string') throw usageError('Device name (--name) is required.');
  const trimmed = name.trim();
  if (trimmed.length < 1 || trimmed.length > 64) {
    throw usageError(`Invalid device name: must be 1-64 characters after trimming (got ${trimmed.length}).`);
  }
  return trimmed;
}

export function validateCapabilities(list: string[]): string[] {
  if (list.length > MAX_CAPABILITIES) throw usageError(`Too many capabilities: ${list.length} given, at most ${MAX_CAPABILITIES} allowed.`);
  for (const cap of list) {
    if (!CAPABILITY_RE.test(cap)) {
      throw usageError(`Invalid capability "${cap}": must be lowercase, start with a letter, contain only [a-z0-9._-], and be at most 64 characters (^[a-z][a-z0-9._-]{0,63}$).`);
    }
  }
  if (new Set(list).size !== list.length) throw usageError('Duplicate capability: capabilities must be unique per device.');
  return list;
}

export function validateExchangeData(data: string): number {
  const bytes = Buffer.byteLength(data, 'utf8');
  if (bytes > MAX_DATA_BYTES) {
    throw usageError(`Exchange data is ${bytes} UTF-8 bytes but the limit is ${MAX_DATA_BYTES} (${data.length} characters — multibyte characters count as 2-4 bytes each). Reduce the payload.`);
  }
  return bytes;
}

// ---------------------------------------------------------------------------
// Output helpers
// ---------------------------------------------------------------------------

export function repoVersion(): string {
  try {
    return readFileSync(fileURLToPath(new URL('../../VERSION', import.meta.url)), 'utf8').trim();
  } catch {
    return 'unknown (VERSION file not found)';
  }
}

export function relativeSeen(isoTimestamp: string, now = Date.now()): string {
  const then = Date.parse(isoTimestamp);
  if (Number.isNaN(then)) return 'seen ?';
  const seconds = Math.max(0, Math.round((now - then) / 1000));
  if (seconds < 60) return `seen ${seconds}s ago`;
  if (seconds < 3600) return `seen ${Math.floor(seconds / 60)}m ago`;
  return `seen ${Math.floor(seconds / 3600)}h ago`;
}

export function pad(value: unknown, width: number): string {
  const text = String(value ?? '');
  return text.length >= width ? text : text + ' '.repeat(width - text.length);
}

/** Emit exactly one JSON document on stdout (machine-readable mode). */
export function emitJson(_ctx: unknown, document: unknown): void {
  process.stdout.write(`${JSON.stringify(document, null, 2)}\n`);
}

/** Human-readable output, suppressed in --json mode. */
export function emitText(
  ctx: Pick<CommandContext, 'json'>,
  text: unknown,
  options?: { preserveLayout?: boolean },
): void {
  if (ctx.json) return;
  process.stdout.write(`${sanitizeTerminalText(text, options)}\n`);
}

export function sanitizeTerminalText(text: unknown, { preserveLayout = false }: { preserveLayout?: boolean } = {}): string {
  const controls = preserveLayout ? /[\x00-\x08\x0B-\x1F\x7F-\x9F]/g : /[\x00-\x1F\x7F-\x9F]/g;
  return String(text)
    .replace(/\x1B(?:\[[0-?]*[ -/]*[@-~]|\][^\x07]*(?:\x07|\x1B\\))/g, '')
    .replace(controls, '');
}

export function parseTimeoutMs(raw?: string): number {
  if (raw == null) return DEFAULT_TIMEOUT_MS;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 1 || value > 600_000) {
    throw usageError(`--timeout must be a number of milliseconds between 1 and 600000 (got "${raw}").`);
  }
  return Math.round(value);
}
