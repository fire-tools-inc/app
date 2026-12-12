// @vitest-environment node

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const mobileAccess = require('../../electron/mobileAccess.cjs');

const HOST = 'synthetic-desktop.example-tailnet.ts.net';

describe('addresses told to paired devices', () => {
  it('reads them once per minute, however many devices ask', async () => {
    let clock = 0;
    let reads = 0;
    const cache = mobileAccess.createAddressCache({
      now: () => clock,
      load: async () => {
        reads += 1;
        return [`http://192.168.1.${reads}:47821`];
      },
    });
    const [first, second] = await Promise.all([cache.get(), cache.get()]);
    expect(first).toEqual(['http://192.168.1.1:47821']);
    expect(second).toEqual(first);
    clock = 59_999;
    expect(await cache.get()).toEqual(first);
    expect(reads).toBe(1);
    clock = 60_000;
    expect(await cache.get()).toEqual(['http://192.168.1.2:47821']);
  });

  it('takes what the settings screen just read, forgets on close and reads again after a failure', async () => {
    let fail = true;
    const cache = mobileAccess.createAddressCache({
      now: () => 0,
      load: async () => {
        if (fail) throw new Error('synthetic failure');
        return ['http://192.168.1.20:47821'];
      },
    });
    cache.set(['https://synthetic-desktop.example-tailnet.ts.net']);
    expect(await cache.get()).toEqual(['https://synthetic-desktop.example-tailnet.ts.net']);
    cache.clear();
    await expect(cache.get()).rejects.toThrow('synthetic failure');
    fail = false;
    expect(await cache.get()).toEqual(['http://192.168.1.20:47821']);
  });
});

describe('electron/mobileAccess.cjs preferences', () => {
  let userDataDir: string;

  beforeEach(() => {
    userDataDir = mkdtempSync(join(tmpdir(), 'fire-tools-mobile-access-'));
  });

  afterEach(() => {
    rmSync(userDataDir, { recursive: true, force: true });
  });

  it('is off on the default port until the user opts in, and reports unreadable preferences', () => {
    expect(mobileAccess.readPrefs(userDataDir)).toEqual({
      enabled: false, reach: 'lan', port: mobileAccess.DEFAULT_PORT, publicUrl: null, error: null,
    });
    writeFileSync(join(userDataDir, 'mobile-access.json'), '{ not json');
    expect(mobileAccess.readPrefs(userDataDir)).toMatchObject({ enabled: false, error: expect.any(String) });
    writeFileSync(join(userDataDir, 'mobile-access.json'), '"text"');
    expect(mobileAccess.readPrefs(userDataDir)).toMatchObject({ enabled: false, error: expect.any(String) });
  });

  it('saves the choice privately and falls back to safe values', () => {
    mobileAccess.writePrefs(userDataDir, { enabled: true, reach: 'tailscale', port: 51234, publicUrl: `https://${HOST}/` });
    const file = join(userDataDir, 'mobile-access.json');
    if (process.platform !== 'win32') expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(mobileAccess.readPrefs(userDataDir)).toEqual({
      enabled: true, reach: 'tailscale', port: 51234, publicUrl: `https://${HOST}`, error: null,
    });

    writeFileSync(file, JSON.stringify({ enabled: 'yes', reach: 'internet', port: 80, publicUrl: 'http://192.168.1.20:47821' }));
    expect(mobileAccess.readPrefs(userDataDir)).toEqual({
      enabled: false, reach: 'lan', port: mobileAccess.DEFAULT_PORT, publicUrl: null, error: null,
    });
    expect(JSON.parse(readFileSync(file, 'utf8')).enabled).toBe('yes');
  });

  it('accepts only an HTTPS origin as the phone address', () => {
    expect(mobileAccess.normalizePublicUrl('')).toEqual({ ok: true, origin: null });
    expect(mobileAccess.normalizePublicUrl(null)).toEqual({ ok: true, origin: null });
    expect(mobileAccess.normalizePublicUrl(` https://${HOST}:8443/ `)).toEqual({ ok: true, origin: `https://${HOST}:8443` });
    for (const invalid of [`http://${HOST}`, `https://user:secret@${HOST}`, `https://${HOST}/app`, `https://${HOST}/?x=1`, `https://${HOST}/#x`, 'not a url']) {
      expect(mobileAccess.normalizePublicUrl(invalid), invalid).toEqual({ ok: false, origin: null });
    }
  });
});

