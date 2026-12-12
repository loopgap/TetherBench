import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { C5Registry, c5DiscoveryBroadcasts, decodeC5Discovery, decodeC5Ota, discoverC5, loadC5Profiles } from '../apps/gateway/c5.ts';
import type { C5ClientOptions, C5DeviceInfo, C5Profile } from '../apps/gateway/c5.ts';
import { C5Client, OP } from '../firmware/probe-c5/tools/client.ts';

const identity = 'c5-001122334455';
test('discovery reaches both supported hotspot subnets without broadcasting on unrelated LANs', () => {
  const nic = (address: string) => ({ address, family: 'IPv4' as const, netmask: '255.255.255.0', internal: false, mac: '', cidr: null });
  assert.deepEqual(c5DiscoveryBroadcasts({ WLAN: [nic('192.168.4.3')] }), ['192.168.4.255']);
  assert.deepEqual(c5DiscoveryBroadcasts({ WLAN: [nic('192.168.4.3'), nic('192.168.4.4')],
    hotspot: [nic('192.168.137.1')], unrelated: [nic('192.168.31.153')] }), ['192.168.4.255', '192.168.137.255']);
  assert.deepEqual(c5DiscoveryBroadcasts({}), ['192.168.137.255']);
});
function deviceInfo(): C5DeviceInfo {
  return { id: identity, board: 'esp32c5-n4', version: 'test', idf: '6.1.1', protocol: 1, maxPayload: 4096,
    dapPacket: 1024, leaseActive: false, allowedPins: 0, freeHeap: 1000, minHeap: 900, otaAvailable: true,
    pendingBoot: false, bandStage: 0, capabilities: ['cmsis-dap-swd'],
    wifi: { ip: '192.168.4.2', ap: false, channel: 36, rssi: -40, phy: 6, he20: true } };
}
function emptyPins(): Buffer {
  const data = Buffer.alloc(48);
  for (let index = 0; index < 4; index++) { data[index * 12] = index + 1; data.fill(0xff, index * 12 + 8, index * 12 + 12); }
  return data;
}
function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}
function fixture({ pinned = true, profiles = 1 }: { pinned?: boolean; profiles?: number } = {}) {
  const credentials: C5Profile[] = Array.from({ length: profiles }, (_, index) => ({ id: `probe-${index}`, name: 'C5',
    identity: pinned ? identity : undefined, host: `192.168.4.${index + 2}`, fingerprint: 'a'.repeat(64),
    token: 'b'.repeat(64), certificate: Buffer.from('provisioned test certificate') }));
  const state = { info: deviceInfo() as unknown, pins: emptyPins(), ota: Buffer.alloc(28), reply: Buffer.alloc(0),
    calls: [] as number[], options: [] as C5ClientOptions[], infoGate: null as Promise<void> | null,
    rpcGate: null as Promise<void> | null, infoStarted: () => {}, rpcStarted: () => {}, closed: 0 };
  const registry = new C5Registry(credentials, { discovery: async () => [], clientFactory: (options) => {
    state.options.push(options);
    return { host: options.host, closed: false, lease: 0n,
      close(this: { closed: boolean }) { if (this.closed) return; this.closed = true; state.closed++; },
      async info() { state.infoStarted(); if (state.infoGate) await state.infoGate; return state.info; },
      async acquire(this: { lease: bigint }) { this.lease = 42n; }, async renew() {}, async release(this: { lease: bigint }) { this.lease = 0n; },
      async rpc(op: number) {
        state.calls.push(op); state.rpcStarted(); if (state.rpcGate) await state.rpcGate;
        return op === OP.CONFIG ? state.pins : op === OP.OTA_STATUS ? state.ota : state.reply;
      },
    } as unknown as C5Client;
  } });
  return { registry, state, profile: credentials[0] };
}

