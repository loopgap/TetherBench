// `tetherbench selftest` — full client-side lifecycle against any conforming
// gateway implementation (Node, Go, Rust), asserting each step's status and
// error code against contracts/gateway-conformance.md. Exits non-zero on any
// FAIL so CI can use it as a smoke test via --url.

import { randomUUID } from 'node:crypto';
import { emitText, repoVersion, MAX_DATA_BYTES } from './lib.ts';
import type { CommandResult, GatewayResponse, SelftestContext } from './lib.ts';
import type { CommandSpec } from './commands.ts';

interface SelftestStep { step: string; result: 'PASS' | 'FAIL' | 'NOTE'; detail: string }
interface SelftestObservation extends GatewayResponse { note?: string }
type Expectation = (result: SelftestObservation) => boolean;
type SelftestAction = () => Promise<GatewayResponse>;

const enc = encodeURIComponent;

// ---------------------------------------------------------------------------
// Step runner
// ---------------------------------------------------------------------------

function createRunner(ctx: SelftestContext, steps: SelftestStep[]) {
  let failures = 0;
  // expectation(result) returns true on pass; on fail it may set result.note.
  async function step(name: string, expectation: Expectation, action: SelftestAction): Promise<SelftestObservation | null> {
    let observed: SelftestObservation;
    try {
      observed = await action();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      observed = { status: 0, code: null, body: null, elapsedMs: 0, note: `threw: ${message}` };
    }
    const ok = expectation(observed);
    if (!ok) failures += 1;
    steps.push({ step: name, result: ok ? 'PASS' : 'FAIL', detail: ok ? '' : (observed?.note ?? '') });
    emitText(ctx, `${ok ? 'PASS' : 'FAIL'}  ${name}${ok || !observed?.note ? '' : `  (${observed.note})`}`);
    return ok ? observed : null;
  }
  // Reported but never fails the run: behaviors the contract leaves
  // implementation-defined (e.g. 404-vs-405 latitude).
  async function note(name: string, check: Expectation, action: SelftestAction): Promise<SelftestObservation> {
    let observed: SelftestObservation;
    try {
      observed = await action();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      observed = { status: 0, code: null, body: null, elapsedMs: 0, note: `threw: ${message}` };
    }
    const ok = check(observed);
    steps.push({ step: name, result: ok ? 'PASS' : 'NOTE', detail: ok ? '' : (observed?.note ?? '') });
    emitText(ctx, `${ok ? 'PASS' : 'NOTE'}  ${name}${ok ? '' : `  (${observed?.note ?? 'implementation-defined'})`}`);
    return observed;
  }
  return {
    step, note,
    get failures() { return failures; },
  };
}

const statusIs = (expected: number, code?: string): Expectation => (r) => {
  if (r?.status === expected && (code === undefined || r?.code === code)) return true;
  // Preserve a transport-level note (e.g. "threw: Gateway unreachable") if set.
  r.note = r.note ?? `expected ${expected}${code ? ` ${code}` : ''}, got ${r?.status ?? 'nothing'}${r?.code ? ` ${r.code}` : ''}`;
  return false;
};

function deviceList(r: SelftestObservation) {
  if (!statusIs(200)(r)) return null;
  const devices = r.body?.devices;
  if (Array.isArray(devices)) return devices;
  r.note = 'expected a devices array';
  return null;
}

// ---------------------------------------------------------------------------
// The lifecycle: register -> heartbeat -> acquire -> exchange -> release ->
// unregister, plus the contract error paths around each step.
// ---------------------------------------------------------------------------

