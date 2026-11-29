import { randomBytes } from 'node:crypto';
import type { Duplex } from 'node:stream';
import { decodeResponse, encodeFrame, ProbeError } from '../../firmware/probe-c5/tools/client.ts';

const FRAME_BYTES = 1024, DATA_MAX = 1000, MESSAGE_MAX = 4120, RESPONSE = 0x8000;
const OP = { PING: 1, LOCAL_WRITE: 2, PEER_WRITE: 3, READ: 4, CANCEL: 5 } as const;
const STATUS = ['OK', 'INVALID', 'BUSY', 'OFFLINE', 'TIMEOUT', 'UNAUTHORIZED', 'SEQUENCE', 'IO'] as const;
const ROUTES = ['local', 'peer', 'ping'] as const;
type ScheduledRoute = typeof ROUTES[number];
const MAX_ROUTE_OPERATIONS = 16, MAX_OPERATIONS = 18;

interface ScheduledOperation {
  deadline: number;
  start(): Promise<void>;
  reject(error: unknown): void;
  cleanup(): void;
}

export interface P4LinkPing {
  role: 'AP C5';
  linkProfile: number;
  wifiReady: true;
  channel: number;
  rssiDbm: number;
}

export class P4LinkError extends Error {
  readonly code: string;
  readonly outcomeUnknown: boolean;

  constructor(code: string, message: string, outcomeUnknown = false) {
    super(message); this.name = 'P4LinkError'; this.code = code; this.outcomeUnknown = outcomeUnknown;
  }
}

export interface TblkFrame {
  op: number;
  flags: number;
  sequence: number;
  total: number;
  offset: number;
  data: Buffer;
}

function crc32(data: Buffer): number {
  let crc = 0xffffffff;
  for (const byte of data) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
  }
  return (crc ^ 0xffffffff) >>> 0;
}

export function encodeTblkFrame(frame: TblkFrame): Buffer {
  const { op, flags, sequence, total, offset, data } = frame;
  const readRequest = op === OP.READ && flags === 0 && total === 0 && data.length === 0;
  if (!Number.isInteger(op) || op < OP.PING || op > OP.CANCEL || !Number.isInteger(flags) || flags < 0 || flags > 0xffff
    || !Number.isInteger(sequence) || sequence < 1 || sequence > 0xffffffff
    || !Number.isInteger(total) || total < 0 || total > MESSAGE_MAX
    || !Number.isInteger(offset) || offset < 0 || offset > MESSAGE_MAX
    || !Buffer.isBuffer(data) || data.length > DATA_MAX || (!readRequest && offset > total)
    || data.length > total - Math.min(total, offset)) {
    throw new RangeError('Invalid TBLK frame fields.');
  }
  const wire = Buffer.alloc(FRAME_BYTES);
  wire.write('TBLK'); wire[4] = 1; wire[5] = op; wire.writeUInt16LE(flags, 6); wire.writeUInt32LE(sequence, 8);
  wire.writeUInt16LE(total, 12); wire.writeUInt16LE(offset, 14); wire.writeUInt16LE(data.length, 16); data.copy(wire, 20);
  wire.writeUInt32LE(crc32(wire.subarray(0, 1020)), 1020);
  return wire;
}

export function decodeTblkFrame(wire: Buffer): TblkFrame {
  if (!Buffer.isBuffer(wire) || wire.length !== FRAME_BYTES || wire.toString('ascii', 0, 4) !== 'TBLK' || wire[4] !== 1
    || wire.readUInt16LE(18) !== 0 || wire.readUInt32LE(1020) !== crc32(wire.subarray(0, 1020))) {
    throw new P4LinkError('p4_frame_invalid', 'P4 returned an invalid TBLK frame.', true);
  }
  const op = wire[5], flags = wire.readUInt16LE(6), sequence = wire.readUInt32LE(8), total = wire.readUInt16LE(12);
  const offset = wire.readUInt16LE(14), length = wire.readUInt16LE(16), isResponse = Boolean(flags & RESPONSE);
  if (op < OP.PING || op > OP.CANCEL || !sequence || total > MESSAGE_MAX || length > DATA_MAX
    || (flags & 0x7f00) !== 0 || (!isResponse && flags !== 0) || (isResponse && (flags & 0xff) >= STATUS.length)
    || (!isResponse && op === OP.READ ? total !== 0 || length !== 0 || offset > MESSAGE_MAX
      : offset > total || length > total - offset)
    || wire.subarray(20 + length, 1020).some((byte) => byte !== 0)) {
    throw new P4LinkError('p4_frame_invalid', 'P4 returned an invalid TBLK frame.', true);
  }
  return { op, flags, sequence, total, offset, data: wire.subarray(20, 20 + length) };
}

