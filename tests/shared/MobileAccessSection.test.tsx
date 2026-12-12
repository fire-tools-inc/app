import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MobileAccessSection } from '../../src/components/MobileAccessSection';
import type { MobileAccessState, TailscaleState } from '../../src/utils/apiBase';
import { expectDiagnostic } from './diagnostics';

const LAN = 'http://192.168.1.20:47821';
const SERVE = 'https://synthetic-desktop.example-tailnet.ts.net';

const off: MobileAccessState = {
  ok: true, enabled: false, available: true, reach: 'lan', port: 47821, defaultPort: 47821,
  listening: false, portError: null, publicUrl: null, addresses: [], tailscale: null, devices: [], pairing: null,
};
const lan = (overrides: Partial<MobileAccessState> = {}): MobileAccessState => ({
  ...off, enabled: true, listening: true, addresses: [LAN], ...overrides,
});
const TAILNET = 'http://100.101.102.103:47821';
const tailscale = (overrides: Partial<TailscaleState> = {}): TailscaleState => ({
  installed: true, running: true, dnsName: 'synthetic-desktop.example-tailnet.ts.net', ip: '100.101.102.103', serveUrl: null, funnel: false,
  commands: { start: 'tailscale serve --bg 47821', stop: 'tailscale serve --https=443 off' }, error: null, ...overrides,
});
const viaTailscale = (state: Partial<TailscaleState> = {}, overrides: Partial<MobileAccessState> = {}): MobileAccessState => {
  const detected = tailscale(state);
  return lan({ reach: 'tailscale', tailscale: detected, addresses: detected.serveUrl ? [detected.serveUrl] : [], ...overrides });
};

type Bridge = NonNullable<NonNullable<typeof window.fireTools>['mobileAccess']>;

function installBridge(initial: MobileAccessState, overrides: Partial<Bridge> = {}) {
  let changed: (() => void) | null = null;
  const bridge = {
    get: vi.fn(async () => initial),
    set: vi.fn(async (opts: Parameters<Bridge['set']>[0]) => (opts.enabled === false ? off : lan(opts.reach ? { reach: opts.reach } : {}))),
    pair: vi.fn(async (opts: Parameters<Bridge['pair']>[0]) => lan({
      pairing: { access: opts.access, expiresAt: new Date(Date.now() + 600_000).toISOString() },
      offer: { code: 'ABCD2345', links: [`${LAN}/app/?pair=ABCD2345`] },
    })),
    cancelPairing: vi.fn(async () => lan()),
    revoke: vi.fn(async () => lan()),
    onChanged: vi.fn((callback: () => void) => {
      changed = callback;
      return () => { changed = null; };
    }),
    ...overrides,
  };
  window.fireTools = { mobileAccess: bridge };
  return { bridge, emitChanged: () => changed?.() };
}

const button = (name: string | RegExp) => screen.getByRole('button', { name }) as HTMLButtonElement;
const renderSection = () => render(<MobileAccessSection collapsed={false} onToggle={() => {}} />);

afterEach(() => {
  cleanup();
  delete window.fireTools;
  vi.unstubAllGlobals();
});

