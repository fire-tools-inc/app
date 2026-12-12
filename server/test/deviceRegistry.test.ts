import { describe, expect, it, onTestFinished } from 'vitest';
import { createHash, createHmac } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  MAX_DEVICES,
  PAIRING_LIFETIME_MS,
  PAIRING_MAX_ATTEMPTS,
  createDeviceRegistry,
  normalizePairingCode,
} from '../src/deviceRegistry.js';
import { expectDiagnostic } from '../../tests/shared/diagnostics.js';

const setup = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fire-tools-devices-'));
  onTestFinished(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'paired-devices.json');
  const clock = { now: Date.parse('2026-03-01T10:00:00.000Z') };
  const open = () => createDeviceRegistry({ file, now: () => clock.now });
  return { file, clock, open, registry: open() };
};

const wrongCode = (code: string): string => (code.startsWith('A') ? 'B' : 'A') + code.slice(1);

describe('device registry pairing', () => {
  it('pairs one device per code and stores only the token hash', () => {
    const { registry, file } = setup();
    const offer = registry.startPairing('full');
    expect(offer.code).toMatch(/^[ABCDEFGHJKMNPQRSTVWXYZ23456789]{8}$/);
    expect(registry.activePairing()).toEqual({ access: 'full', expiresAt: offer.expiresAt });

    const claimed = registry.claim(offer.code, '  Synthetic\u0007 Phone  ');
    if (!claimed.ok) throw new Error('claim failed');
    expect(claimed.device).toMatchObject({ name: 'Synthetic Phone', access: 'full' });
    expect(registry.activePairing()).toBeNull();
    expect(registry.claim(offer.code, 'Second phone')).toEqual({ ok: false, reason: 'invalid' });

    const saved = fs.readFileSync(file, 'utf8');
    expect(saved).not.toContain(claimed.token);
    expect(JSON.parse(saved).devices[0].tokenHash).toMatch(/^[0-9a-f]{64}$/);
    if (process.platform !== 'win32') expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    expect(registry.authenticate(claimed.token)).toEqual(claimed.device);
    expect(registry.authenticate(`${claimed.token}x`)).toBeNull();
    expect(registry.authenticate('')).toBeNull();
  });

  it('accepts a code typed with separators or in lower case', () => {
    const { registry } = setup();
    const { code } = registry.startPairing('read');
    const typed = `${code.slice(0, 4)}-${code.slice(4)}`.toLowerCase();
    expect(normalizePairingCode(` ${typed} `)).toBe(code);
    const claimed = registry.claim(typed, '');
    expect(claimed).toMatchObject({ ok: true, device: { name: 'Phone', access: 'read' } });
  });

  it('expires a code after ten minutes', () => {
    const { registry, clock } = setup();
    const { code } = registry.startPairing('full');
    clock.now += PAIRING_LIFETIME_MS;
    expect(registry.activePairing()).toBeNull();
    expect(registry.claim(code, 'Late phone')).toEqual({ ok: false, reason: 'invalid' });
    expect(registry.list()).toEqual([]);
  });

  it('cancels a code after too many wrong attempts', () => {
    const { registry } = setup();
    const { code } = registry.startPairing('full');
    for (let attempt = 1; attempt < PAIRING_MAX_ATTEMPTS; attempt += 1) {
      expect(registry.claim(wrongCode(code), 'Guess')).toEqual({ ok: false, reason: 'invalid' });
    }
    expect(registry.claim(wrongCode(code), 'Guess')).toEqual({ ok: false, reason: 'locked' });
    expect(registry.claim(code, 'Owner')).toEqual({ ok: false, reason: 'invalid' });
  });

  it('replaces the previous code when a new pairing starts and can cancel it', () => {
    const { registry } = setup();
    const first = registry.startPairing('full');
    const second = registry.startPairing('read');
    expect(registry.claim(first.code, 'Old code')).toEqual({ ok: false, reason: 'invalid' });
    registry.cancelPairing();
    expect(registry.claim(second.code, 'Cancelled')).toEqual({ ok: false, reason: 'invalid' });
  });

  it('refuses more devices than the limit and keeps the code usable', () => {
    const { registry } = setup();
    for (let index = 0; index < MAX_DEVICES; index += 1) {
      expect(registry.claim(registry.startPairing('read').code, `Phone ${index}`).ok).toBe(true);
    }
    const offer = registry.startPairing('read');
    expect(registry.claim(offer.code, 'One too many')).toEqual({ ok: false, reason: 'limit' });
    expect(registry.revoke(registry.list()[0].id)).toBe(true);
    expect(registry.claim(offer.code, 'Fits now').ok).toBe(true);
  });
});

