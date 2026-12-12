/**
 * Device client: the web app as served to a phone or tablet by a Fire Tools
 * desktop (Settings > Mobile devices). The desktop marks the page it serves;
 * the public demo and the desktop app itself are never device clients.
 *
 * Keep this module free of imports from the storage layer: demo detection and
 * the API base both depend on it.
 */

export type DeviceAccess = 'full' | 'read';

export interface DevicePairing {
  token: string;
  device: { id: string; name: string; access: DeviceAccess };
}

export class DevicePairingError extends Error {
  constructor(readonly code: string, message: string, readonly status: number) {
    super(message);
    this.name = 'DevicePairingError';
  }
}

const STORAGE_KEY = 'fire-tools-device-pairing';
const CLAIM_TIMEOUT_MS = 15_000;
/** Query parameter of the pairing link shown as a QR code on the desktop. */
export const PAIRING_PARAM = 'pair';

let detected: boolean | null = null;

/** True when this page was served by a desktop app for a paired device. */
export function isDeviceClient(): boolean {
  if (detected === null) {
    detected = typeof document !== 'undefined'
      && document.querySelector('meta[name="fire-tools-client"][content="device"]') !== null;
  }
  return detected;
}

/** Test helper: forget the cached detection after changing the document. */
export function resetDeviceClientDetection(): void {
  detected = null;
}

const isPairing = (value: unknown): value is DevicePairing => {
  if (value === null || typeof value !== 'object') return false;
  const { token, device } = value as { token?: unknown; device?: { id?: unknown; name?: unknown; access?: unknown } };
  return typeof token === 'string' && token.length > 0 && device !== null && typeof device === 'object'
    && typeof device.id === 'string' && typeof device.name === 'string'
    && (device.access === 'full' || device.access === 'read');
};

export function loadDevicePairing(): DevicePairing | null {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);
    return isPairing(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/** Throws when the browser refuses storage (e.g. private mode with storage disabled). */
export function saveDevicePairing(pairing: DevicePairing): void {
  window.localStorage.setItem(STORAGE_KEY, JSON.stringify(pairing));
}

export function clearDevicePairing(): void {
  try {
    window.localStorage.removeItem(STORAGE_KEY);
  } catch {
    // Nothing stored, nothing to clear.
  }
}

/** API base of the desktop that served this page, including `/api/v1`. */
export function deviceApiBase(): string {
  return `${window.location.origin}/api/v1`;
}

/** Pairing code from the link the QR code opens, if any. */
export function pairingCodeFromLocation(location: Pick<Location, 'search'> = window.location): string | null {
  try {
    const code = new URLSearchParams(location.search).get(PAIRING_PARAM);
    return code && code.trim() ? code.trim() : null;
  } catch {
    return null;
  }
}

/** Removes the single-use code from the address bar and the history entry. */
export function removePairingCodeFromLocation(): void {
  try {
    const url = new URL(window.location.href);
    if (!url.searchParams.has(PAIRING_PARAM)) return;
    url.searchParams.delete(PAIRING_PARAM);
    window.history.replaceState(window.history.state, '', `${url.pathname}${url.search}${url.hash}`);
  } catch {
    // The code is single use, so a leftover parameter is harmless.
  }
}

/** A recognisable default such as "Android phone"; the user can change it before pairing. */
export function defaultDeviceName(userAgent: string = typeof navigator !== 'undefined' ? navigator.userAgent : ''): string {
  if (/iPad/i.test(userAgent)) return 'iPad';
  if (/iPhone/i.test(userAgent)) return 'iPhone';
  if (/Android/i.test(userAgent)) return /Mobile/i.test(userAgent) ? 'Android phone' : 'Android tablet';
  if (/Macintosh|Mac OS X/i.test(userAgent)) return 'Mac browser';
  if (/Windows/i.test(userAgent)) return 'Windows browser';
  if (/Linux/i.test(userAgent)) return 'Linux browser';
  return 'Browser';
}

/**
 * Exchanges a one-time pairing code for this device's token and stores it.
 * Throws `DevicePairingError` with the desktop's error code, or `network`.
 */
export async function claimDevicePairing(code: string, deviceName: string): Promise<DevicePairing> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), CLAIM_TIMEOUT_MS);
  let response: Response;
  try {
    response = await fetch(`${deviceApiBase()}/device-pairings/claim`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code, deviceName }),
      cache: 'no-store',
      signal: controller.signal,
    });
  } catch (error) {
    throw new DevicePairingError('network', error instanceof Error ? error.message : String(error), 0);
  } finally {
    clearTimeout(timer);
  }
  const body = await response.json().catch(() => null) as { error?: { code?: unknown; message?: unknown } } | DevicePairing | null;
  if (!response.ok) {
    const failure = body && 'error' in body ? body.error : undefined;
    throw new DevicePairingError(
      typeof failure?.code === 'string' ? failure.code : `http_${response.status}`,
      typeof failure?.message === 'string' ? failure.message : `HTTP ${response.status}`,
      response.status,
    );
  }
  if (!isPairing(body)) throw new DevicePairingError('invalid_response', 'The desktop sent an unexpected answer.', response.status);
  const pairing: DevicePairing = { token: body.token, device: body.device };
  saveDevicePairing(pairing);
  return pairing;
}

/**
 * Removes this device's pairing on the desktop (best effort: the desktop may
 * be unreachable) and erases everything Fire Tools stored in this browser.
 * Returns false when the desktop could not be told; remove the device there.
 */
export async function unpairDevice(): Promise<boolean> {
  const pairing = loadDevicePairing();
  let told = false;
  if (pairing) {
    try {
      const response = await fetch(`${deviceApiBase()}/device`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${pairing.token}` },
        cache: 'no-store',
      });
      told = response.ok || response.status === 401;
    } catch {
      told = false;
    }
  }
  try {
    window.localStorage.clear();
    window.sessionStorage.clear();
  } catch {
    clearDevicePairing();
  }
  return told;
}
