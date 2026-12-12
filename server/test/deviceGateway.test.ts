import { describe, expect, it, onTestFinished } from 'vitest';
import { createHash, createHmac } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import request from 'supertest';
import { buildApp } from '../src/app.js';
import { buildDeviceGateway, isPrivateNetworkAddress, type DeviceGatewayOptions } from '../src/deviceGateway.js';
import { createDeviceRegistry, type DeviceAccess } from '../src/deviceRegistry.js';
import { makeApp, testEnv } from './helpers.js';
import { expectDiagnostic } from '../../tests/shared/diagnostics.js';

const APP_TOKEN = 'synthetic-app-token';

const setup = async (overrides: Partial<DeviceGatewayOptions> = {}) => {
  const { db } = await makeApp();
  const api = buildApp({ db, env: { ...testEnv(), apiToken: APP_TOKEN }, dbPath: ':memory:', disableRateLimit: true });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fire-tools-gateway-'));
  onTestFinished(async () => {
    await api.closeReceiptUploads();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const clientDir = path.join(dir, 'client');
  fs.mkdirSync(path.join(clientDir, 'assets'), { recursive: true });
  fs.writeFileSync(path.join(clientDir, 'index.html'), '<!doctype html><html><head><title>Synthetic</title></head><body><script type="module" src="./assets/index-abc123.js"></script></body></html>');
  fs.writeFileSync(path.join(clientDir, 'assets', 'index-abc123.js'), 'export {};');
  fs.writeFileSync(path.join(clientDir, 'fire-icon.svg'), '<svg xmlns="http://www.w3.org/2000/svg"/>');

  const registry = createDeviceRegistry({ file: path.join(dir, 'paired-devices.json') });
  let changes = 0;
  const gateway = buildDeviceGateway({
    api,
    authenticate: registry.authenticate,
    claimPairing: registry.claim,
    revokeDevice: registry.revoke,
    proveIdentity: registry.prove,
    onDevicesChanged: () => { changes += 1; },
    clientDir,
    appVersion: '0.0.0-test',
    ...overrides,
  });
  const pair = async (access: DeviceAccess, deviceName = 'Synthetic phone') => {
    const { code } = registry.startPairing(access);
    const response = await request(gateway).post('/api/v1/device-pairings/claim').send({ code, deviceName });
    expect(response.status).toBe(201);
    return response.body as { token: string; device: { id: string; name: string; access: DeviceAccess } };
  };
  return { gateway, registry, pair, changes: () => changes, clientDir };
};

const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });

describe('device gateway pairing', () => {
  it('exchanges a pairing code for a device token once', async () => {
    const { gateway, registry, changes } = await setup();
    const { code } = registry.startPairing('full');
    const wrong = await request(gateway).post('/api/v1/device-pairings/claim').send({ code: 'AAAA-AAAA' });
    expect(wrong.status).toBe(401);
    expect(wrong.body.error.code).toBe('pairing_invalid');

    const claimed = await request(gateway).post('/api/v1/device-pairings/claim').send({ code, deviceName: 'Synthetic phone' });
    expect(claimed.status).toBe(201);
    expect(claimed.headers['cache-control']).toBe('no-store');
    expect(claimed.body.device).toMatchObject({ name: 'Synthetic phone', access: 'full' });
    expect(changes()).toBe(1);

    const again = await request(gateway).post('/api/v1/device-pairings/claim').send({ code });
    expect(again.status).toBe(401);

    const me = await request(gateway).get('/api/v1/device').set(bearer(claimed.body.token));
    expect(me.body).toEqual({ device: claimed.body.device, appVersion: '0.0.0-test', addresses: [] });
  });

  it('validates the claim body and locks a code after repeated guesses', async () => {
    const { gateway, registry } = await setup();
    expect((await request(gateway).post('/api/v1/device-pairings/claim').send({})).status).toBe(400);
    const malformed = await request(gateway).post('/api/v1/device-pairings/claim').set('Content-Type', 'application/json').send('{');
    expect(malformed.body.error.code).toBe('invalid_body');

    const { code } = registry.startPairing('full');
    let last = await request(gateway).post('/api/v1/device-pairings/claim').send({ code: 'BBBBBBBB' });
    for (let attempt = 0; attempt < 4; attempt += 1) {
      last = await request(gateway).post('/api/v1/device-pairings/claim').send({ code: 'BBBBBBBB' });
    }
    expect(last.body.error.code).toBe('pairing_locked');
    expect((await request(gateway).post('/api/v1/device-pairings/claim').send({ code })).status).toBe(401);
  });

  it('rate limits pairing attempts', async () => {
    const { gateway } = await setup();
    const statuses: number[] = [];
    for (let attempt = 0; attempt < 12; attempt += 1) {
      statuses.push((await request(gateway).post('/api/v1/device-pairings/claim').send({ code: 'CCCCCCCC' })).status);
    }
    expect(statuses.slice(0, 10).every((status) => status === 401)).toBe(true);
    expect(statuses.at(-1)).toBe(429);
  });
});

