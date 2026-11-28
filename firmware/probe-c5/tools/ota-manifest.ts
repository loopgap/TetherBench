import assert from 'node:assert/strict';
import { createHash, createPrivateKey, randomBytes, sign } from 'node:crypto';
import type { C5DeviceInfo } from './client.ts';

/** Sign the existing C5 OTA contract; the private key stays in the caller's local profile. */
export function createC5OtaManifest(image: Buffer, privateKey: Buffer,
  device: Pick<C5DeviceInfo, 'board' | 'version'>): Buffer {
  assert(image.length >= 288 && image.length <= 0x1e0000, 'Image must fit a C5 OTA slot');
  assert(image[0] === 0xe9 && image.readUInt32LE(32) === 0xabcd5432, 'Expected an ESP application image');
  const version = image.subarray(48, 80), project = image.subarray(80, 112);
  const text = (field: Buffer) => {
    const end = field.indexOf(0);
    assert(end > 0 && field.subarray(end).every((byte) => byte === 0), 'Invalid application descriptor string');
    return field.subarray(0, end).toString('utf8');
  };
  assert.equal(text(project), 'tetherbench_probe_c5', 'Image belongs to another project');
  // This HIL fixture tests the inactive slot without changing the running version.
  assert.equal(text(version), device.version, 'HIL requires the running firmware version');
  assert.equal(device.board, 'esp32c5-n4', 'Unsupported C5 board');
  const key = createPrivateKey(privateKey);
  assert(key.asymmetricKeyType === 'ec' && key.asymmetricKeyDetails?.namedCurve === 'prime256v1',
    'C5 OTA requires an ECDSA P-256 key');
  const manifest = Buffer.alloc(176);
  randomBytes(8).copy(manifest);
  if (manifest.readBigUInt64LE() === 0n) manifest.writeBigUInt64LE(1n);
  manifest.writeUInt32LE(image.length, 12);
  createHash('sha256').update(image).digest().copy(manifest, 16);
  version.copy(manifest, 48);
  manifest.write(device.board, 80, 'utf8');
  sign('sha256', manifest.subarray(0, 112), { key, dsaEncoding: 'ieee-p1363' }).copy(manifest, 112);
  return manifest;
}
