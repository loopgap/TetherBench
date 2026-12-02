// TetherBench CLI commands (everything except selftest, see selftest.mjs).
//
// Each command: (ctx, parsed) => Promise<{ document, exitCode? }>.
// ctx = { baseUrl, timeoutMs, json, signal }. In --json mode the entry point
// prints the returned document and nothing else.

import process from 'node:process';
import { parseArgs } from 'node:util';
import { readFile } from 'node:fs/promises';
import {
  CliError, EXIT_OK, EXIT_USAGE, EXIT_GATEWAY,
  gatewayExpect, gatewayRequest, emitText, pad, relativeSeen,
  validateDeviceId, validateDeviceName, validateCapabilities, validateExchangeData,
  MAX_DATA_BYTES,
} from './lib.mjs';

const enc = encodeURIComponent;
const devicePath = (id) => `/api/v1/devices/${enc(id)}`;
const sessionPath = (id) => `/api/v1/sessions/${enc(id)}`;

// Non-throwing request for the watch loops: transport errors and interrupts
// become result objects ({ status: 0 }) so the loop can retry or stop cleanly
// instead of unwinding. `interrupted` marks a Ctrl+C during an in-flight call.
async function poll(ctx, method, path, body) {
  try {
    return await gatewayRequest(ctx, method, path, body);
  } catch (error) {
    return { status: 0, code: null, body: null, interrupted: Boolean(error?.interrupted), error: error?.message };
  }
}

function requiredArg(value, flag) {
  if (value == null || value === '') throw new CliError(`Missing required ${flag}.`, EXIT_USAGE);
  return value;
}

function parseUint(raw, flag, { min = 1, max = Number.MAX_SAFE_INTEGER } = {}) {
  if (!/^\d+$/.test(String(raw))) throw new CliError(`${flag} must be an integer (got "${raw}").`, EXIT_USAGE);
  const value = Number(raw);
  if (value < min || value > max) throw new CliError(`${flag} must be between ${min} and ${max} (got ${value}).`, EXIT_USAGE);
  return value;
}

