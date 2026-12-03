import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { validateChainPreflight } from '../firmware/bridge-p4/tools/hil-preflight.ts';
import type { ChainDetail } from '../firmware/bridge-p4/tools/hil-preflight.ts';

const identity = 'c5-001122334455';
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

test('chain preflight accepts only idle AP/HE20 STA snapshots and leaves them unchanged', () => {
  for (const isAp of [false, true]) for (const phase of [0, 4, 5]) {
    const value = detail(isAp); value.ota.phase = phase;
    const before = structuredClone(value);
    validateChainPreflight(value, identity, isAp);
    assert.deepEqual(value, before);
  }
});

test('chain preflight rejects wrong identity, role, capabilities and busy device states', () => {
  const changes: Array<(value: ChainDetail) => void> = [
    (value) => { value.info.id = 'c5-112233445566'; },
    (value) => { value.info.board = 'other'; },
    (value) => { value.info.protocol = 2; },
    (value) => { value.info.maxPayload = 1024; },
    (value) => { value.info.dapPacket = 64; },
    (value) => { value.info.wifi.ap = true; },
    (value) => { value.info.wifi.he20 = null; },
    (value) => { value.info.leaseActive = true; },
    (value) => { value.info.pendingBoot = true; },
    (value) => { value.info.bandStage = 1; },
    (value) => { value.info.otaAvailable = false; },
    (value) => { value.ota.pendingBoot = true; },
  ];
  for (const change of changes) {
    const value = detail(); change(value);
    assert.throws(() => validateChainPreflight(value, identity, false));
  }
  for (const phase of [-1, 1, 2, 3, 6]) {
    const value = detail(); value.ota.phase = phase;
    assert.throws(() => validateChainPreflight(value, identity, false));
  }
});

test('chain preflight rejects missing or partially cleared CONFIG even when counts are zero', () => {
  const changes: Array<(value: ChainDetail) => void> = [
    (value) => { value.pins = []; },
    (value) => { value.pins.pop(); },
    (value) => { value.pins[0].protocol = 2; },
    (value) => { value.pins[0].count = 2; },
    (value) => { value.pins[0].hz = 1000000; },
    (value) => { value.pins[0].pins[0] = 8; },
    (value) => { value.pins[0].pins.pop(); },
  ];
  for (const change of changes) {
    const value = detail(); change(value);
    assert.throws(() => validateChainPreflight(value, identity, false));
  }
});

test('preflight CLI rejects debugger and OTA modes before loading credentials or opening a port', () => {
  const script = fileURLToPath(new URL('../firmware/bridge-p4/tools/hil-chain.ts', import.meta.url));
  for (const options of [['--pyocd-python', 'unused-python'], ['--ota-image', 'unused-image', '--ota-key', 'unused-key']]) {
    const child = spawnSync(process.execPath, [script, '--port', 'must-not-open', '--config', 'must-not-load.json',
      '--ap', 'ap', '--sta', 'sta', '--preflight-only', ...options], { encoding: 'utf8', timeout: 5000, windowsHide: true });
    assert.ifError(child.error);
    assert.equal(child.status, 1);
    assert.match(child.stderr, /--preflight-only cannot be combined with OTA or debugger checks/);
    assert.doesNotMatch(child.stderr, /ENOENT|no such file|must-not-load.json.*not found/);
    assert.equal(child.stdout, '');
  }
});
