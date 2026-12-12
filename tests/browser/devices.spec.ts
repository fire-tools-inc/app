import { devices, expect, test, type Page } from '@playwright/test';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { DeviceRegistry, EmbeddedServer } from '../../server/src/embed';

const { defaultBrowserType: _browser, ...phone } = devices['Pixel 7'];
test.use(phone);

let server: EmbeddedServer;
let registry: DeviceRegistry;
let directory: string;
let origin: string;
let backups = 0;

const freePort = () => new Promise<number>((resolve, reject) => {
  const probe = createServer();
  probe.once('error', reject);
  probe.listen(0, '127.0.0.1', () => {
    const { port } = probe.address() as { port: number };
    probe.close(() => resolve(port));
  });
});

/** What the desktop app itself does: the loopback API with no device token. */
async function desktop(path: string, init?: RequestInit): Promise<Response> {
  const response = await fetch(`${server.url}/api/v1${path}`, {
    ...init, headers: { 'Content-Type': 'application/json', ...init?.headers },
  });
  if (!response.ok) throw new Error(`Synthetic desktop request failed: ${response.status} ${path}`);
  return response;
}
const setDesktopName = (accountName: string) => desktop('/settings', { method: 'PATCH', body: JSON.stringify({ accountName }) });
const desktopName = async () => ((await (await desktop('/state/settings')).json()) as { data: { accountName: string } }).data.accountName;

function watchForBlockedContent(page: Page): string[] {
  const blocked: string[] = [];
  page.on('console', (message) => {
    if (/Content Security Policy|Refused to/i.test(message.text())) blocked.push(message.text());
  });
  page.on('pageerror', (error) => blocked.push(error.message));
  return blocked;
}

test.beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), 'fire-tools-device-browser-'));
  const embed = await import('../../server/dist/embed.js');
  server = await embed.startEmbeddedServer({
    dbPath: join(directory, 'synthetic.db'),
    migrationsPath: fileURLToPath(new URL('../../server/migrations/', import.meta.url)),
  });
  registry = embed.createDeviceRegistry({ file: join(directory, 'paired-devices.json') });
  const { port } = await server.openDeviceListener({
    port: await freePort(),
    host: '127.0.0.1',
    authenticate: registry.authenticate,
    claimPairing: registry.claim,
    revokeDevice: registry.revoke,
    createBackup: async () => { backups += 1; return { ok: true }; },
    clientDir: fileURLToPath(new URL('../../dist-electron/', import.meta.url)),
    appVersion: '0.0.0-synthetic',
  });
  origin = `http://127.0.0.1:${port}`;
});

test.afterAll(async () => {
  if (server) await server.close();
  if (directory) await rm(directory, { recursive: true, force: true });
});