describe('electron/mobileAccess.cjs addresses', () => {
  const interfaces = {
    lo0: [{ family: 'IPv4', internal: true, address: '127.0.0.1' }],
    en0: [
      { family: 'IPv4', internal: false, address: '192.168.1.20' },
      { family: 'IPv6', internal: false, address: 'fe80::1' },
    ],
    en5: [{ family: 'IPv4', internal: false, address: '192.168.1.20' }, { family: 'IPv4', internal: false, address: '10.0.0.7' }],
    utun4: [{ family: 'IPv4', internal: false, address: '100.101.102.103' }],
    public0: [{ family: 'IPv4', internal: false, address: '203.0.113.9' }],
  };

  it('lists private network addresses once and never public ones', () => {
    expect(mobileAccess.lanOrigins(47821, interfaces)).toEqual(['http://192.168.1.20:47821', 'http://10.0.0.7:47821']);
  });

  it('binds loopback for Tailscale alone and all interfaces as soon as the local network is included', () => {
    expect(mobileAccess.listenHost('tailscale')).toBe('127.0.0.1');
    expect(mobileAccess.listenHost('lan')).toBe('0.0.0.0');
    expect(mobileAccess.listenHost('both')).toBe('0.0.0.0');
  });

  it('knows which connections a choice includes', () => {
    expect(['lan', 'tailscale', 'both'].map(mobileAccess.usesLan)).toEqual([true, false, true]);
    expect(['lan', 'tailscale', 'both'].map(mobileAccess.usesTailscale)).toEqual([false, true, true]);
    expect(mobileAccess.isReach('both')).toBe(true);
    expect(mobileAccess.isReach('internet')).toBe(false);
  });

  it('offers Tailscale on top of the local network: the tailnet address first, then Wi-Fi', () => {
    const lanOnly = ['http://192.168.1.20:47821', 'http://10.0.0.7:47821'];
    const serving = { running: true, serveUrl: `https://${HOST}`, ip: '100.101.102.103' };
    expect(mobileAccess.phoneOrigins({ reach: 'both', port: 47821, publicUrl: null, tailscale: serving, interfaces }))
      .toEqual([`https://${HOST}`, ...lanOnly]);
    expect(mobileAccess.phoneOrigins({ reach: 'both', port: 47821, publicUrl: 'https://proxy.example.test', tailscale: serving, interfaces }))
      .toEqual(['https://proxy.example.test', ...lanOnly]);
  });

  it('uses the tailnet address of this computer while Tailscale Serve is not set up', () => {
    const lanOnly = ['http://192.168.1.20:47821', 'http://10.0.0.7:47821'];
    const connected = { running: true, serveUrl: null, ip: '100.101.102.103' };
    expect(mobileAccess.phoneOrigins({ reach: 'both', port: 47821, publicUrl: null, tailscale: connected, interfaces }))
      .toEqual(['http://100.101.102.103:47821', ...lanOnly]);
    // Loopback only: the tailnet address cannot reach the listener without Serve.
    expect(mobileAccess.phoneOrigins({ reach: 'tailscale', port: 47821, publicUrl: null, tailscale: connected, interfaces })).toEqual([]);
  });

  it('still works on Wi-Fi when Tailscale is missing, stopped or unreadable', () => {
    const lanOnly = ['http://192.168.1.20:47821', 'http://10.0.0.7:47821'];
    for (const tailscale of [null, { running: false, serveUrl: null, ip: '100.101.102.103' }, { running: true, serveUrl: null, ip: null }]) {
      expect(mobileAccess.phoneOrigins({ reach: 'both', port: 47821, publicUrl: null, tailscale, interfaces })).toEqual(lanOnly);
    }
  });

  it('prefers the entered address over the detected Tailscale address', () => {
    const tailscale = { serveUrl: `https://${HOST}` };
    expect(mobileAccess.phoneOrigins({ reach: 'tailscale', port: 47821, publicUrl: null, tailscale, interfaces })).toEqual([`https://${HOST}`]);
    expect(mobileAccess.phoneOrigins({ reach: 'tailscale', port: 47821, publicUrl: 'https://proxy.example.test', tailscale, interfaces }))
      .toEqual(['https://proxy.example.test']);
    expect(mobileAccess.phoneOrigins({ reach: 'tailscale', port: 47821, publicUrl: null, tailscale: null, interfaces })).toEqual([]);
    expect(mobileAccess.phoneOrigins({ reach: 'lan', port: 47821, publicUrl: 'https://proxy.example.test', tailscale, interfaces }))
      .toEqual(['http://192.168.1.20:47821', 'http://10.0.0.7:47821']);
  });

  it('builds a pairing link for the phone app', () => {
    expect(mobileAccess.pairingLink(`https://${HOST}`, 'ABCD2345')).toBe(`https://${HOST}/app/?pair=ABCD2345`);
  });
});

