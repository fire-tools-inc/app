import express, { type NextFunction, type Request, type Response } from 'express';
import cors, { type CorsOptions } from 'cors';
import rateLimit from 'express-rate-limit';
import type { Database as DB } from 'better-sqlite3';
import type { ServerEnv } from './env.js';
import { buildHealthRouter } from './routes/health.js';
import { buildUsersRouter } from './routes/users.js';
import { buildSettingsRouter } from './routes/settings.js';
import { buildNotificationsRouter } from './routes/notifications.js';
import { buildCalculatorRouter } from './routes/calculator.js';
import { buildMonteCarloRouter } from './routes/monteCarlo.js';
import { buildAssetAllocationRouter } from './routes/assetAllocation.js';
import { buildExpenseTrackerRouter } from './routes/expenseTracker.js';
import { buildExpensePlanningRouter } from './routes/expensePlanning.js';
import { buildNetWorthRouter } from './routes/netWorth.js';
import { buildQuestionnaireRouter } from './routes/questionnaire.js';
import { buildPdfImportsRouter } from './routes/pdfImports.js';
import { buildReceiptsRouter } from './routes/receipts.js';
import type { extractDocumentText } from './documentParser.js';
import { buildPortfolioBreakdownRouter } from './routes/portfolioBreakdown.js';
import { buildBanksRouter } from './routes/banks.js';
import { buildNotImplementedRouter } from './routes/notImplemented.js';
import { buildUiPreferencesRouter } from './routes/uiPreferences.js';
import { buildAdminRouter, type AdminState } from './routes/admin.js';
import { buildSyncRouter } from './routes/sync.js';
import { CSV_IMPORT_BODY_LIMIT_BYTES, buildImportsRouter, isCsvImportRoute } from './routes/imports.js';
import { requireBearerToken } from './auth.js';
import { logger } from './logger.js';
import { createSettingsFileStore, migrateLegacySettingsFile, type SettingsFileStore } from './settingsFile.js';

const MB = 1024 * 1024;
const DEFAULT_BODY_LIMIT_BYTES = 2 * MB;
const STATE_BODY_LIMIT_BYTES = 50 * MB;
const isStateRoute = (path: string): boolean => /^\/api\/v1\/state(\/|$)/i.test(path);

export interface BuildAppOptions {
  db: DB;
  env: ServerEnv;
  dbPath: string;
  disableRateLimit?: boolean;
  /**
   * Shared encryption-state object. Lets the embed layer keep the HTTP admin
   * route and its in-process `rekey()` method in sync. When omitted (e.g. in
   * unit-test apps), the router uses a closure-local flag seeded from
   * `Boolean(env.passphrase)`.
   */
  adminState?: AdminState;
  documentExtractor?: typeof extractDocumentText;
  /** Second bearer token, read per request; only used when `env.apiToken` is set. */
  secondaryApiToken?: () => string | null;
}