// Bounded sleep that resolves early (true) when ctx.signal aborts (SIGINT).
export function sleep(ctx, ms) {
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

export async function cmdHealth(ctx) {
  const { body } = await gatewayExpect(ctx, 'GET', '/api/v1/health');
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

export async function cmdDevices(ctx) {
  const { body } = await gatewayExpect(ctx, 'GET', '/api/v1/devices');
  const devices = body.devices ?? [];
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

export async function cmdRegister(ctx, parsed) {
  const id = validateDeviceId(requiredArg(parsed.values.id, '--id <id>'));
  const name = validateDeviceName(requiredArg(parsed.values.name, '--name <name>'));
  const capabilities = validateCapabilities(parsed.values.capability ?? []);
  const { body } = await gatewayExpect(ctx, 'POST', '/api/v1/devices', { id, name, capabilities }, [201]);
  emitText(ctx, `Registered device ${body.id} ("${body.name}").`);
  emitText(ctx, `  capabilities: ${(body.capabilities ?? []).join(', ') || '(none)'}`);
  emitText(ctx, `  lastSeenAt:   ${body.lastSeenAt}`);
  emitText(ctx, 'Note: the gateway removes devices after ~15 s without a heartbeat. Keep it alive with: tetherbench heartbeat --watch');
  return { document: body, exitCode: EXIT_OK };
}

// ---------------------------------------------------------------------------
// heartbeat [--watch [intervalMs]]
// ---------------------------------------------------------------------------

export async function cmdHeartbeat(ctx, parsed) {
  const id = validateDeviceId(requiredArg(parsed.values.id, '--id <id>'));
  if (!parsed.values.watch) {
    const { body } = await gatewayExpect(ctx, 'POST', `${devicePath(id)}/heartbeat`, undefined, [200]);
    emitText(ctx, `Heartbeat sent for ${body.id} at ${body.lastSeenAt}.`);
    return { document: body, exitCode: EXIT_OK };
  }
  const intervalMs = parsed.values.watch === true ? 5000 : parseUint(parsed.values.watch, '--watch', { min: 100, max: 3_600_000 });
  emitText(ctx, `Heartbeating ${id} every ${intervalMs} ms (gateway timeout is ~15 s). Press Ctrl+C to stop.`);
  let sent = 0;
  let failures = 0;
  let lastSeenAt = null;
  let gaveUp = false;
  while (!ctx.signal?.aborted) {
    const result = await poll(ctx, 'POST', `${devicePath(id)}/heartbeat`, undefined);
    if (result.interrupted) break; // Ctrl+C during the request: clean stop
    if (result.status === 200) {
      sent += 1;
      lastSeenAt = result.body?.lastSeenAt ?? null;
      emitText(ctx, `[${new Date().toISOString()}] heartbeat ok (lastSeenAt ${lastSeenAt})`);
    } else if (result.status === 0) {
      failures += 1;
      if (sent === 0) {
        // Gateway was never reachable: fail fast instead of retrying forever
        // (a typo'd port should not look like a hung command).
        throw new CliError(`Gateway unreachable at ${ctx.baseUrl} while heartbeating ${id}. Start it with: npm run dev`, EXIT_GATEWAY);
      }
      process.stderr.write(`tetherbench: heartbeat failed (unreachable): ${result.error}\n`);
    } else {
      failures += 1;
      process.stderr.write(`tetherbench: heartbeat failed (${result.code ?? `HTTP ${result.status}`})${result.body?.error?.message ? `: ${result.body.error.message}` : ''}\n`);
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

export async function cmdUnregister(ctx, parsed) {
  const id = validateDeviceId(requiredArg(parsed.values.id, '--id <id>'));
  const { body } = await gatewayExpect(ctx, 'DELETE', devicePath(id), undefined, [200]);
  emitText(ctx, `Unregistered device ${id}.`);
  emitText(ctx, body.releasedSession
    ? 'An active session was force-released.'
    : 'No session was active.');
  return { document: { id, ...body }, exitCode: EXIT_OK };
}

// ---------------------------------------------------------------------------
// acquire
// ---------------------------------------------------------------------------

export async function cmdAcquire(ctx, parsed) {
  const id = validateDeviceId(requiredArg(parsed.values.id, '--id <id>'));
  const { body } = await gatewayExpect(ctx, 'POST', `${devicePath(id)}/sessions`, undefined, [201]);
  emitText(ctx, `Acquired session on ${body.deviceId}.`);
  emitText(ctx, `  session id: ${body.id}`);
  emitText(ctx, `  createdAt:  ${body.createdAt}`);
  emitText(ctx, 'Exclusivity is a courtesy between cooperating clients, not a security boundary.');
  return { document: body, exitCode: EXIT_OK };
}

// ---------------------------------------------------------------------------
// release
// ---------------------------------------------------------------------------

export async function cmdRelease(ctx, parsed) {
  const sessionId = requiredArg(parsed.values.session, '--session <sessionId>');
  const { body } = await gatewayExpect(ctx, 'DELETE', sessionPath(sessionId), undefined, [200]);
  emitText(ctx, `Released session ${body.id}.`);
  return { document: body, exitCode: EXIT_OK };
}

// ---------------------------------------------------------------------------
// exchange
// ---------------------------------------------------------------------------

// Shell pipes and text files almost always carry a trailing newline; strip
// exactly one so `echo hi | tetherbench exchange` sends "hi" (3 bytes).
// --data is passed verbatim.
const stripTrailingNewline = (text) => text.replace(/\r?\n$/, '');

async function readExchangeData(parsed) {
  if (parsed.values.data != null) return String(parsed.values.data);
  if (parsed.values['data-file'] != null) {
    const file = String(parsed.values['data-file']);
    try {
      return stripTrailingNewline(await readFile(file, 'utf8'));
    } catch (error) {
      throw new CliError(`Cannot read --data-file "${file}": ${error.message}`, EXIT_USAGE);
    }
  }
  if (!process.stdin.isTTY) return stripTrailingNewline((await readStdin()).toString('utf8'));
  throw new CliError('No exchange data. Provide --data <text>, --data-file <path>, or pipe it via stdin.', EXIT_USAGE);
}

function readStdin() {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    process.stdin.on('data', (chunk) => {
      size += chunk.length;
      // Bound memory like the gateway bounds request bodies (16 KiB) — the
      // payload limit is 4096 bytes anyway.
      if (size > 16 * 1024) {
        reject(new CliError(`stdin exceeds 16 KiB; exchange payloads are limited to ${MAX_DATA_BYTES} bytes.`, EXIT_USAGE));
        process.stdin.destroy();
        return;
      }
      chunks.push(chunk);
    });
    process.stdin.on('end', () => resolve(Buffer.concat(chunks)));
    process.stdin.on('error', reject);
  });
}

export async function cmdExchange(ctx, parsed) {
  const sessionId = requiredArg(parsed.values.session, '--session <sessionId>');
  const data = await readExchangeData(parsed);
  const byteLength = validateExchangeData(data); // client-side 4096-byte check
  const { body } = await gatewayExpect(ctx, 'POST', `${sessionPath(sessionId)}/exchange`, { data }, [200]);
  emitText(ctx, `Echo (${body.byteLength} UTF-8 bytes, ${data.length} characters):`);
  emitText(ctx, body.data);
  return { document: { ...body, charLength: data.length }, exitCode: EXIT_OK };
}

// ---------------------------------------------------------------------------
// watch [--interval <ms>]
// ---------------------------------------------------------------------------

export async function cmdWatch(ctx, parsed) {
  const intervalMs = parsed.values.interval != null
    ? parseUint(parsed.values.interval, '--interval', { min: 100, max: 3_600_000 })
    : 1000;
  emitText(ctx, `Watching ${ctx.baseUrl} every ${intervalMs} ms. Press Ctrl+C to stop.`);
  const known = new Map(); // device id -> { sessionActive, lastSeenAt }
  const changes = [];
  let polls = 0;
  let pollErrors = 0;
  while (!ctx.signal?.aborted) {
    {
      const result = await poll(ctx, 'GET', '/api/v1/devices'); // awaited: never overlaps
      if (result.interrupted) break;
      polls += 1;
      if (result.status === 200 && Array.isArray(result.body?.devices)) {
        const seenIds = new Set();
        for (const d of result.body.devices) {
          seenIds.add(d.id);
          const prev = known.get(d.id);
          if (!prev) {
            note(ctx, changes, `+ device registered: ${d.id} ("${d.name}") capabilities=[${(d.capabilities ?? []).join(',')}]`);
          } else {
            if (prev.sessionActive !== d.sessionActive) {
              note(ctx, changes, d.sessionActive ? `* ${d.id}: session acquired` : `* ${d.id}: session released`);
            }
            if (prev.lastSeenAt !== d.lastSeenAt) note(ctx, changes, `* ${d.id}: heartbeat (${relativeSeen(d.lastSeenAt)})`);
          }
          known.set(d.id, { sessionActive: d.sessionActive, lastSeenAt: d.lastSeenAt });
        }
        for (const [id] of known) {
          if (!seenIds.has(id)) {
            known.delete(id);
            note(ctx, changes, `- device removed: ${id} (unregistered or heartbeat expired)`);
          }
        }
      } else if (result.status !== 0) {
        pollErrors += 1;
        process.stderr.write(`tetherbench: watch poll failed (${result.code ?? `HTTP ${result.status}`})\n`);
      } else {
        if (polls === 1) {
          // Never reachable: fail fast instead of printing errors forever.
          throw new CliError(`Gateway unreachable at ${ctx.baseUrl}. Start it with: npm run dev`, EXIT_GATEWAY);
        }
        pollErrors += 1;
        process.stderr.write(`tetherbench: watch poll failed (unreachable): ${result.error}\n`);
      }
    }
    if (await sleep(ctx, intervalMs)) break;
  }
  const document = { polls, pollErrors, changes };
  if (!ctx.json) process.stdout.write(`Stopped. ${polls} poll(s), ${changes.length} change(s), ${pollErrors} error(s).\n`);
  return { document, exitCode: EXIT_OK };
}

function note(ctx, changes, text) {
  changes.push({ at: new Date().toISOString(), text });
  emitText(ctx, `[${new Date().toISOString()}] ${text}`);
}

// ---------------------------------------------------------------------------
// Per-command option tables and help (used by tetherbench.mjs)
// ---------------------------------------------------------------------------

export const COMMAND_SPECS = {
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

export function commandHelp(name, spec) {
  const lines = [`Usage: tetherbench ${spec.usage}`, '', spec.summary, ''];
  if (spec.detail) lines.push(spec.detail, '');
  lines.push('Global flags: --url <base>, --timeout <ms>, --json (see tetherbench --help).');
  process.stdout.write(`${lines.join('\n')}\n`);
}

// Parses argv after the command name. `--watch [interval]` has an optional
// value, which parseArgs cannot express for a string option; pre-scan argv so
// `--watch 3000` keeps its interval in any flag order, and `--watch` alone
// stays boolean (default interval).
export function parseCommandArgs(name, spec, argv) {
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
    const options = { ...spec.options, help: { type: 'boolean', short: 'h' } };
    if (name === 'heartbeat') options['watch-interval'] = { type: 'string' };
    const parsed = parseArgs({ args, options, allowPositionals: false, strict: true });
    if (name === 'heartbeat' && parsed.values['watch-interval'] != null) {
      parsed.values.watch = parsed.values['watch-interval'];
      delete parsed.values['watch-interval'];
    }
    return parsed;
  } catch (error) {
    if (error instanceof CliError) throw error;
    throw new CliError(`${error.message}\nSee: tetherbench ${name} --help`, EXIT_USAGE);
  }
}
