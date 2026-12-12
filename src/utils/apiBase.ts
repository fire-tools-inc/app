/**
 * Resolves the API base URL the renderer should use for backend calls.
 *
 * Resolution order:
 *  1. User picked "custom" in Settings → use `customUrl` (+ /api/v1).
 *  2. Otherwise (default) → ask the Electron main process for the
 *     embedded backend URL via the `fireTools` bridge.
 *  0. A device client (page served by a desktop app to a paired phone) →
 *     that desktop's origin with the device token.
 *  3. If neither is available (pure-web build, no Electron, no override)
 *     → `null`. Callers should treat this as "backend features disabled".
 */

import { loadSettings } from './cookieSettings';
import { deviceApiBase, isDeviceClient, loadDevicePairing } from './deviceClient';
import { logger } from './logger';

export interface EmbeddedBackendInfo {
  url: string | null;
  dbPath: string | null;
  error: string | null;
  /** Bearer token required by the embedded API, when the desktop app set one. */
  token?: string | null;
}

interface FireToolsBridge {
  platform?: string;
  versions?: { electron?: string; chrome?: string; node?: string };
  getEmbeddedBackend?: () => Promise<EmbeddedBackendInfo>;
  openExternal?: (url: string) => Promise<boolean>;
  showNativeNotification?: (opts: {
    title: string;
    body?: string;
    urgency?: 'low' | 'normal' | 'critical';
  }) => Promise<boolean>;
  getDbEncryptionStatus?: () => Promise<{
    encrypted: boolean;
    safeStorageAvailable: boolean;
    hasStoredPassphrase: boolean;
  }>;
  setDbPassphrase?: (payload: {
    action: 'set' | 'rotate' | 'remove';
    currentPassphrase?: string;
    newPassphrase?: string;
  }) => Promise<
    | { ok: true; encrypted: boolean; backupPath: string | null }
    | { ok: false; code: string; message: string; backupPath?: string | null }
  >;
  onNavigate?: (callback: (path: string) => void) => () => void;
  onMenuAction?: (callback: (action: string) => void) => () => void;
  onUpdaterEvent?: (callback: (event: UpdaterEvent) => void) => () => void;
  updater?: {
    check: () => Promise<UpdaterState>;
    download: () => Promise<UpdaterState>;
    install: () => Promise<boolean>;
    getState: () => Promise<UpdaterState>;
    getPrefs: () => Promise<UpdaterPrefs>;
    setPrefs: (prefs: Partial<UpdaterPrefs>) => Promise<UpdaterPrefs>;
  };
  backups?: {
    list: () => Promise<{ ok: boolean; backups?: BackupRecord[]; error?: string }>;
    create: () => Promise<{ ok: boolean; backup?: BackupRecord; error?: string }>;
    restore: (opts: { backupId: string }) => Promise<{
      ok: boolean;
      restored?: string[];
      safetyBackupId?: string;
      error?: string;
    }>;
  };
  apiAccess?: {
    get: () => Promise<ApiAccessState>;
    set: (opts: { enabled?: boolean; port?: number }) => Promise<ApiAccessState>;
    regenerateToken: () => Promise<ApiAccessState>;
    copyToken: () => Promise<{ ok: boolean; error?: string }>;
  };
  mobileAccess?: {
    get: () => Promise<MobileAccessState>;
    set: (opts: { enabled?: boolean; reach?: MobileReach; port?: number; publicUrl?: string | null }) => Promise<MobileAccessState>;
    pair: (opts: { access: DeviceAccess }) => Promise<MobileAccessState>;
    cancelPairing: () => Promise<MobileAccessState>;
    revoke: (opts: { id: string }) => Promise<MobileAccessState>;
    /** Fires when a device paired or removed itself. */
    onChanged: (callback: () => void) => () => void;
  };
}

/** `both` offers the local network and Tailscale at the same time. */
export type MobileReach = 'lan' | 'tailscale' | 'both';
/** `full` devices can change data; `read` devices can only view it. */
export type DeviceAccess = 'full' | 'read';

export interface PairedDevice {
  id: string;
  name: string;
  access: DeviceAccess;
  createdAt: string;
  lastSeenAt: string | null;
}

/** Read-only view of Tailscale on this computer. */
export interface TailscaleState {
  installed: boolean;
  running: boolean;
  dnsName: string | null;
  /** This computer's tailnet IPv4 address while Tailscale is connected. */
  ip: string | null;
  /** HTTPS address that Tailscale Serve forwards to Fire Tools, when configured. */
  serveUrl: string | null;
  /** True when that address is also published on the internet through Funnel. */
  funnel: boolean;
  commands: { start: string | null; stop: string | null };
  error: string | null;
}

/** Desktop access for paired phones and tablets, as reported by the main process. */
export interface MobileAccessState {
  ok: boolean;
  enabled?: boolean;
  /** False when the embedded backend is not running (e.g. a custom backend is used). */
  available?: boolean;
  reach?: MobileReach;
  port?: number;
  defaultPort?: number;
  listening?: boolean;
  /** `in_use` when another program holds the port, otherwise the listen error. */
  portError?: string | null;
  /** HTTPS address entered by the user for Tailscale or another proxy. */
  publicUrl?: string | null;
  /** Addresses a phone can open, e.g. `http://192.168.1.20:47821`. */
  addresses?: string[];
  tailscale?: TailscaleState | null;
  devices?: PairedDevice[];
  pairing?: { access: DeviceAccess; expiresAt: string } | null;
  /** Only in the answer to `pair`: the one-time code and a link per address. */
  offer?: { code: string; links: string[] };
  error?: string;
}