export interface P4TblkOptions { timeoutMs?: number }

export class P4TblkClient {
  readonly stream: Duplex;
  readonly timeoutMs: number;
  private buffered = Buffer.alloc(0);
  private streamError: Error | null = null;
  private closed = false;
  private readonly queues: Record<ScheduledRoute, ScheduledOperation[]> = { local: [], peer: [], ping: [] };
  private activeRoute: ScheduledRoute | null = null;
  private nextRoute = 0;
  private sequence = randomBytes(4).readUInt32LE() || 1;

  constructor(stream: Duplex, { timeoutMs = 8000 }: P4TblkOptions = {}) {
    if (!stream || typeof stream.write !== 'function' || typeof stream.on !== 'function'
      || !Number.isInteger(timeoutMs) || timeoutMs < 100 || timeoutMs > 30000) {
      throw new TypeError('A Duplex CDC stream and a 100..30000 ms timeout are required.');
    }
    this.stream = stream; this.timeoutMs = timeoutMs;
    stream.on('data', (chunk: Buffer | string) => {
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      if (!bytes.length) return;
      if (this.buffered.length + bytes.length > FRAME_BYTES * 2) {
        this.failStream(new P4LinkError('p4_rx_overflow', 'P4 CDC input exceeded the bounded receive buffer.', true));
        return;
      }
      this.buffered = Buffer.concat([this.buffered, bytes]); this.wakeReader();
    });
    stream.on('error', (error: Error) => this.failStream(error));
    stream.on('end', () => this.failStream(new P4LinkError('p4_disconnected', 'P4 CDC stream ended.', true)));
    stream.on('close', () => { this.closed = true; this.rejectQueued(); this.wakeReader(); });
  }

  private readerWake: (() => void) | null = null;
  private wakeReader(): void { this.readerWake?.(); this.readerWake = null; }
  private failStream(error: Error): void { this.streamError = error; this.closed = true; this.rejectQueued(); this.wakeReader(); }
  private poison(error: Error): void {
    this.failStream(error);
    if (!this.stream.destroyed) this.stream.destroy(error);
  }
  private nextSequence(): number { this.sequence = (this.sequence + 1) >>> 0 || 1; return this.sequence; }
  private rejectQueued(): void {
    for (const route of ROUTES) for (const operation of this.queues[route].splice(0)) {
      operation.cleanup();
      operation.reject(new P4LinkError('p4_disconnected', 'P4 disconnected before the queued operation started.'));
    }
  }

  private schedule<T>(route: ScheduledRoute, work: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    if (signal?.aborted) return Promise.reject(signal.reason);
    if (this.closed || this.streamError || this.stream.destroyed) {
      return Promise.reject(new P4LinkError('p4_disconnected', 'P4 CDC stream is disconnected.'));
    }
    const counts = ROUTES.map((name) => this.queues[name].length + Number(this.activeRoute === name));
    const outstanding = counts.reduce((sum, count) => sum + count, 0);
    const reserved = counts.filter((count, index) => count === 0 && ROUTES[index] !== route).length;
    if (counts[ROUTES.indexOf(route)] >= MAX_ROUTE_OPERATIONS || outstanding >= MAX_OPERATIONS - reserved) {
      return Promise.reject(new P4LinkError('p4_queue_full', 'P4 supports 18 outstanding operations, at most 16 per route, with one slot reserved for each unused route.'));
    }
    return new Promise<T>((resolve, reject) => {
      const queue = this.queues[route];
      const remove = (error: unknown) => {
        const index = queue.indexOf(operation);
        if (index < 0) return;
        queue.splice(index, 1); operation.cleanup(); reject(error);
      };
      const abort = () => remove(signal?.reason);
      const timer = setTimeout(() => remove(new P4LinkError('p4_queue_timeout', 'P4 operation expired while waiting for the shared link.')), this.timeoutMs);
      timer.unref?.();
      const operation: ScheduledOperation = {
        deadline: Date.now() + this.timeoutMs,
        async start() { try { resolve(await work()); } catch (error) { reject(error); } },
        reject,
        cleanup() { clearTimeout(timer); signal?.removeEventListener('abort', abort); },
      };
      signal?.addEventListener('abort', abort, { once: true });
      queue.push(operation); this.drain();
    });
  }