export async function runSelftest(ctx: SelftestContext): Promise<CommandResult> {
  const steps: SelftestStep[] = [];
  const runner = createRunner(ctx, steps);
  const { step, note } = runner;
  const id = `cli-selftest-${randomUUID()}`;
  const dev = (sub = '') => `/api/v1/devices/${enc(id)}${sub}`;
  const sess = (sessionId: string, sub = '') => `/api/v1/sessions/${enc(sessionId)}${sub}`;

  emitText(ctx, `selftest against ${ctx.baseUrl} (CLI ${repoVersion()})`);

  // 0. Reachability + health contract. Without health there is nothing to test.
  const health = await step('health responds 200', statusIs(200), () => ctx.send('GET', '/api/v1/health'));
  if (!health) {
    emitText(ctx, '\nFAIL: gateway is not answering; start it (npm run dev) or check --url.');
    return {
      document: {
        url: ctx.baseUrl, cliVersion: repoVersion(), result: 'FAIL',
        passed: 0, failed: 1, noted: 0, total: 1, steps,
      },
      exitCode: 1,
    };
  }
  {
    await step('health.version matches repo VERSION file',
      (r) => {
        if (r.body?.version === repoVersion()) return true;
        r.note = `version "${r.body?.version}" != VERSION file "${repoVersion()}"`;
        return false;
      },
      async () => health);
    await step('health.state is "prototype"',
      (r) => {
        if (r.body?.state === 'prototype') return true;
        r.note = `state is "${r.body?.state}"`;
        return false;
      },
      async () => health);
  }

  let lastOwnedSessionId: string | null = null;
  let deviceDeleted = false;
  if (health) {
    // 2. Register + validation contract.
    await step('register invalid id -> 400 invalid_device_id', statusIs(400, 'invalid_device_id'),
      () => ctx.send('POST', '/api/v1/devices', { id: '../escape', name: 'Bad', capabilities: [] }));
    await step('register uppercase capability -> 400 invalid_capabilities', statusIs(400, 'invalid_capabilities'),
      () => ctx.send('POST', '/api/v1/devices', { id, name: 'Bad', capabilities: ['BAD'] }));
    await step('register duplicate capability -> 400 duplicate_capability', statusIs(400, 'duplicate_capability'),
      () => ctx.send('POST', '/api/v1/devices', { id, name: 'Bad', capabilities: ['uart', 'uart'] }));
    await step('register blank name -> 400 invalid_device_name', statusIs(400, 'invalid_device_name'),
      () => ctx.send('POST', '/api/v1/devices', { id, name: '   ', capabilities: [] }));

    const reg = await step('register -> 201 with well-formed device object',
      (r) => {
        if (r.status !== 201) { r.note = `expected 201, got ${r.status} ${r.code ?? ''}`; return false; }
        const d = r.body;
        if (d?.id !== id || typeof d.name !== 'string' || !Array.isArray(d.capabilities)
          || d.connected !== true || typeof d.lastSeenAt !== 'string' || typeof d.sessionActive !== 'boolean') {
          r.note = `device object malformed: ${JSON.stringify(d).slice(0, 120)}`;
          return false;
        }
        if (Object.keys(d).some((k) => /session[Ii]d/.test(k))) {
          r.note = 'device object leaks an internal session id field';
          return false;
        }
        return true;
      },
      () => ctx.send('POST', '/api/v1/devices', { id, name: 'CLI selftest device', capabilities: ['uart', 'cmsis-dap'] }));
    if (reg) {
      await step('duplicate register -> 409 device_exists', statusIs(409, 'device_exists'),
        () => ctx.send('POST', '/api/v1/devices', { id, name: 'Dup', capabilities: [] }));

      // 3. Heartbeat.
      await step('heartbeat -> 200 with id+lastSeenAt',
        (r) => {
          if (r.status !== 200) { r.note = `expected 200, got ${r.status} ${r.code ?? ''}`; return false; }
          if (r.body?.id !== id || typeof r.body?.lastSeenAt !== 'string') {
            r.note = `body malformed: ${JSON.stringify(r.body).slice(0, 120)}`;
            return false;
          }
          return true;
        },
        () => ctx.send('POST', dev('/heartbeat')));
      await step('heartbeat unknown device -> 404 device_not_found', statusIs(404, 'device_not_found'),
        () => ctx.send('POST', `/api/v1/devices/${enc(`${id}-nope`)}/heartbeat`));

      // 4. Session exclusivity.
      const session = await step('acquire session -> 201 with id/deviceId/createdAt',
        (r) => {
          if (r.status !== 201) { r.note = `expected 201, got ${r.status} ${r.code ?? ''}`; return false; }
          const s = r.body;
          if (typeof s?.id !== 'string' || s.id.length === 0 || s.deviceId !== id || typeof s.createdAt !== 'string') {
            r.note = `session object malformed: ${JSON.stringify(s).slice(0, 120)}`;
            return false;
          }
          return true;
        },
        () => ctx.send('POST', dev('/sessions')));
      if (session) {
        lastOwnedSessionId = session.body!.id;
        await step('second acquire -> 409 session_busy', statusIs(409, 'session_busy'),
          () => ctx.send('POST', dev('/sessions')));
        await step('device list shows sessionActive=true without leaking session id',
          (r) => {
            const d = deviceList(r)?.find((device) => device?.id === id);
            if (!d) { r.note ??= 'device missing from list'; return false; }
            if (d.sessionActive !== true) { r.note = `sessionActive is ${d.sessionActive}`; return false; }
            if (Object.keys(d).some((k) => /session[Ii]d/.test(k))) { r.note = 'leaks internal session id'; return false; }
            return true;
          },
          () => ctx.send('GET', '/api/v1/devices'));

        // 5. Exchange: stateless echo, byteLength semantics, oversize.
        await step('exchange "ping" -> 200 echo with byteLength=4',
          (r) => {
            if (r.status !== 200) { r.note = `expected 200, got ${r.status} ${r.code ?? ''}`; return false; }
            if (r.body?.data !== 'ping' || r.body?.byteLength !== 4) {
              r.note = `echo mismatch: ${JSON.stringify(r.body).slice(0, 120)}`;
              return false;
            }
            return true;
          },
          () => ctx.send('POST', sess(session.body!.id, '/exchange'), { data: 'ping' }));
        await step('exchange multibyte: byteLength counts UTF-8 bytes, not chars',
          (r) => {
            // "é" = 2 bytes, "€" = 3 bytes -> 5 bytes for 2 characters.
            if (r.status === 200 && r.body?.byteLength === 5 && r.body?.data === 'é€') return true;
            r.note = `expected 200 byteLength=5, got ${r.status} ${JSON.stringify(r.body ?? null).slice(0, 120)}`;
            return false;
          },
          () => ctx.send('POST', sess(session.body!.id, '/exchange'), { data: 'é€' }));
        await step(`exchange ${MAX_DATA_BYTES + 1} bytes -> 413 data_too_large`, statusIs(413, 'data_too_large'),
          () => ctx.send('POST', sess(session.body!.id, '/exchange'), { data: 'a'.repeat(MAX_DATA_BYTES + 1) }));
        await step('exchange non-string data -> 400 invalid_data', statusIs(400, 'invalid_data'),
          () => ctx.send('POST', sess(session.body!.id, '/exchange'), { data: 42 }));
        await step('session still usable after 413 (invariant 6)', statusIs(200),
          () => ctx.send('POST', sess(session.body!.id, '/exchange'), { data: 'ok' }));

        // 6. Release + ownership invariant 4.
        await step('release session -> 200 released', statusIs(200),
          () => ctx.send('DELETE', sess(session.body!.id)));
        await step('release again -> 404 session_not_found', statusIs(404, 'session_not_found'),
          () => ctx.send('DELETE', sess(session.body!.id)));
        const reacquired = await step('re-acquire after release -> 201 (invariant 4)', (r) => {
          if (r.status !== 201) { r.note = 'expected 201, got ' + r.status + ' ' + (r.code ?? ''); return false; }
          if (typeof r.body?.id !== 'string' || r.body.id.length === 0 || r.body.deviceId !== id) {
            r.note = 'session object malformed: ' + JSON.stringify(r.body).slice(0, 120);
            return false;
          }
          return true;
        },
          () => ctx.send('POST', dev('/sessions')));
        if (reacquired) {
          lastOwnedSessionId = reacquired.body!.id;
          await step('release re-acquired session -> 200', statusIs(200),
            () => ctx.send('DELETE', sess(reacquired.body!.id)));
        }
      }
      await step('exchange on unknown session -> 404 session_not_found', statusIs(404, 'session_not_found'),
        () => ctx.send('POST', sess('no-such-session', '/exchange'), { data: 'x' }));

      // 7. Routing behavior.
      await note('GET unknown path -> 404', statusIs(404),
        () => ctx.send('GET', '/api/v1/nope'));
      await note('wrong method on device path -> 405 or 404 (contract allows both)',
        (r) => {
          if (r.status === 405 || r.status === 404) return true;
          r.note = `expected 405 or 404, got ${r.status}`;
          return false;
        },
        () => ctx.send('GET', dev()));

      // 8. Unregister force-releases an active session; the session dies with
      //    the device (invariant 4).
      const live = session && await step('acquire session for force-release test -> 201', (r) => {
        if (r.status !== 201) { r.note = 'expected 201, got ' + r.status + ' ' + (r.code ?? ''); return false; }
        if (typeof r.body?.id !== 'string' || r.body.id.length === 0 || r.body.deviceId !== id) {
          r.note = 'session object malformed: ' + JSON.stringify(r.body).slice(0, 120);
          return false;
        }
        return true;
      },
        () => ctx.send('POST', dev('/sessions')));
      if (live) {
        lastOwnedSessionId = live.body!.id;
        await step('unregister device with active session -> 200 releasedSession=true',
        (r) => {
          if (r.status === 200 && r.body?.disconnected === true && r.body?.releasedSession === true) return true;
          r.note = 'expected 200 disconnected/releasedSession=true, got ' + r.status + ' ' + JSON.stringify(r.body ?? null).slice(0, 120);
          return false;
        },
        async () => {
          const result = await ctx.send('DELETE', dev());
          if (result.status === 200) {
            deviceDeleted = true;
          }
          return result;
        });
      }
      if (deviceDeleted && live) {
        await step('session of deleted device -> 404 session_not_found', statusIs(404, 'session_not_found'),
          () => ctx.send('POST', sess(live.body!.id, '/exchange'), { data: 'x' }));
        await step('deleted device is absent from device list', (r) => {
          const devices = deviceList(r);
          if (!devices) return false;
          if (!devices.some((device) => device?.id === id)) return true;
          r.note = 'deleted device is still listed';
          return false;
        }, () => ctx.send('GET', '/api/v1/devices'));
      }
    }
  }

  // 9. Post-conditions.
  await step('gateway still healthy after full lifecycle', statusIs(200),
    () => ctx.send('GET', '/api/v1/health'));

  // A stale ID can only return 404; exact-ID cleanup cannot release a later lease.
  if (lastOwnedSessionId) {
    try { await ctx.send('DELETE', sess(lastOwnedSessionId)); } catch { /* best effort */ }
  }

  const failures = runner.failures;
  const passed = steps.filter((s) => s.result === 'PASS').length;
  const noted = steps.filter((s) => s.result === 'NOTE').length;
  emitText(ctx, '');
  emitText(ctx, `${failures === 0 ? 'PASS' : 'FAIL'}: ${passed} passed, ${failures} failed, ${noted} noted (implementation-defined), ${steps.length} checks total.`);
  return {
    document: {
      url: ctx.baseUrl,
      cliVersion: repoVersion(),
      result: failures === 0 ? 'PASS' : 'FAIL',
      passed,
      failed: failures,
      noted,
      total: steps.length,
      steps,
    },
    exitCode: failures === 0 ? 0 : 1,
  };
}

export const SELFTEST_SPEC: CommandSpec = {
  usage: 'selftest',
  summary: 'Run the full lifecycle (register, heartbeat, acquire, exchange, release, unregister) plus contract error paths against the gateway. PASS/FAIL per step; exits 1 on any failure.',
  detail: 'Usable as a CI smoke test against any conforming implementation (Node, Go, Rust) via --url. Uses a per-run UUID device id, releases only sessions it acquired, and verifies device removal with a read-only check.',
  options: {},
};