/** Desktop API access for other local apps, scripts and agents, as reported by the main process. */
export interface ApiAccessState {
  ok: boolean;
  enabled?: boolean;
  /** False when the embedded backend is not running (e.g. a custom backend is used). */
  available?: boolean;
  /** Saved fixed port. */
  port?: number;
  defaultPort?: number;
  /** True when the API is served on the fixed port. */
  listening?: boolean;
  /** Address clients should use while access is on, including `/api/v1`. */
  baseUrl?: string | null;
  /** `in_use` when another program holds the port, otherwise the listen error. */
  portError?: string | null;
  discoveryFile?: string;
  error?: string;
}

export interface UpdaterPrefs {
  autoCheck: boolean;
  autoDownload: boolean;
  keepBackups: number;
  notifyOnly: boolean;
}

export type UpdaterStatus =
  | 'idle'
  | 'checking'
  | 'available'
  | 'not-available'
  | 'downloading'
  | 'downloaded'
  | 'backup-failed'
  | 'error'
  | 'disabled-dev'
  | 'disabled-missing-dep';

export interface UpdaterInfo {
  version?: string;
  releaseDate?: string;
  releaseName?: string;
  releaseNotes?: string;
}

export interface UpdaterProgress {
  percent?: number;
  transferred?: number;
  total?: number;
  bytesPerSecond?: number;
}

export interface UpdaterState {
  status: UpdaterStatus;
  error: string | null;
  info: UpdaterInfo | null;
  progress: UpdaterProgress | null;
  result?: { version?: string } | null;
}

export interface UpdaterEvent {
  status?: UpdaterStatus;
  error?: string | null;
  info?: UpdaterInfo | null;
  progress?: UpdaterProgress | null;
  backup?: {
    id: string;
    reason: string;
    kept?: string[];
    removed?: string[];
  };
  ts: number;
}

export interface BackupRecord {
  id: string;
  dir: string;
  timestamp: string;
  version: string;
  /** Bytes per file as recorded by the manifest (schema v1). */
  files?: Array<{ name: string; bytes: number; sha256: string }>;
  /** Total size in bytes across all files in the backup. */
  totalBytes?: number;
  valid?: boolean;
  error?: string;
}

declare global {
  interface Window {
    fireTools?: FireToolsBridge;
  }
}

const API_VERSION_PREFIX = '/api/v1';

let cachedEmbedded: EmbeddedBackendInfo | null = null;
let embeddedBackendRequest: Promise<EmbeddedBackendInfo | null> | null = null;

const stripTrailingSlash = (url: string): string => url.replace(/\/+$/, '');

const withVersion = (origin: string): string =>
  `${stripTrailingSlash(origin)}${API_VERSION_PREFIX}`;

export const getEmbeddedBackendInfo = async (): Promise<EmbeddedBackendInfo | null> => {
  if (cachedEmbedded && cachedEmbedded.url) return cachedEmbedded;
  const bridge = window.fireTools;
  const getEmbeddedBackend = bridge?.getEmbeddedBackend;
  if (!getEmbeddedBackend) return null;
  if (embeddedBackendRequest) return embeddedBackendRequest;

  embeddedBackendRequest = (async () => {
    try {
      cachedEmbedded = await getEmbeddedBackend();
      return cachedEmbedded;
    } catch (err) {
      logger.error('api-base', 'backend-resolution-failed', 'failed to resolve embedded backend URL', { pii: { error: (err as Error)?.message } });
      return null;
    } finally {
      embeddedBackendRequest = null;
    }
  })();

  return embeddedBackendRequest;
};

export interface ResolvedBackend {
  /** API base URL including `/api/v1`, without a trailing slash. */
  baseUrl: string;
  /** Bearer token to send with requests, or null when the backend has none. */
  token: string | null;
  /** `device`: this page is served by a desktop app to a paired phone or tablet. */
  mode: 'embedded' | 'custom' | 'device';
}

/**
 * Resolves the backend the renderer should talk to, including its access
 * token, or `null` when no backend is reachable (pure browser build with no
 * custom URL configured).
 */
export const getApiBackend = async (): Promise<ResolvedBackend | null> => {
  // A device client always talks to the desktop that served it, with its own token.
  if (isDeviceClient()) {
    const pairing = loadDevicePairing();
    return pairing ? { baseUrl: deviceApiBase(), token: pairing.token, mode: 'device' } : null;
  }
  const { backend } = loadSettings();

  // In custom mode honor the user's intent: never silently fall back to
  // embedded when the custom URL is missing — return null so callers surface
  // a clear "backend unreachable" error instead of querying an unexpected one.
  if (backend.mode === 'custom') {
    if (!backend.customUrl) return null;
    const token = typeof backend.customToken === 'string' ? backend.customToken.trim() : '';
    return { baseUrl: withVersion(backend.customUrl), token: token || null, mode: 'custom' };
  }

  const info = await getEmbeddedBackendInfo();
  if (!info?.url) return null;
  return {
    baseUrl: withVersion(info.url),
    token: typeof info.token === 'string' && info.token ? info.token : null,
    mode: 'embedded',
  };
};

/**
 * Returns the API base URL (including `/api/v1`) or `null` when no backend
 * is reachable (pure browser build with no custom URL configured).
 */
export const getApiBaseUrl = async (): Promise<string | null> => {
  const backend = await getApiBackend();
  return backend?.baseUrl ?? null;
};

/** Builds the versioned API base for an origin such as `http://localhost:3000`. */
export const apiBaseForOrigin = (origin: string): string => withVersion(origin);
