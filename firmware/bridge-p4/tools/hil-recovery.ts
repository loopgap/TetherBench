import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import type { C5Session } from '../../../apps/gateway/c5.ts';
import { validateChainPreflight } from './hil-preflight.ts';
import type { ChainDetail } from './hil-preflight.ts';

export type HilRoute = 'p4-local' | 'p4-peer';
type HilFetch = (url: string, init: RequestInit) => Promise<{ status: number; json(): Promise<unknown> }>;
export interface HilRequestOptions {
  deadline?: number;
  timeoutMs?: number;
  headers?: Record<string, string>;
  rawBody?: BodyInit;
}

export class HilHttpError extends Error {
  readonly status: number;
  readonly code?: string;
  constructor(method: string, path: string, status: number, data: unknown) {
    super(`${method} ${path}: ${JSON.stringify(data)}`);
    this.status = status;
    this.code = (data as { error?: { code?: string } } | null)?.error?.code;
  }
}

export class HilRequestUnknownError extends Error {
  readonly outcomeUnknown = true;
}

export class HilDeadlineError extends Error {}

/** One HTTP request at a time, including its complete JSON body. */
export class HilHttpClient {
  private readonly base: string;
  readonly now: () => number;
  private readonly fetch: HilFetch;
  private readonly timeoutSignal: (ms: number) => AbortSignal;
  private pending = false;
  private stopped: Error | null = null;

  constructor(base: string, options: {
    fetch?: HilFetch;
    now?: () => number;
    timeoutSignal?: (ms: number) => AbortSignal;
  } = {}) {
    this.base = base;
    this.fetch = options.fetch ?? globalThis.fetch;
    this.now = options.now ?? (() => performance.now());
    this.timeoutSignal = options.timeoutSignal ?? ((ms) => AbortSignal.timeout(ms));
  }

  get canContinue(): boolean { return !this.pending && !this.stopped; }

  remaining(deadline: number): number {
    if (this.stopped) throw this.stopped;
    const remaining = deadline - this.now();
    if (remaining <= 0) {
      this.stopped = new HilDeadlineError('HIL recovery exceeded its total deadline; no further RPCs will be sent');
      throw this.stopped;
    }
    return remaining;
  }

  async request<T>(path: string, method = 'GET', route?: HilRoute, body?: unknown, expected = 200,
    options: HilRequestOptions = {}): Promise<T> {
    if (this.stopped) throw this.stopped;
    if (this.pending) throw new Error('A HIL HTTP request is still in progress');
    const deadline = options.deadline ?? Infinity;
    const timeout = Math.min(options.timeoutMs ?? 32000, this.remaining(deadline));
    const signal = this.timeoutSignal(Math.max(0, Math.floor(timeout)));
    this.pending = true;
    try {
      const response = await this.fetch(this.base + '/api/v1/' + path, { method,
        headers: { ...(route ? { 'X-TetherBench-Transport': route } : {}),
          ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...options.headers },
        ...(options.rawBody !== undefined ? { body: options.rawBody }
          : body !== undefined ? { body: JSON.stringify(body) } : {}), signal,
      });
      const data = await response.json();
      // An HTTP Abort does not establish that the Gateway stopped its queued RPCs.
      if (signal.aborted) throw signal.reason;
      this.remaining(deadline);
      if (response.status !== expected) {
        const error = new HilHttpError(method, path, response.status, data);
        if (error.code === 'p4_outcome_unknown') throw new HilRequestUnknownError(error.message, { cause: error });
        throw error;
      }
      return data as T;
    } catch (error) {
      if (error instanceof HilHttpError || error instanceof HilDeadlineError) throw error;
      this.stopped = error instanceof HilRequestUnknownError ? error
        : new HilRequestUnknownError(`${method} ${path}: request completion is unknown; no further RPCs will be sent`, { cause: error });
      throw this.stopped;
    } finally { this.pending = false; }
  }
}

function retryable(error: unknown): error is HilHttpError {
  return error instanceof HilHttpError && ([502, 503, 504].includes(error.status)
    || (error.status === 409 && ['p4_link_busy', 'p4_queue_full', 'p4_queue_timeout'].includes(error.code ?? '')));
}