export const buildApp = ({ db, env, dbPath, disableRateLimit, adminState, documentExtractor, secondaryApiToken }: BuildAppOptions) => {
  const corsOptions: CorsOptions = {
    origin: (origin, cb) => {
      if (!origin) {
        cb(null, true);
        return;
      }
      if (env.corsAllowAll) {
        cb(null, true);
        return;
      }
      if (env.corsOrigins.includes(origin)) {
        cb(null, true);
        return;
      }
      cb(new Error(`Origin ${origin} not allowed by CORS policy`));
    },
    credentials: false,
    allowedHeaders: ['Authorization', 'Content-Type', 'x-user-id'],
    maxAge: 600,
  };

  const app = express();
  app.disable('x-powered-by');
  app.use(cors(corsOptions));
  // Authenticate before reading bodies; preflights were answered by cors().
  if (env.apiToken) app.use('/api/v1', requireBearerToken(env.apiToken, secondaryApiToken));
  // Whole-domain state documents may be large; every other route keeps 2 MB.
  const stateJson = express.json({ limit: STATE_BODY_LIMIT_BYTES });
  const defaultJson = express.json({ limit: DEFAULT_BODY_LIMIT_BYTES });
  // CSV imports arrive as the raw file; a JSON body there is left unparsed and rejected by the route.
  const csvText = express.text({ type: ['text/csv', 'text/plain'], limit: CSV_IMPORT_BODY_LIMIT_BYTES });
  app.use((req, res, next) => {
    if (isCsvImportRoute(req.path)) return csvText(req, res, next);
    return (isStateRoute(req.path) ? stateJson : defaultJson)(req, res, next);
  });

  const v1 = express.Router();
  if (!disableRateLimit) {
    v1.use(
      rateLimit({
        windowMs: env.rateLimit.windowMs,
        max: env.rateLimit.max,
        standardHeaders: 'draft-7',
        legacyHeaders: false,
        message: { error: { code: 'rate_limited', message: 'Too many requests, slow down.' } },
        // Open apps poll this cheap revision check every few seconds.
        skip: (req) => req.method === 'GET' && req.path === '/sync/status',
      }),
    );
  }
  // Settings file persistence: mirror DB → JSON in the DB's directory.
  // Skipped for in-memory DBs (tests) where there is no meaningful path.
  const isInMemoryDb = dbPath === ':memory:' || dbPath === '';
  let settingsFileStore: SettingsFileStore | undefined;
  if (!isInMemoryDb) {
    try {
      migrateLegacySettingsFile(dbPath);
      settingsFileStore = createSettingsFileStore(dbPath);
      // Initial mirror so the file always reflects current DB state at boot.
      settingsFileStore.syncFromDb(db);
    } catch (err) {
      logger.error('app', null, `failed to initialise settings file store: ${err}`);
      settingsFileStore = undefined;
    }
  }

  v1.use(buildHealthRouter(db, dbPath));
  v1.use(buildUsersRouter(db));
  v1.use(buildSettingsRouter(db, settingsFileStore));
  v1.use(buildNotificationsRouter(db));
  v1.use(buildCalculatorRouter(db));
  v1.use(buildMonteCarloRouter(db));
  v1.use(buildAssetAllocationRouter(db));
  v1.use(buildExpenseTrackerRouter(db));
  v1.use(buildExpensePlanningRouter(db));
  v1.use(buildNetWorthRouter(db));
  v1.use(buildQuestionnaireRouter(db));
  v1.use(buildPdfImportsRouter(db));
  const receipts = buildReceiptsRouter(db, documentExtractor);
  v1.use(receipts.router);
  v1.use(buildPortfolioBreakdownRouter(db));
  v1.use(buildBanksRouter(db));
  v1.use(buildUiPreferencesRouter(db));
  v1.use(buildSyncRouter(db, settingsFileStore));
  v1.use(buildImportsRouter(db));

  let encryptedFlag = Boolean(env.passphrase);
  const state: AdminState = adminState ?? {
    isEncrypted: () => encryptedFlag,
    setEncrypted: (v: boolean) => {
      encryptedFlag = v;
    },
  };
  v1.use(buildAdminRouter(db, dbPath, state));

  v1.use(buildNotImplementedRouter());
  app.use('/api/v1', v1);

  app.use((err: Error, req: Request, res: Response, _next: NextFunction) => {
    if (err.message?.startsWith('Origin ') && err.message.endsWith(' not allowed by CORS policy')) {
      res.status(403).json({ error: { code: 'cors_denied', message: err.message } });
      return;
    }
    if ('type' in err && err.type === 'entity.parse.failed') {
      res.status(400).json({ error: { code: 'invalid_body', message: 'Request body must be valid JSON.' } });
      return;
    }
    if ('type' in err && (err.type === 'charset.unsupported' || err.type === 'encoding.unsupported')) {
      res.status(400).json({ error: { code: 'invalid_body', message: 'Send the request body as uncompressed UTF-8 text.' } });
      return;
    }
    if ('type' in err && err.type === 'entity.too.large') {
      const limitBytes = isCsvImportRoute(req.path) ? CSV_IMPORT_BODY_LIMIT_BYTES
        : isStateRoute(req.path) ? STATE_BODY_LIMIT_BYTES : DEFAULT_BODY_LIMIT_BYTES;
      const limitMb = limitBytes / MB;
      res.status(413).json({ error: { code: 'payload_too_large', message: `Request body exceeds the ${limitMb} MB limit.` } });
      return;
    }
    logger.error('express', 'unhandled-error', err.message, { pii: { stack: err.stack } });
    res.status(500).json({
      error: { code: 'internal_error', message: 'An unexpected server error occurred. Check the server logs for details.' },
    });
  });

  return Object.assign(app, { closeReceiptUploads: receipts.close });
};
