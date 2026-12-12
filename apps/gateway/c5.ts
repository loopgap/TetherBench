import { createSocket } from 'node:dgram';
import { isIP } from 'node:net';
import { networkInterfaces } from 'node:os';
import { createHash, randomBytes, randomUUID, X509Certificate } from 'node:crypto';
import { open } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { C5Client, OP, ProbeError, decodeOta, decodeTargetInfo, decodeTargetOta } from '../../firmware/probe-c5/tools/client.ts';

export interface C5Profile {
  id: string;
  name: string;
  identity?: string;
  host?: string;
  fingerprint: string;
  token: string;
  certificate: Buffer;
}

export interface C5DeviceInfo {
  id: string;
  board: string;
  version: string;
  idf: string;
  protocol: number;
  maxPayload: number;
  dapPacket: number;
  leaseActive: boolean;
  allowedPins: number;
  freeHeap: number;
  minHeap: number;
  wifi: { ip: string; ap: boolean; channel: number; rssi: number; phy: number; he20?: boolean | null };
  otaAvailable: boolean;
  pendingBoot: boolean;
  bandStage: number;
  capabilities: string[];
}

export interface C5OtaState {
  jobId: string;
  phase: number;
  received: number;
  checkpoint: number;
  total: number;
  pendingBoot: boolean;
}

export interface C5Session {
  id: string;
  deviceId: string;
  deadline: number;
}

export interface C5ScanSample {
  bssid: string;
  channel: number;
  rssi: number;
  wifi6: boolean;
  authmode: number;
  sightings: number;
  age_ms: number;
}

export interface C5LinkEstimate {
  rssi: number;
  loss_permille: number;
  rtt_ms: number;
  samples: number;
  measured?: number;
}

export interface C5CandidateLink extends C5LinkEstimate {
  age_ms: number;
}

export type C5AdapterType = 'openocd' | 'usb-dap' | 'usb-uart' | 'usb-spi' | 'usb-i2c';
export interface C5AdapterEntry {
  type: C5AdapterType;
  sessionId: string;
  controller: AbortController;
  server: { port: number; readonly connected: boolean; close(): void } | null;
}
export type C5RpcTransport = (op: number, payload: Buffer, lease: bigint, signal?: AbortSignal) => Promise<Buffer>;
export interface C5RoutedTransport {
  name: 'p4-local' | 'p4-peer';
  connectionId: number;
  rpc: C5RpcTransport;
}

export interface C5DeviceRecord {
  id: string;
  profile: C5Profile;
  client: InstanceType<typeof C5Client> | null;
  info: C5DeviceInfo | null;
  connected: boolean;
  busy: boolean;
  session: C5Session | null;
  lastSeenAt: string | null;
  error: string | null;
  ota: C5OtaState | null;
  adapter: C5AdapterEntry | null;
  waiter: boolean;
  idle: Promise<void>;
  releaseIdle?: () => void;
  routed?: C5RoutedTransport | null;
}

export interface C5DeviceSummary {
  id: string;
  name: string;
  transport: 'c5';
  host: string | null;
  connected: boolean;
  info: C5DeviceInfo | null;
  busy: boolean;
  sessionActive: boolean;
  lastSeenAt: string | null;
  error: string | null;
  ota: C5OtaState | null;
  adapter: C5AdapterType | null;
}

export interface C5PinConfiguration {
  protocol: number;
  count: number;
  hz: number;
  pins: number[];
}

export interface C5ScanHint {
  host: string;
  port: number;
  identity: string;
  fingerprint: string;
}

export interface C5ClientOptions extends C5Profile { host: string }
export type C5ClientFactory = (options: C5ClientOptions) => InstanceType<typeof C5Client>;

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function decodeC5Ota(data: Buffer, expectedTotal?: number): C5OtaState {
  const state = decodeOta(data);
  const empty = state.phase === 0;
  const invalid = state.phase > 5 || state.received > state.total || state.checkpoint > state.received
    || data.readUInt32LE(24) > 1
    || (expectedTotal !== undefined && state.total !== expectedTotal)
    || (empty && (state.jobId !== '0' || state.received !== 0 || state.checkpoint !== 0 || state.total !== 0 || state.pendingBoot))
    || (!empty && (state.jobId === '0' || state.total === 0));
  if (invalid) throw new Error('Invalid C5 OTA state.');
  if (state.phase >= 2 && state.phase <= 4 && (state.received !== state.total || state.checkpoint !== state.total)) {
    throw new Error('Invalid C5 OTA completion state.');
  }
  return state;
}

