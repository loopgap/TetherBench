import { SerialPort } from 'serialport';
import type { Duplex } from 'node:stream';
import { P4LinkError, P4TblkClient } from './p4-tblk.ts';
import { ProbeError } from '../../firmware/probe-c5/tools/client.ts';

const MAX_PORTS = 64;
const MAX_TEXT = 96;

export type P4PortRole = 'p4-app-cdc-candidate' | 'usb-serial-jtag' | 'unknown';

export interface P4PortDescriptor {
  path: string;
  manufacturer?: string;
  usbVendorId?: string;
  usbProductId?: string;
}

export interface P4PortInfo extends P4PortDescriptor {
  role: P4PortRole;
  purpose: string;
  selectable: boolean;
  usbSpeed: 'not-reported';
}

export interface P4SerialPort extends Duplex {
  isOpen: boolean;
  set(options: { dtr: boolean; rts: boolean }, callback: (error: Error | null) => void): void;
  close(callback?: (error: Error | null) => void): void;
}

export interface P4PortFactory {
  list(): Promise<P4PortDescriptor[]>;
  open(path: string): Promise<P4SerialPort>;
}

export interface P4LinkDiagnostics {
  role: 'AP C5';
  linkProfile: number;
  wifiReady: boolean;
  channel: number;
  rssiDbm: number;
}

export type P4LinkState = 'unchecked' | 'ready' | 'offline';

export interface P4BridgeStatus {
  portOpen: boolean;
  port: P4PortInfo | null;
  linkState: P4LinkState;
  ap: P4LinkDiagnostics | null;
}

export class P4BridgeError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = 'P4BridgeError';
    this.status = status;
    this.code = code;
  }
}

class NativeP4PortFactory implements P4PortFactory {
  async list(): Promise<P4PortDescriptor[]> {
    return (await SerialPort.list()).map((port) => ({
      path: port.path,
      ...(port.manufacturer ? { manufacturer: port.manufacturer } : {}),
      ...(port.vendorId ? { usbVendorId: port.vendorId } : {}),
      ...(port.productId ? { usbProductId: port.productId } : {}),
    }));
  }

  async open(path: string): Promise<P4SerialPort> {
    const port = new SerialPort({ path, baudRate: 115200, autoOpen: false, lock: true, hupcl: false, rtscts: false });
    await new Promise<void>((resolve, reject) => port.open((error) => error ? reject(error) : resolve()));
    return port as P4SerialPort;
  }
}

function sanitizePort(port: P4PortDescriptor): P4PortInfo | null {
  if (typeof port.path !== 'string' || !port.path.trim() || port.path.length > 256 || /[\u0000-\u001f\u007f]/.test(port.path)) return null;
  const text = (value: unknown): string | undefined => typeof value === 'string' && value.length
    ? value.replace(/[\u0000-\u001f\u007f]/g, '').slice(0, MAX_TEXT) || undefined
    : undefined;
  const vendor = text(port.usbVendorId), product = text(port.usbProductId), manufacturer = text(port.manufacturer);
  const usbKey = (value: string | undefined) => value?.replace(/^0x/i, '').toLowerCase().padStart(4, '0');
  const role: P4PortRole = usbKey(vendor) === '303a' && usbKey(product) === '1001' ? 'usb-serial-jtag'
    : usbKey(vendor) === '303a' && usbKey(product) === '4001' ? 'p4-app-cdc-candidate' : 'unknown';
  const purpose = role === 'usb-serial-jtag' ? 'Espressif USB Serial/JTAG programming and board diagnostics; not an application CDC bridge endpoint'
    : role === 'p4-app-cdc-candidate' ? 'P4 application CDC bridge candidate; negotiated USB speed is not reported'
    : 'Unknown serial interface; connect only by explicit selection and validate the TBLK endpoint with ping';
  return { path: port.path, role, purpose, selectable: role !== 'usb-serial-jtag', usbSpeed: 'not-reported',
    ...(manufacturer ? { manufacturer } : {}), ...(vendor ? { usbVendorId: vendor } : {}), ...(product ? { usbProductId: product } : {}) };
}

function closePort(port: P4SerialPort): Promise<void> {
  if (!port.isOpen) return Promise.resolve();
  return new Promise((resolve, reject) => port.close((error) => error ? reject(error) : resolve()));
}

function schedulingRejection(error: unknown): boolean {
  return error instanceof P4LinkError && (error.code === 'p4_queue_full' || error.code === 'p4_queue_timeout');
}

export interface P4TblkClientLike {
  ping(): Promise<P4LinkDiagnostics>;
  rpc(route: 'local' | 'peer', op: number, payload: Buffer, lease: bigint, signal?: AbortSignal): Promise<Buffer>;
  close(): void;
}

export type P4ClientFactory = (port: Duplex) => P4TblkClientLike;

export class P4Bridge {
  private readonly ports: P4PortFactory;
  private readonly createClient: P4ClientFactory;
  private active: { info: P4PortInfo; port: P4SerialPort; client: P4TblkClientLike } | null = null;
  private connecting = false;
  private closing: Promise<void> = Promise.resolve();
  private generation = 0;
  private linkState: P4LinkState = 'unchecked';
  private ap: P4LinkDiagnostics | null = null;

