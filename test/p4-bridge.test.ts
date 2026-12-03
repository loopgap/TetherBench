import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { P4Bridge, P4BridgeError } from '../apps/gateway/p4-bridge.ts';
import type { P4LinkDiagnostics, P4PortDescriptor, P4PortFactory, P4SerialPort } from '../apps/gateway/p4-bridge.ts';

class FakePort extends PassThrough implements P4SerialPort {
  isOpen = true;
  lineState: { dtr: boolean; rts: boolean } | null = null;
  close(callback?: (error: Error | null) => void): void { this.isOpen = false; this.end(); this.emit('close'); callback?.(null); }
  destroy(error?: Error): this {
    this.isOpen = false;
    return super.destroy(error);
  }
  set(options: { dtr: boolean; rts: boolean }, callback: (error: Error | null) => void): void {
    this.lineState = options; callback(null);
  }
}

class FakePorts implements P4PortFactory {
  openPaths: string[] = [];
  port = new FakePort();
  readonly entries: P4PortDescriptor[];
  constructor(entries: P4PortDescriptor[]) { this.entries = entries; }
  async list() { return this.entries; }
  async open(path: string) { this.openPaths.push(path); return this.port; }
}

const diagnostics: P4LinkDiagnostics = { role: 'AP C5', linkProfile: 1, wifiReady: true, channel: 36, rssiDbm: -42 };

test('P4 bridge exposes a bounded, sanitized explicit port list', async () => {
  const entries: P4PortDescriptor[] = Array.from({ length: 66 }, (_, index) => ({ path: 'COM' + index, manufacturer: 'M'.repeat(140) }));
  (entries[0] as P4PortDescriptor & { serialNumber: string }).serialNumber = 'must not escape';
  entries.push({ path: 'bad\npath' });
  const bridge = new P4Bridge({ ports: new FakePorts(entries), createClient: () => ({ ping: async () => diagnostics, rpc: async () => Buffer.alloc(0), close() {} }) });
  const result = await bridge.listPorts();
  assert.equal(result.ports.length, 64);
  assert.equal(result.truncated, true);
  assert.equal(result.ports[0]?.manufacturer?.length, 96);
  assert.equal('serialNumber' in (result.ports[0] ?? {}), false);
});

test('P4 bridge opens only the selected port and keeps USB and AP state separate', async () => {
  const ports = new FakePorts([{ path: 'COM10', usbVendorId: '303a', usbProductId: '4001' }, { path: 'COM8' }]);
  let closed = 0, rpcArgs: unknown[] | null = null;
  const bridge = new P4Bridge({ ports, createClient: () => ({
    async ping() { return diagnostics; },
    async rpc(...args: ['local' | 'peer', number, Buffer, bigint, AbortSignal?]) { rpcArgs = args; return Buffer.from([0x41]); },
    close() { closed++; },
  }) });

  await assert.rejects(bridge.connect('COM8\n'), { code: 'bridge_port_invalid' });
  assert.deepEqual(ports.openPaths, []);
  const status = await bridge.connect('COM10');
  assert.deepEqual(ports.openPaths, ['COM10']);
  assert.equal(status.portOpen, true);
  assert.equal(status.linkState, 'unchecked');
  assert.equal(status.ap, null);
  assert.deepEqual(ports.port.lineState, { dtr: false, rts: false });
  await assert.rejects(bridge.connect('COM8'), { code: 'bridge_port_busy' });

  assert.deepEqual(await bridge.ping(), diagnostics);
  assert.equal(bridge.status().linkState, 'ready');
  assert.deepEqual(await bridge.rpc('peer', 16, Buffer.from([0, 0xf0]), 99n), Buffer.from([0x41]));
  assert.deepEqual(rpcArgs, ['peer', 16, Buffer.from([0, 0xf0]), 99n, undefined]);
  assert.deepEqual(await bridge.disconnect(), { disconnected: true });
  assert.deepEqual(bridge.status(), { portOpen: false, port: null, linkState: 'unchecked', ap: null });
  assert.equal(closed, 1);
});

test('a TBLK/AP failure leaves the selected CDC port open and reports the link offline', async () => {
  const ports = new FakePorts([{ path: 'COM10' }]);
  const bridge = new P4Bridge({ ports, createClient: () => ({
    async ping() { throw new P4BridgeError(503, 'bridge_link_offline', 'AP C5 is offline.'); },
    async rpc() { throw new Error('unreachable'); },
    close() {},
  }) });
  await bridge.connect('COM10');
  await assert.rejects(bridge.ping(), { code: 'bridge_link_offline' });
  assert.deepEqual(bridge.status(), {
    portOpen: true,
    port: { path: 'COM10', role: 'unknown', purpose: 'Unknown serial interface; connect only by explicit selection and validate the TBLK endpoint with ping', selectable: true, usbSpeed: 'not-reported' },
    linkState: 'offline',
    ap: null,
  });
  await bridge.disconnect();
});

