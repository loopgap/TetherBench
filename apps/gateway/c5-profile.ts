import { createHash, X509Certificate } from 'node:crypto';
import { open } from 'node:fs/promises';
import { isIP } from 'node:net';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export interface C5Profile {
  id: string;
  name: string;
  identity?: string;
  host?: string;
  fingerprint: string;
  token: string;
  certificate: Buffer;
}

interface C5ProfileConfig {
  id: string;
  name: string;
  identity?: string;
  credentials: string;
  certificate: string;
  host?: string;
}

interface C5Credentials { token: string; certificate_sha256: string }

export function isC5ProfileText(value: unknown, maximum: number): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= maximum && !/[\u0000-\u001f\u007f]/.test(value);
}

export function isC5ProfileHost(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 253 && (isIP(value) !== 0
    || value.replace(/\.$/, '').split('.').every((label) => /^[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?$/.test(label)));
}

function isC5ProfileConfig(value: unknown): value is C5ProfileConfig {
  if (!value || typeof value !== 'object') return false;
  const profile = value as Record<string, unknown>;
  return typeof profile.id === 'string' && typeof profile.name === 'string'
    && typeof profile.credentials === 'string' && typeof profile.certificate === 'string'
    && (profile.identity === undefined || typeof profile.identity === 'string' && /^c5-[a-f0-9]{12}$/.test(profile.identity))
    && (profile.host === undefined || isC5ProfileHost(profile.host));
}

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
      || !isC5ProfileText(profile.name.trim(), 64) || !isC5ProfileText(profile.credentials, 4096) || !isC5ProfileText(profile.certificate, 4096)) {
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
