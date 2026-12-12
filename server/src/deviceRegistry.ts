/**
 * Paired devices (phones, tablets) that may use the desktop database over the
 * network. Only token hashes are stored; a token is shown to its device once,
 * when a one-time pairing code is claimed.
 */
import { createHash, createHmac, randomBytes, randomInt, randomUUID, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import { logger } from './logger.js';

export const DEVICE_ACCESS = ['full', 'read'] as const;
export type DeviceAccess = (typeof DEVICE_ACCESS)[number];

export interface DeviceIdentity {
  id: string;
  name: string;
  access: DeviceAccess;
}

export interface DeviceSummary extends DeviceIdentity {
  createdAt: string;
  lastSeenAt: string | null;
}

interface StoredDevice extends DeviceSummary {
  tokenHash: string;
}

export interface PairingOffer {
  /** Eight characters, shown grouped as XXXX-XXXX. */
  code: string;
  access: DeviceAccess;
  expiresAt: string;
}

export type ClaimResult =
  | { ok: true; token: string; device: DeviceIdentity }
  | { ok: false; reason: 'invalid' | 'locked' | 'limit' };

export interface DeviceRegistryOptions {
  /** JSON file holding the paired devices (created with mode 0600). */
  file: string;
  now?: () => number;
}

export interface DeviceRegistry {
  list: () => DeviceSummary[];
  /** Starts a pairing and cancels the previous one. */
  startPairing: (access: DeviceAccess) => PairingOffer;
  cancelPairing: () => void;
  activePairing: () => Omit<PairingOffer, 'code'> | null;
  claim: (code: string, deviceName: string) => ClaimResult;
  authenticate: (token: string) => DeviceIdentity | null;
  /**
   * Proof for a paired device that this desktop holds its pairing: an HMAC of
   * the device's nonce keyed with the SHA-256 of its token, which only the two
   * of them can compute. Null when the device is not paired.
   */
  prove: (deviceId: string, nonce: string) => string | null;
  revoke: (id: string) => boolean;
  revokeAll: () => number;
  /** Writes pending "last seen" times. */
  flush: () => void;
}

const SCHEMA_VERSION = 1;
const PROOF_CONTEXT = 'fire-tools-desktop-proof-v1';
export const PAIRING_LIFETIME_MS = 10 * 60 * 1000;
export const PAIRING_MAX_ATTEMPTS = 5;
export const MAX_DEVICES = 20;
const LAST_SEEN_WRITE_INTERVAL_MS = 60 * 1000;
const MAX_NAME_LENGTH = 60;
// No 0/O, 1/I/L or U, so a code read aloud or typed on a phone stays unambiguous.
const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTVWXYZ23456789';
const CODE_LENGTH = 8;

const sha256 = (value: string): Buffer => createHash('sha256').update(value, 'utf8').digest();

export const normalizePairingCode = (raw: string): string => raw.toUpperCase().replace(/[^A-Z0-9]/g, '');

export const isDeviceAccess = (value: unknown): value is DeviceAccess =>
  typeof value === 'string' && (DEVICE_ACCESS as readonly string[]).includes(value);

const cleanName = (raw: string): string => {
  // Control characters would garble the device list and the log.
  const printable = Array.from(raw).filter((char) => char >= ' ' && char !== '\u007f').join('');
  return printable.replace(/\s+/g, ' ').trim().slice(0, MAX_NAME_LENGTH) || 'Phone';
};

const isStoredDevice = (value: unknown): value is StoredDevice => {
  if (value === null || typeof value !== 'object') return false;
  const device = value as Record<string, unknown>;
  return typeof device.id === 'string' && typeof device.name === 'string' && isDeviceAccess(device.access)
    && typeof device.tokenHash === 'string' && /^[0-9a-f]{64}$/.test(device.tokenHash)
    && typeof device.createdAt === 'string'
    && (device.lastSeenAt === null || typeof device.lastSeenAt === 'string');
};

function writeFileAtomic(file: string, contents: string): void {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, contents, { mode: 0o600 });
  try {
    fs.renameSync(tmp, file);
  } catch (error) {
    fs.rmSync(tmp, { force: true });
    throw error;
  }
  fs.chmodSync(file, 0o600);
}

function loadDevices(file: string): StoredDevice[] {
  let raw: string;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  const parsed = JSON.parse(raw) as { devices?: unknown };
  if (!parsed || !Array.isArray(parsed.devices)) throw new Error('The paired devices file has no device list.');
  return parsed.devices.filter(isStoredDevice);
}

/**
 * Opens the registry. A file that cannot be read is reported and treated as
 * "no devices": nobody gets in, and the file is only rewritten by the next
 * pairing or removal.
 */