test('C5 discovery accepts only the exact bounded wire contract, not ASCII aliases or hidden fields', () => {
  const nonce = Buffer.from('12345678'), data = Buffer.alloc(124);
  data.write('TBC5HERE'); nonce.copy(data, 8); data.write(identity, 16); data.writeUInt16LE(443, 40);
  data[42] = 1; data.fill(0xaa, 44, 76); data.write('0.0.1-alpha', 76); data.write('esp32c5-n4', 108);
  assert.deepEqual(decodeC5Discovery(data, nonce, '192.168.4.2', 4440), {
    host: '192.168.4.2', port: 443, identity, fingerprint: 'aa'.repeat(32),
  });
  const mutations: Array<(wire: Buffer) => void> = [
    (wire) => { wire[0] |= 0x80; }, (wire) => { wire[16] |= 0x80; },
    (wire) => { wire[39] = 1; }, (wire) => { wire[42] = 2; }, (wire) => { wire[43] = 2; },
    (wire) => { wire.writeUInt16LE(80, 40); }, (wire) => { wire.fill(0x61, 76, 108); },
    (wire) => { wire[107] = 1; }, (wire) => { wire.write('esp32p4', 108); },
  ];
  for (const mutate of mutations) {
    const invalid = Buffer.from(data); mutate(invalid);
    assert.equal(decodeC5Discovery(invalid, nonce, '192.168.4.2', 4440), null);
  }
  for (const wire of [data.subarray(0, 123), Buffer.concat([data, Buffer.from([0])])]) {
    assert.equal(decodeC5Discovery(wire, nonce, '192.168.4.2', 4440), null);
  }
  assert.equal(decodeC5Discovery(data, Buffer.alloc(8), '192.168.4.2', 4440), null);
  assert.equal(decodeC5Discovery(data, nonce, 'http://192.168.4.2', 4440), null);
  assert.equal(decodeC5Discovery(data, nonce, '192.168.4.2', 1234), null);
});

test('invalid discovery parameters fail before opening a socket', async () => {
  for (const timeout of [0, -1, NaN, Infinity, 10001, 0.5]) await assert.rejects(discoverC5({ timeout }), TypeError);
  await assert.rejects(discoverC5({ broadcast: 'localhost' }), TypeError);
});

