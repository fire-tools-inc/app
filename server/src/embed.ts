/**
 * Embed the HTTP server in-process (used by the Electron desktop app).
 *
 * Unlike the standalone `index.ts` entrypoint, this does NOT read from
 * `process.env`, does NOT install signal handlers, and does NOT call
 * `process.exit`. The caller (Electron main) is responsible for lifecycle.
 */
import { createServer as createHttpServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { initDb } from './db.js';
import { buildApp } from './app.js';
import type { ServerEnv } from './env.js';
import { rekeyDatabase, type RekeyAction, type RekeyResult } from './rekey.js';
import { logger, setLogSink, type LogSink } from './logger.js';
import { buildDeviceGateway, type DeviceGatewayOptions } from './deviceGateway.js';

export { createDeviceRegistry, isDeviceAccess } from './deviceRegistry.js';
export type { DeviceAccess, DeviceRegistry, DeviceSummary, PairingOffer } from './deviceRegistry.js';

export interface DeviceListenerOptions extends Omit<DeviceGatewayOptions, 'api'> {
  port: number;
  /** `127.0.0.1` when a local proxy such as Tailscale Serve fronts the listener, `0.0.0.0` for the local network. */
  host: string;
}

export interface EmbedOptions {
  /** Absolute path to the SQLite file (e.g. `${userData}/firetools.db`). */
  dbPath: string;
  /** Absolute path to the directory containing `*.up.sql` migrations. */
  migrationsPath: string;
  /** Host to bind. Defaults to `127.0.0.1` (loopback only). */
  host?: string;
  /** Port to bind. Defaults to `0` (random free port). */
  port?: number;
  /** Allow any origin (recommended when the renderer uses `file://`). */
  corsAllowAll?: boolean;
  /**
   * Optional SQLCipher passphrase. When provided, the database is opened in
   * encrypted mode; the caller (e.g. Electron + safeStorage) owns key storage.
   */
  passphrase?: string;
  /**
   * Optional bearer token required on every /api/v1 route except GET /health.
   * The caller hands it to its own clients (e.g. the Electron renderer).
   */
  apiToken?: string;
  /**
   * Optional second token, read on every request, accepted next to `apiToken`.
   * Electron uses it for Settings > API access so turning access off revokes it at once.
   */
  secondaryApiToken?: () => string | null;
  /** Optional sink that receives every formatted log line. Used by Electron
   *  to append to the on-disk log file alongside stderr output. */
  logSink?: LogSink;
}

export interface RekeyRequest {
  action: RekeyAction;
  currentPassphrase?: string;
  newPassphrase?: string;
}

export interface EmbeddedServer {
  url: string;
  port: number;
  host: string;
  dbPath: string;
  /** True when the embedded handle was opened with a passphrase. */
  encrypted: boolean;
  /**
   * Set / rotate / remove the database passphrase on the live handle.
   * The Electron wrapper is expected to call this directly (bypassing HTTP)
   * so it can update safeStorage atomically with the rekey result.
   */
  rekey: (req: RekeyRequest) => Promise<RekeyResult>;
  /**
   * Serves the same API on a second, fixed loopback port so other local apps
   * and scripts have a stable address. Moves it when called with another port;
   * rejects with the listen error (e.g. EADDRINUSE) and leaves no listener.
   */
  openPublicListener: (port: number) => Promise<{ port: number; url: string }>;
  /** Stops the fixed-port listener, if any. Idempotent. */
  closePublicListener: () => Promise<void>;
  /**
   * Serves paired devices (API behind per-device tokens plus the web client)
   * on its own port. Replaces a previous device listener; rejects with the
   * listen error and leaves no listener.
   */
  openDeviceListener: (options: DeviceListenerOptions) => Promise<{ port: number; host: string }>;
  /** Stops the device listener, if any. Idempotent. */
  closeDeviceListener: () => Promise<void>;
  /** Close the HTTP listeners and the SQLite handle. Idempotent. */
  close: () => Promise<void>;
}

const closeServer = (server: Server): Promise<void> => new Promise((resolve) => {
  server.close(() => resolve());
  server.closeAllConnections();
});

const isValidListenerPort = (port: number): boolean => Number.isInteger(port) && port >= 1024 && port <= 65535;

const listen = (handler: Parameters<typeof createHttpServer>[1], port: number, host: string): Promise<Server> =>
  new Promise((resolve, reject) => {
    const server = createHttpServer(handler);
    server.once('listening', () => {
      server.off('error', reject);
      resolve(server);
    });
    server.once('error', reject);
    server.listen(port, host);
  });

export const startEmbeddedServer = async (
  opts: EmbedOptions,
): Promise<EmbeddedServer> => {
  if (opts.logSink) {
    setLogSink(opts.logSink);
  }
  const host = opts.host ?? '127.0.0.1';
  const port = opts.port ?? 0;
  const env: ServerEnv = {
    port,
    host,
    databaseUrl: `file:${opts.dbPath}`,
    schemaPath: '../docs/database/schema.sql',
    migrationsPath: opts.migrationsPath,
    corsOrigins: [],
    corsAllowAll: opts.corsAllowAll ?? true,
    rateLimit: { windowMs: 15 * 60 * 1000, max: 1000 },
    nodeEnv: 'production',
    passphrase: opts.passphrase,
    apiToken: opts.apiToken,
  };

  const { db, dbPath } = initDb(env);

  // Shared encryption state — mutated by both the embed-level rekey() and the
  // HTTP admin router. Lets the two stay in sync without a process restart.
  const state = { encrypted: Boolean(opts.passphrase) };
  const adminState = {
    isEncrypted: () => state.encrypted,
    setEncrypted: (v: boolean) => {
      state.encrypted = v;
    },
  };

  const app = buildApp({
    db,
    env,
    dbPath,
    disableRateLimit: true,
    adminState,
    secondaryApiToken: opts.secondaryApiToken,
  });

  const server: Server = await new Promise((resolve, reject) => {
    const s = app.listen(port, host, () => resolve(s));
    s.once('error', reject);
  });

  const addr = server.address() as AddressInfo | null;
  const actualPort = addr?.port ?? port;
  const url = `http://${host}:${actualPort}`;

  let publicListener: { server: Server; port: number } | null = null;
  const closePublicListener = async () => {
    const current = publicListener;
    publicListener = null;
    if (current) await closeServer(current.server);
  };
  const openPublicListener = async (requestedPort: number) => {
    if (!isValidListenerPort(requestedPort)) {
      throw new RangeError(`Port must be an integer between 1024 and 65535 (got ${requestedPort}).`);
    }
    if (publicListener?.port === requestedPort) {
      return { port: requestedPort, url: `http://${host}:${requestedPort}` };
    }
    await closePublicListener();
    const extra = await listen(app, requestedPort, host);
    publicListener = { server: extra, port: requestedPort };
    return { port: requestedPort, url: `http://${host}:${requestedPort}` };
  };

  let deviceListener: Server | null = null;
  const closeDeviceListener = async () => {
    const current = deviceListener;
    deviceListener = null;
    if (current) await closeServer(current);
  };
  const openDeviceListener = async ({ port: devicePort, host: deviceHost, ...gateway }: DeviceListenerOptions) => {
    if (!isValidListenerPort(devicePort)) {
      throw new RangeError(`Port must be an integer between 1024 and 65535 (got ${devicePort}).`);
    }
    await closeDeviceListener();
    const listener = await listen(buildDeviceGateway({ ...gateway, api: app }), devicePort, deviceHost);
    // A phone that stops mid-request must not hold a connection open.
    listener.requestTimeout = 60_000;
    deviceListener = listener;
    return { port: devicePort, host: deviceHost };
  };

  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    try {
      await app.closeReceiptUploads();
    } finally {
      await closePublicListener();
      await closeDeviceListener();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
      try {
        db.close();
      } catch (err) {
        logger.error('embed', 'db-close-failed', (err as Error).message, {
          pii: { stack: (err as Error).stack },
        });
      }
    }
  };

  const rekey = async (req: RekeyRequest): Promise<RekeyResult> => {
    const result = await rekeyDatabase({
      db,
      dbPath,
      currentlyEncrypted: state.encrypted,
      action: req.action,
      currentPassphrase: req.currentPassphrase,
      newPassphrase: req.newPassphrase,
    });
    state.encrypted = result.encrypted;
    return result;
  };

  return {
    url,
    port: actualPort,
    host,
    dbPath,
    get encrypted() {
      return state.encrypted;
    },
    rekey,
    openPublicListener,
    closePublicListener,
    openDeviceListener,
    closeDeviceListener,
    close,
  };
};