describe('MobileAccessSection', () => {
  it('renders nothing outside the desktop app', () => {
    const { container } = renderSection();
    expect(container.innerHTML).toBe('');
  });

  it('is off by default and turns on for the local network with a plain warning', async () => {
    const { bridge } = installBridge(off);
    renderSection();
    await waitFor(() => expect(button('On').disabled).toBe(false));
    expect(button('Off').getAttribute('aria-pressed')).toBe('true');
    expect(screen.queryByText(/not encrypted/)).toBeNull();
    expect(screen.queryByRole('button', { name: 'Show pairing code' })).toBeNull();

    fireEvent.click(button('On'));
    await waitFor(() => expect(button('On').getAttribute('aria-pressed')).toBe('true'));
    expect(bridge.set).toHaveBeenCalledWith({ enabled: true });
    expect(screen.getByText(/the connection is not encrypted/).className).toContain('callout--warning');
    expect(screen.getByText(LAN).tagName).toBe('CODE');
  });

  it('explains why it is unavailable with a custom backend', async () => {
    installBridge({ ...off, available: false });
    renderSection();
    expect(await screen.findByText(/need the built-in database/)).toBeTruthy();
    expect(button('On').disabled).toBe(true);
  });

  it('shows a one-time code as a QR code and link, then clears it once a device paired', async () => {
    const { bridge, emitChanged } = installBridge(lan());
    renderSection();
    await waitFor(() => expect(button('Show pairing code').disabled).toBe(false));
    fireEvent.click(button('View only'));
    fireEvent.click(button('Show pairing code'));

    expect(await screen.findByText('ABCD-2345')).toBeTruthy();
    expect(bridge.pair).toHaveBeenCalledWith({ access: 'read' });
    expect(screen.getByRole('img', { name: 'QR code that pairs a device' }).querySelector('path')?.getAttribute('d')).toMatch(/^M/);
    expect(screen.getByText(`${LAN}/app/?pair=ABCD2345`).tagName).toBe('CODE');
    expect(screen.getByText(/The device will be view only/)).toBeTruthy();

    bridge.get.mockResolvedValue(lan({
      devices: [{ id: 'd1', name: 'Synthetic phone', access: 'read', createdAt: '2026-03-01T10:00:00.000Z', lastSeenAt: null }],
    }));
    act(() => emitChanged());
    expect(await screen.findByText('Synthetic phone')).toBeTruthy();
    expect(screen.queryByText('ABCD-2345')).toBeNull();
    expect(screen.getByText(/Has not connected yet/)).toBeTruthy();
  });

  it('cancels a pairing and removes a device', async () => {
    const devices = [{ id: 'd1', name: 'Synthetic phone', access: 'full' as const, createdAt: '2026-03-01T10:00:00.000Z', lastSeenAt: '2026-03-02T08:30:00.000Z' }];
    const { bridge } = installBridge(lan({ devices }));
    bridge.pair.mockResolvedValue(lan({
      devices,
      pairing: { access: 'full', expiresAt: new Date(Date.now() + 600_000).toISOString() },
      offer: { code: 'ABCD2345', links: [`${LAN}/app/?pair=ABCD2345`] },
    }));
    bridge.cancelPairing.mockResolvedValue(lan({ devices }));
    renderSection();
    fireEvent.click(await screen.findByRole('button', { name: 'Show pairing code' }));
    await screen.findByText('ABCD-2345');
    fireEvent.click(button('Cancel pairing'));
    await waitFor(() => expect(screen.queryByText('ABCD-2345')).toBeNull());
    expect(bridge.cancelPairing).toHaveBeenCalledOnce();

    bridge.revoke.mockResolvedValue(lan({ devices }));
    fireEvent.click(button('Remove Synthetic phone'));
    await waitFor(() => expect(bridge.revoke).toHaveBeenCalledWith({ id: 'd1' }));
  });

  it('gives the Tailscale command to run and never offers pairing without an address', async () => {
    const writeText = vi.fn(async () => {});
    vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText } });
    installBridge(viaTailscale());
    renderSection();
    expect((await screen.findByText('tailscale serve --bg 47821')).tagName).toBe('CODE');
    expect(screen.queryByText(/not encrypted/)).toBeNull();
    expect(button('Show pairing code').disabled).toBe(true);
    expect(screen.getByText(/no address to connect to yet/)).toBeTruthy();

    fireEvent.click(button('Copy command'));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith('tailscale serve --bg 47821'));
  });

  it('uses the address Tailscale Serve already forwards and warns about Funnel', async () => {
    const { bridge } = installBridge(viaTailscale({ serveUrl: SERVE, funnel: true }));
    renderSection();
    expect(await screen.findByText(`Tailscale Serve forwards ${SERVE} to Fire Tools.`)).toBeTruthy();
    expect(screen.getByText(/published on the internet through Tailscale Funnel/).getAttribute('role')).toBe('alert');
    expect(button('Show pairing code').disabled).toBe(false);

    fireEvent.click(button('Check again'));
    await waitFor(() => expect(bridge.get).toHaveBeenCalledTimes(2));
  });

  it('offers Tailscale on top of Wi-Fi: both addresses, labelled, with the tailnet one first', async () => {
    const { bridge } = installBridge(lan({ reach: 'both', tailscale: tailscale({ serveUrl: SERVE }), addresses: [SERVE, LAN] }), {
      pair: vi.fn(async (opts: Parameters<Bridge['pair']>[0]) => lan({
        reach: 'both', tailscale: tailscale({ serveUrl: SERVE }), addresses: [SERVE, LAN],
        pairing: { access: opts.access, expiresAt: new Date(Date.now() + 600_000).toISOString() },
        offer: { code: 'ABCD2345', links: [`${SERVE}/app/?pair=ABCD2345`, `${LAN}/app/?pair=ABCD2345`] },
      })),
    });
    renderSection();
    expect((await screen.findByRole('button', { name: 'Both' })).getAttribute('aria-pressed')).toBe('true');
    expect(button('Tailscale').getAttribute('aria-pressed')).toBe('false');
    expect(screen.getByText(/connect directly\. Devices signed in to your tailnet/)).toBeTruthy();
    expect(screen.getByText(/not encrypted/)).toBeTruthy();
    expect(screen.getByText(`Tailscale Serve forwards ${SERVE} to Fire Tools.`)).toBeTruthy();

    const rows = screen.getAllByRole('listitem').map(item => item.textContent);
    expect(rows[0]).toContain(SERVE);
    expect(rows[0]).toContain('Tailscale');
    expect(rows[1]).toContain(LAN);
    expect(rows[1]).toContain('Wi-Fi');

    fireEvent.click(button('Show pairing code'));
    await waitFor(() => expect(bridge.pair).toHaveBeenCalled());
    expect(await screen.findByText(`${SERVE}/app/?pair=ABCD2345`)).toBeTruthy();
    fireEvent.click(button('192.168.1.20:47821'));
    expect(screen.getByText(`${LAN}/app/?pair=ABCD2345`)).toBeTruthy();
  });

  it('pairs over the tailnet address before Tailscale Serve is set up', async () => {
    installBridge(lan({ reach: 'both', tailscale: tailscale(), addresses: [TAILNET, LAN] }));
    renderSection();
    expect(await screen.findByText(new RegExp(`can already connect at ${TAILNET.replace(/\./g, '\\.')}\\. Tailscale encrypts`))).toBeTruthy();
    expect(screen.getByText('tailscale serve --bg 47821').tagName).toBe('CODE');
    expect(screen.getAllByRole('listitem')[0].textContent).toContain('Tailscale');
    expect(button('Show pairing code').disabled).toBe(false);
  });

  it('keeps working on Wi-Fi when Tailscale is not available, and says what is missing', async () => {
    installBridge(lan({ reach: 'both', tailscale: tailscale({ installed: false, running: false, ip: null }), addresses: [LAN] }));
    renderSection();
    expect(await screen.findByText(/Tailscale was not found/)).toBeTruthy();
    expect(screen.queryByText(/can already connect at/)).toBeNull();
    expect(button('Show pairing code').disabled).toBe(false);
  });

  it('switches between Wi-Fi, Tailscale and both', async () => {
    const { bridge } = installBridge(lan());
    renderSection();
    fireEvent.click(await screen.findByRole('button', { name: 'Both' }));
    await waitFor(() => expect(bridge.set).toHaveBeenCalledWith({ reach: 'both' }));
  });

  it('guides the user when Tailscale is missing or stopped', async () => {
    installBridge(viaTailscale({ installed: false, running: false }));
    const first = renderSection();
    expect(await screen.findByText(/Tailscale was not found/)).toBeTruthy();
    expect(button('Get Tailscale')).toBeTruthy();
    first.unmount();

    installBridge(viaTailscale({ running: false }));
    renderSection();
    expect(await screen.findByText(/installed but not connected/)).toBeTruthy();
  });

  it('saves a phone address and explains an invalid one', async () => {
    const { bridge } = installBridge(viaTailscale(), {
      set: vi.fn(async () => ({ ...viaTailscale(), ok: false, error: 'invalid_public_url' })),
    });
    renderSection();
    const input = await screen.findByLabelText('Address for devices (optional)');
    fireEvent.change(input, { target: { value: 'http://desktop.example.test' } });
    fireEvent.click(button('Use this address'));
    expect((await screen.findByRole('alert')).textContent).toContain('starts with https://');
    expect(bridge.set).toHaveBeenCalledWith({ publicUrl: 'http://desktop.example.test' });
    expectDiagnostic('error', 'could not update mobile device access');
  });

  it('reports a port that another program holds and changes the port', async () => {
    const { bridge } = installBridge(lan({ listening: false, addresses: [], portError: 'in_use' }));
    renderSection();
    expect((await screen.findByText(/Port 47821 is used by another program/)).className).toContain('callout--danger');
    expect(button('Use this port').disabled).toBe(true);
    fireEvent.change(screen.getByLabelText('Port'), { target: { value: '80' } });
    expect(screen.getByText('Enter a whole number between 1024 and 65535.')).toBeTruthy();
    fireEvent.change(screen.getByLabelText('Port'), { target: { value: '51234' } });
    fireEvent.click(button('Use this port'));
    await waitFor(() => expect(bridge.set).toHaveBeenCalledWith({ port: 51234 }));
  });

  it('shows a failure to read the setting', async () => {
    installBridge(off, { get: vi.fn(async () => { throw new Error('synthetic IPC failure'); }) });
    renderSection();
    expect((await screen.findByRole('alert')).textContent).toContain('synthetic IPC failure');
    expectDiagnostic('error', 'could not read the mobile devices setting');
  });
});