test('C5 profile files bound reads and reject URL, whitespace and control characters as hosts', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'tetherbench-c5-profile-')), path = join(directory, 'gateway.json');
  try {
    for (const host of ['', ' ', 'example.com\n', 'http://192.168.4.2', '192.168.4.2:443', 'user@example.com', '-invalid.local']) {
      await writeFile(path, JSON.stringify([{ id: 'probe', name: 'C5', credentials: 'unused.json', certificate: 'unused.crt', host }]));
      await assert.rejects(loadC5Profiles(path), /Invalid or duplicate C5 profile/);
    }
    await writeFile(path, '[]' + ' '.repeat(65534));
    assert.deepEqual(await loadC5Profiles(path), []);
    await writeFile(path, '[]' + ' '.repeat(65535));
    await assert.rejects(loadC5Profiles(path), /64 KiB/);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('a Wi-Fi profile cannot accept an INFO identity other than its explicit hardware pin', async () => {
  const { registry, state, profile } = fixture();
  try {
    state.info = { ...deviceInfo(), id: 'c5-ffffffffffff' };
    await registry.refresh();
    assert.equal(registry.record('probe-0').connected, false); assert.equal(registry.record('probe-0').info, null);
    assert.equal(state.closed, 1); assert.deepEqual(state.calls, []);
    assert.equal(profile.identity, identity); assert.equal(profile.fingerprint, 'a'.repeat(64));
    assert.equal(state.options[0].fingerprint, profile.fingerprint); assert.equal(state.options[0].certificate, profile.certificate);
  } finally { registry.close(); }
});

test('discovery cannot replace the provisioned certificate pin or explicit hardware identity', async () => {
  let created = 0;
  const profile: C5Profile = { id: 'probe', name: 'C5', identity, fingerprint: 'a'.repeat(64), token: 'b'.repeat(64), certificate: Buffer.from('test certificate') };
  const registry = new C5Registry([profile], { discovery: async () => [
    { host: '192.168.4.2', port: 443, identity, fingerprint: 'f'.repeat(64) },
    { host: '192.168.4.3', port: 443, identity: 'c5-ffffffffffff', fingerprint: profile.fingerprint },
  ], clientFactory() { created++; throw new Error('Untrusted hint must not connect.'); } });
  try {
    await registry.refresh(); assert.equal(created, 0); assert.equal(profile.fingerprint, 'a'.repeat(64));
    assert.equal(profile.identity, identity); assert.equal(registry.record('probe').info, null);
  } finally { registry.close(); }
});

test('a learned C5 identity cannot drift through status, maintenance or refresh', async () => {
  for (const operation of ['status', 'maintain', 'refresh'] as const) {
    const { registry, state } = fixture({ pinned: false });
    try {
      await registry.refresh(); const original = registry.record('probe-0').info;
      state.info = { ...deviceInfo(), id: 'c5-ffffffffffff' };
      if (operation === 'status') await assert.rejects(registry.status('probe-0'), { code: 'device_identity_mismatch' });
      else await registry[operation]();
      assert.equal(registry.record('probe-0').connected, false); assert.equal(registry.record('probe-0').info, original);
      assert.deepEqual(state.calls, []);
      state.info = deviceInfo(); await registry.refresh(); assert.equal(registry.record('probe-0').connected, true);
    } finally { registry.close(); }
  }
});

test('concurrent discovery probes cannot publish one physical C5 under two profiles', async () => {
  const { registry } = fixture({ pinned: false, profiles: 2 });
  try {
    await registry.refresh();
    assert.equal(registry.list().filter((record) => record.connected).length, 1);
    assert.equal(registry.list().filter((record) => record.info !== null).length, 1);
  } finally { registry.close(); }
});

test('malformed INFO cannot enter summaries even when the upstream transport is authenticated', async () => {
  const mutations: Array<(info: Record<string, any>) => void> = [
    (info) => { info.capabilities = [1]; }, (info) => { info.capabilities = Array(65).fill('uart'); },
    (info) => { info.capabilities = ['uart\u0000hidden']; }, (info) => { info.version = 'x'.repeat(33); },
    (info) => { info.allowedPins = -1; }, (info) => { info.freeHeap = NaN; },
    (info) => { info.bandStage = 5; }, (info) => { info.wifi.he20 = 'true'; },
    (info) => { info.wifi.channel = 36.5; }, (info) => { info.wifi.phy = -2; },
    (info) => { info.wifi.rssi = -129; }, (info) => { info.wifi.ip = 'http://192.168.4.2'; },
  ];
  for (const mutate of mutations) {
    const { registry, state } = fixture();
    try {
      const info = deviceInfo(); mutate(info); state.info = info; await registry.refresh();
      assert.equal(registry.record('probe-0').info, null); assert.equal(registry.record('probe-0').connected, false);
      assert.match(registry.record('probe-0').error!, /Invalid C5 information/);
    } finally { registry.close(); }
  }
});

test('INFO publishes only defined fields and keeps later upstream mutations out of cached state', async () => {
  const { registry, state } = fixture();
  try {
    const info = { ...deviceInfo(), token: 'untrusted extra field' }; state.info = info;
    await registry.refresh(); info.wifi.ip = 'malicious'; info.capabilities.push('changed');
    const cached = registry.record('probe-0').info!;
    assert.equal(cached.wifi.ip, '192.168.4.2'); assert.deepEqual(cached.capabilities, ['cmsis-dap-swd']);
    assert.equal(JSON.stringify(registry.list()).includes('untrusted extra field'), false);
  } finally { registry.close(); }
});

test('CONFIG validates record order, reserved fields and inactive slots without enforcing board policy', async () => {
  for (const mutate of [
    (data: Buffer) => { data[0] = 4; }, (data: Buffer) => { data[2] = 1; },
    (data: Buffer) => { data[1] = 5; }, (data: Buffer) => { data[8] = 0; },
    (data: Buffer) => { data.writeUInt32LE(1000, 4); },
    (data: Buffer) => { data[1] = 2; data.writeUInt32LE(1000, 4); },
  ]) {
    const { registry, state } = fixture();
    try {
      await registry.refresh(); mutate(state.pins);
      await assert.rejects(registry.status('probe-0'), { code: 'probe_transport' });
      assert.equal(registry.record('probe-0').connected, false);
    } finally { registry.close(); }
  }
  const { registry, state } = fixture();
  try {
    await registry.refresh(); state.pins[1] = 2; state.pins.writeUInt32LE(1000, 4); state.pins[8] = 2; state.pins[9] = 3;
    assert.equal((await registry.status('probe-0')).pins[0].count, 2);
  } finally { registry.close(); }
});

test('OTA non-empty states require a job and image, and malformed acknowledgements cannot publish success', async () => {
  for (const missing of ['job', 'total']) {
    const data = Buffer.alloc(28); data.writeUInt32LE(1, 8);
    if (missing !== 'job') data.writeBigUInt64LE(1n);
    if (missing !== 'total') data.writeUInt32LE(1000, 20);
    assert.throws(() => decodeC5Ota(data), /Invalid C5 OTA/);
  }
  for (const phase of [2, 3, 4]) {
    const data = Buffer.alloc(28); data.writeBigUInt64LE(42n); data.writeUInt32LE(phase, 8);
    data.writeUInt32LE(1000, 12); data.writeUInt32LE(1000, 20);
    assert.throws(() => decodeC5Ota(data), /Invalid C5 OTA completion/);
    data.writeUInt32LE(1000, 16); assert.equal(decodeC5Ota(data).phase, phase);
  }
  const { registry, state } = fixture();
  try {
    await registry.refresh(); const session = await registry.acquire('probe-0');
    const previous = { jobId: '42', phase: 2, received: 1000, checkpoint: 1000, total: 1000, pendingBoot: false };
    registry.record('probe-0').ota = previous; state.reply = Buffer.from([0]);
    const job = Buffer.alloc(8); job.writeBigUInt64LE(42n);
    await assert.rejects(registry.command('probe-0', session.id, OP.OTA_ACTIVATE, job), { code: 'probe_transport' });
    assert.equal(registry.record('probe-0').ota, previous); assert.deepEqual(state.calls, [OP.OTA_ACTIVATE]);
  } finally { registry.close(); }
});

test('close while INFO is in flight prevents subsequent status RPCs and transport replacement', async () => {
  const { registry, state } = fixture();
  try {
    await registry.refresh(); const gate = deferred(), entered = deferred();
    state.infoGate = gate.promise; state.infoStarted = () => entered.resolve();
    const pending = registry.status('probe-0'); await entered.promise;
    registry.close(); gate.resolve();
    await assert.rejects(pending, { code: 'gateway_stopping' });
    assert.deepEqual(state.calls, []); assert.equal(registry.record('probe-0').connected, false);
    await assert.rejects(registry.selectTransport('probe-0', null), { code: 'gateway_stopping' });
    assert.throws(() => registry.replaceClient(registry.record('probe-0'), '192.168.4.2'), { code: 'gateway_stopping' });
    assert.equal(state.options.length, 1);
  } finally { registry.close(); }
});

test('an in-flight write at close is reported once and never replayed', async () => {
  const { registry, state } = fixture();
  try {
    await registry.refresh(); const session = await registry.acquire('probe-0'), gate = deferred(), entered = deferred();
    state.rpcGate = gate.promise; state.rpcStarted = () => entered.resolve();
    const pending = registry.command('probe-0', session.id, OP.DAP, Buffer.from([0, 0xf0]));
    await entered.promise; registry.close(); gate.resolve();
    await assert.rejects(pending, { code: 'gateway_stopping' });
    assert.deepEqual(state.calls, [OP.DAP]); assert.equal(state.options.length, 1);
  } finally { registry.close(); }
});

test('a discovery response arriving after close does not create a client', async () => {
  const discovery = deferred<[]>(); let created = 0;
  const registry = new C5Registry([{ id: 'probe', name: 'C5', fingerprint: 'a'.repeat(64), token: 'b'.repeat(64), certificate: Buffer.from('test') }], {
    discovery: () => discovery.promise, clientFactory() { created++; throw new Error('must not connect'); },
  });
  const pending = registry.refresh(); registry.close(); discovery.resolve([]); await pending;
  assert.equal(created, 0); assert.equal(registry.list()[0].connected, false);
});

test('closing an in-flight refresh stops the remaining discovery candidates', async () => {
  const gate = deferred(), entered = deferred(); let created = 0;
  const profile: C5Profile = { id: 'probe', name: 'C5', identity, host: '192.168.4.2', fingerprint: 'a'.repeat(64),
    token: 'b'.repeat(64), certificate: Buffer.from('test certificate') };
  const registry = new C5Registry([profile], {
    discovery: async () => [{ host: '192.168.4.3', port: 443, identity, fingerprint: profile.fingerprint }],
    clientFactory(options) {
      created++;
      return { host: options.host, lease: 0n, close() {}, async info() { entered.resolve(); await gate.promise; return deviceInfo(); } } as unknown as C5Client;
    },
  });
  const pending = registry.refresh(); await entered.promise; registry.close(); gate.resolve(); await pending;
  assert.equal(created, 1); assert.equal(registry.list()[0].connected, false);
});

test('transport selection rechecks the session after waiting for background work', async () => {
  for (const mutation of ['expired', 'replaced'] as const) {
    const { registry, state } = fixture(); let routed = 0;
    try {
      await registry.refresh(); const session = await registry.acquire('probe-0'), gate = deferred();
      const held = registry.run('probe-0', () => gate.promise, { background: true });
      const selected = registry.selectTransport('probe-0', { name: 'p4-peer', connectionId: 1, rpc: async () => {
        routed++; return Buffer.from(JSON.stringify(deviceInfo()));
      } }, session.id);
      const rejected = assert.rejects(selected, { code: 'session_expired' });
      assert.equal(registry.record('probe-0').waiter, true);
      if (mutation === 'expired') registry.record('probe-0').session!.deadline = 0;
      else registry.record('probe-0').session = { ...session, id: 'replacement-owner' };
      gate.resolve(); await held; await rejected;
      assert.equal(routed, 0); assert.equal(state.options.length, 1); assert.equal(state.closed, 0);
    } finally { registry.close(); }
  }
});

test('transport selection cannot bypass a new session appearing while it waits', async () => {
  const { registry } = fixture(); let routed = 0;
  try {
    await registry.refresh(); const gate = deferred();
    const held = registry.run('probe-0', () => gate.promise, { background: true });
    const selected = registry.selectTransport('probe-0', { name: 'p4-peer', connectionId: 1, rpc: async () => {
      routed++; return Buffer.from(JSON.stringify(deviceInfo()));
    } });
    const rejected = assert.rejects(selected, { code: 'session_expired' });
    registry.record('probe-0').session = { id: 'new-owner', deviceId: 'probe-0', deadline: Date.now() + 60000 };
    gate.resolve(); await held; await rejected; assert.equal(routed, 0);
    await assert.rejects(registry.selectTransport('probe-0', null, 'wrong-owner'), { code: 'session_expired' });
  } finally { registry.close(); }
});

test('empty-ACK commands reject extra bytes before reporting success', async () => {
  for (const op of [OP.PINS, OP.BOOT_CONFIRM, OP.REBOOT, OP.OTA_ABORT, OP.OTA_ACTIVATE]) {
    const { registry, state } = fixture();
    try {
      await registry.refresh(); const session = await registry.acquire('probe-0');
      const payload = op === OP.PINS ? emptyPins().subarray(0, 12)
        : op === OP.OTA_ABORT || op === OP.OTA_ACTIVATE ? Buffer.alloc(8) : Buffer.alloc(0);
      if (payload.length === 8) payload.writeBigUInt64LE(42n);
      assert.equal((await registry.command('probe-0', session.id, op, payload)).length, 0);
      state.reply = Buffer.from([0]);
      await assert.rejects(registry.command('probe-0', session.id, op, payload), { status: 502, code: 'probe_transport' });
      assert.equal(registry.record('probe-0').connected, false); assert.equal(state.closed, 1);
      assert.deepEqual(state.calls, [op, op]); assert.equal(state.options.length, 1);
    } finally { registry.close(); }
  }
});

test('DAP responses enforce the packet length without interpreting Arm commands', async () => {
  for (const length of [0, 1025]) {
    const { registry, state } = fixture();
    try {
      await registry.refresh(); const session = await registry.acquire('probe-0'); state.reply = Buffer.alloc(length);
      await assert.rejects(registry.command('probe-0', session.id, OP.DAP, Buffer.from([0, 0xf0])), { status: 502, code: 'probe_transport' });
      assert.equal(registry.record('probe-0').connected, false); assert.equal(state.closed, 1); assert.deepEqual(state.calls, [OP.DAP]);
    } finally { registry.close(); }
  }
  const { registry, state } = fixture();
  try {
    await registry.refresh(); const session = await registry.acquire('probe-0');
    for (const length of [1, 1024]) {
      state.reply = Buffer.alloc(length, 0xff);
      assert.equal(await registry.command('probe-0', session.id, OP.DAP, Buffer.from([0, 0xf0])), state.reply);
    }
  } finally { registry.close(); }
});

test('BUS responses allow empty or short UART reads but cannot exceed requested receive bytes', async () => {
  const { registry, state } = fixture(), payload = Buffer.alloc(12); payload[0] = 2; payload.writeUInt16LE(3, 6); payload.writeUInt16LE(50, 8);
  try {
    await registry.refresh(); const session = await registry.acquire('probe-0');
    for (const length of [0, 2, 3]) {
      state.reply = Buffer.alloc(length);
      assert.equal(await registry.command('probe-0', session.id, OP.BUS, payload), state.reply);
    }
    state.reply = Buffer.alloc(4);
    await assert.rejects(registry.command('probe-0', session.id, OP.BUS, payload), { status: 502, code: 'probe_transport' });
    assert.equal(registry.record('probe-0').connected, false); assert.equal(state.closed, 1);
    assert.deepEqual(state.calls, [OP.BUS, OP.BUS, OP.BUS, OP.BUS]);
  } finally { registry.close(); }
});

test('target information and OTA replies are decoded inside the registry failure boundary', async () => {
  for (const op of [OP.TARGET_INFO, OP.TARGET_OTA_STATUS, OP.TARGET_OTA_ACTIVATE, OP.TARGET_OTA_ABORT]) {
    const { registry, state } = fixture();
    try {
      await registry.refresh(); const session = await registry.acquire('probe-0');
      const reply = Buffer.alloc(op === OP.TARGET_INFO ? 180 : 64);
      if (op === OP.TARGET_INFO) {
        reply.writeUInt16LE(1); reply.writeUInt32LE(1024, 8); reply.writeUInt16LE(128, 12);
        reply.write('test-mcu', 16); reply[96] = 1;
      } else if (op !== OP.TARGET_OTA_STATUS) {
        reply.writeBigUInt64LE(42n); reply[8] = op === OP.TARGET_OTA_ACTIVATE ? 3 : 5;
        reply[9] = op === OP.TARGET_OTA_ACTIVATE ? 1 : 0; reply.writeUInt32LE(100, 20);
        if (op === OP.TARGET_OTA_ACTIVATE) { reply.writeUInt32LE(100, 12); reply.writeUInt32LE(100, 16); }
      }
      state.reply = reply;
      const payload = op === OP.TARGET_INFO || op === OP.TARGET_OTA_STATUS ? Buffer.from([2]) : Buffer.alloc(8);
      if (payload.length === 8) payload.writeBigUInt64LE(42n);
      assert.equal(await registry.command('probe-0', session.id, op, payload), reply);
      if (op === OP.TARGET_INFO) reply.fill(0, 96, 108);
      else reply[10] = 1;
      await assert.rejects(registry.command('probe-0', session.id, op, payload), { status: 502, code: 'probe_transport' });
      assert.equal(registry.record('probe-0').connected, false); assert.equal(state.closed, 1);
      assert.deepEqual(state.calls, [op, op]); assert.equal(state.options.length, 1);
    } finally { registry.close(); }
  }
});

test('closing after a completed command neither replays it nor starts a new command', async () => {
  const { registry, state } = fixture();
  try {
    await registry.refresh(); const session = await registry.acquire('probe-0');
    const payload = emptyPins().subarray(0, 12);
    assert.equal((await registry.command('probe-0', session.id, OP.PINS, payload)).length, 0);
    registry.close();
    await assert.rejects(registry.command('probe-0', session.id, OP.PINS, payload), { code: 'gateway_stopping' });
    assert.deepEqual(state.calls, [OP.PINS]); assert.equal(state.options.length, 1); assert.equal(state.closed, 1);
  } finally { registry.close(); }
});