describe('electron/mobileAccess.cjs Tailscale detection', () => {
  const serveConfig = (target: string, hostPort = `${HOST}:443`, extra: Record<string, unknown> = {}) => ({
    TCP: { [hostPort.split(':')[1]]: { HTTPS: true } },
    Web: { [hostPort]: { Handlers: { '/': { Proxy: target } } } },
    ...extra,
  });

  it('finds the mount that forwards to this app', () => {
    expect(mobileAccess.inspectServeConfig(serveConfig('http://127.0.0.1:47821'), 47821))
      .toEqual({ serveUrl: `https://${HOST}`, funnel: false, suggestedHttpsPort: 443 });
    expect(mobileAccess.inspectServeConfig(serveConfig('http://localhost:47821', `${HOST}:8443`), 47821))
      .toEqual({ serveUrl: `https://${HOST}:8443`, funnel: false, suggestedHttpsPort: 443 });
  });

  it('flags a mount that Funnel publishes to the internet', () => {
    const config = serveConfig('http://127.0.0.1:47821', `${HOST}:443`, { AllowFunnel: { [`${HOST}:443`]: true } });
    expect(mobileAccess.inspectServeConfig(config, 47821)).toMatchObject({ serveUrl: `https://${HOST}`, funnel: true });
  });

  it('suggests another HTTPS port instead of replacing a mount of another program', () => {
    expect(mobileAccess.inspectServeConfig(serveConfig('http://127.0.0.1:3000'), 47821))
      .toEqual({ serveUrl: null, funnel: false, suggestedHttpsPort: 8443 });
    expect(mobileAccess.serveCommands(47821, 8443)).toEqual({
      start: 'tailscale serve --bg --https=8443 47821', stop: 'tailscale serve --https=8443 off',
    });
    expect(mobileAccess.serveCommands(47821, 443)).toEqual({
      start: 'tailscale serve --bg 47821', stop: 'tailscale serve --https=443 off',
    });
    expect(mobileAccess.serveCommands(47821, null)).toEqual({ start: null, stop: null });
  });

  it('ignores path mounts, other ports and empty or malformed configurations', () => {
    const pathMount = { Web: { [`${HOST}:443`]: { Handlers: { '/tools': { Proxy: 'http://127.0.0.1:47821' } } } } };
    expect(mobileAccess.inspectServeConfig(pathMount, 47821).serveUrl).toBeNull();
    expect(mobileAccess.inspectServeConfig(serveConfig('http://127.0.0.1:47822'), 47821).serveUrl).toBeNull();
    expect(mobileAccess.inspectServeConfig(serveConfig('https://127.0.0.1:47821'), 47821).serveUrl).toBeNull();
    expect(mobileAccess.inspectServeConfig(serveConfig('not a url'), 47821).serveUrl).toBeNull();
    for (const empty of [{}, null, { Web: null }]) {
      expect(mobileAccess.inspectServeConfig(empty, 47821)).toEqual({ serveUrl: null, funnel: false, suggestedHttpsPort: 443 });
    }
  });

  it('reports a computer without Tailscale and never runs a command', async () => {
    let ran = false;
    const result = await mobileAccess.readTailscale({ port: 47821, find: () => null, run: async () => { ran = true; return {}; } });
    expect(result).toMatchObject({ installed: false, running: false, serveUrl: null, error: null });
    expect(result.commands.start).toBe('tailscale serve --bg 47821');
    expect(ran).toBe(false);
  });

  it('reads the device name and the Serve mount with read-only commands', async () => {
    const calls: string[][] = [];
    const run = async (_file: string, args: string[]) => {
      calls.push(args);
      return args[0] === 'status'
        ? { BackendState: 'Running', Self: { DNSName: `${HOST}.`, TailscaleIPs: ['fd7a:115c:a1e0::1', '100.101.102.103'] } }
        : serveConfig('http://127.0.0.1:47821');
    };
    const result = await mobileAccess.readTailscale({ port: 47821, find: () => '/synthetic/tailscale', run });
    expect(result).toMatchObject({
      installed: true, running: true, dnsName: HOST, ip: '100.101.102.103', serveUrl: `https://${HOST}`, funnel: false, error: null,
    });
    expect(calls).toEqual([['status', '--json', '--peers=false'], ['serve', 'status', '--json']]);
  });

  it('ignores a tailnet address that is missing or not a Tailscale IPv4 address', async () => {
    for (const ips of [undefined, [], ['fd7a:115c:a1e0::1'], ['192.168.1.20'], ['100.128.0.1'], 'not a list', [42]]) {
      const run = async (_file: string, args: string[]) => (args[0] === 'status'
        ? { BackendState: 'Running', Self: { DNSName: `${HOST}.`, TailscaleIPs: ips } }
        : {});
      const result = await mobileAccess.readTailscale({ port: 47821, find: () => '/synthetic/tailscale', run });
      expect(result.ip, JSON.stringify(ips)).toBeNull();
    }
  });

  it('does not ask for the Serve configuration while Tailscale is stopped', async () => {
    const calls: string[][] = [];
    const run = async (_file: string, args: string[]) => {
      calls.push(args);
      return { BackendState: 'Stopped', Self: { DNSName: `${HOST}.` } };
    };
    const result = await mobileAccess.readTailscale({ port: 47821, find: () => '/synthetic/tailscale', run });
    expect(result).toMatchObject({ installed: true, running: false, serveUrl: null });
    expect(calls).toHaveLength(1);
  });

  it('reports a client that does not answer instead of failing', async () => {
    const result = await mobileAccess.readTailscale({
      port: 47821, find: () => '/synthetic/tailscale', run: async () => { throw new Error('synthetic timeout'); },
    });
    expect(result).toMatchObject({ installed: true, running: false, error: 'synthetic timeout' });
  });

  it('looks in the usual install locations when PATH is minimal', () => {
    expect(mobileAccess.tailscaleCandidates('darwin', { PATH: '/usr/bin' })).toEqual(expect.arrayContaining([
      '/usr/bin/tailscale', '/opt/homebrew/bin/tailscale', '/Applications/Tailscale.app/Contents/MacOS/Tailscale',
    ]));
    expect(mobileAccess.findTailscale({ platform: 'linux', env: { PATH: '' }, exists: (file: string) => file === '/usr/sbin/tailscale' }))
      .toBe('/usr/sbin/tailscale');
    expect(mobileAccess.findTailscale({ platform: 'linux', env: {}, exists: () => false })).toBeNull();
  });
});