describe('device gateway API access', () => {
  it('serves the API to a paired device and to nobody else', async () => {
    const { gateway, pair } = await setup();
    const { token } = await pair('full');

    expect((await request(gateway).get('/api/v1/sync/status')).status).toBe(401);
    expect((await request(gateway).get('/api/v1/sync/status').set(bearer('not-a-device-token'))).status).toBe(401);
    // The desktop app's own token is not a device token.
    expect((await request(gateway).get('/api/v1/sync/status').set(bearer(APP_TOKEN))).status).toBe(401);

    const status = await request(gateway).get('/api/v1/sync/status').set(bearer(token));
    expect(status.status).toBe(200);
    expect(status.body.domains.netWorth).toBeDefined();

    const write = await request(gateway).patch('/api/v1/state/calculator').set(bearer(token)).send({ initialize: true });
    expect(write.status).toBe(200);
  });

  it('answers the health probe without database details', async () => {
    const { gateway } = await setup();
    const health = await request(gateway).get('/api/v1/health');
    expect(health.status).toBe(200);
    expect(health.body).toEqual({ status: 'ok', version: '0.0.0-test' });
  });

  it('keeps a view-only device from changing anything', async () => {
    const { gateway, pair } = await setup();
    const { token } = await pair('read');
    expect((await request(gateway).get('/api/v1/state/netWorth').set(bearer(token))).status).toBe(200);

    for (const call of [
      request(gateway).patch('/api/v1/state/calculator').send({ initialize: true }),
      request(gateway).put('/api/v1/state/netWorth').send({}),
      request(gateway).post('/api/v1/imports/csv/income').set('Content-Type', 'text/csv').send('date,amount\n2026-01-01,1\n'),
      request(gateway).delete('/api/v1/receipts'),
      request(gateway).post('/api/v1/device/backups'),
    ]) {
      const response = await call.set(bearer(token));
      expect(response.status).toBe(403);
      expect(response.body.error.code).toBe('read_only_device');
    }
  });

  it('never exposes desktop-only routes or another user id', async () => {
    const { gateway, pair } = await setup();
    const { token } = await pair('full');
    for (const call of [
      request(gateway).get('/api/v1/admin/db/encryption'),
      request(gateway).post('/api/v1/admin/db/passphrase').send({ action: 'set', newPassphrase: 'synthetic-passphrase' }),
      request(gateway).post('/api/v1/receipt-pairings').send({ port: 0 }),
    ]) {
      const response = await call.set(bearer(token));
      expect(response.status).toBe(403);
      expect(response.body.error.code).toBe('desktop_only');
    }
    // x-user-id would select another tenant; device requests always act as the desktop's user.
    const spoofed = await request(gateway).get('/api/v1/sync/status').set(bearer(token)).set('x-user-id', 'not-a-number');
    expect(spoofed.status).toBe(200);
  });

  it('stops serving a device the moment it is removed', async () => {
    const { gateway, pair, registry, changes } = await setup();
    const first = await pair('full');
    const second = await pair('full', 'Synthetic tablet');
    registry.revoke(first.device.id);
    expect((await request(gateway).get('/api/v1/sync/status').set(bearer(first.token))).status).toBe(401);

    expect((await request(gateway).delete('/api/v1/device').set(bearer(second.token))).status).toBe(204);
    expect((await request(gateway).get('/api/v1/device').set(bearer(second.token))).status).toBe(401);
    expect(registry.list()).toEqual([]);
    expect(changes()).toBe(3);
  });

  it('limits repeated requests with a bad token without locking out a paired device first', async () => {
    const { gateway, pair } = await setup();
    const { token } = await pair('full');
    for (let attempt = 0; attempt < 5; attempt += 1) {
      expect((await request(gateway).get('/api/v1/sync/status').set(bearer(token))).status).toBe(200);
    }
    let last = 0;
    for (let attempt = 0; attempt < 31; attempt += 1) {
      last = (await request(gateway).get('/api/v1/sync/status').set(bearer('wrong'))).status;
    }
    expect(last).toBe(429);
  });

  it('answers CORS preflights without a token', async () => {
    const { gateway } = await setup();
    const preflight = await request(gateway).options('/api/v1/state/netWorth')
      .set('Origin', 'http://localhost:5173').set('Access-Control-Request-Method', 'PATCH');
    expect(preflight.status).toBe(204);
  });
});

