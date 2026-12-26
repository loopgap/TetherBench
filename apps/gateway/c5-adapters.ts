import { createServer } from 'node:net';
import type { AddressInfo, Socket } from 'node:net';
import { ControlError } from './c5.ts';
import type { C5AdapterEntry, C5AdapterType, C5Registry, C5RpcTransport } from './c5.ts';
import { OP } from './c5-client.ts';
import { C5UsbModel, startUsbIp } from './c5-usbip.ts';
import type { UsbKind, UsbUartConfiguration } from './c5-usbip.ts';

export interface DapTcpServer {
  port: number;
  readonly connected: boolean;
  close(): void;
}

const DAP_HEADER_BYTES = 8;
const MAX_DAP_PACKET_BYTES = 1024;
const MAX_DAP_BUFFERED_BYTES = 16 * (DAP_HEADER_BYTES + MAX_DAP_PACKET_BYTES);
const USB_KIND_BY_ADAPTER: Record<Exclude<C5AdapterType, 'openocd'>, UsbKind> = {
  'usb-dap': 'dap', 'usb-uart': 'uart', 'usb-spi': 'spi', 'usb-i2c': 'i2c',
};

export function startDapTcp(command: (payload: Buffer) => Promise<Buffer>): Promise<DapTcpServer> {
  let client: Socket | null = null, stopped = false;
  const sockets = new Set<Socket>();
  const server = createServer((socket: Socket) => {
    if (client || stopped) { socket.destroy(); return; }
    client = socket; sockets.add(socket); socket.setNoDelay(true);
    let input: Buffer | null = null;
    let readOffset = 0, writeOffset = 0, processing = false;
    socket.on('error', () => {});
    socket.on('close', () => { input = null; sockets.delete(socket); if (client === socket) client = null; });
    socket.on('timeout', () => socket.destroy());
    async function pump() {
      const buffer = input;
      if (processing || socket.destroyed || !buffer) return; processing = true;
      try {
        while (writeOffset - readOffset >= DAP_HEADER_BYTES) {
          const count = buffer.readUInt16LE(readOffset + 4);
          if (buffer.readUInt32LE(readOffset) !== 0x00504144 || buffer[readOffset + 6] !== 1 || buffer[readOffset + 7] !== 0 || count < 1 || count > MAX_DAP_PACKET_BYTES) throw new Error('Invalid OpenOCD TCP frame.');
          const frameBytes = DAP_HEADER_BYTES + count;
          if (writeOffset - readOffset < frameBytes) break;
          const payloadStart = readOffset + DAP_HEADER_BYTES;
          const request = Buffer.from(buffer.subarray(payloadStart, payloadStart + count));
          readOffset += frameBytes;
          if (readOffset === writeOffset) readOffset = writeOffset = 0;
          if (socket.timeout) socket.setTimeout(0);
          const response = await command(request);
          if (!Buffer.isBuffer(response) || response.length > MAX_DAP_PACKET_BYTES || !response.length) throw new Error('Invalid CMSIS-DAP response.');
          if (socket.destroyed || stopped) return;
          const header = Buffer.alloc(DAP_HEADER_BYTES); header.writeUInt32LE(0x00504144); header.writeUInt16LE(response.length, 4); header[6] = 2;
          if (!socket.write(Buffer.concat([header, response]))) {
            socket.setTimeout(10000);
            await new Promise<void>((resolve, reject) => {
              const cleanup = () => {
                socket.off('drain', drained); socket.off('close', closed); socket.off('error', closed);
              };
              const drained = () => { cleanup(); resolve(); };
              const closed = () => { cleanup(); reject(new Error('DAP TCP closed before its response drained.')); };
              socket.once('drain', drained); socket.once('close', closed); socket.once('error', closed);
              if (socket.destroyed || stopped) closed();
            });
            socket.setTimeout(0);
            if (socket.destroyed || stopped) return;
          }
        }
        if (writeOffset > readOffset) socket.setTimeout(10000);
      } catch { socket.destroy(); }
      finally { processing = false; }
    }
    // Keep consuming bounded input so a FIN behind queued frames reaches the socket during an RPC.
    socket.on('readable', () => {
      const chunk: Buffer | null = socket.read();
      if (!chunk) return;
      const bufferedBytes = writeOffset - readOffset;
      if (bufferedBytes + chunk.length > MAX_DAP_BUFFERED_BYTES) { socket.destroy(); return; }
      input ??= Buffer.allocUnsafe(MAX_DAP_BUFFERED_BYTES);
      if (writeOffset + chunk.length > input.length) {
        input.copy(input, 0, readOffset, writeOffset);
        writeOffset = bufferedBytes;
        readOffset = 0;
      }
      chunk.copy(input, writeOffset);
      writeOffset += chunk.length;
      pump();
    });
  });
  return new Promise<DapTcpServer>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', reject); server.on('error', () => { for (const socket of sockets) socket.destroy(); });
      const address = server.address();
      if (!address || typeof address === 'string') { reject(new Error('Dap TCP listener has no TCP address.')); return; }
      resolve({ port: (address as AddressInfo).port, get connected() { return Boolean(client); },
        close() { if (stopped) return; stopped = true; for (const socket of sockets) socket.destroy(); server.close(); } });
    });
  });
}