export class ControlError extends Error {
  sessionReason?: 'missing' | 'owner_mismatch' | 'expired';
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message: string) { super(message); this.name = 'ControlError'; this.status = status; this.code = code; }
}
function reject(status: number, code: string, message: string): never { throw new ControlError(status, code, message); }
const hardwareIdentity = /^c5-[a-f0-9]{12}$/;
const integerBetween = (value: unknown, minimum: number, maximum: number): value is number => Number.isInteger(value) && (value as number) >= minimum && (value as number) <= maximum;
const text = (value: unknown, maximum: number): value is string => typeof value === 'string' && value.length > 0 && value.length <= maximum && !/[\u0000-\u001f\u007f]/.test(value);
function validHost(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 253 && (isIP(value) !== 0
    || value.replace(/\.$/, '').split('.').every((label) => /^[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?$/.test(label)));
}
function decodeC5Info(value: unknown): C5DeviceInfo {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid C5 information response.');
  const info = value as Record<string, unknown>, wifi = info.wifi as Record<string, unknown> | null;
  if (typeof info.id !== 'string' || !hardwareIdentity.test(info.id) || info.board !== 'esp32c5-n4'
    || !text(info.version, 32) || !text(info.idf, 64) || info.protocol !== 1 || info.maxPayload !== 4096 || info.dapPacket !== 1024
    || typeof info.leaseActive !== 'boolean' || !integerBetween(info.allowedPins, 0, 0xffffffff)
    || !integerBetween(info.freeHeap, 0, 0xffffffff) || !integerBetween(info.minHeap, 0, 0xffffffff)
    || typeof info.otaAvailable !== 'boolean' || typeof info.pendingBoot !== 'boolean' || !integerBetween(info.bandStage, 0, 4)
    || !Array.isArray(info.capabilities) || info.capabilities.length > 64 || !info.capabilities.every((capability) => text(capability, 128))
    || !wifi || typeof wifi !== 'object' || Array.isArray(wifi) || typeof wifi.ip !== 'string' || isIP(wifi.ip) !== 4
    || typeof wifi.ap !== 'boolean' || !integerBetween(wifi.channel, 0, 255) || !integerBetween(wifi.rssi, -128, 127)
    || !integerBetween(wifi.phy, -1, 0x7fffffff) || (wifi.he20 !== undefined && wifi.he20 !== null && typeof wifi.he20 !== 'boolean')) {
    throw new Error('Invalid C5 information response.');
  }
  return { id: info.id, board: info.board, version: info.version, idf: info.idf, protocol: info.protocol,
    maxPayload: info.maxPayload, dapPacket: info.dapPacket, leaseActive: info.leaseActive, allowedPins: info.allowedPins,
    freeHeap: info.freeHeap, minHeap: info.minHeap, otaAvailable: info.otaAvailable, pendingBoot: info.pendingBoot,
    bandStage: info.bandStage, capabilities: [...info.capabilities] as string[], wifi: { ip: wifi.ip, ap: wifi.ap,
      channel: wifi.channel, rssi: wifi.rssi, phy: wifi.phy, he20: wifi.he20 } };
}
function decodeC5Pins(data: Buffer): C5PinConfiguration[] {
  if (data.length !== 48) throw new Error('Invalid C5 pin configuration.');
  return Array.from({ length: 4 }, (_, index) => {
    const offset = index * 12, protocol = data[offset], count = data[offset + 1], hz = data.readUInt32LE(offset + 4);
    const pins = [0, 1, 2, 3].map((pin) => data.readInt8(offset + 8 + pin));
    if (protocol !== index + 1 || count > 4 || data.readUInt16LE(offset + 2) !== 0
      || (count === 0 ? hz !== 0 : hz === 0) || pins.some((pin, pinIndex) => pinIndex < count ? pin < 0 : pin !== -1)) {
      throw new Error('Invalid C5 pin configuration.');
    }
    return { protocol, count, hz, pins };
  });
}
const median = (values: number[]): number => { const sorted = [...values].sort((a, b) => a - b); return sorted[Math.floor(sorted.length / 2)]; };
const scoreBandLink = ({ rssi, loss_permille, rtt_ms }: Pick<C5LinkEstimate, 'rssi' | 'loss_permille' | 'rtt_ms'>): number => (rssi < -90 ? 0 : rssi > -40 ? 100 : 2 * (rssi + 90)) - Math.floor(loss_permille / 10) - (rtt_ms === 0xffff ? 0 : Math.floor(rtt_ms / 5));
function decodeBandScan(data: Buffer): C5ScanSample[] {
  if (data.length < 4) reject(502, 'invalid_wifi_scan', 'C5 returned a truncated Wi-Fi scan.');
  const count = data.readUInt32LE(0);
  if (count > 16 || data.length !== 4 + count * 16) reject(502, 'invalid_wifi_scan', 'C5 returned an invalid Wi-Fi scan length.');
  return Array.from({ length: count }, (_, index) => {
    const offset = 4 + index * 16, bssid = data.subarray(offset, offset + 6).toString('hex');
    const channel = data[offset + 6], rssi = data.readInt8(offset + 7), wifi6 = data[offset + 8], authmode = data[offset + 9], sightings = data[offset + 10];
    const age_ms = data.readUInt32LE(offset + 12);
    if (bssid === '000000000000' || !((channel >= 1 && channel <= 11) || [36, 40, 44, 48].includes(channel))
      || rssi < -110 || rssi > -1 || wifi6 > 1 || authmode > 7 || sightings > 5 || !sightings || data[offset + 11] !== 0 || age_ms > 30000) {
      reject(502, 'invalid_wifi_scan', 'C5 returned an invalid access-point measurement.');
    }
    return { bssid, channel, rssi, wifi6: Boolean(wifi6), authmode, sightings, age_ms };
  });
}
function chooseBandCandidate(first: C5ScanSample[], second: C5ScanSample[], oldA: number, oldB: number): { channel: number; samples: [C5CandidateLink, C5CandidateLink]; score: number } | null {
  const byChannel = new Map<number, C5ScanSample>();
  for (const sample of second) {
    if (!sample.wifi6 || sample.authmode === 0 || sample.sightings < 4 || sample.age_ms > 30000 || sample.channel === oldA || sample.channel === oldB) continue;
    const current = byChannel.get(sample.channel);
    if (!current || sample.rssi > current.rssi) byChannel.set(sample.channel, sample);
  }
  let best: { channel: number; samples: [C5CandidateLink, C5CandidateLink]; score: number } | null = null;
  for (const a of first) {
    const b = byChannel.get(a.channel);
    if (!b || !a.wifi6 || a.sightings < 4 || a.age_ms > 30000 || a.channel === oldA || a.channel === oldB || a.authmode === 0 || b.authmode === 0) continue;
    const samples: [C5CandidateLink, C5CandidateLink] = [a, b].map((sample) => ({ rssi: sample.rssi, loss_permille: (5 - sample.sightings) * 200,
      rtt_ms: 0xffff, samples: 5, age_ms: sample.age_ms })) as [C5CandidateLink, C5CandidateLink];
    const score = Math.min(...samples.map(scoreBandLink));
    if (!best || score > best.score) best = { channel: a.channel, samples, score };
  }
  return best;
}
function bandId(id: bigint): Buffer { const payload = Buffer.alloc(8); payload.writeBigUInt64LE(id); return payload; }
function bandCommit(id: bigint, delay: number): Buffer { const payload = Buffer.alloc(12); payload.writeBigUInt64LE(id); payload.writeUInt32LE(delay, 8); return payload; }
function encodeBandPrepare(id: bigint, channel: number, currentChannel: number, links: [C5LinkEstimate, C5LinkEstimate, C5LinkEstimate, C5LinkEstimate], now: number): Buffer {
  const payload = Buffer.alloc(60); payload.writeBigUInt64LE(id); payload[8] = channel; payload[9] = currentChannel;
  for (let index = 0; index < 4; index++) {
    const link = links[index], offset = 12 + index * 12, measured = link.measured;
    if (measured === undefined) throw new ControlError(409, 'stale_measurement', 'Wi-Fi link measurement timestamp is missing.');
    const age = now - measured;
    if (age < 0 || age > 30000 || link.samples < 5 || link.rssi < -110 || link.rssi > -1
      || link.loss_permille < 0 || link.loss_permille > 1000 || link.rtt_ms < 0 || (link.rtt_ms > 5000 && link.rtt_ms !== 0xffff)) {
      reject(409, 'stale_measurement', 'Wi-Fi link measurements are invalid or older than five seconds.');
    }
    payload.writeInt16LE(link.rssi, offset); payload.writeUInt16LE(link.loss_permille, offset + 2);
    payload.writeUInt16LE(link.rtt_ms, offset + 4); payload.writeUInt16LE(link.samples, offset + 6); payload.writeUInt32LE(age, offset + 8);
  }
  return payload;
}

interface C5ProfileConfig {
  id: string;
  name: string;
  identity?: string;
  credentials: string;
  certificate: string;
  host?: string;
}

function isC5ProfileConfig(value: unknown): value is C5ProfileConfig {
  if (!value || typeof value !== 'object') return false;
  const profile = value as Record<string, unknown>;
  return typeof profile.id === 'string' && typeof profile.name === 'string'
    && typeof profile.credentials === 'string' && typeof profile.certificate === 'string'
    && (profile.identity === undefined || typeof profile.identity === 'string' && /^c5-[a-f0-9]{12}$/.test(profile.identity))
    && (profile.host === undefined || validHost(profile.host));
}

interface C5Credentials { token: string; certificate_sha256: string }

function isC5Credentials(value: unknown): value is C5Credentials {
  if (!value || typeof value !== 'object') return false;
  const credentials = value as Record<string, unknown>;
  return typeof credentials.token === 'string' && /^[a-fA-F0-9]{64}$/.test(credentials.token)
    && typeof credentials.certificate_sha256 === 'string'
    && /^[a-fA-F0-9]{64}$/.test(credentials.certificate_sha256);
}

export function verifyC5CertificateFingerprint(certificate: Uint8Array, expected: string): string {
  const fingerprint = createHash('sha256').update(certificate).digest('hex');
  if (fingerprint !== expected.toLowerCase()) {
    throw new Error('C5 certificate does not match the provisioned certificate identity.');
  }
  return fingerprint;
}

async function readC5File(path: string | URL): Promise<Buffer> {
  const file = await open(path, 'r');
  try {
    const data = Buffer.alloc(65537); let used = 0;
    while (used < data.length) {
      const { bytesRead } = await file.read(data, used, data.length - used, null);
      if (!bytesRead) return data.subarray(0, used);
      used += bytesRead;
    }
    throw new Error('C5 configuration files must not exceed 64 KiB.');
  } finally { await file.close(); }
}

export async function loadC5Profiles(path?: string | URL): Promise<C5Profile[]> {
  const defaultPath = new URL('../../firmware/probe-c5/.local/gateway.json', import.meta.url);
  const explicit = path !== undefined;
  path ??= defaultPath;
  let profiles: unknown;
  try { profiles = JSON.parse((await readC5File(path)).toString('utf8')); }
  catch (error) {
    if (!(error instanceof Error) || !('code' in error) || error.code !== 'ENOENT' || explicit) throw error;
    const device = new URL('../../firmware/probe-c5/.local/device.json', import.meta.url);
    try { await readC5File(device); } catch (missing) { if (missing instanceof Error && 'code' in missing && missing.code === 'ENOENT') return []; throw missing; }
    profiles = [{ id: 'local-c5', name: '本机 C5', credentials: 'device.json', certificate: 'server.crt' }];
  }
  if (!Array.isArray(profiles) || profiles.length > 16) throw new Error('C5 profiles must contain at most 16 devices.');
  const folder = dirname(path instanceof URL ? fileURLToPath(path) : resolve(path));
  const ids = new Set<string>();
  return Promise.all(profiles.map(async (profile) => {
    if (!isC5ProfileConfig(profile) || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/.test(profile.id) || ids.has(profile.id)
      || !text(profile.name.trim(), 64) || !text(profile.credentials, 4096) || !text(profile.certificate, 4096)) {
      throw new Error('Invalid or duplicate C5 profile.');
    }
    ids.add(profile.id);
    const credentials: unknown = JSON.parse((await readC5File(resolve(folder, profile.credentials))).toString('utf8'));
    if (!isC5Credentials(credentials)) {
      throw new Error('C5 credentials contain an invalid token or certificate identity.');
    }
    const certificate = new X509Certificate(await readC5File(resolve(folder, profile.certificate))).raw;
    const fingerprint = verifyC5CertificateFingerprint(certificate, credentials.certificate_sha256);
    return { id: profile.id, name: profile.name.trim(), identity: profile.identity, host: profile.host,
      fingerprint, token: credentials.token, certificate };
  }));
}

export function decodeC5Discovery(data: Buffer, nonce: Buffer, host: string, port: number): C5ScanHint | null {
  if (data.length !== 124 || nonce.length !== 8 || !data.subarray(0, 8).equals(Buffer.from('TBC5HERE'))
    || !data.subarray(8, 16).equals(nonce) || data.readUInt16LE(40) !== 443 || data[42] !== 1 || data[43] > 1
    || isIP(host) !== 4 || port !== 4440) return null;
  const field = (offset: number, length: number): string | null => {
    const bytes = data.subarray(offset, offset + length), end = bytes.indexOf(0);
    if (end < 0 || bytes.subarray(end).some((byte) => byte !== 0) || bytes.subarray(0, end).some((byte) => byte < 0x20 || byte > 0x7e)) return null;
    return bytes.subarray(0, end).toString('ascii');
  };
  const identity = field(16, 24), version = field(76, 32), board = field(108, 16);
  if (!identity || !hardwareIdentity.test(identity) || !version || board !== 'esp32c5-n4') return null;
  return { host, port: 443, identity, fingerprint: data.subarray(44, 76).toString('hex') };
}

export function c5DiscoveryBroadcasts(interfaces = networkInterfaces()): string[] {
  const addresses = new Set<string>();
  for (const entries of Object.values(interfaces)) for (const entry of entries ?? []) {
    if (entry.family !== 'IPv4' || entry.internal || entry.netmask !== '255.255.255.0') continue;
    if (/^192\.168\.(4|137)\./.test(entry.address)) addresses.add(entry.address.replace(/\.\d+$/, '.255'));
  }
  return addresses.size ? [...addresses] : ['192.168.137.255'];
}

export function discoverC5({ broadcast, timeout = 1500 }: { broadcast?: string; timeout?: number } = {}): Promise<C5ScanHint[]> {
  if ((broadcast !== undefined && isIP(broadcast) !== 4) || !integerBetween(timeout, 1, 10000)) return Promise.reject(new TypeError('Invalid C5 discovery address or timeout.'));
  const destinations = broadcast === undefined ? c5DiscoveryBroadcasts() : [broadcast];
  return new Promise<C5ScanHint[]>((resolvePromise, rejectPromise) => {
    const socket = createSocket('udp4'), nonce = randomBytes(8), found = new Map<string, C5ScanHint>();
    let timer: ReturnType<typeof setTimeout> | undefined, complete = false;
    const finish = (error?: Error) => {
      if (complete) return; complete = true; clearTimeout(timer); socket.close();
      if (error) rejectPromise(error); else resolvePromise([...found.values()]);
    };
    socket.once('error', finish);
    socket.on('message', (data, peer) => {
      if (complete || found.size >= 64) return;
      const hint = decodeC5Discovery(data, nonce, peer.address, peer.port);
      if (hint) found.set(peer.address, hint);
    });
    socket.bind(0, '0.0.0.0', () => {
      socket.setBroadcast(true);
      timer = setTimeout(() => finish(), timeout); timer.unref();
      const packet = Buffer.concat([Buffer.from('TBC5DISC'), nonce]);
      let failed = 0;
      for (const destination of destinations) socket.send(packet, 4440, destination, (error) => {
        if (error && ++failed === destinations.length) finish(error);
      });
    });
  });
}

const SESSION_TTL_MS = 60000;
const LEASE_RENEW_INTERVAL_MS = 20000;
const OPERATION_WAIT_MS = 6000;
const FOREGROUND_QUEUE_LIMIT = 8;

interface C5QueuedOperation {
  background: boolean;
  start(): void;
  fail(error: unknown): void;
}

interface C5RunOptions {
  offline?: boolean;
  wait?: boolean;
  background?: boolean;
  signal?: AbortSignal;
}

class RoutedC5Client extends C5Client {
  readonly route: C5RoutedTransport;
  readonly identity: string;

  constructor(profile: C5Profile, route: C5RoutedTransport, identity: string) {
    super({ host: route.name, token: profile.token, certificate: profile.certificate });
    this.route = route; this.identity = identity;
  }

  override async rpc(op: number, payload: Buffer = Buffer.alloc(0), lease = this.lease, signal?: AbortSignal): Promise<Buffer> {
    if (this.closed) throw new ControlError(503, 'p4_device_offline', 'The routed C5 connection is closed; refresh it through the selected P4 route.');
    if (this.busy) throw new ProbeError(3);
    this.busy = true;
    try { return await this.route.rpc(op, payload, lease, signal); }
    finally { this.busy = false; }
  }

  override async info(): Promise<C5DeviceInfo> {
    const info = await super.info();
    if (info.id !== this.identity) reject(409, 'p4_identity_mismatch', 'The selected P4 endpoint does not match this provisioned C5 identity.');
    if (info.wifi.ap !== (this.route.name === 'p4-local')) reject(409, 'p4_route_target_mismatch', 'The selected P4 route does not match the C5 AP/STA role.');
    return info;
  }
}

export class C5Registry {
  readonly records: Map<string, C5DeviceRecord>;
  readonly clientFactory: C5ClientFactory;
  readonly discovery: () => Promise<C5ScanHint[]>;
  readonly now: () => number;
  readonly sleep: (ms: number) => Promise<void>;
  readonly timer: ReturnType<typeof setInterval>;
  closed: boolean;
  lastDiscovery: number;
  discoveryError: string | null = null;
  private refreshing: { automatic: boolean; pending: Promise<C5DeviceSummary[]> } | null = null;
  private readonly background = new Set<string>();
  private readonly identities = new Map<string, string>();
  private readonly queues = new Map<string, C5QueuedOperation[]>();
  private readonly leaseRenewedAt = new Map<string, { sessionId: string; at: number }>();
  private readonly recovery = new Map<string, { failures: number; nextAt: number }>();
  private maintaining: Promise<void> | null = null;

  constructor(profiles: C5Profile[] = [], { clientFactory = (options: C5ClientOptions) => new C5Client(options), discovery = discoverC5, now = Date.now, sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)) }: {
    clientFactory?: C5ClientFactory;
    discovery?: () => Promise<C5ScanHint[]>;
    now?: () => number;
    sleep?: (ms: number) => Promise<void>;
  } = {}) {
    this.records = new Map<string, C5DeviceRecord>(profiles.map((profile) => [profile.id, { id: profile.id, profile, client: null, info: null,
      connected: false, busy: false, session: null, lastSeenAt: null, error: null, ota: null, adapter: null,
      waiter: false, idle: Promise.resolve() }]));
    for (const profile of profiles) {
      const identity = profile.identity ?? (hardwareIdentity.test(profile.id) ? profile.id : undefined);
      if (identity) this.identities.set(profile.id, identity);
    }
    this.clientFactory = clientFactory; this.discovery = discovery; this.now = now; this.sleep = sleep; this.closed = false;
    this.lastDiscovery = -Infinity;
    this.timer = setInterval(() => this.maintain(), 5000); this.timer.unref();
  }
  record(id: string): C5DeviceRecord { const record = this.records.get(id); if (!record) throw new ControlError(404, 'device_not_found', 'C5 device is not configured.'); return record; }
  client(record: C5DeviceRecord): InstanceType<typeof C5Client> {
    if (this.closed) reject(503, 'gateway_stopping', 'Gateway is stopping.');
    if (!record.client) throw new ControlError(503, 'device_offline', 'C5 is offline.');
    return record.client;
  }
  private async readInfo(record: C5DeviceRecord, client = this.client(record)): Promise<C5DeviceInfo> {
    if (this.closed) reject(503, 'gateway_stopping', 'Gateway is stopping.');
    const info = decodeC5Info(await client.info());
    if (this.closed) reject(503, 'gateway_stopping', 'Gateway is stopping.');
    const expected = this.identities.get(record.id);
    if (expected && info.id !== expected) {
      client.close(); record.connected = false; record.error = 'C5 hardware identity does not match this profile.';
      reject(409, 'device_identity_mismatch', 'C5 does not match the provisioned or previously authenticated hardware identity.');
    }
    if ([...this.records.values()].some((other) => other !== record && other.connected && other.info?.id === info.id)) {
      reject(409, 'duplicate_device', 'Another profile already owns this physical C5.');
    }
    this.identities.set(record.id, info.id);
    // Publish the checked identity before yielding to another profile's concurrent probe.
    record.info = info; record.connected = true; this.recovery.delete(record.id);
    return info;
  }
  async selectTransport(id: string, route: C5RoutedTransport | null, sessionId?: string): Promise<void> {
    if (this.closed) reject(503, 'gateway_stopping', 'Gateway is stopping.');
    const record = this.record(id);
    if (sessionId !== undefined) this.owner(record, sessionId);
    if (route && record.routed?.name === route.name && record.routed.connectionId === route.connectionId && record.client && !record.client.closed) return;
    if (!route && !record.routed) return;
    await this.run(id, async (item) => {
      if (sessionId !== undefined) this.owner(item, sessionId);
      else if (item.session && item.session.deadline > this.now() && (item.routed?.name ?? 'wifi') !== (route?.name ?? 'wifi')) {
        reject(409, 'session_expired', 'Provide the active C5 session before changing its transport.');
      }
      if (item.adapter) reject(409, 'adapter_active', 'Stop the active adapter before changing the C5 transport.');
      const identity = this.identities.get(item.id);
      if (route && !identity) reject(409, 'p4_identity_unconfigured', 'Configure the provisioned C5 hardware identity in this profile before selecting a P4 route.');
      const host = item.profile.host ?? item.info?.wifi.ip;
      if (!route && !host) reject(503, 'device_offline', 'The C5 profile has no Wi-Fi host; discover it before selecting Wi-Fi.');
      const next = route ? new RoutedC5Client(item.profile, route, identity!) : this.clientFactory({ ...item.profile, host: host! });
      next.lease = item.client?.lease ?? 0n;
      try {
        const info = await this.readInfo(item, next);
        if (this.closed) reject(503, 'gateway_stopping', 'Gateway is stopping.');
        item.client?.close(); item.client = next; item.routed = route; item.info = info;
        item.connected = true; item.error = null; item.lastSeenAt = new Date(this.now()).toISOString();
      } catch (error) { next.close(); throw error; }
    }, { offline: true });
  }
  list(): C5DeviceSummary[] {
    return [...this.records].map(([id, record]) => ({ id, name: record.profile.name, transport: 'c5',
      host: record.client?.host ?? record.profile.host ?? null, connected: record.connected,
      info: record.info, busy: record.busy, sessionActive: Boolean(record.session), lastSeenAt: record.lastSeenAt,
      error: record.error, ota: record.ota, adapter: record.adapter?.type ?? null }));
  }
  private foregroundWaiting(id: string): boolean { return this.queues.get(id)?.some((operation) => !operation.background) ?? false; }
  private drain(record: C5DeviceRecord): void {
    if (record.busy || this.closed) return;
    const queue = this.queues.get(record.id);
    if (!queue?.length) return;
    const foreground = queue.findIndex((operation) => !operation.background);
    const [operation] = queue.splice(foreground < 0 ? 0 : foreground, 1);
    if (!queue.length) this.queues.delete(record.id);
    record.waiter = this.foregroundWaiting(record.id);
    operation.start();
  }
  async run<T>(id: string, work: (record: C5DeviceRecord) => Promise<T>, options: C5RunOptions = {}): Promise<T> {
    if (this.closed) reject(503, 'gateway_stopping', 'Gateway is stopping.');
    const record = this.record(id);
    if (options.signal?.aborted) throw options.signal.reason ?? new ControlError(409, 'operation_canceled', 'C5 operation was canceled.');
    const queue = this.queues.get(id) ?? [];
    if (record.busy || queue.length) {
      const foreground = queue.filter((operation) => !operation.background).length;
      const background = Boolean(options.background);
      const full = background ? queue.some((operation) => operation.background) : foreground >= FOREGROUND_QUEUE_LIMIT;
      const mayWait = background || options.wait || (this.background.has(id) && foreground === 0);
      if (full || !mayWait) {
        reject(409, 'device_busy', 'C5 already has an operation in progress or its waiting queue is full.');
      }
      const deadline = Date.now() + OPERATION_WAIT_MS;
      return new Promise<T>((resolvePromise, rejectPromise) => {
        const cleanup = () => { clearTimeout(timer); options.signal?.removeEventListener('abort', cancel); };
        const remove = () => {
          const index = queue.indexOf(operation);
          if (index >= 0) queue.splice(index, 1);
          if (!queue.length) this.queues.delete(id);
          record.waiter = this.foregroundWaiting(id);
        };
        const cancel = () => operation.fail(options.signal?.reason ?? new ControlError(409, 'operation_canceled', 'C5 operation was canceled.'));
        const operation: C5QueuedOperation = {
          background,
          start: () => {
            if (Date.now() >= deadline) {
              operation.fail(new ControlError(409, 'device_busy', 'C5 operation did not start within six seconds.'));
              this.drain(record); return;
            }
            cleanup(); void this.execute(record, work, options).then(resolvePromise, (error) => { rejectPromise(error); this.drain(record); });
          },
          fail: (error) => { cleanup(); remove(); rejectPromise(error); },
        };
        const timer = setTimeout(() => operation.fail(new ControlError(409, 'device_busy', 'C5 operation did not start within six seconds.')), OPERATION_WAIT_MS);
        timer.unref();
        queue.push(operation); this.queues.set(id, queue); record.waiter = foreground > 0 || !background;
        options.signal?.addEventListener('abort', cancel, { once: true });
      });
    }
    return this.execute(record, work, options);
  }
  private async execute<T>(record: C5DeviceRecord, work: (record: C5DeviceRecord) => Promise<T>, { offline = false, background = false, signal }: C5RunOptions): Promise<T> {
    if (this.closed) reject(503, 'gateway_stopping', 'Gateway is stopping.');
    if (signal?.aborted) throw signal.reason ?? new ControlError(409, 'operation_canceled', 'C5 operation was canceled.');
    if (record.busy) reject(409, 'device_busy', 'C5 already has an operation in progress.');
    if (!offline && (!record.connected || !record.client)) reject(503, 'device_offline', 'C5 is offline.');
    record.busy = true;
    if (background) this.background.add(record.id);
    record.idle = new Promise<void>((resolve) => { record.releaseIdle = resolve; });
    try { const result = await work(record); if (this.closed) reject(503, 'gateway_stopping', 'Gateway is stopping.'); return result; }
    catch (error) {
      if (error instanceof ProbeError) {
        if (error.status === 4) { record.session = null; if (record.client) record.client.lease = 0n; }
        throw new ControlError(error.status === 3 || error.status === 4 || error.status === 8 || error.status === 9 ? 409 : 422,
          'probe_' + error.status, error.message);
      }
      if (!(error instanceof ControlError)) {
        record.connected = false; record.error = errorMessage(error); record.client?.close();
        throw new ControlError(502, 'probe_transport', errorMessage(error));
      }
      if (record.routed && error.status >= 500) { record.connected = false; record.error = error.message; record.client?.close(); }
      throw error;
    } finally {
      record.busy = false; this.background.delete(record.id); record.releaseIdle?.(); delete record.releaseIdle;
      this.drain(record);
    }
  }
  async runMany<T>(ids: [string, string], work: (records: [C5DeviceRecord, C5DeviceRecord]) => Promise<T>): Promise<T> {
    if (this.closed) reject(503, 'gateway_stopping', 'Gateway is stopping.');
    const records: [C5DeviceRecord, C5DeviceRecord] = [this.record(ids[0]), this.record(ids[1])];
    if (new Set(records).size !== records.length) reject(400, 'duplicate_device', 'Choose two different C5 devices.');
    if (records.some((record) => record.busy || this.queues.get(record.id)?.length)) reject(409, 'device_busy', 'A C5 operation is already in progress or waiting.');
    if (records.some((record) => !record.connected || !record.client)) reject(503, 'device_offline', 'Both C5 devices must be connected.');
    for (const record of records) {
      record.busy = true; let releaseIdle!: () => void; record.idle = new Promise<void>((resolve) => { releaseIdle = resolve; }); record.releaseIdle = releaseIdle;
    }
    try { const result = await work(records); if (this.closed) reject(503, 'gateway_stopping', 'Gateway is stopping.'); return result; }
    finally {
      for (const record of records) { record.busy = false; record.releaseIdle?.(); delete record.releaseIdle; }
      for (const record of records) this.drain(record);
    }
  }
  async probe<T>(record: C5DeviceRecord, work: () => Promise<T>): Promise<T> {
    if (this.closed) reject(503, 'gateway_stopping', 'Gateway is stopping.');
    try { const result = await work(); if (this.closed) reject(503, 'gateway_stopping', 'Gateway is stopping.'); return result; }
    catch (error) {
      if (error instanceof ProbeError) {
        if (error.status === 4) { record.session = null; if (record.client) record.client.lease = 0n; }
        throw new ControlError(error.status === 3 || error.status === 4 || error.status === 8 || error.status === 9 ? 409 : 422,
          'probe_' + error.status, error.message);
      }
      if (!(error instanceof ControlError)) {
        record.connected = false; record.error = errorMessage(error); record.client?.close();
        throw new ControlError(502, 'probe_transport', errorMessage(error));
      }
      throw error;
    }
  }
  async negotiateBand(id: string, sessionId: string, peerId: string, peerSessionId: string): Promise<{ transactionId: string; channel: number; previousChannels: number[]; score: { current: number; candidate: number }; samples: number }> {
    if (typeof peerId !== 'string' || typeof peerSessionId !== 'string' || id === peerId) reject(400, 'invalid_peer', 'Choose a different paired C5 and provide both session IDs.');
    return this.runMany([id, peerId], async ([a, b]) => {
      this.owner(a, sessionId); this.owner(b, peerSessionId);
      for (const record of [a, b]) {
        if (record.adapter) reject(409, 'adapter_active', 'Stop both active adapters before changing Wi-Fi channels.');
        if (!record.info || record.info.wifi?.ap || record.info.wifi?.he20 !== true || record.info.bandStage !== 0) reject(409, 'wifi6_sta_required', 'Both devices must be idle Wi-Fi 6 HE20 stations.');
        if (record.ota?.phase === 1 || record.ota?.phase === 3) reject(409, 'ota_active', 'Finish or abort both OTA jobs before changing Wi-Fi channels.');
      }
      const infoA = a.info, infoB = b.info;
      if (!infoA || !infoB) reject(409, 'wifi_unavailable', 'Both devices need current device information.');
      const oldInfo: [C5DeviceInfo, C5DeviceInfo] = [infoA, infoB];
      if (oldInfo.some((info) => !Number.isInteger(info.wifi.channel) || info.wifi.channel < 1)) reject(409, 'wifi_unavailable', 'Both devices need a current Wi-Fi channel.');
      await Promise.all([a, b].map((record) => this.renewBandLease(record)));
      for (const record of [a, b]) {
        const pins = await this.probe(record, () => this.client(record).rpc(OP.CONFIG));
        if (decodeC5Pins(pins).some((configuration) => configuration.count !== 0)) reject(409, 'device_resources_busy', 'Release SWD and all bus pins on both devices before changing channels.');
      }
      const scans = await Promise.all([a, b].map((record) => this.scanForBand(record)));
      const candidate = chooseBandCandidate(scans[0], scans[1], oldInfo[0].wifi.channel, oldInfo[1].wifi.channel);
      if (!candidate) reject(409, 'no_common_candidate', 'No stable Wi-Fi 6 access point on a better common channel was found.');
      const current = await Promise.all([a, b].map((record) => this.measureCurrentLink(record)));
      const transactionId = randomBytes(8).readBigUInt64LE() || 1n;
      const links = current.map((sample) => ({ ...sample, measured: this.now() }));
      const next: [C5LinkEstimate, C5LinkEstimate] = [
        { ...candidate.samples[0], measured: this.now() - candidate.samples[0].age_ms },
        { ...candidate.samples[1], measured: this.now() - candidate.samples[1].age_ms },
      ];
      const currentScore = Math.min(...links.map((sample) => scoreBandLink(sample)));
      const candidateScore = Math.min(...next.map((sample) => scoreBandLink(sample)));
      if (candidateScore < currentScore + 10) reject(409, 'candidate_not_better', 'The measured candidate does not improve both current links by at least 10 points.');
      const ordered: [
        [C5LinkEstimate, C5LinkEstimate, C5LinkEstimate, C5LinkEstimate],
        [C5LinkEstimate, C5LinkEstimate, C5LinkEstimate, C5LinkEstimate],
      ] = [[links[0], links[1], next[0], next[1]], [links[1], links[0], next[1], next[0]]];
      const confirmed: C5DeviceRecord[] = [];
      const canceled = new Set<C5DeviceRecord>();
      const payloadFor = (index: 0 | 1) => encodeBandPrepare(transactionId, candidate.channel, oldInfo[index].wifi.channel, ordered[index], this.now());
      const cancel = async () => {
        const deadline = Date.now() + 10000; let discoveryAt = Date.now();
        while (canceled.size < 2 && Date.now() < deadline) {
          if (Date.now() - discoveryAt >= 1000) {
            discoveryAt = Date.now();
            const hints = await this.discovery().catch(() => []);
            for (const record of [a, b]) {
              if (record.routed) continue;
              const hint = hints.find((item) => item.identity === record.info?.id && item.fingerprint === record.profile.fingerprint && item.port === 443);
              if (hint && this.client(record).host !== hint.host) this.replaceClient(record, hint.host);
            }
          }
          await Promise.all([a, b].map(async (record, index) => {
            if (canceled.has(record)) return;
            try {
              await this.client(record).rpc(OP.BAND_CANCEL, bandId(transactionId)).catch((error: unknown) => {
                if (!(error instanceof ProbeError) || ![1, 4, 8].includes(error.status)) throw error;
              });
              const info = await this.readInfo(record);
              if (info.bandStage === 0 && info.wifi.channel === oldInfo[index].wifi.channel &&
                  info.wifi.he20 === true && info.wifi.ip !== '0.0.0.0') canceled.add(record);
            } catch (error) {
              if (!(error instanceof ProbeError)) this.replaceClient(record, record.client?.host ?? record.profile.host);
            }
          }));
          if (canceled.size < 2) await this.sleep(150);
        }
        return canceled.size === 2;
      };
      try {
        const prep = await Promise.allSettled(([a, b] as const).map((record, index) => this.probe(record, () => this.client(record).rpc(OP.BAND_PREPARE, payloadFor(index as 0 | 1)))));
        const rejectedPrep = prep.find((result) => result.status === 'rejected');
        if (rejectedPrep) throw rejectedPrep.reason;
        const commits = await Promise.allSettled([a, b].map((record) => this.probe(record, () => this.client(record).rpc(OP.BAND_COMMIT, bandCommit(transactionId, 3000)))));
        const rejectedCommit = commits.find((result) => result.status === 'rejected');
        if (rejectedCommit) throw rejectedCommit.reason;
        const deadline = Date.now() + 12000;
        let discoveryAt = Date.now();
        while (confirmed.length < 2 && Date.now() < deadline) {
          if (Date.now() - discoveryAt >= 1000) {
            discoveryAt = Date.now();
            const hints = await this.discovery().catch(() => []);
            for (const record of [a, b]) {
              if (record.routed) continue;
              const identity = record.info?.id;
              const hint = hints.find((item) => item.identity === identity && item.fingerprint === record.profile.fingerprint && item.port === 443);
              if (hint && this.client(record).host !== hint.host) this.replaceClient(record, hint.host);
            }
          }
          for (const record of [a, b]) {
            if (confirmed.includes(record)) continue;
            try {
              const info = await this.readInfo(record); record.info = info;
              if (info.wifi?.channel === candidate.channel && info.wifi?.he20 === true && info.bandStage === 3) {
                await this.probe(record, () => this.client(record).rpc(OP.BAND_CONFIRM, bandId(transactionId))); confirmed.push(record);
              }
            } catch (error) {
              if (error instanceof ProbeError || error instanceof ControlError) throw error;
              this.replaceClient(record, record.client?.host ?? record.profile.host);
            }
          }
          if (confirmed.length < 2) await this.sleep(150);
        }
        if (confirmed.length !== 2) throw new ControlError(504, 'band_confirm_timeout', 'Both C5 devices did not confirm the new channel in time.');
        const finalized = await Promise.allSettled([a, b].map((record) => this.probe(record, () => this.client(record).rpc(OP.BAND_FINALIZE, bandId(transactionId)))));
        const rejectedFinalize = finalized.find((result) => result.status === 'rejected');
        if (rejectedFinalize) throw rejectedFinalize.reason;
        const infos = await Promise.all([a, b].map((record) => this.probe(record, () => this.readInfo(record))));
        if (infos.some((info) => info.wifi?.channel !== candidate.channel || info.wifi?.he20 !== true || info.bandStage !== 0)) {
          throw new ControlError(502, 'band_finalize_unverified', 'The devices did not both report an idle, verified Wi-Fi 6 link after finalization.');
        }
        for (const [index, record] of [a, b].entries()) record.info = infos[index];
        return { transactionId: transactionId.toString(), channel: candidate.channel, previousChannels: oldInfo.map((info) => info.wifi.channel),
          score: { current: currentScore, candidate: candidateScore }, samples: 5 };
      } catch (error) {
        const compensated = await cancel();
        if (compensated !== true) throw new ControlError(502, 'band_rollback_unconfirmed', 'The operation failed and the Gateway could not verify both devices restored their previous channels; C5 will automatically roll back an unconfirmed switch.');
        throw error;
      }
    });
  }
  async scanForBand(record: C5DeviceRecord): Promise<C5ScanSample[]> {
    const deadline = Date.now() + 30000; let renewAt = Date.now() + 10000;
    while (Date.now() < deadline) {
      try {
        const data = await this.probe(record, () => this.client(record).rpc(OP.WIFI_SCAN));
        return decodeBandScan(data);
      } catch (error) {
        if (!(error instanceof ControlError) || error.code !== 'probe_3') throw error;
        if (Date.now() >= renewAt) { await this.renewBandLease(record); renewAt = Date.now() + 10000; }
        await this.sleep(100);
      }
    }
    return reject(504, 'wifi_scan_timeout', 'Five-sample Wi-Fi scan did not finish within 30 seconds.');
  }
  async measureCurrentLink(record: C5DeviceRecord): Promise<C5LinkEstimate> {
    const values = [], times = []; let lost = 0, renewAt = Date.now() + 10000;
    for (let index = 0; index < 5; index++) {
      if (Date.now() >= renewAt) { await this.renewBandLease(record); renewAt = Date.now() + 10000; }
      const started = performance.now();
      try {
        const info = await this.probe(record, () => this.readInfo(record));
        const elapsed = Math.round(performance.now() - started);
        if (info.wifi?.ap || info.wifi?.he20 !== true || !Number.isInteger(info.wifi.rssi) || info.wifi.rssi < -110 || info.wifi.rssi > -1 || elapsed > 5000) {
          reject(409, 'wifi6_measurement_invalid', 'Current-link samples must come from a live Wi-Fi 6 HE20 station.');
        }
        values.push({ rssi: info.wifi.rssi, rtt_ms: elapsed }); record.info = info;
      } catch (error) {
        if (!(error instanceof ControlError) || error.code !== 'probe_transport') throw error;
        lost++;
        this.replaceClient(record, record.client?.host ?? record.profile.host);
      }
      times.push(this.now());
    }
      const firstMeasured = times[0], lastMeasured = times.at(-1);
      if (firstMeasured === undefined || lastMeasured === undefined || lastMeasured - firstMeasured > 5000) reject(409, 'stale_measurement', 'Current-link measurements exceeded the five-second freshness window.');
    if (values.length < 4) reject(409, 'wifi_link_unstable', 'Fewer than four of five current-link probes succeeded.');
    return { rssi: median(values.map((sample) => sample.rssi)), loss_permille: Math.ceil(lost * 1000 / 5),
      rtt_ms: median(values.map((sample) => sample.rtt_ms)), samples: 5, measured: times.at(-1) };
  }
  replaceClient(record: C5DeviceRecord, host: string | undefined): void {
    if (this.closed) reject(503, 'gateway_stopping', 'Gateway is stopping.');
    if (!record.routed && !host) reject(503, 'device_offline', 'C5 has no discovered host.');
    const lease = record.client?.lease ?? 0n; record.client?.close();
    const client = record.routed ? new RoutedC5Client(record.profile, record.routed,
      record.client instanceof RoutedC5Client ? record.client.identity : record.profile.identity ?? record.info!.id)
      : this.clientFactory({ ...record.profile, host: host! });
    client.lease = lease; record.client = client;
    record.connected = true; record.error = null;
  }
  async renewBandLease(record: C5DeviceRecord): Promise<void> {
    const session = record.session;
    if (!session) reject(409, 'session_expired', 'C5 session is missing or expired.');
    await this.renewOwned(record, session.id);
  }
  private async refreshWifi(record: C5DeviceRecord, hints: C5ScanHint[]): Promise<C5DeviceInfo> {
    if (record.routed) reject(409, 'device_route_changed', 'C5 transport changed while waiting to refresh.');
    const candidates = [record.client?.host ?? record.profile.host, ...hints
      .filter((hint) => hint.fingerprint === record.profile.fingerprint && hint.port === 443
        && (!this.identities.has(record.id) || hint.identity === this.identities.get(record.id))).map((hint) => hint.host)]
      .filter((host, index, all): host is string => validHost(host) && all.indexOf(host) === index).slice(0, 3);
    let lastError;
    for (const host of candidates) {
      let client = record.client;
      if (!client || client.closed || client.host !== host) {
        const lease = client?.lease ?? 0n; client?.close();
        client = this.clientFactory({ ...record.profile, host }); client.lease = lease; record.client = client;
      }
      try {
        const info = await this.readInfo(record, client);
        record.error = null;
        record.lastSeenAt = new Date(this.now()).toISOString();
        return info;
      } catch (error) {
        client.close(); record.connected = false; record.error = errorMessage(error); lastError = error;
        if (this.closed) throw error;
      }
    }
    if (lastError !== undefined) throw lastError;
    record.connected = false;
    record.error = '未发现匹配设备；请确认热点以 Wi-Fi 6 工作。';
    reject(503, 'device_offline', record.error);
  }
  async refresh(automatic = false): Promise<C5DeviceSummary[]> {
    if (this.closed) return this.list();
    if (this.refreshing) {
      const active = this.refreshing;
      return !automatic && active.automatic ? active.pending.then(() => this.refresh()) : active.pending;
    }
    const records = [...this.records].filter(([id, record]) => !record.busy && !this.queues.get(id)?.length
      && (!automatic || (!record.connected && (this.recovery.get(id)?.nextAt ?? -Infinity) <= this.now())));
    if (!records.length) return this.list();
    const pending = (async () => {
      this.discoveryError = null;
      this.lastDiscovery = this.now();
      const hints = records.some(([, record]) => !record.routed) ? await this.discovery().catch((error: unknown) => { this.discoveryError = errorMessage(error); return []; }) : [];
      if (this.closed) return this.list();
      await Promise.allSettled(records.map(async ([id, record]) => {
        if (record.busy) return;
        try {
          if (record.routed) {
            await this.run(id, async (item) => {
              if (!item.client || item.client.closed) {
                const next = new RoutedC5Client(item.profile, item.routed!, this.identities.get(item.id)!);
                next.lease = item.client?.lease ?? 0n; item.client = next;
              }
              await this.readInfo(item); item.error = null;
              item.lastSeenAt = new Date(this.now()).toISOString();
            }, { offline: true, background: true });
            return;
          }
          await this.run(id, (item) => this.refreshWifi(item, hints), { offline: true, background: true });
        } finally {
          if (record.connected) this.recovery.delete(id);
          else if (!this.closed) {
            const failures = Math.min((this.recovery.get(id)?.failures ?? 0) + 1, 3);
            this.recovery.set(id, { failures, nextAt: this.now() + 15000 * 2 ** (failures - 1) });
          }
        }
      }));
      return this.list();
    })().finally(() => { this.refreshing = null; });
    this.refreshing = { automatic, pending };
    return pending;
  }
  owner(record: C5DeviceRecord, sessionId: string): C5Session {
    const session = record.session;
    if (!session || session.id !== sessionId || session.deadline <= this.now()) {
      const error = new ControlError(409, 'session_expired', 'C5 session is missing, expired, or belongs to another owner.');
      error.sessionReason = !session ? 'missing' : session.id !== sessionId ? 'owner_mismatch' : 'expired';
      throw error;
    }
    return session;
  }
  private async keepLease(record: C5DeviceRecord, sessionId: string, transport?: C5RpcTransport, signal?: AbortSignal): Promise<C5Session> {
    const session = this.owner(record, sessionId);
    const client = this.client(record);
    const rpc = transport ?? (client instanceof RoutedC5Client ? client.rpc.bind(client) : undefined);
    if (rpc) {
      const payload = Buffer.alloc(4); payload.writeUInt32LE(SESSION_TTL_MS);
      await this.probe(record, async () => { await rpc(OP.RENEW, payload, client.lease, signal); });
    } else await this.probe(record, () => client.renew(SESSION_TTL_MS));
    this.owner(record, sessionId);
    this.leaseRenewedAt.set(record.id, { sessionId, at: this.now() });
    return session;
  }
  async renewOwned(record: C5DeviceRecord, sessionId: string, transport?: C5RpcTransport): Promise<C5Session> {
    const session = await this.keepLease(record, sessionId, transport);
    session.deadline = this.now() + SESSION_TTL_MS;
    return { ...session };
  }
  async acquire(id: string): Promise<C5Session> {
    return this.run(id, async (record) => {
      if (record.session) reject(409, 'session_busy', 'C5 already has an active session.');
      await this.client(record).acquire(SESSION_TTL_MS);
      record.session = { id: randomUUID(), deviceId: id, deadline: this.now() + SESSION_TTL_MS };
      this.leaseRenewedAt.set(id, { sessionId: record.session.id, at: this.now() });
      return { ...record.session };
    });
  }
  session(id: string, sessionId: string): C5Session { const record = this.record(id); return { ...this.owner(record, sessionId) }; }
  async renew(id: string, sessionId: string): Promise<C5Session> {
    return this.run(id, (record) => this.renewOwned(record, sessionId), { wait: true });
  }
  async release(id: string, sessionId: string): Promise<{ released: true }> {
    return this.run(id, async (record) => {
      this.owner(record, sessionId); await this.client(record).release(); record.session = null; return { released: true };
    });
  }
  async command(id: string, sessionId: string, op: number, payload: Buffer = Buffer.alloc(0), { adapter = null, wait = false, transport }: { adapter?: C5AdapterEntry | null; wait?: boolean; transport?: C5RpcTransport } = {}): Promise<Buffer> {
    return this.run(id, async (record) => {
      this.owner(record, sessionId);
      if (adapter && record.adapter !== adapter) reject(409, 'adapter_stopped', 'The C5 adapter no longer owns this device.');
      if (record.adapter && record.adapter !== adapter && !new Set<number>([OP.OTA_STATUS, OP.CONFIG, OP.WIFI_SCAN]).has(op)) {
        reject(409, 'adapter_active', 'Stop the active adapter before changing device resources.');
      }
      const renewed = this.leaseRenewedAt.get(id);
      if (!renewed || renewed.sessionId !== sessionId || this.now() - renewed.at >= LEASE_RENEW_INTERVAL_MS) {
        await this.keepLease(record, sessionId, transport, adapter?.controller.signal);
      }
      this.owner(record, sessionId);
      if (adapter?.controller.signal.aborted) throw adapter.controller.signal.reason ?? new ControlError(409, 'adapter_stopped', 'The C5 adapter was stopped.');
      const client = this.client(record);
      const signal = adapter?.controller.signal;
      const data = transport ? await transport(op, payload, client.lease, signal)
        : client instanceof RoutedC5Client ? await client.rpc(op, payload, client.lease, signal) : await client.rpc(op, payload);
      if (this.closed) reject(503, 'gateway_stopping', 'Gateway is stopping.');
      switch (op) {
        case OP.CONFIG: decodeC5Pins(data); break;
        case OP.PINS:
        case OP.BOOT_CONFIRM:
        case OP.REBOOT:
        case OP.OTA_ABORT:
        case OP.OTA_ACTIVATE:
          if (data.length !== 0) throw new Error('Invalid C5 acknowledgement.');
          break;
        case OP.DAP:
          if (data.length < 1 || data.length > 1024) throw new Error('Invalid C5 DAP response length.');
          break;
        case OP.BUS:
          if (payload.length < 12 || data.length > payload.readUInt16LE(6)) throw new Error('Invalid C5 bus response length.');
          break;
        case OP.TARGET_INFO: decodeTargetInfo(data); break;
        case OP.TARGET_OTA_STATUS:
        case OP.TARGET_OTA_ACTIVATE:
        case OP.TARGET_OTA_ABORT:
          decodeTargetOta(data); break;
      }
      record.lastSeenAt = new Date(this.now()).toISOString();
      if (op === OP.OTA_STATUS) record.ota = decodeC5Ota(data);
      else if (op === OP.OTA_ABORT) record.ota = { jobId: '0', phase: 0, received: 0, checkpoint: 0, total: 0, pendingBoot: false };
      else if (op === OP.OTA_ACTIVATE && payload.length === 8 && record.ota?.jobId === payload.readBigUInt64LE().toString()) {
        record.ota = { ...record.ota, phase: 3, pendingBoot: false };
      }
      return data;
    }, { wait, signal: adapter?.controller.signal });
  }
  async status(id: string, reconnectWifi = false): Promise<{ info: C5DeviceInfo; ota: C5OtaState; pins: C5PinConfiguration[] }> {
    return this.run(id, async (record) => {
      if (reconnectWifi && record.routed) reject(409, 'device_route_changed', 'C5 transport changed while waiting to refresh.');
      const info = reconnectWifi && (!record.connected || !record.client || record.client.closed)
        ? await this.refreshWifi(record, await this.discovery().catch(() => []))
        : await this.readInfo(record);
      record.ota = decodeC5Ota(await this.client(record).rpc(OP.OTA_STATUS, Buffer.alloc(0), 0n));
      if (this.closed) reject(503, 'gateway_stopping', 'Gateway is stopping.');
      const data = await this.client(record).rpc(OP.CONFIG, Buffer.alloc(0), 0n);
      const pins = decodeC5Pins(data);
      record.lastSeenAt = new Date(this.now()).toISOString();
      return { info, ota: record.ota, pins };
    }, { wait: true, offline: reconnectWifi });
  }
  async maintain(): Promise<void> {
    if (this.closed) return;
    if (this.maintaining) return this.maintaining;
    this.maintaining = (async () => {
      await Promise.allSettled([...this.records].map(async ([id, record]) => {
        if (!record.connected) {
          if (record.session && record.session.deadline <= this.now()) { record.session = null; if (record.client) record.client.lease = 0n; }
          return;
        }
        await this.run(id, async (item) => {
          const client = this.client(item);
          if (item.session) {
            if (item.session.deadline <= this.now()) {
              try { await client.release(); } finally { item.session = null; }
            } else await this.keepLease(item, item.session.id);
          }
          if (this.foregroundWaiting(id)) return;
          const info = await this.readInfo(item, client);
          item.lastSeenAt = new Date(this.now()).toISOString();
          if (!this.foregroundWaiting(id) && (!item.ota || info.pendingBoot || item.ota.phase === 3)) {
            item.ota = decodeC5Ota(await this.client(item).rpc(OP.OTA_STATUS, Buffer.alloc(0), 0n));
          }
        }, { background: true });
      }));
      if (!this.closed && this.now() - this.lastDiscovery >= 15000 && [...this.records.values()].some((record) => !record.connected)) await this.refresh(true);
    })().finally(() => { this.maintaining = null; });
    return this.maintaining;
  }
  close(): void {
    this.closed = true; clearInterval(this.timer);
    for (const queue of this.queues.values()) for (const operation of [...queue]) operation.fail(new ControlError(503, 'gateway_stopping', 'Gateway is stopping.'));
    this.queues.clear();
    for (const record of this.records.values()) { record.waiter = false; record.connected = false; record.client?.close(); }
  }
}
