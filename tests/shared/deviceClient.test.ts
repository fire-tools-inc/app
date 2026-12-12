import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DevicePairingError,
  claimDevicePairing,
  defaultDeviceName,
  deviceApiBase,
  isDeviceClient,
  loadDevicePairing,
  pairingCodeFromLocation,
  removePairingCodeFromLocation,
  resetDeviceClientDetection,
  saveDevicePairing,
  unpairDevice,
  type DevicePairing,
} from '../../src/utils/deviceClient';
import { getApiBackend } from '../../src/utils/apiBase';

const pairing: DevicePairing = {
  token: 'synthetic-device-token',
  device: { id: 'synthetic-device', name: 'Synthetic phone', access: 'full' },
};

const markAsDeviceClient = () => {
  const meta = document.createElement('meta');
  meta.name = 'fire-tools-client';
  meta.content = 'device';
  document.head.appendChild(meta);
  resetDeviceClientDetection();
};

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), {
  status, headers: { 'Content-Type': 'application/json' },
});

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
});

afterEach(() => {
  document.head.querySelectorAll('meta[name="fire-tools-client"]').forEach((meta) => meta.remove());
  resetDeviceClientDetection();
  window.history.replaceState(null, '', '/');
  vi.unstubAllGlobals();
});

describe('device client detection', () => {
  it('is off unless the desktop marked the page it served', () => {
    expect(isDeviceClient()).toBe(false);
    markAsDeviceClient();
    expect(isDeviceClient()).toBe(true);
  });

  it('ignores an unrelated client marker', () => {
    const meta = document.createElement('meta');
    meta.name = 'fire-tools-client';
    meta.content = 'something-else';
    document.head.appendChild(meta);
    resetDeviceClientDetection();
    expect(isDeviceClient()).toBe(false);
  });

  it('resolves the desktop that served the page as the backend only once paired', async () => {
    markAsDeviceClient();
    expect(await getApiBackend()).toBeNull();
    saveDevicePairing(pairing);
    expect(await getApiBackend()).toEqual({ baseUrl: `${window.location.origin}/api/v1`, token: pairing.token, mode: 'device' });
  });
});

describe('device pairing storage', () => {
  it('round-trips a pairing and rejects malformed values', () => {
    expect(loadDevicePairing()).toBeNull();
    saveDevicePairing(pairing);
    expect(loadDevicePairing()).toEqual(pairing);
    for (const broken of ['{ not json', '{}', JSON.stringify({ token: '', device: pairing.device }),
      JSON.stringify({ token: 'x', device: { ...pairing.device, access: 'admin' } })]) {
      localStorage.setItem('fire-tools-device-pairing', broken);
      expect(loadDevicePairing(), broken).toBeNull();
    }
  });

  it('reads the pairing code from the link and removes it from the address', () => {
    window.history.replaceState(null, '', '/app/?pair=ABCD2345&x=1#/settings');
    expect(pairingCodeFromLocation()).toBe('ABCD2345');
    removePairingCodeFromLocation();
    expect(window.location.search).toBe('?x=1');
    expect(window.location.hash).toBe('#/settings');
    expect(pairingCodeFromLocation()).toBeNull();
    expect(pairingCodeFromLocation({ search: '?pair=%20' })).toBeNull();
  });

  it('suggests a recognisable device name', () => {
    expect(defaultDeviceName('Mozilla/5.0 (Linux; Android 16; Pixel) AppleWebKit Mobile Safari')).toBe('Android phone');
    expect(defaultDeviceName('Mozilla/5.0 (Linux; Android 16; Tablet) AppleWebKit Safari')).toBe('Android tablet');
    expect(defaultDeviceName('Mozilla/5.0 (iPhone; CPU iPhone OS 19_0 like Mac OS X)')).toBe('iPhone');
    expect(defaultDeviceName('Mozilla/5.0 (iPad; CPU OS 19_0 like Mac OS X)')).toBe('iPad');
    expect(defaultDeviceName('Mozilla/5.0 (Macintosh; Intel Mac OS X 15_0)')).toBe('Mac browser');
    expect(defaultDeviceName('')).toBe('Browser');
  });
});

describe('claiming a pairing code', () => {
  it('exchanges the code for a token and stores it', async () => {
    const fetchMock = vi.fn(async () => json(201, pairing));
    vi.stubGlobal('fetch', fetchMock);
    expect(await claimDevicePairing('ABCD-2345', 'Synthetic phone')).toEqual(pairing);
    expect(loadDevicePairing()).toEqual(pairing);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe(`${deviceApiBase()}/device-pairings/claim`);
    expect(init.method).toBe('POST');
    expect(JSON.parse(String(init.body))).toEqual({ code: 'ABCD-2345', deviceName: 'Synthetic phone' });
  });

  it('reports the desktop error code and stores nothing', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => json(401, { error: { code: 'pairing_invalid', message: 'Not valid.' } })));
    await expect(claimDevicePairing('WRONG', '')).rejects.toMatchObject({ code: 'pairing_invalid', status: 401 });
    expect(loadDevicePairing()).toBeNull();
  });

  it('reports an unreachable desktop and an unexpected answer', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError('Failed to fetch'); }));
    await expect(claimDevicePairing('ABCD2345', '')).rejects.toMatchObject({ code: 'network' });
    vi.stubGlobal('fetch', vi.fn(async () => json(201, { token: 'x' })));
    const failure = await claimDevicePairing('ABCD2345', '').catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(DevicePairingError);
    expect((failure as DevicePairingError).code).toBe('invalid_response');
    expect(loadDevicePairing()).toBeNull();
  });
});

describe('unpairing', () => {
  it('tells the desktop and erases everything stored in this browser', async () => {
    saveDevicePairing(pairing);
    localStorage.setItem('synthetic-cache', 'data');
    sessionStorage.setItem('synthetic-session', 'data');
    const fetchMock = vi.fn(async () => new Response(null, { status: 204 }));
    vi.stubGlobal('fetch', fetchMock);
    expect(await unpairDevice()).toBe(true);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe(`${deviceApiBase()}/device`);
    expect(init.method).toBe('DELETE');
    expect((init.headers as Record<string, string>).Authorization).toBe(`Bearer ${pairing.token}`);
    expect(localStorage.length).toBe(0);
    expect(sessionStorage.length).toBe(0);
  });

  it('still erases local data when the desktop is unreachable', async () => {
    saveDevicePairing(pairing);
    vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError('Failed to fetch'); }));
    expect(await unpairDevice()).toBe(false);
    expect(loadDevicePairing()).toBeNull();
  });
});