export class C5Adapters {
  readonly registry: C5Registry;
  readonly entries: Map<string, C5AdapterEntry>;
  readonly timer: ReturnType<typeof setInterval>;
  private closed = false;
  constructor(registry: C5Registry) {
    this.registry = registry; this.entries = new Map<string, C5AdapterEntry>();
    this.timer = setInterval(() => this.sweep(), 1000); this.timer.unref();
  }
  sweep(): void {
    for (const [id, entry] of this.entries) {
      const record = this.registry.record(id);
      if (!record.connected || record.session?.id !== entry.sessionId || (record.session?.deadline ?? 0) <= this.registry.now()) this.stop(id);
    }
  }
  list(id: string) { const entry = this.entries.get(id); return entry?.server ? [{ type: entry.type, host: '127.0.0.1', port: entry.server.port, connected: entry.server.connected }] : []; }
  async start(id: string, sessionId: string, type: C5AdapterType, transport?: C5RpcTransport): Promise<{ type: C5AdapterType; host: string; port: number; connected: boolean; configuration: string }> {
    if (!['openocd', 'usb-dap', 'usb-uart', 'usb-spi', 'usb-i2c'].includes(type)) throw new ControlError(400, 'adapter_type', 'Unsupported C5 adapter.');
    if (this.closed) throw new ControlError(503, 'gateway_stopping', 'C5 adapters are stopping.');
    this.registry.owner(this.registry.record(id), sessionId);
    if (this.entries.has(id)) throw new ControlError(409, 'adapter_active', 'Stop the current adapter first.');
    const entry: C5AdapterEntry = { type, sessionId, controller: new AbortController(), server: null };
    this.entries.set(id, entry);
    try { return await this.registry.run(id, async (record) => {
      if (this.entries.get(id) !== entry) throw new ControlError(409, 'adapter_stopped', 'C5 adapter startup was stopped.');
      this.registry.owner(record, sessionId);
      const command = (op: number, payload: Buffer) => this.registry.command(id, sessionId, op, payload, { adapter: entry, wait: true, transport });
      let server: NonNullable<C5AdapterEntry['server']>;
      const info = record.info;
      if (!info) throw new ControlError(503, 'device_offline', 'C5 device information is unavailable.');
      if (record.scanBusyUntil !== undefined && this.registry.now() < record.scanBusyUntil) {
        throw new ControlError(409, 'wifi_scan_busy', 'Read the pending Wi-Fi scan results before starting the adapter.');
      }
      record.adapter = entry;
      if (type === 'openocd') server = await startDapTcp((payload) => command(OP.DAP, payload));
      else {
        const kind = USB_KIND_BY_ADAPTER[type];
        let uart: UsbUartConfiguration | null = null;
        if (type === 'usb-uart') {
          const data = transport
            ? await transport(OP.CONFIG, Buffer.alloc(0), 0n, entry.controller.signal)
            : await this.registry.client(record).rpc(OP.CONFIG, Buffer.alloc(0), 0n, entry.controller.signal);
          if (entry.controller.signal.aborted) throw entry.controller.signal.reason;
          if (data.length !== 48 || !data[13]) throw new ControlError(409, 'uart_unconfigured', 'Configure UART pins before starting CDC ACM.');
          uart = { count: data[13], hz: data.readUInt32LE(16), pins: [0,1,2,3].map((index) => data.readInt8(20 + index)) };
        }
        server = await startUsbIp(() => new C5UsbModel(kind, info.id, command, uart), info.id, kind);
      }
      if (this.entries.get(id) !== entry) {
        server.close();
        throw new ControlError(409, 'adapter_stopped', 'C5 adapter startup was stopped.');
      }
      entry.server = server;
      const configuration = type === 'openocd' ? ['adapter driver cmsis-dap', 'cmsis-dap backend tcp', 'cmsis-dap tcp host 127.0.0.1', 'cmsis-dap tcp port ' + server.port, 'cmsis-dap tcp min_timeout 150', 'transport select swd', 'adapter speed 1000', '', 'pyOCD 0.46.1:', 'python firmware/probe-c5/tools/pyocd_probe.py --endpoint ' + id + '=' + server.port + ' -- list'].join(String.fromCharCode(10))
        : 'USB/IP 127.0.0.1:' + server.port + ', busid 1-1' + String.fromCharCode(10) + '需要安装支持指定端口的 USB/IP 客户端驱动。仅本机访问；挂载与系统枚举仍需验证。';
      return { ...this.list(id)[0], configuration };
    }, { signal: entry.controller.signal }); } catch (error) {
      if (this.entries.get(id) === entry) this.stop(id);
      throw error;
    }
  }
  stop(id: string, sessionId?: string): { stopped: true } {
    const record = this.registry.record(id); if (sessionId !== undefined) this.registry.owner(record, sessionId);
    const entry = this.entries.get(id);
    if (entry) {
      entry.controller.abort(new ControlError(409, 'adapter_stopped', 'The C5 adapter no longer owns this device.'));
      entry.server?.close(); this.entries.delete(id); record.adapter = null;
    }
    return { stopped: true };
  }
  close(): void { this.closed = true; clearInterval(this.timer); for (const id of this.entries.keys()) this.stop(id); }
}