describe('device gateway addresses and identity proof', () => {
  const ADDRESSES = ['https://synthetic-desktop.example-tailnet.ts.net', 'http://192.168.1.20:47821'];
  const NONCE = 'c3ludGhldGljLW5vbmNlLTAwMDE';

  it('tells a device every address of the desktop when it pairs and when it asks', async () => {
    let addresses = ADDRESSES;
    const { gateway, registry } = await setup({ addresses: () => addresses });
    const { code } = registry.startPairing('full');
    const claimed = await request(gateway).post('/api/v1/device-pairings/claim').send({ code });
    expect(claimed.body.addresses).toEqual(ADDRESSES);

    addresses = [ADDRESSES[1]];
    const me = await request(gateway).get('/api/v1/device').set(bearer(claimed.body.token));
    expect(me.body.addresses).toEqual([ADDRESSES[1]]);
    expect(me.headers['cache-control']).toBe('no-store');
    expect((await request(gateway).get('/api/v1/device')).status).toBe(401);
  });

  it('lists no address when none is known and still pairs when they cannot be read', async () => {
    const plain = await setup();
    expect((await plain.pair('full') as unknown as { addresses: string[] }).addresses).toEqual([]);

    const failing = await setup({ addresses: () => Promise.reject(new Error('synthetic failure')) });
    const paired = await failing.pair('full') as unknown as { token: string; addresses: string[] };
    expect(paired.addresses).toEqual([]);
    expect((await request(failing.gateway).get('/api/v1/device').set(bearer(paired.token))).body.addresses).toEqual([]);
    expectDiagnostic('error', 'The addresses of this desktop could not be read for a device.', 2);
  });

  it('proves to a paired device that it is its desktop, without a token', async () => {
    const { gateway, pair } = await setup();
    const { token, device } = await pair('read');
    const response = await request(gateway).post('/api/v1/device-proofs').send({ deviceId: device.id, nonce: NONCE });
    expect(response.status).toBe(200);
    expect(response.headers['cache-control']).toBe('no-store');
    expect(response.body).toEqual({
      proof: createHmac('sha256', createHash('sha256').update(token, 'utf8').digest())
        .update(`fire-tools-desktop-proof-v1\n${device.id}\n${NONCE}`, 'utf8').digest('hex'),
    });
  });

  it('answers device_unknown for a device it does not know and refuses malformed requests', async () => {
    const { gateway, pair, registry } = await setup();
    const { device } = await pair('full');
    registry.revoke(device.id);
    const removed = await request(gateway).post('/api/v1/device-proofs').send({ deviceId: device.id, nonce: NONCE });
    expect(removed.status).toBe(404);
    expect(removed.body.error.code).toBe('device_unknown');

    for (const body of [{}, { deviceId: 'not-a-uuid', nonce: NONCE }, { deviceId: device.id, nonce: 'short' }, { deviceId: device.id, nonce: `${NONCE} ` }]) {
      expect((await request(gateway).post('/api/v1/device-proofs').send(body)).status).toBe(400);
    }
  });

  it('rate limits proof requests', async () => {
    const { gateway } = await setup();
    const body = { deviceId: '00000000-0000-4000-8000-000000000000', nonce: NONCE };
    let limited = 0;
    for (let i = 0; i < 65; i += 1) {
      const response = await request(gateway).post('/api/v1/device-proofs').send(body);
      if (response.status === 429) limited += 1;
    }
    expect(limited).toBe(5);
  });
});