export function createDeviceRegistry({ file, now = Date.now }: DeviceRegistryOptions): DeviceRegistry {
  let devices: StoredDevice[] = [];
  try {
    devices = loadDevices(file);
  } catch (error) {
    logger.error('devices', 'load-failed', 'The paired devices file could not be read; no device can connect until one is paired again.', {
      pii: { error: (error as Error).message },
    });
  }
  let pairing: { codeHash: Buffer; access: DeviceAccess; expiresAt: number; attempts: number } | null = null;
  let lastSeenDirty = false;
  let lastSeenWrittenAt = 0;

  const persist = (): void => {
    writeFileAtomic(file, `${JSON.stringify({ schemaVersion: SCHEMA_VERSION, devices }, null, 2)}\n`);
    lastSeenDirty = false;
    lastSeenWrittenAt = now();
  };

  const summary = ({ id, name, access, createdAt, lastSeenAt }: StoredDevice): DeviceSummary =>
    ({ id, name, access, createdAt, lastSeenAt });

  const currentPairing = () => {
    if (pairing && now() >= pairing.expiresAt) pairing = null;
    return pairing;
  };

  return {
    list: () => devices.map(summary),

    startPairing(access) {
      let code = '';
      for (let i = 0; i < CODE_LENGTH; i += 1) code += CODE_ALPHABET[randomInt(CODE_ALPHABET.length)];
      const expiresAt = now() + PAIRING_LIFETIME_MS;
      pairing = { codeHash: sha256(code), access, expiresAt, attempts: 0 };
      return { code, access, expiresAt: new Date(expiresAt).toISOString() };
    },

    cancelPairing() {
      pairing = null;
    },

    activePairing() {
      const active = currentPairing();
      return active ? { access: active.access, expiresAt: new Date(active.expiresAt).toISOString() } : null;
    },

    claim(code, deviceName) {
      const active = currentPairing();
      if (!active) return { ok: false, reason: 'invalid' };
      if (!timingSafeEqual(sha256(normalizePairingCode(code)), active.codeHash)) {
        active.attempts += 1;
        if (active.attempts < PAIRING_MAX_ATTEMPTS) return { ok: false, reason: 'invalid' };
        pairing = null;
        logger.systemEvent('devices', 'pairing-locked', 'A pairing code was cancelled after too many wrong attempts.');
        return { ok: false, reason: 'locked' };
      }
      if (devices.length >= MAX_DEVICES) return { ok: false, reason: 'limit' };
      const token = randomBytes(32).toString('base64url');
      const device: StoredDevice = {
        id: randomUUID(),
        name: cleanName(deviceName),
        access: active.access,
        tokenHash: sha256(token).toString('hex'),
        createdAt: new Date(now()).toISOString(),
        lastSeenAt: null,
      };
      devices = [...devices, device];
      try {
        persist();
      } catch (error) {
        devices = devices.filter((entry) => entry.id !== device.id);
        throw error;
      }
      // A code pairs one device.
      pairing = null;
      return { ok: true, token, device: { id: device.id, name: device.name, access: device.access } };
    },

    authenticate(token) {
      if (!token || devices.length === 0) return null;
      const hash = sha256(token).toString('hex');
      const device = devices.find((entry) => entry.tokenHash === hash);
      if (!device) return null;
      device.lastSeenAt = new Date(now()).toISOString();
      lastSeenDirty = true;
      if (now() - lastSeenWrittenAt >= LAST_SEEN_WRITE_INTERVAL_MS) {
        try {
          persist();
        } catch (error) {
          lastSeenWrittenAt = now();
          logger.error('devices', 'last-seen-write-failed', 'The last connection time of a device could not be saved.', {
            pii: { error: (error as Error).message },
          });
        }
      }
      return { id: device.id, name: device.name, access: device.access };
    },

    prove(deviceId, nonce) {
      const device = devices.find((entry) => entry.id === deviceId);
      if (!device) return null;
      return createHmac('sha256', Buffer.from(device.tokenHash, 'hex'))
        .update(`${PROOF_CONTEXT}\n${deviceId}\n${nonce}`, 'utf8').digest('hex');
    },

    revoke(id) {
      const previous = devices;
      devices = devices.filter((entry) => entry.id !== id);
      if (devices.length === previous.length) return false;
      try {
        persist();
      } catch (error) {
        // Keep the device revoked for this run even though the file still lists it.
        logger.error('devices', 'revoke-write-failed', 'A removed device could not be deleted from the paired devices file.', {
          pii: { error: (error as Error).message },
        });
        throw error;
      }
      return true;
    },

    revokeAll() {
      const count = devices.length;
      devices = [];
      pairing = null;
      if (count > 0 || fs.existsSync(file)) persist();
      return count;
    },

    flush() {
      if (lastSeenDirty) persist();
    },
  };
}
