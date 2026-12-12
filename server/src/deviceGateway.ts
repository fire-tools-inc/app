/**
 * Network-facing front door for paired devices. It sits in front of the same
 * API the desktop app uses and adds what a listener beyond loopback needs:
 * per-device tokens, one-time pairing, view-only devices, no admin routes and
 * the built web client for phone browsers.
 */
import express, { type NextFunction, type Request, type RequestHandler, type Response } from 'express';
import fs from 'node:fs';
import { BlockList, isIP } from 'node:net';
import path from 'node:path';
import rateLimit from 'express-rate-limit';
import { z } from 'zod';
import { bearerToken, markAuthenticated } from './auth.js';
import type { ClaimResult, DeviceIdentity } from './deviceRegistry.js';
import { apiError, isApiError, parseBody, sendError } from './http.js';
import { logger } from './logger.js';

export interface DeviceBackupResult {
  ok: boolean;
  error?: string;
}

export interface DeviceGatewayOptions {
  /** The API application (`buildApp`); requests are handed to it once a device is authenticated. */
  api: RequestHandler;
  authenticate: (token: string) => DeviceIdentity | null;
  claimPairing: (code: string, deviceName: string) => ClaimResult;
  /** Proof that this desktop holds a device's pairing; null for a device it does not know. */
  proveIdentity: (deviceId: string, nonce: string) => string | null;
  /**
   * Every address a device can reach this desktop at, best first. Devices keep
   * them to follow the desktop from Wi-Fi to the tailnet and back.
   */
  addresses?: () => string[] | Promise<string[]>;
  /** Lets a device remove its own pairing. */
  revokeDevice: (id: string) => boolean;
  /** Called after a device was paired or removed itself, so the desktop UI can refresh. */
  onDevicesChanged?: () => void;
  /** Database backup taken before a device replaces desktop data. */
  createBackup?: () => Promise<DeviceBackupResult>;
  /** Directory of the built web client (`index.html` plus assets). */
  clientDir?: string;
  appVersion?: string;
}

const API_PREFIX = '/api/v1';
/** Marker the web client reads to know it is served by a desktop app, not the public demo. */
export const CLIENT_MODE_META = '<meta name="fire-tools-client" content="device" />';

const READ_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);
// Never offered beyond this computer: database passphrase changes and routes that open further listeners.
const DESKTOP_ONLY_ROUTES = [/^\/admin(\/|$)/i, /^\/receipt-pairings(\/|$)/i];

const privateNetworks = new BlockList();
privateNetworks.addSubnet('127.0.0.0', 8, 'ipv4');
privateNetworks.addSubnet('10.0.0.0', 8, 'ipv4');
privateNetworks.addSubnet('172.16.0.0', 12, 'ipv4');
privateNetworks.addSubnet('192.168.0.0', 16, 'ipv4');
privateNetworks.addSubnet('169.254.0.0', 16, 'ipv4');
// Carrier-grade NAT range, which Tailscale uses for device addresses.
privateNetworks.addSubnet('100.64.0.0', 10, 'ipv4');
privateNetworks.addAddress('::1', 'ipv6');
privateNetworks.addSubnet('fc00::', 7, 'ipv6');
privateNetworks.addSubnet('fe80::', 10, 'ipv6');

/** True for loopback, private, link-local and Tailscale addresses. */
export function isPrivateNetworkAddress(address: string | undefined): boolean {
  if (!address) return false;
  const plain = address.replace(/^::ffff:(?=\d+\.\d+\.\d+\.\d+$)/i, '').replace(/%.*$/, '');
  const family = isIP(plain);
  if (family === 0) return false;
  return privateNetworks.check(plain, family === 4 ? 'ipv4' : 'ipv6');
}

const claimBody = z.object({
  code: z.string().min(1).max(64),
  deviceName: z.string().max(200).optional(),
});

const proofBody = z.object({
  deviceId: z.string().uuid(),
  nonce: z.string().regex(/^[A-Za-z0-9_-]{22,128}$/),
});

const limiterMessage = (message: string) => ({ error: { code: 'rate_limited', message } });

function loadClientIndex(clientDir: string | undefined): string | null {
  if (!clientDir) return null;
  try {
    const html = fs.readFileSync(path.join(clientDir, 'index.html'), 'utf8');
    if (!html.includes('<head>')) throw new Error('index.html has no <head> element.');
    return html.replace('<head>', `<head>\n    ${CLIENT_MODE_META}`);
  } catch (error) {
    logger.error('device-gateway', 'client-unavailable', 'The web client for phones could not be loaded; the API still works.', {
      pii: { error: (error as Error).message },
    });
    return null;
  }
}