export async function detailWhenReady(client: HilHttpClient, id: string, route: HilRoute, {
  deadline = client.now() + 45000, retry = true, sleep = delay, maxAttempts = 45,
}: { deadline?: number; retry?: boolean; sleep?: (ms: number) => Promise<unknown>; maxAttempts?: number } = {}): Promise<ChainDetail> {
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    if (attempt) {
      await sleep(Math.min(2000, client.remaining(deadline)));
      client.remaining(deadline);
    }
    try {
      // A completed OFFLINE response marks the shared P4 link offline. PING can
      // recheck it without closing/reopening the serial port or replaying writes.
      if (attempt) await client.request('p4/ping', 'POST', undefined, undefined, 200, { deadline });
      return await client.request<ChainDetail>('c5/' + id + '/refresh', 'POST', route, undefined, 200, { deadline });
    } catch (error) {
      if (!retry || route !== 'p4-peer' || !retryable(error) || attempt + 1 === maxAttempts) throw error;
    }
  }
  throw new Error('HIL recovery made no attempts');
}

export async function rebootStaAndRecover(client: HilHttpClient, {
  ap, sta, sessions, sleep = delay,
}: {
  ap: { id: string; identity: string };
  sta: { id: string; identity: string };
  sessions: Map<string, C5Session>;
  sleep?: (ms: number) => Promise<unknown>;
}) {
  // No AP lease may expire or be renewed while the STA is rebooting. Clear any
  // caller-owned leases before checking the two devices' idle target state.
  for (const { id, route } of [{ ...ap, route: 'p4-local' as const }, { ...sta, route: 'p4-peer' as const }]) {
    const session = sessions.get(id);
    if (session) {
      await client.request('c5/' + id + '/session/' + session.id, 'DELETE', route);
      sessions.delete(id);
    }
  }
  for (const { id, identity, route } of [{ ...ap, route: 'p4-local' as const }, { ...sta, route: 'p4-peer' as const }]) {
    const detail = await client.request<ChainDetail>('c5/' + id + '/refresh', 'POST', route);
    validateChainPreflight(detail, identity, route === 'p4-local');
  }
  const session = await client.request<C5Session>('c5/' + sta.id + '/session', 'POST', 'p4-peer', undefined, 201);
  sessions.set(sta.id, session);
  const started = client.now(), deadline = started + 90000;
  // Exactly one REBOOT. A lost acknowledgement ends this run without cleanup RPCs.
  await client.request('c5/' + sta.id + '/reboot', 'POST', undefined,
    { sessionId: session.id, transport: 'p4-peer' }, 200, { deadline });
  sessions.delete(sta.id);
  await sleep(Math.min(2000, client.remaining(deadline)));
  client.remaining(deadline);
  const after: ChainDetail[] = [];
  for (const { id, identity, route } of [{ ...ap, route: 'p4-local' as const }, { ...sta, route: 'p4-peer' as const }]) {
    const detail = await detailWhenReady(client, id, route, { deadline, sleep });
    validateChainPreflight(detail, identity, route === 'p4-local');
    after.push(detail);
  }
  const recoveredSession = await client.request<C5Session>('c5/' + sta.id + '/session', 'POST', 'p4-peer', undefined, 201, { deadline });
  sessions.set(sta.id, recoveredSession);
  const dap = await client.request<{ data: string }>('c5/' + sta.id + '/dap', 'POST', undefined,
    { sessionId: recoveredSession.id, transport: 'p4-peer', data: '00ff' }, 200, { deadline });
  assert.equal(dap.data, '00020004', 'Recovered STA DAP must report a 1024-byte packet');
  await client.request('c5/' + sta.id + '/session/' + recoveredSession.id, 'DELETE', 'p4-peer', undefined, 200, { deadline });
  sessions.delete(sta.id);
  const finalSta = await client.request<ChainDetail>('c5/' + sta.id + '/refresh', 'POST', 'p4-peer', undefined, 200, { deadline });
  validateChainPreflight(finalSta, sta.identity, false);
  client.remaining(deadline);
  return { acknowledgedReboots: 1, budgetMs: 90000, elapsedMs: client.now() - started,
    afterHardware: [after[0].info, finalSta.info], dapInfo: dap.data, targetIo: false };
}
