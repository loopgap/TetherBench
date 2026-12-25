import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { validateChainPreflight } from '../firmware/bridge-p4/tools/hil-preflight.ts';
import type { ChainDetail } from '../firmware/bridge-p4/tools/hil-preflight.ts';
import type { C5OtaState, C5PinConfiguration } from '../apps/gateway/c5.ts';
import type { C5DeviceInfo } from '../apps/gateway/c5-client.ts';

interface PreflightMatrixCase {
  name: string;
  accept: boolean;
  info?: Partial<Pick<C5DeviceInfo, 'leaseActive' | 'pendingBoot' | 'bandStage' | 'otaAvailable'>>;
  wifi?: Partial<Pick<C5DeviceInfo['wifi'], 'ap' | 'he20'>>;
  wifiOmit?: string[];
  pinMapCount?: number;
  pinChanges?: Array<{ index: number; values: Partial<C5PinConfiguration> }>;
  ota?: Partial<C5OtaState>;
}

const identity = 'c5-001122334455';
const matrix = JSON.parse(readFileSync(new URL('../contracts/test-vectors/hil-preflight.json', import.meta.url), 'utf8')) as {
  baseline: { info: Pick<ChainDetail['info'], 'leaseActive' | 'pendingBoot' | 'bandStage' | 'otaAvailable'>;
    wifi: Pick<ChainDetail['info']['wifi'], 'ap' | 'he20'>; pinMaps: ChainDetail['pins']; ota: ChainDetail['ota'] };
  cases: PreflightMatrixCase[];
};
function detail(isAp = false): ChainDetail {
  return {
    info: { id: identity, board: 'esp32c5-n4', version: 'test', idf: '6.1.1', protocol: 1,
      maxPayload: 4096, dapPacket: 1024, leaseActive: false, allowedPins: 0,
      freeHeap: 1000, minHeap: 900, pendingBoot: false, bandStage: 0, otaAvailable: true,
      capabilities: [], wifi: { ip: '192.168.4.2', ap: isAp, he20: isAp ? null : true,
        channel: 36, rssi: -40, phy: isAp ? -1 : 6 } },
    pins: [1, 2, 3, 4].map((protocol) => ({ protocol, count: 0, hz: 0, pins: [-1, -1, -1, -1] })),
    ota: { jobId: '0', phase: 0, received: 0, checkpoint: 0, total: 0, pendingBoot: false },
  };
}

function matrixDetail(testCase: PreflightMatrixCase): ChainDetail {
  const value = detail();
  Object.assign(value.info, matrix.baseline.info, testCase.info);
  value.info.wifi = { ...value.info.wifi, ...matrix.baseline.wifi, ...testCase.wifi };
  for (const key of testCase.wifiOmit ?? []) delete value.info.wifi[key as keyof typeof value.info.wifi];
  value.pins = structuredClone(matrix.baseline.pinMaps)
    .slice(0, testCase.pinMapCount ?? matrix.baseline.pinMaps.length)
    .map(({ protocol, count, hz, pins }) => ({ protocol, count, hz, pins }));
  for (const change of testCase.pinChanges ?? []) Object.assign(value.pins[change.index], change.values);
  value.ota = { ...matrix.baseline.ota, ...testCase.ota };
  return value;
}

test('chain preflight follows the shared safe-state matrix without changing snapshots', () => {
  for (const scenario of matrix.cases.filter((testCase) => testCase.accept)) {
    const value = matrixDetail(scenario);
    const isAp = value.info.wifi.ap;
    const before = structuredClone(value);
    validateChainPreflight(value, identity, isAp);
    assert.deepEqual(value, before, scenario.name);
  }
});

test('chain preflight rejects the shared unsafe-state matrix', () => {
  for (const scenario of matrix.cases.filter((testCase) => !testCase.accept)) {
    const value = matrixDetail(scenario);
    assert.throws(() => validateChainPreflight(value, identity, value.info.wifi.ap), scenario.name);
  }
});