export function buildDeviceGateway(options: DeviceGatewayOptions) {
  const { api, authenticate, claimPairing, revokeDevice, proveIdentity, addresses, onDevicesChanged, createBackup, clientDir, appVersion } = options;
  const clientIndex = loadClientIndex(clientDir);
  const app = express();
  app.disable('x-powered-by');

  app.use((req, res, next) => {
    if (!isPrivateNetworkAddress(req.socket.remoteAddress)) {
      sendError(res, apiError(403, 'network_not_allowed', 'Fire Tools accepts devices on the same private network or tailnet only.'));
      return;
    }
    res.set({
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
      'X-Frame-Options': 'DENY',
      'Permissions-Policy': 'camera=(self), microphone=(), geolocation=()',
    });
    next();
  });

  // Tailscale Serve reaches this listener from loopback with X-Forwarded-For; the
  // limits are per connecting address and never trust that header.
  const claimLimiter = rateLimit({
    windowMs: 60_000, limit: 10, standardHeaders: 'draft-7', legacyHeaders: false,
    validate: { xForwardedForHeader: false },
    message: limiterMessage('Too many pairing attempts. Wait a minute and try again.'),
  });
  const failedAuthLimiter = rateLimit({
    windowMs: 5 * 60_000, limit: 30, standardHeaders: 'draft-7', legacyHeaders: false,
    validate: { xForwardedForHeader: false },
    requestWasSuccessful: (_req, res) => res.statusCode !== 401,
    skipSuccessfulRequests: true,
    message: limiterMessage('Too many requests with an invalid device token. Try again later.'),
  });

  const proofLimiter = rateLimit({
    windowMs: 60_000, limit: 60, standardHeaders: 'draft-7', legacyHeaders: false,
    validate: { xForwardedForHeader: false },
    message: limiterMessage('Too many identity checks. Wait a minute and try again.'),
  });

  const deviceOf = (res: Response): DeviceIdentity => res.locals.device as DeviceIdentity;

  // A device that was just paired must get its token even when the addresses cannot be read.
  const currentAddresses = async (): Promise<string[]> => {
    if (!addresses) return [];
    try {
      return await addresses();
    } catch (error) {
      logger.error('device-gateway', 'addresses-unavailable', 'The addresses of this desktop could not be read for a device.', {
        pii: { error: (error as Error).message },
      });
      return [];
    }
  };

  const device = express.Router();
  device.get('/health', (_req, res) => {
    res.set('Cache-Control', 'no-store').json({ status: 'ok', ...(appVersion ? { version: appVersion } : {}) });
  });

  device.post('/device-pairings/claim', claimLimiter, express.json({ limit: '4kb' }), async (req, res) => {
    const body = parseBody(claimBody, req.body);
    const result = claimPairing(body.code, body.deviceName ?? '');
    res.set('Cache-Control', 'no-store');
    if (!result.ok) {
      if (result.reason === 'limit') {
        sendError(res, apiError(409, 'device_limit_reached', 'Too many devices are paired. Remove one in Fire Tools on the desktop, then pair again.'));
        return;
      }
      sendError(res, apiError(401, result.reason === 'locked' ? 'pairing_locked' : 'pairing_invalid',
        result.reason === 'locked'
          ? 'Too many wrong codes. Create a new pairing code in Fire Tools on the desktop.'
          : 'This pairing code is not valid or has expired. Create a new one in Fire Tools on the desktop.'));
      return;
    }
    logger.systemEvent('device-gateway', 'device-paired', 'A device was paired.', { pii: { device: result.device.name, access: result.device.access } });
    onDevicesChanged?.();
    res.status(201).json({ token: result.token, device: result.device, addresses: await currentAddresses() });
  });

  // No token: a device asks this before it sends its token to an address it has not used yet.
  device.post('/device-proofs', proofLimiter, express.json({ limit: '4kb' }), (req, res) => {
    const body = parseBody(proofBody, req.body);
    const proof = proveIdentity(body.deviceId, body.nonce);
    res.set('Cache-Control', 'no-store');
    if (!proof) {
      sendError(res, apiError(404, 'device_unknown', 'This device is not paired with this desktop, or its access was removed.'));
      return;
    }
    res.json({ proof });
  });

  const requireDevice: RequestHandler = (req, res, next) => {
    // Preflights carry no credentials; the API's CORS handler answers them.
    if (req.method === 'OPTIONS') {
      next();
      return;
    }
    const supplied = bearerToken(req.header('authorization') ?? '');
    const identity = supplied ? authenticate(supplied) : null;
    if (!identity) {
      res.setHeader('WWW-Authenticate', 'Bearer');
      sendError(res, apiError(401, 'unauthorized', 'This device is not paired, or its access was removed. Pair it again in Fire Tools on the desktop.'));
      return;
    }
    res.locals.device = identity;
    next();
  };

  const requireFullAccess: RequestHandler = (req, res, next) => {
    if (READ_METHODS.has(req.method) || deviceOf(res).access === 'full') {
      next();
      return;
    }
    sendError(res, apiError(403, 'read_only_device', 'This device is paired as view only, so the change was not saved. Edit on the desktop, or pair the device again with full access.'));
  };

  device.use(failedAuthLimiter, requireDevice);

  device.get('/device', async (_req, res) => {
    res.set('Cache-Control', 'no-store').json({
      device: deviceOf(res),
      ...(appVersion ? { appVersion } : {}),
      addresses: await currentAddresses(),
    });
  });

  device.delete('/device', (_req, res) => {
    const { id, name } = deviceOf(res);
    revokeDevice(id);
    logger.systemEvent('device-gateway', 'device-unpaired', 'A device removed its own pairing.', { pii: { device: name } });
    onDevicesChanged?.();
    res.status(204).send();
  });

  device.post('/device/backups', requireFullAccess, (_req, res, next) => {
    if (!createBackup) {
      sendError(res, apiError(501, 'backup_unavailable', 'Database backups are not available on this desktop.'));
      return;
    }
    createBackup().then((result) => {
      if (result.ok) {
        res.status(201).json({ ok: true });
        return;
      }
      logger.error('device-gateway', 'backup-failed', 'A backup requested by a device failed.', { pii: { error: result.error } });
      sendError(res, apiError(500, 'backup_failed', 'The desktop could not back up its database, so nothing was changed.'));
    }).catch(next);
  });

  device.use(requireFullAccess, (req, res, next) => {
    if (req.method !== 'OPTIONS' && DESKTOP_ONLY_ROUTES.some((route) => route.test(req.path))) {
      sendError(res, apiError(403, 'desktop_only', 'This part of the API is available on the desktop computer only.'));
      return;
    }
    next('router');
  });

  app.use(API_PREFIX, device);

  // Authenticated device requests fall through to the full API, as the desktop's own user.
  app.use((req, res, next) => {
    if (req.path !== API_PREFIX && !req.path.startsWith(`${API_PREFIX}/`)) {
      next();
      return;
    }
    delete req.headers['x-user-id'];
    if (res.locals.device) markAuthenticated(req);
    api(req, res, next);
  });

  app.get('/', (_req, res) => res.redirect(302, '/app/'));

  const clientHeaders = (res: Response): void => {
    res.set('Content-Security-Policy', [
      "default-src 'self'",
      "script-src 'self' 'wasm-unsafe-eval'",
      "style-src 'self' 'unsafe-inline'",
      "img-src 'self' data: blob:",
      "font-src 'self' data:",
      // Optional features call services the user configures (model endpoints, price quotes).
      "connect-src 'self' https: http://localhost:* http://127.0.0.1:*",
      "worker-src 'self' blob:",
      "object-src 'none'",
      "base-uri 'self'",
      "form-action 'self'",
      "frame-ancestors 'none'",
    ].join('; '));
  };

  app.get('/app', (req, res) => {
    // Relative asset URLs need the trailing slash; Express matches both forms here.
    if (!req.path.endsWith('/')) {
      res.redirect(302, '/app/');
      return;
    }
    if (!clientIndex) {
      sendError(res, apiError(503, 'client_unavailable', 'This desktop build does not include the phone app. The API is still available to paired apps.'));
      return;
    }
    clientHeaders(res);
    res.set('Cache-Control', 'no-store').type('html').send(clientIndex);
  });

  if (clientIndex && clientDir) {
    app.use('/app', (_req, res, next) => {
      clientHeaders(res);
      next();
    }, express.static(clientDir, {
      index: false,
      redirect: false,
      dotfiles: 'ignore',
      setHeaders: (res, filePath) => {
        // Build output under assets/ is content-hashed.
        const hashed = filePath.includes(`${path.sep}assets${path.sep}`);
        res.setHeader('Cache-Control', hashed ? 'public, max-age=31536000, immutable' : 'no-cache');
      },
    }));
  }

  app.use((_req, res) => {
    sendError(res, apiError(404, 'not_found', 'Not found. Open /app/ for Fire Tools or use the API under /api/v1.'));
  });

  app.use((error: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (isApiError(error)) {
      sendError(res, error);
      return;
    }
    const failure = error as { type?: string; message?: string; stack?: string };
    if (failure.type === 'entity.parse.failed') {
      sendError(res, apiError(400, 'invalid_body', 'Request body must be valid JSON.'));
      return;
    }
    if (failure.type === 'entity.too.large') {
      sendError(res, apiError(413, 'payload_too_large', 'Request body is too large.'));
      return;
    }
    logger.error('device-gateway', 'unhandled-error', failure.message ?? String(error), { pii: { stack: failure.stack } });
    sendError(res, apiError(500, 'internal_error', 'An unexpected server error occurred. Check the desktop logs for details.'));
  });

  return app;
}