  constructor({ ports = new NativeP4PortFactory(), createClient = (port) => new P4TblkClient(port) }: {
    ports?: P4PortFactory;
    createClient?: P4ClientFactory;
  } = {}) {
    this.ports = ports;
    this.createClient = createClient;
  }

  async listPorts(): Promise<{ ports: P4PortInfo[]; truncated: boolean }> {
    const listed = await this.ports.list();
    const ports = listed.map(sanitizePort).filter((port): port is P4PortInfo => port !== null);
    return { ports: ports.slice(0, MAX_PORTS), truncated: ports.length > MAX_PORTS };
  }

  get connectionId(): number { return this.generation; }

  status(): P4BridgeStatus {
    const active = this.active;
    if (!active?.port.isOpen || active.port.destroyed) {
      if (active) this.clearActive(active);
      return { portOpen: false, port: null, linkState: 'unchecked', ap: null };
    }
    return { portOpen: true, port: { ...active.info }, linkState: this.linkState, ap: this.ap ? { ...this.ap } : null };
  }

  async connect(path: string): Promise<P4BridgeStatus> {
    this.status();
    if (this.active || this.connecting) throw new P4BridgeError(409, 'bridge_port_busy', 'A P4 CDC port is already open or opening.');
    if (typeof path !== 'string' || !path.trim() || path.length > 256 || /[\u0000-\u001f\u007f]/.test(path)) {
      throw new P4BridgeError(400, 'bridge_port_invalid', 'Select a valid serial port path.');
    }
    this.connecting = true;
    const generation = this.generation;
    let port: P4SerialPort | null = null;
    try {
      await this.closing;
      const listed = (await this.ports.list()).map(sanitizePort).filter((item): item is P4PortInfo => item !== null);
      const info = listed.find((item) => item.path === path);
      if (!info) throw new P4BridgeError(404, 'bridge_port_not_found', 'The selected serial port is no longer available.');
      if (!info.selectable) throw new P4BridgeError(409, 'bridge_wrong_usb_interface', 'The selected port is USB Serial/JTAG for programming or board diagnostics; select the P4 application CDC interface.');
      port = await this.ports.open(path);
      await new Promise<void>((resolve, reject) => port?.set({ dtr: false, rts: false }, (error) => error ? reject(error) : resolve()));
      if (generation !== this.generation) throw new P4BridgeError(409, 'bridge_connect_cancelled', 'The P4 connection was cancelled while the port was opening.');
      const client = this.createClient(port);
      const active = { info, port, client };
      this.active = active;
      this.generation++;
      port.once('close', () => this.clearActive(active));
      port.on('error', () => { if (this.active === active) { this.linkState = 'offline'; this.ap = null; } });
      this.linkState = 'unchecked';
      this.ap = null;
      return this.status();
    } catch (error) {
      if (port) await closePort(port);
      throw error;
    } finally {
      this.connecting = false;
    }
  }

  async ping(): Promise<P4LinkDiagnostics> {
    const active = this.requireActive();
    try {
      const diagnostics = await active.client.ping();
      if (this.active !== active) throw new P4BridgeError(503, 'bridge_port_offline', 'The selected P4 port disconnected during PING.');
      this.ap = { ...diagnostics };
      this.linkState = 'ready';
      return { ...diagnostics };
    } catch (error) {
      if (!schedulingRejection(error) && this.active === active) { this.ap = null; this.linkState = 'offline'; }
      throw error;
    }
  }

  async rpc(route: 'local' | 'peer', op: number, payload: Buffer, lease: bigint, signal?: AbortSignal): Promise<Buffer> {
    const active = this.requireActive();
    try { return await active.client.rpc(route, op, payload, lease, signal); }
    catch (error) {
      if (signal?.aborted && error === signal.reason) throw error;
      if (!(error instanceof ProbeError) && !schedulingRejection(error) && this.active === active) { this.linkState = 'offline'; this.ap = null; }
      throw error;
    }
  }

  async disconnect(): Promise<{ disconnected: true }> {
    this.generation++;
    const active = this.active;
    if (!active) { await this.closing; return { disconnected: true }; }
    this.active = null;
    this.linkState = 'unchecked';
    this.ap = null;
    active.client.close();
    const closing = closePort(active.port); this.closing = closing.catch(() => {});
    await closing;
    return { disconnected: true };
  }

  close(): void {
    this.generation++;
    const active = this.active;
    if (!active) return;
    this.active = null;
    this.linkState = 'unchecked';
    this.ap = null;
    active.client.close();
    this.closing = closePort(active.port).catch(() => {});
  }

  private requireActive(): NonNullable<typeof this.active> {
    if (!this.active?.port.isOpen || this.active.port.destroyed) {
      if (this.active) this.clearActive(this.active);
      throw new P4BridgeError(503, 'bridge_port_offline', 'Connect a P4 CDC port first.');
    }
    return this.active;
  }

  private clearActive(active: NonNullable<typeof this.active>): void {
    if (this.active !== active) return;
    this.active = null;
    this.linkState = 'unchecked';
    this.ap = null;
    active.client.close();
    this.closing = closePort(active.port).catch(() => {});
  }
}
