import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DeviceConnectionSection } from '../../src/components/DeviceConnectionSection';
import { DeviceGate } from '../../src/components/DeviceGate';
import { loadDevicePairing, resetDeviceClientDetection, saveDevicePairing, type DevicePairing } from '../../src/utils/deviceClient';
import type { BackendSyncStatus } from '../../src/utils/backendSync';
import { expectDiagnostic } from './diagnostics';

const syncStatus = vi.hoisted(() => ({ current: null as BackendSyncStatus | null }));
vi.mock('../../src/hooks/useBackendSync', () => ({
  useSyncStatus: () => syncStatus.current,
}));

const idle: BackendSyncStatus = {
  state: 'saved', pending: 0, rejected: [], conflicts: [], issues: [], resolving: false, lastSavedAt: null,
};
const pairing: DevicePairing = {
  token: 'synthetic-device-token',
  device: { id: 'synthetic-device', name: 'Synthetic phone', access: 'full' },
};
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), {
  status, headers: { 'Content-Type': 'application/json' },
});
const reload = vi.fn();

function markAsDeviceClient() {
  const meta = document.createElement('meta');
  meta.name = 'fire-tools-client';
  meta.content = 'device';
  document.head.appendChild(meta);
  resetDeviceClientDetection();
}

const renderGate = () => render(<DeviceGate><p>Synthetic app</p></DeviceGate>);

beforeEach(() => {
  localStorage.clear();
  syncStatus.current = idle;
  reload.mockClear();
  vi.stubGlobal('location', { ...window.location, reload, origin: 'http://192.168.1.20:47821', search: '', href: 'http://192.168.1.20:47821/app/' });
});

afterEach(() => {
  cleanup();
  document.head.querySelectorAll('meta[name="fire-tools-client"]').forEach((meta) => meta.remove());
  resetDeviceClientDetection();
  vi.unstubAllGlobals();
});