test('disappearing P4 port clears its active client', async () => {
  const ports = new FakePorts([{ path: 'COM10' }]);
  let closed = 0;
  const bridge = new P4Bridge({ ports, createClient: () => ({ ping: async () => diagnostics, rpc: async () => Buffer.alloc(0), close() { closed++; } }) });
  await bridge.connect('COM10');
  ports.port.destroy();
  assert.deepEqual(bridge.status(), { portOpen: false, port: null, linkState: 'unchecked', ap: null });
  assert.equal(closed, 1);
});

test('P4 USB Serial/JTAG is not selectable as the application bridge; unknown ports remain explicit candidates', async () => {
  const ports = new FakePorts([
    { path: 'COM9', usbVendorId: '303a', usbProductId: '1001' },
    { path: 'COM10', usbVendorId: '303a', usbProductId: '4001' },
    { path: 'COM11' },
  ]);
  const bridge = new P4Bridge({ ports, createClient: () => ({ ping: async () => diagnostics, rpc: async () => Buffer.alloc(0), close() {} }) });
  const listed = await bridge.listPorts();

  assert.deepEqual(listed.ports.map(({ path, role, selectable, usbSpeed }) => ({ path, role, selectable, usbSpeed })), [
    { path: 'COM9', role: 'usb-serial-jtag', selectable: false, usbSpeed: 'not-reported' },
    { path: 'COM10', role: 'p4-app-cdc-candidate', selectable: true, usbSpeed: 'not-reported' },
    { path: 'COM11', role: 'unknown', selectable: true, usbSpeed: 'not-reported' },
  ]);
  await assert.rejects(bridge.connect('COM9'), { code: 'bridge_wrong_usb_interface' });
  assert.deepEqual(ports.openPaths, []);
  await bridge.connect('COM11');
  assert.deepEqual(ports.openPaths, ['COM11']);
  await bridge.disconnect();
});

test('disconnect cancels an in-progress port open and does not retain its handle', async () => {
  const port = new FakePort();
  let opened!: (port: P4SerialPort) => void;
  const ports: P4PortFactory = { async list() { return [{ path: 'P4' }]; }, open() { return new Promise((resolve) => { opened = resolve; }); } };
  let clients = 0;
  const bridge = new P4Bridge({ ports, createClient: () => { clients++; throw new Error('A cancelled open must not create a client.'); } });
  const connecting = bridge.connect('P4');
  await new Promise((resolve) => setImmediate(resolve));
  await bridge.disconnect(); opened(port);
  await assert.rejects(connecting, { code: 'bridge_connect_cancelled' });
  assert.equal(port.isOpen, false); assert.equal(clients, 0); assert.equal(bridge.status().portOpen, false);
});

test('a late PING cannot restore state after the selected port is disconnected', async () => {
  const ports = new FakePorts([{ path: 'P4' }]);
  let finishPing!: (value: P4LinkDiagnostics) => void;
  const bridge = new P4Bridge({ ports, createClient: () => ({ ping: () => new Promise((resolve) => { finishPing = resolve; }), rpc: async () => Buffer.alloc(0), close() {} }) });
  await bridge.connect('P4');
  const ping = bridge.ping(); await bridge.disconnect(); finishPing(diagnostics);
  await assert.rejects(ping, { code: 'bridge_port_offline' });
  assert.deepEqual(bridge.status(), { portOpen: false, port: null, linkState: 'unchecked', ap: null });
});

test('destroying the CDC stream closes a still-open native serial handle before reconnect', async () => {
  class NativeLikePort extends FakePort {
    override destroy(error?: Error): this { PassThrough.prototype.destroy.call(this, error); return this; }
  }
  const port = new NativeLikePort();
  const bridge = new P4Bridge({ ports: { async list() { return [{ path: 'P4' }]; }, async open() { return port; } },
    createClient: () => ({ ping: async () => diagnostics, rpc: async () => Buffer.alloc(0), close() { port.destroy(); } }) });
  await bridge.connect('P4'); port.destroy();
  assert.equal(bridge.status().portOpen, false);
  assert.equal(port.isOpen, false);
});
