import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, verify } from 'node:crypto';
import test from 'node:test';
import { createC5OtaManifest } from '../firmware/probe-c5/tools/ota-manifest.ts';

const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
const key = Buffer.from(privateKey.export({ type: 'pkcs8', format: 'pem' }));
const device = { board: 'esp32c5-n4', version: '0.0.1-alpha' };
function fixture() {
  const image = Buffer.alloc(512);
  image[0] = 0xe9; image.writeUInt32LE(0xabcd5432, 32);
  image.write(device.version, 48); image.write('tetherbench_probe_c5', 80);
  return image;
}
test('C5 HIL manifest signs the exact contract and image digest with P-256', () => {
  const image = fixture(), manifest = createC5OtaManifest(image, key, device);
  assert.equal(manifest.length, 176); assert.notEqual(manifest.readBigUInt64LE(), 0n);
  assert.equal(manifest.readUInt32LE(8), 0); assert.equal(manifest.readUInt32LE(12), image.length);
  assert.deepEqual(manifest.subarray(16, 48), createHash('sha256').update(image).digest());
  assert.equal(manifest.subarray(80, 112).toString().replace(/\0+$/, ''), device.board);
  const valid = () => verify('sha256', manifest.subarray(0, 112),
    { key: publicKey, dsaEncoding: 'ieee-p1363' }, manifest.subarray(112));
  assert(valid()); manifest[16] ^= 1; assert.equal(valid(), false);
});
test('C5 HIL refuses mismatched images and signing keys before hardware access', () => {
  assert.throws(() => createC5OtaManifest(Buffer.alloc(287), key, device));
  const wrong = fixture(); wrong.write('other', 80);
  assert.throws(() => createC5OtaManifest(wrong, key, device), /another project/);
  assert.throws(() => createC5OtaManifest(fixture(), key, { ...device, version: 'other' }), /running firmware/);
  assert.throws(() => createC5OtaManifest(fixture(), key, { ...device, board: 'other' }), /board/);
  const { privateKey: wrongKey } = generateKeyPairSync('ec', { namedCurve: 'secp384r1' });
  assert.throws(() => createC5OtaManifest(fixture(), Buffer.from(wrongKey.export({ type: 'pkcs8', format: 'pem' })), device), /P-256/);
});