describe('DeviceGate', () => {
  it('stays out of the way in the desktop app and the public demo', () => {
    renderGate();
    expect(screen.getByText('Synthetic app')).toBeTruthy();
    expect(screen.queryByText('Connect to Fire Tools')).toBeNull();
  });

  it('asks an unpaired device for the code and opens the app once paired', async () => {
    markAsDeviceClient();
    const fetchMock = vi.fn(async () => json(201, pairing));
    vi.stubGlobal('fetch', fetchMock);
    renderGate();
    expect(screen.getByRole('heading', { name: /Connect to Fire Tools/ })).toBeTruthy();
    expect(screen.queryByText('Synthetic app')).toBeNull();
    const submit = screen.getByRole('button', { name: 'Pair this device' }) as HTMLButtonElement;
    expect(submit.disabled).toBe(true);

    fireEvent.change(screen.getByLabelText('Pairing code'), { target: { value: 'abcd-2345' } });
    fireEvent.change(screen.getByLabelText(/Device name/), { target: { value: 'Synthetic phone' } });
    fireEvent.click(submit);

    expect(await screen.findByText('Synthetic app')).toBeTruthy();
    const [, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(JSON.parse(String(init.body))).toEqual({ code: 'ABCD-2345', deviceName: 'Synthetic phone' });
    expect(loadDevicePairing()).toEqual(pairing);
    expect(reload).not.toHaveBeenCalled();
  });

  it('pairs straight from a scanned link, once', async () => {
    markAsDeviceClient();
    vi.stubGlobal('location', { ...window.location, reload, search: '?pair=ABCD2345', href: 'http://192.168.1.20:47821/app/?pair=ABCD2345' });
    const fetchMock = vi.fn(async () => json(201, pairing));
    vi.stubGlobal('fetch', fetchMock);
    renderGate();
    expect(await screen.findByText('Synthetic app')).toBeTruthy();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('explains a wrong or expired code in the page language and lets the user retry', async () => {
    markAsDeviceClient();
    vi.stubGlobal('fetch', vi.fn(async () => json(401, { error: { code: 'pairing_invalid', message: 'server text' } })));
    renderGate();
    fireEvent.change(screen.getByLabelText('Pairing code'), { target: { value: 'WRONG123' } });
    fireEvent.click(screen.getByRole('button', { name: 'Pair this device' }));
    expect((await screen.findByRole('alert')).textContent).toContain('not valid or has expired');
    expect((screen.getByRole('button', { name: 'Pair this device' }) as HTMLButtonElement).disabled).toBe(false);
    expect(screen.queryByText('Synthetic app')).toBeNull();
    expectDiagnostic('error', 'This device could not be paired.');
  });

  it('tells the user when the computer does not answer', async () => {
    markAsDeviceClient();
    vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError('Failed to fetch'); }));
    renderGate();
    fireEvent.change(screen.getByLabelText('Pairing code'), { target: { value: 'ABCD2345' } });
    fireEvent.click(screen.getByRole('button', { name: 'Pair this device' }));
    expect((await screen.findByRole('alert')).textContent).toContain('The computer did not answer');
    expectDiagnostic('error', 'This device could not be paired.');
  });

  it('opens the app for a paired device and marks a view-only one', () => {
    markAsDeviceClient();
    saveDevicePairing({ ...pairing, device: { ...pairing.device, access: 'read' } });
    renderGate();
    expect(screen.getByText('Synthetic app')).toBeTruthy();
    expect(screen.getByRole('status').textContent).toContain('View only');
  });

  it('asks a removed device to pair again and restarts cleanly afterwards', async () => {
    markAsDeviceClient();
    saveDevicePairing(pairing);
    syncStatus.current = { ...idle, state: 'unauthorized' };
    vi.stubGlobal('fetch', vi.fn(async () => json(201, pairing)));
    renderGate();
    expect(screen.getByText(/no longer paired with the computer/)).toBeTruthy();
    expect(screen.queryByText('Synthetic app')).toBeNull();
    expect((screen.getByLabelText(/Device name/) as HTMLInputElement).value).toBe('Synthetic phone');

    fireEvent.change(screen.getByLabelText('Pairing code'), { target: { value: 'ABCD2345' } });
    fireEvent.click(screen.getByRole('button', { name: 'Pair this device' }));
    await waitFor(() => expect(reload).toHaveBeenCalledOnce());
  });

  it('lets a removed device erase its local copy', async () => {
    markAsDeviceClient();
    saveDevicePairing(pairing);
    localStorage.setItem('synthetic-cache', 'data');
    syncStatus.current = { ...idle, state: 'unauthorized' };
    vi.stubGlobal('fetch', vi.fn(async () => json(401, { error: { code: 'unauthorized', message: 'removed' } })));
    renderGate();
    fireEvent.click(screen.getByRole('button', { name: /Erase Fire Tools data from this device/ }));
    await waitFor(() => expect(reload).toHaveBeenCalledOnce());
    expect(localStorage.length).toBe(0);
  });
});

describe('DeviceConnectionSection', () => {
  const renderSection = () => render(<DeviceConnectionSection collapsed={false} onToggle={() => {}} />);

  it('is hidden outside a paired device client', () => {
    expect(renderSection().container.innerHTML).toBe('');
    markAsDeviceClient();
    cleanup();
    expect(renderSection().container.innerHTML).toBe('');
  });

  it('shows the pairing and unpairs only after confirmation', async () => {
    markAsDeviceClient();
    saveDevicePairing(pairing);
    const fetchMock = vi.fn(async () => new Response(null, { status: 204 }));
    vi.stubGlobal('fetch', fetchMock);
    renderSection();
    expect(screen.getByText('Synthetic phone')).toBeTruthy();
    expect(screen.getByText('http://192.168.1.20:47821').tagName).toBe('CODE');

    fireEvent.click(screen.getByRole('button', { name: /Unpair this device/ }));
    expect(fetchMock).not.toHaveBeenCalled();
    expect(screen.getByText(/The data on your computer is not changed/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByText(/The data on your computer is not changed/)).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: /Unpair this device/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Unpair and erase' }));
    await waitFor(() => expect(reload).toHaveBeenCalledOnce());
    expect(loadDevicePairing()).toBeNull();
  });

  it('warns about changes that have not reached the computer', () => {
    markAsDeviceClient();
    saveDevicePairing(pairing);
    syncStatus.current = { ...idle, state: 'offline', pending: 3 };
    renderSection();
    fireEvent.click(screen.getByRole('button', { name: /Unpair this device/ }));
    expect(screen.getByText(/\(3\) will be lost/)).toBeTruthy();
  });
});