test('reconnected devices must retain the lease until release and still meet every other preflight check', () => {
  for (const scenario of matrix.cases) {
    const value = matrixDetail(scenario);
    const isAp = value.info.wifi.ap;
    const expectsSafeState = scenario.accept || scenario.info?.leaseActive === true;
    value.info.leaseActive = true;
    if (expectsSafeState) validateChainPreflight(value, identity, isAp, 'active');
    else assert.throws(() => validateChainPreflight(value, identity, isAp, 'active'), scenario.name);
    assert.throws(() => validateChainPreflight(value, identity, isAp), scenario.name);
    value.info.leaseActive = false;
    assert.throws(() => validateChainPreflight(value, identity, isAp, 'active'), scenario.name);
  }
});

test('chain preflight retains P4-specific identity, route and capability checks', () => {
  const value = detail();
  const changes: Array<(value: ChainDetail) => void> = [
    (snapshot) => { snapshot.info.id = 'c5-112233445566'; },
    (snapshot) => { snapshot.info.board = 'other'; },
    (snapshot) => { snapshot.info.protocol = 2; },
    (snapshot) => { snapshot.info.maxPayload = 1024; },
    (snapshot) => { snapshot.info.dapPacket = 64; },
  ];
  for (const change of changes) {
    const snapshot = structuredClone(value); change(snapshot);
    assert.throws(() => validateChainPreflight(snapshot, identity, false));
  }
  assert.throws(() => validateChainPreflight(detail(true), identity, false), /role must match/);
});

test('both HIL routes must have an assigned IPv4 address on the P4 PING channel, including after reconnect', () => {
  for (const isAp of [false, true]) for (const lease of ['idle', 'active'] as const) {
    const value = detail(isAp);
    value.info.leaseActive = lease === 'active';
    validateChainPreflight(value, identity, isAp, lease, 36);
    assert.throws(() => validateChainPreflight(value, identity, isAp, lease, 6), /channel/);
    value.info.wifi.channel = 0;
    assert.throws(() => validateChainPreflight(value, identity, isAp, lease, 0), /channel/);
    value.info.wifi.channel = 36;
    value.info.wifi.ip = '0.0.0.0';
    assert.throws(() => validateChainPreflight(value, identity, isAp, lease, 36), /IPv4/);
  }
});

test('preflight CLI rejects DAP sampling, debugger and OTA modes before loading credentials or opening a port', () => {
  const script = fileURLToPath(new URL('../firmware/bridge-p4/tools/hil-chain.ts', import.meta.url));
  for (const options of [['--dap-samples', '100'], ['--pyocd-python', 'unused-python'], ['--pyocd-python', ''],
    ['--ota-image', 'unused-image', '--ota-key', 'unused-key']]) {
    const child = spawnSync(process.execPath, [script, '--port', 'must-not-open', '--config', 'must-not-load.json',
      '--ap', 'ap', '--sta', 'sta', '--preflight-only', ...options], { encoding: 'utf8', timeout: 5000, windowsHide: true });
    assert.ifError(child.error);
    assert.equal(child.status, 1);
    assert.match(child.stderr, options[0] === '--dap-samples' ? /--dap-samples requires active HIL/
      : /--preflight-only cannot be combined with OTA or debugger checks/);
    assert.doesNotMatch(child.stderr, /ENOENT|no such file|must-not-load.json.*not found/);
    assert.equal(child.stdout, '');
  }
});

test('active HIL rejects an unusable pyOCD interpreter before reading the profile or opening CDC', () => {
  const script = fileURLToPath(new URL('../firmware/bridge-p4/tools/hil-chain.ts', import.meta.url));
  for (const python of ['', 'missing-tetherbench-python', process.execPath]) {
    const child = spawnSync(process.execPath, [script, '--port', 'must-not-open', '--config', 'must-not-load.json',
      '--ap', 'ap', '--sta', 'sta', '--pyocd-python', python], { encoding: 'utf8', timeout: 15000, windowsHide: true });
    assert.ifError(child.error);
    assert.equal(child.status, 1);
    assert.match(child.stderr, /--pyocd-python.*pyOCD 0\.46\.1/);
    assert.doesNotMatch(child.stderr, /must-not-load|must-not-open|missing-tetherbench-python|unknown outcome/);
    assert.equal(child.stdout, '');
  }
});