  private drain(): void {
    if (this.activeRoute !== null || this.closed || this.streamError || this.stream.destroyed) return;
    for (let index = 0; index < ROUTES.length; index++) {
      const position = (this.nextRoute + index) % ROUTES.length, route = ROUTES[position];
      let operation: ScheduledOperation | undefined;
      while ((operation = this.queues[route].shift())) {
        operation.cleanup();
        if (Date.now() >= operation.deadline) {
          operation.reject(new P4LinkError('p4_queue_timeout', 'P4 operation expired while waiting for the shared link.'));
          continue;
        }
        this.activeRoute = route; this.nextRoute = (position + 1) % ROUTES.length;
        void operation.start().finally(() => { this.activeRoute = null; this.drain(); });
        return;
      }
    }
  }

  private async write(wire: Buffer, outcomeUnknown: boolean): Promise<void> {
    if (this.streamError || this.closed || this.stream.destroyed) {
      throw new P4LinkError('p4_disconnected', 'P4 CDC stream is disconnected.', outcomeUnknown);
    }
    if (this.buffered.length) throw new P4LinkError('p4_stale_response', 'Unexpected data was buffered before a P4 request.', outcomeUnknown);
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new P4LinkError('p4_timeout', 'P4 CDC write timed out.', outcomeUnknown)), this.timeoutMs);
      timer.unref?.();
      this.stream.write(wire, (error?: Error | null) => {
        clearTimeout(timer);
        error ? reject(error) : resolve();
      });
    }).catch((error: unknown) => {
      if (error instanceof P4LinkError) throw error;
      throw new P4LinkError('p4_write_failed', error instanceof Error ? error.message : 'P4 CDC write failed.', outcomeUnknown);
    });
  }

  private async readFrame(outcomeUnknown: boolean): Promise<Buffer> {
    const deadline = Date.now() + this.timeoutMs;
    while (this.buffered.length < FRAME_BYTES) {
      if (this.streamError || this.closed || this.stream.destroyed) {
        throw new P4LinkError('p4_disconnected', 'P4 CDC stream disconnected before its response arrived.', outcomeUnknown);
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new P4LinkError('p4_timeout', 'P4 CDC response timed out.', outcomeUnknown);
      await new Promise<void>((resolve) => {
        let timer: ReturnType<typeof setTimeout>;
        const wake = () => { clearTimeout(timer); resolve(); };
        this.readerWake = wake;
        timer = setTimeout(() => { if (this.readerWake === wake) this.readerWake = null; resolve(); }, remaining);
        timer.unref?.();
      });
    }
    const frame = this.buffered.subarray(0, FRAME_BYTES);
    this.buffered = this.buffered.subarray(FRAME_BYTES);
    return frame;
  }

  private async exchange(request: TblkFrame, possibleExecution = false): Promise<TblkFrame> {
    const sequence = request.sequence, op = request.op;
    try {
      await this.write(encodeTblkFrame(request), possibleExecution);
      const response = decodeTblkFrame(await this.readFrame(possibleExecution));
      if (response.op !== op || response.sequence !== sequence || (response.flags & RESPONSE) === 0) {
        throw new P4LinkError('p4_response_mismatch', 'P4 response does not match the outstanding TBLK request.', possibleExecution);
      }
      const status = response.flags & 0xff;
      if (status !== 0) {
        const name = STATUS[status] ?? 'UNKNOWN';
        // Canonical WRITE OFFLINE proves this RPC was not submitted; READ/CANCEL cannot prove that.
        const rejectedBeforeSubmission = status === 3 && (op === OP.LOCAL_WRITE || op === OP.PEER_WRITE)
          && request.offset + request.data.length === request.total && response.data.length === 0
          && ((response.total === 0 && response.offset === 0)
            || (response.total === request.total && response.offset === request.total));
        throw new P4LinkError('p4_link_' + name.toLowerCase(), 'P4/C5 link returned ' + name + '.', possibleExecution && !rejectedBeforeSubmission);
      }
      if (response.flags !== RESPONSE) throw new P4LinkError('p4_response_flags', 'P4 returned unexpected TBLK response flags.', possibleExecution);
      return response;
    } catch (error: unknown) {
      if (error instanceof P4LinkError && ['p4_timeout', 'p4_write_failed', 'p4_frame_invalid', 'p4_response_mismatch', 'p4_rx_overflow', 'p4_stale_response'].includes(error.code)) {
        const fatal = new P4LinkError(error.code, error.message, possibleExecution);
        this.poison(fatal); throw fatal;
      }
      throw error;
    }
  }

  ping(): Promise<P4LinkPing> {
    return this.schedule('ping', async () => {
      const sequence = this.nextSequence();
      const response = await this.exchange({ op: OP.PING, flags: 0, sequence, total: 0, offset: 0, data: Buffer.alloc(0) });
      if (response.total !== 8 || response.offset !== 0 || response.data.length !== 8) {
        throw new P4LinkError('p4_ping_invalid', 'AP C5 returned invalid PING diagnostics.');
      }
      const [role, linkProfile, ready, channel] = response.data;
      const rssiDbm = response.data.readInt8(4);
      if (role !== 1 || linkProfile !== 1 || ready !== 1 || !channel || rssiDbm > 0 || rssiDbm < -127
        || response.data[5] || response.data[6] || response.data[7]) {
        throw new P4LinkError('p4_link_not_ready', 'The SPI peer is not a ready AP C5 with a valid link profile.');
      }
      return { role: 'AP C5', linkProfile, wifiReady: true, channel, rssiDbm };
    });
  }

  rpc(route: 'local' | 'peer', op: number, payload: Buffer, lease: bigint, signal?: AbortSignal): Promise<Buffer> {
    if ((route !== 'local' && route !== 'peer') || !Number.isInteger(op) || op < 1 || op > 255
      || !Buffer.isBuffer(payload) || payload.length > 4096 || typeof lease !== 'bigint' || lease < 0n || lease > 0xffffffffffffffffn) {
      return Promise.reject(new TypeError('Invalid routed C5 RPC.'));
    }
    return this.schedule(route, async () => {
      // Once transmission starts, finish receiving the original result; never replay it.
      signal?.throwIfAborted();
      const requestId = randomBytes(4).readUInt32LE() || 1;
      const rpc = encodeFrame(op, requestId, lease, payload);
      const linkOp = route === 'local' ? OP.LOCAL_WRITE : OP.PEER_WRITE;
      const sequence = this.nextSequence(), total = rpc.length;
      for (let offset = 0; offset < total; offset += DATA_MAX) {
        const data = rpc.subarray(offset, Math.min(total, offset + DATA_MAX));
        const final = offset + data.length === total;
        const ack = await this.exchange({ op: linkOp, flags: 0, sequence, total, offset, data }, final);
        if (ack.total !== total || ack.offset !== offset + data.length || ack.data.length !== 0) {
          throw new P4LinkError('p4_write_ack_invalid', 'AP C5 returned an invalid fragment acknowledgement.', final);
        }
      }
      let totalResponse: number | null = null;
      const response = Buffer.alloc(MESSAGE_MAX);
      let received = 0;
      while (totalResponse === null || received < totalResponse) {
        const fragment = await this.exchange({ op: OP.READ, flags: 0, sequence, total: 0, offset: received, data: Buffer.alloc(0) }, true);
        if (totalResponse === null) {
          if (fragment.total < 24 || fragment.total > MESSAGE_MAX) throw new P4LinkError('p4_rpc_response_invalid', 'AP C5 returned an invalid RPC response length.', true);
          totalResponse = fragment.total;
        }
        if (fragment.total !== totalResponse || fragment.offset !== received || fragment.data.length > totalResponse - received
          || (received < totalResponse && fragment.data.length === 0)) {
          throw new P4LinkError('p4_rpc_response_invalid', 'AP C5 returned a discontinuous RPC response.', true);
        }
        fragment.data.copy(response, received); received += fragment.data.length;
      }
      const result = response.subarray(0, received);
      const cancelled = await this.exchange({ op: OP.CANCEL, flags: 0, sequence, total: 0, offset: 0, data: Buffer.alloc(0) }, true);
      if (cancelled.total !== 0 || cancelled.offset !== 0 || cancelled.data.length !== 0) {
        throw new P4LinkError('p4_cancel_invalid', 'AP C5 returned an invalid result-release acknowledgement.', true);
      }
      try { return decodeResponse(result, op, requestId, lease); }
      catch (error) {
        if (error instanceof ProbeError) throw error;
        throw new P4LinkError('p4_rpc_response_invalid', error instanceof Error ? error.message : 'AP C5 returned an invalid RPC response.', true);
      }
    }, signal);
  }

  close(): void {
    if (!this.closed) { this.closed = true; this.wakeReader(); }
    this.rejectQueued();
    if (!this.stream.destroyed) this.stream.destroy();
  }
}