describe('device gateway backups', () => {
  it('asks the desktop for a backup and reports a failure without details', async () => {
    let result: { ok: boolean; error?: string } = { ok: true };
    const { gateway, pair } = await setup({ createBackup: () => Promise.resolve(result) });
    const { token } = await pair('full');
    expect((await request(gateway).post('/api/v1/device/backups').set(bearer(token))).status).toBe(201);
    result = { ok: false, error: 'disk full at /synthetic/private/path' };
    const failed = await request(gateway).post('/api/v1/device/backups').set(bearer(token));
    expect(failed.status).toBe(500);
    expect(JSON.stringify(failed.body)).not.toContain('/synthetic/private/path');
    expectDiagnostic('error', '[backup-failed]: A backup requested by a device failed.');
  });

  it('says so when the desktop cannot back up', async () => {
    const { gateway, pair } = await setup();
    const { token } = await pair('full');
    const response = await request(gateway).post('/api/v1/device/backups').set(bearer(token));
    expect(response.status).toBe(501);
    expect(response.body.error.code).toBe('backup_unavailable');
  });
});

describe('device gateway web client', () => {
  it('serves the client marked as a device client under /app/', async () => {
    const { gateway } = await setup();
    expect((await request(gateway).get('/')).headers.location).toBe('/app/');
    expect((await request(gateway).get('/app')).headers.location).toBe('/app/');

    const index = await request(gateway).get('/app/');
    expect(index.status).toBe(200);
    expect(index.text).toContain('<meta name="fire-tools-client" content="device" />');
    expect(index.headers['cache-control']).toBe('no-store');
    expect(index.headers['content-security-policy']).toContain("script-src 'self'");
    expect(index.headers['x-frame-options']).toBe('DENY');
    expect(index.headers['x-content-type-options']).toBe('nosniff');

    const asset = await request(gateway).get('/app/assets/index-abc123.js');
    expect(asset.status).toBe(200);
    expect(asset.headers['cache-control']).toContain('immutable');
    expect((await request(gateway).get('/app/fire-icon.svg')).headers['cache-control']).toBe('no-cache');
  });

  it('does not serve files outside the client directory', async () => {
    const { gateway } = await setup();
    for (const target of ['/app/../paired-devices.json', '/app/%2e%2e/paired-devices.json', '/app/missing.js', '/paired-devices.json']) {
      const response = await request(gateway).get(target);
      expect(response.status).toBe(404);
      expect(response.text).not.toContain('tokenHash');
    }
  });

  it('keeps the API available when the client build is missing', async () => {
    const { gateway, pair } = await setup({ clientDir: path.join(os.tmpdir(), 'fire-tools-no-such-client') });
    expectDiagnostic('error', '[client-unavailable]: The web client for phones could not be loaded');
    const missing = await request(gateway).get('/app/');
    expect(missing.status).toBe(503);
    expect(missing.body.error.code).toBe('client_unavailable');
    const { token } = await pair('read');
    expect((await request(gateway).get('/api/v1/sync/status').set(bearer(token))).status).toBe(200);
  });
});

describe('private network check', () => {
  it('accepts loopback, private, link-local and tailnet addresses', () => {
    for (const address of ['127.0.0.1', '::1', '10.1.2.3', '172.16.0.9', '172.31.255.1', '192.168.1.20', '169.254.10.1',
      '100.64.0.1', '100.127.255.254', '::ffff:192.168.1.20', 'fd7a:115c:a1e0::1', 'fe80::1%en0']) {
      expect(isPrivateNetworkAddress(address), address).toBe(true);
    }
  });

  it('rejects public and malformed addresses', () => {
    for (const address of ['8.8.8.8', '172.32.0.1', '100.128.0.1', '192.169.0.1', '::ffff:8.8.8.8', '2001:db8::1', 'not-an-address', '', undefined]) {
      expect(isPrivateNetworkAddress(address), String(address)).toBe(false);
    }
  });
});
