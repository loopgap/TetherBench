import assert from 'node:assert/strict';
import { isIPv4 } from 'node:net';
import type { C5OtaState, C5PinConfiguration } from '../../../apps/gateway/c5.ts';
import type { C5DeviceInfo } from '../../../apps/gateway/c5-client.ts';

export interface ChainDetail {
  info: C5DeviceInfo;
  pins: C5PinConfiguration[];
  ota: C5OtaState;
}

export function validateChainPreflight({ info, pins, ota }: ChainDetail, identity: string, isAp: boolean,
  lease: 'idle' | 'active' = 'idle', pingChannel?: number): void {
  assert.equal(info.id, identity, 'C5 identity must match the provisioned profile');
  assert.equal(info.board, 'esp32c5-n4');
  assert.equal(info.protocol, 1);
  assert.equal(info.maxPayload, 4096);
  assert.equal(info.dapPacket, 1024);
  assert.equal(info.wifi.ap, isAp, 'C5 AP/STA role must match the selected route');
  assert(isIPv4(info.wifi.ip) && info.wifi.ip !== '0.0.0.0', identity + ' must have an assigned IPv4 address');
  assert(Number.isInteger(info.wifi.channel) && info.wifi.channel > 0 && info.wifi.channel <= 255,
    identity + ' must report a valid Wi-Fi channel');
  if (pingChannel !== undefined) assert.equal(info.wifi.channel, pingChannel,
    `${identity} channel must match P4 PING channel ${pingChannel}, got ${info.wifi.channel}`);
  if (!isAp) assert.equal(info.wifi.he20, true, 'STA must negotiate HE20');
  assert.equal(info.leaseActive, lease === 'active', 'Unexpected C5 lease state, expected ' + lease);
  assert.equal(info.pendingBoot, false, 'HIL requires no pending boot');
  assert.equal(info.bandStage, 0, 'HIL requires no active band transaction');
  assert.equal(info.otaAvailable, true, 'HIL requires a healthy C5 OTA service');
  assert.deepEqual(pins, [1, 2, 3, 4].map((protocol) => ({
    protocol, count: 0, hz: 0, pins: [-1, -1, -1, -1],
  })), 'HIL requires all four target pin maps to be completely unconfigured');
  assert.equal(ota.pendingBoot, false, 'HIL requires no pending OTA boot');
  assert([0, 4, 5].includes(ota.phase), 'HIL requires idle or terminal C5 OTA');
}