test('a phone pairs with the desktop, syncs both ways, and loses access when removed', async ({ page }) => {
  const blocked = watchForBlockedContent(page);
  await setDesktopName('Synthetic Household');

  // Unpaired: only the pairing screen, and a wrong code explains itself.
  await page.goto(`${origin}/`);
  await expect(page).toHaveURL(`${origin}/app/`);
  await expect(page.getByRole('heading', { name: 'Connect to Fire Tools' })).toBeVisible();
  const unauthenticated = await page.request.get(`${origin}/api/v1/state/settings`);
  expect(unauthenticated.status()).toBe(401);
  registry.startPairing('full');
  await page.getByLabel('Pairing code').fill('ZZZZ9999');
  await page.getByRole('button', { name: 'Pair this device' }).click();
  await expect(page.getByRole('alert')).toContainText('not valid or has expired');

  // Scanning the QR link pairs without typing and drops the code from the address.
  const offer = registry.startPairing('full');
  await page.goto(`${origin}/app/?pair=${offer.code}`);
  await expect(page.getByRole('heading', { name: 'Dashboard' })).toBeVisible();
  await expect(page).not.toHaveURL(/pair=/);
  expect(registry.list()).toMatchObject([{ name: 'Android phone', access: 'full' }]);
  await expect(page.getByText('Welcome to Fire Tools!')).toHaveCount(0);
  await expect(page.getByText('Cookie Notice')).toHaveCount(0);
  expect(await page.evaluate(async () => {
    await document.fonts.ready;
    return [...document.fonts].some((font) => font.family.includes('Material Symbols') && font.status === 'loaded');
  })).toBe(true);

  // Desktop data reaches the phone.
  await page.goto(`${origin}/app/#/settings`);
  const accountName = page.locator('#accountName');
  await expect(accountName).toHaveValue('Synthetic Household');
  await expect(page.locator('[data-settings-section="deviceConnection"]')).toBeVisible();
  await expect(page.locator('[data-settings-section="backend"]')).toBeHidden();

  // A change on the phone reaches the desktop.
  await accountName.fill('Synthetic Phone Edit');
  await expect.poll(desktopName, { timeout: 15_000 }).toBe('Synthetic Phone Edit');

  // A change on the desktop reaches the open phone.
  await setDesktopName('Synthetic Desktop Edit');
  await expect(page.locator('#accountName')).toHaveValue('Synthetic Desktop Edit', { timeout: 15_000 });

  // Removed on the desktop: the phone is locked out and says why.
  expect(registry.revoke(registry.list()[0].id)).toBe(true);
  await expect(page.getByText(/no longer paired with the computer/)).toBeVisible({ timeout: 15_000 });
  await expect(page.locator('#accountName')).toHaveCount(0);

  // Paired again as view only: shows desktop data, and edits never reach the desktop.
  const readOffer = registry.startPairing('read');
  await page.getByLabel('Pairing code').fill(readOffer.code);
  await page.getByRole('button', { name: 'Pair this device' }).click();
  await expect(page.getByText('View only. Changes made on this device are not saved.')).toBeVisible({ timeout: 15_000 });
  await expect(page.locator('#accountName')).toHaveValue('Synthetic Desktop Edit');
  await page.locator('#accountName').fill('Synthetic Refused Edit');
  await expect(page.locator('#accountName')).toHaveValue('Synthetic Desktop Edit', { timeout: 15_000 });
  expect(await desktopName()).toBe('Synthetic Desktop Edit');
  await expect(page.getByText('1 change could not be saved')).toBeVisible();

  // Unpairing from the phone erases its copy and removes it on the desktop.
  await page.reload();
  const section = page.locator('[data-settings-section="deviceConnection"]');
  await section.getByRole('button', { name: /This device/, expanded: false }).click();
  await expect(section.getByText('Android phone')).toBeVisible();
  await section.getByRole('button', { name: 'Unpair this device' }).click();
  await section.getByRole('button', { name: 'Unpair and erase' }).click();
  await expect(page.getByRole('heading', { name: 'Connect to Fire Tools' })).toBeVisible();
  expect(await page.evaluate(() => localStorage.length)).toBe(0);
  expect(registry.list()).toEqual([]);

  expect(backups).toBe(0);
  expect(blocked).toEqual([]);
});

test('the device listener keeps desktop-only functions and other origins out', async ({ request }) => {
  const offer = registry.startPairing('full');
  const claim = await request.post(`${origin}/api/v1/device-pairings/claim`, { data: { code: offer.code, deviceName: 'Synthetic tablet' } });
  expect(claim.status()).toBe(201);
  const { token } = await claim.json() as { token: string };
  const headers = { Authorization: `Bearer ${token}` };

  expect((await request.get(`${origin}/api/v1/admin/backups`, { headers })).status()).toBe(403);
  expect((await request.post(`${origin}/api/v1/receipt-pairings`, { headers, data: {} })).status()).toBe(403);
  expect((await request.get(`${origin}/api/v1/sync/status`, { headers })).status()).toBe(200);
  expect((await request.post(`${origin}/api/v1/device-pairings/claim`, { data: { code: offer.code } })).status()).toBe(401);

  const page = await request.get(`${origin}/app/`);
  expect(page.headers()['content-security-policy']).toContain("frame-ancestors 'none'");
  expect(await page.text()).toContain('<meta name="fire-tools-client" content="device"');

  expect((await request.delete(`${origin}/api/v1/device`, { headers })).status()).toBe(204);
  expect((await request.get(`${origin}/api/v1/sync/status`, { headers })).status()).toBe(401);
});