describe('device registry identity proof', () => {
  const expected = (token: string, deviceId: string, nonce: string): string =>
    createHmac('sha256', createHash('sha256').update(token, 'utf8').digest())
      .update(`fire-tools-desktop-proof-v1\n${deviceId}\n${nonce}`, 'utf8').digest('hex');

  it('proves it holds the pairing to the device that owns it, per nonce', () => {
    const { registry, open } = setup();
    const claimed = registry.claim(registry.startPairing('full').code, 'Phone');
    if (!claimed.ok) throw new Error('claim failed');
    const { token, device } = claimed;

    expect(registry.prove(device.id, 'synthetic-nonce-one')).toBe(expected(token, device.id, 'synthetic-nonce-one'));
    expect(registry.prove(device.id, 'synthetic-nonce-two')).not.toBe(registry.prove(device.id, 'synthetic-nonce-one'));
    expect(open().prove(device.id, 'synthetic-nonce-one')).toBe(expected(token, device.id, 'synthetic-nonce-one'));
    // Proving is not a connection of the device.
    expect(registry.list()[0].lastSeenAt).toBeNull();
  });

  it('has no proof for a device it does not know, or one it removed', () => {
    const { registry } = setup();
    expect(registry.prove('00000000-0000-4000-8000-000000000000', 'synthetic-nonce')).toBeNull();
    const claimed = registry.claim(registry.startPairing('read').code, 'Phone');
    if (!claimed.ok) throw new Error('claim failed');
    registry.revoke(claimed.device.id);
    expect(registry.prove(claimed.device.id, 'synthetic-nonce')).toBeNull();
  });
});

describe('device registry storage', () => {
  it('keeps devices across restarts and revokes them at once', () => {
    const { registry, open } = setup();
    const first = registry.claim(registry.startPairing('full').code, 'Phone');
    const second = registry.claim(registry.startPairing('read').code, 'Tablet');
    if (!first.ok || !second.ok) throw new Error('claim failed');

    const reopened = open();
    expect(reopened.list().map((device) => device.name)).toEqual(['Phone', 'Tablet']);
    expect(reopened.authenticate(second.token)).toMatchObject({ access: 'read' });
    expect(reopened.revoke(first.device.id)).toBe(true);
    expect(reopened.revoke(first.device.id)).toBe(false);
    expect(reopened.authenticate(first.token)).toBeNull();
    expect(open().list().map((device) => device.name)).toEqual(['Tablet']);

    expect(reopened.revokeAll()).toBe(1);
    expect(reopened.authenticate(second.token)).toBeNull();
    expect(open().list()).toEqual([]);
  });

  it('records the last connection without writing on every request', () => {
    const { registry, clock, open } = setup();
    const claimed = registry.claim(registry.startPairing('full').code, 'Phone');
    if (!claimed.ok) throw new Error('claim failed');
    clock.now += 5_000;
    registry.authenticate(claimed.token);
    expect(open().list()[0].lastSeenAt).toBeNull();
    expect(registry.list()[0].lastSeenAt).toBe('2026-03-01T10:00:05.000Z');
    registry.flush();
    expect(open().list()[0].lastSeenAt).toBe('2026-03-01T10:00:05.000Z');
    clock.now += 61_000;
    registry.authenticate(claimed.token);
    expect(open().list()[0].lastSeenAt).toBe('2026-03-01T10:01:06.000Z');
  });

  it('lets nobody in when the file is unreadable and ignores malformed entries', () => {
    const { file, open } = setup();
    fs.writeFileSync(file, '{ not json');
    expect(open().list()).toEqual([]);
    expectDiagnostic('error', '[load-failed]: The paired devices file could not be read');
    fs.writeFileSync(file, JSON.stringify({ devices: [{ id: 'x', name: 'No hash', access: 'full' }, 'nonsense'] }));
    expect(open().list()).toEqual([]);
  });
});
