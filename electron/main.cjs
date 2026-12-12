// Electron main process. Plain CommonJS so it loads cleanly even though
// the root package.json declares "type": "module" for Vite.
const { app, BrowserWindow, clipboard, shell, ipcMain, nativeImage, nativeTheme, Notification, safeStorage } = require('electron');
const path = require('node:path');
const fs = require('node:fs');

const windowState = require('./windowState.cjs');
const { installMenu, DOCS_URL, REPO_URL } = require('./menu.cjs');
const backup = require('./backup.cjs');
const updater = require('./updater.cjs');
const logFile = require('./logFile.cjs');
const apiAccess = require('./apiAccess.cjs');
const mobileAccess = require('./mobileAccess.cjs');
const crypto = require('node:crypto');

const isDev = !app.isPackaged && Boolean(process.env.ELECTRON_RENDERER_URL);
const isMac = process.platform === 'darwin';

// Force the product name early so the OS (especially macOS NotificationCenter
// in dev mode, where the bundle id is Electron's default) attributes
// notifications, the menu bar, and About panel to "Fire Tools".
app.setName('Fire Tools');

// Unpackaged runs can point at a separate profile so experiments with a branch
// never migrate or overwrite the real desktop data. Set before the single
// instance lock so the isolated run does not collide with the installed app.
const isolatedUserData = !app.isPackaged ? process.env.FIRE_TOOLS_USER_DATA_DIR?.trim() : '';
if (isolatedUserData) {
  app.setPath('userData', path.resolve(isolatedUserData));
  console.log(`[fire-tools] using isolated profile ${app.getPath('userData')}`);
}

// Resolve the brand icon once. Used for native notifications and the macOS
// Dock so the user always sees the Fire Tools logo regardless of how the
// app is launched (dev electron binary vs packaged app).
const BRAND_ICON_PATH = path.join(__dirname, 'build', 'icon.png');
let brandIconImage = null;
try {
  if (fs.existsSync(BRAND_ICON_PATH)) {
    const img = nativeImage.createFromPath(BRAND_ICON_PATH);
    if (!img.isEmpty()) brandIconImage = img;
  }
} catch (err) {
  console.warn('[fire-tools] could not load brand icon:', err && err.message ? err.message : err);
}

// Enforce single instance: prevents two processes racing on the SQLite DB
// and gives users a clean "focus existing window" UX when they re-launch.
const gotSingleInstanceLock = app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) {
  app.quit();
  return;
}

let mainWindow = null;
let embeddedServer = null;
let embeddedServerError = null;
// Optional override: when set (e.g. by `npm run electron:dev:full`), the
// renderer points at a standalone backend instead of the in-process embedded
// one. Empty string / unset disables the override.
const externalBackendUrl = (process.env.FIRETOOLS_BACKEND_URL || '').trim() || null;
const externalBackendToken = (process.env.FIRETOOLS_BACKEND_TOKEN || '').trim() || null;
// Every API call to the embedded backend must carry this per-launch token, so
// other local pages and processes cannot read the database through it.
const embeddedApiToken = crypto.randomBytes(32).toString('base64url');
// Token for other local apps, scripts and agents while Settings > API access
// is on. It survives restarts until regenerated, and is revoked (null) as soon
// as access is turned off.
let clientApiToken = null;
// Phones and tablets paired under Settings > Mobile devices. Created with the
// embedded backend; null while a custom backend is used.
let deviceRegistry = null;

// Path where we persist the safeStorage-encrypted passphrase blob. Kept in
// the same userData dir as the DB so a single backup captures both.
function passphraseFilePath() {
  return path.join(app.getPath('userData'), 'db-passphrase.enc');
}

// Returns the plaintext passphrase if a blob exists and safeStorage can
// decrypt it; null otherwise. Never throws — keychain failures must not
// prevent the app from starting unencrypted.
function loadStoredPassphrase() {
  try {
    const file = passphraseFilePath();
    if (!fs.existsSync(file)) return null;
    if (!safeStorage.isEncryptionAvailable()) {
      console.warn('[fire-tools] safeStorage unavailable; cannot decrypt stored passphrase');
      return null;
    }
    const blob = fs.readFileSync(file);
    return safeStorage.decryptString(blob);
  } catch (err) {
    console.error('[fire-tools] failed to load stored passphrase:', err);
    return null;
  }
}

function savePassphrase(passphrase) {
  if (!safeStorage.isEncryptionAvailable()) {
    throw new Error('OS keychain is not available; cannot store passphrase securely.');
  }
  const blob = safeStorage.encryptString(passphrase);
  const file = passphraseFilePath();
  fs.writeFileSync(file, blob, { mode: 0o600 });
}

function removeStoredPassphrase() {
  try {
    const file = passphraseFilePath();
    if (fs.existsSync(file)) fs.unlinkSync(file);
  } catch (err) {
    console.error('[fire-tools] failed to remove stored passphrase:', err);
  }
}

// Initialise the on-disk log file before anything else can call logInfo/Error.
// Logs live next to the SQLite DB so bug reports and backups always travel
// together. Size cap defaults to 50MB; users can adjust via Settings.
try {
  logFile.init({ dir: app.getPath('userData') });
} catch (err) {
  console.error('[fire-tools] failed to init log file:', err);
}

// Wrap raw console output so every main-process diagnostic also lands in the
// on-disk log file alongside backend/renderer entries. Kept tiny on purpose;
// callers still get console output, the file just gets a mirrored copy.
function nowStamp() {
  const d = new Date();
  const pad = (n, w = 2) => String(n).padStart(w, '0');
  return (
    `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}-` +
    `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`
  );
}

function mainLogLine(level, parts) {
  const text = parts
    .map((p) => {
      if (p instanceof Error) return p.stack || p.message;
      if (typeof p === 'string') return p;
      try { return JSON.stringify(p); } catch { return String(p); }
    })
    .join(' ');
  return `[${nowStamp()}] [electron-main] [system] [${level}]: ${text}\n`;
}

function logInfo(...args) {
  console.log(...args);
  try { logFile.append(mainLogLine('info', args)); } catch { /* ignore */ }
}

function logWarn(...args) {
  console.warn(...args);
  try { logFile.append(mainLogLine('warn', args)); } catch { /* ignore */ }
}

function logError(...args) {
  console.error(...args);
  try { logFile.append(mainLogLine('error', args)); } catch { /* ignore */ }
}

async function startEmbedded() {
  if (externalBackendUrl) {
    logInfo(`[fire-tools] using external backend at ${externalBackendUrl} — skipping embedded server`);
    return;
  }
  try {
    const dbPath = path.join(app.getPath('userData'), 'firetools.db');
    // Use __dirname-relative paths so resolution works whether we're launched
    // unpackaged (electron electron/main.cjs → __dirname = <repo>/electron)
    // or packaged inside an asar (__dirname = .../app.asar/electron). In both
    // cases server/ is the sibling directory next to electron/.
    const projectRoot = path.resolve(__dirname, '..');
    const migrationsPath = path.join(projectRoot, 'server', 'migrations');
    const embedEntry = path.join(projectRoot, 'server', 'dist', 'embed.js');

    if (!fs.existsSync(migrationsPath)) {
      throw new Error(`Migrations directory not found at ${migrationsPath}`);
    }
    if (!fs.existsSync(embedEntry)) {
      throw new Error(
        `Embedded server entry not found at ${embedEntry}. Did you run \`npm --prefix server run build\`?`
      );
    }

    const passphrase = loadStoredPassphrase();

    const embedModule = await import(
      require('node:url').pathToFileURL(embedEntry).href
    );
    embeddedServer = await embedModule.startEmbeddedServer({
      dbPath,
      migrationsPath,
      host: '127.0.0.1',
      corsAllowAll: true,
      apiToken: embeddedApiToken,
      secondaryApiToken: () => clientApiToken,
      passphrase: passphrase || undefined,
      // Funnel backend log lines into the same on-disk file the renderer
      // writes to, so bug-report exports contain both sides of the stack.
      logSink: (line) => logFile.append(line),
    });
    logInfo(
      `[fire-tools] embedded backend started at ${embeddedServer.url} (db: ${embeddedServer.dbPath}, encrypted: ${embeddedServer.encrypted})`
    );
    deviceRegistry = embedModule.createDeviceRegistry({ file: mobileAccess.devicesPath(app.getPath('userData')) });
  } catch (err) {
    embeddedServerError = err && err.message ? err.message : String(err);
    logError('[fire-tools] failed to start embedded backend:', err);
  }
}

function loadInitialRoute(win) {
  // Open directly to the FIRE Calculator so the primary tool is visible
  // without the user having to click through the homepage tiles.
  const initialRoute = '/fire-calculator';
  if (isDev) {
    // Dev server runs in `--mode electron` (base '/'), so we hit the route
    // directly without the web build's `/demo` basename.
    win.loadURL(`${process.env.ELECTRON_RENDERER_URL}${initialRoute}`);
    win.webContents.openDevTools({ mode: 'detach' });
  } else {
    win.loadFile(path.join(__dirname, '..', 'dist-electron', 'index.html'), {
      hash: initialRoute,
    });
  }
}

function createWindow() {
  const state = windowState.loadState();

  mainWindow = new BrowserWindow({
    width: state.width,
    height: state.height,
    x: state.x,
    y: state.y,
    minWidth: 960,
    minHeight: 600,
    backgroundColor: '#0B1415',
    title: 'Fire Tools',
    show: false, // show after ready-to-show to avoid white flash
    // Native macOS look: hide the title bar but keep traffic-light controls
    // inset into the window. Other platforms keep the standard frame.
    ...(isMac
      ? {
          titleBarStyle: 'hiddenInset',
          trafficLightPosition: { x: 14, y: 14 },
        }
      : {}),
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
    },
  });

  windowState.attach(mainWindow);

  mainWindow.once('ready-to-show', () => {
    if (state.isMaximized) mainWindow.maximize();
    mainWindow.show();
  });

  // Open external links in the default browser, not in the Electron window.
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith('http://') || url.startsWith('https://')) {
      shell.openExternal(url);
      return { action: 'deny' };
    }
    return { action: 'allow' };
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
  });

  loadInitialRoute(mainWindow);
}

function focusMainWindow() {
  if (!mainWindow) {
    createWindow();
    return;
  }
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}

ipcMain.handle('fire-tools:embedded-backend-info', () => {
  if (externalBackendUrl) {
    return { url: externalBackendUrl, dbPath: null, error: null, token: externalBackendToken };
  }
  return {
    url: embeddedServer ? embeddedServer.url : null,
    dbPath: embeddedServer ? embeddedServer.dbPath : null,
    error: embeddedServerError,
    token: embeddedServer ? embeddedApiToken : null,
  };
});

const tokenCipher = {
  isAvailable: () => safeStorage.isEncryptionAvailable(),
  encrypt: (plain) => safeStorage.encryptString(plain).toString('base64'),
  decrypt: (encoded) => safeStorage.decryptString(Buffer.from(encoded, 'base64')),
};
const messageOf = (err) => (err && err.message ? err.message : String(err));

let apiAccessQueue = Promise.resolve();
let publicListener = { port: null, error: null };

// API access changes touch the listener, the token and files; run them in order.
function serializeApiAccess(task) {
  const run = apiAccessQueue.then(task, task);
  apiAccessQueue = run.catch(() => {});
  return run;
}

function apiAccessState(prefs) {
  const listening = publicListener.port !== null;
  const origin = listening ? `http://127.0.0.1:${publicListener.port}` : embeddedServer && embeddedServer.url;
  return {
    ok: true,
    enabled: prefs.enabled,
    available: Boolean(embeddedServer),
    port: prefs.port,
    defaultPort: apiAccess.DEFAULT_PORT,
    listening,
    baseUrl: prefs.enabled && origin ? `${origin}/api/v1` : null,
    portError: publicListener.error,
    discoveryFile: apiAccess.discoveryPath(app.getPath('userData')),
  };
}

// Applies the saved preference: issues or revokes the client token, opens or
// closes the fixed-port listener and writes or removes the connection file.
async function applyApiAccess({ regenerate = false } = {}) {
  const userDataDir = app.getPath('userData');
  const prefs = apiAccess.readPrefs(userDataDir, tokenCipher);
  if (prefs.error) logWarn('[fire-tools] API access preference:', prefs.error);
  try {
    if (!prefs.enabled || !embeddedServer) {
      clientApiToken = null;
      publicListener = { port: null, error: null };
      if (embeddedServer) await embeddedServer.closePublicListener();
      apiAccess.removeDiscovery(userDataDir);
      return apiAccessState(prefs);
    }
    if (regenerate || !prefs.token) {
      prefs.token = apiAccess.newToken();
      apiAccess.writePrefs(userDataDir, prefs, tokenCipher);
    }
    try {
      await embeddedServer.openPublicListener(prefs.port);
      publicListener = { port: prefs.port, error: null };
    } catch (err) {
      await embeddedServer.closePublicListener();
      publicListener = { port: null, error: err && err.code === 'EADDRINUSE' ? 'in_use' : messageOf(err) };
      logWarn(`[fire-tools] API access could not listen on port ${prefs.port}; using the app's own address:`, err);
    }
    clientApiToken = prefs.token;
    const state = apiAccessState(prefs);
    apiAccess.writeDiscovery(userDataDir, {
      apiBaseUrl: state.baseUrl,
      token: prefs.token,
      stablePort: state.listening,
      appVersion: app.getVersion(),
      pid: process.pid,
      startedAt: new Date().toISOString(),
    });
    return state;
  } catch (err) {
    // Never leave a token active that clients cannot discover or the user cannot see.
    clientApiToken = null;
    logError('[fire-tools] could not apply API access:', err);
    try { apiAccess.removeDiscovery(userDataDir); } catch { /* reported above */ }
    return { ...apiAccessState(prefs), ok: false, error: messageOf(err) };
  }
}

ipcMain.handle('fire-tools:api-access-get', () => serializeApiAccess(() => applyApiAccess()));

ipcMain.handle('fire-tools:api-access-set', (_event, opts) => serializeApiAccess(async () => {
  if (!opts || typeof opts !== 'object') return { ok: false, error: 'Expected { enabled?, port? }.' };
  if (opts.enabled !== undefined && typeof opts.enabled !== 'boolean') return { ok: false, error: 'enabled must be a boolean.' };
  if (opts.port !== undefined && !apiAccess.isValidPort(opts.port)) {
    return { ok: false, error: 'Port must be a whole number between 1024 and 65535.' };
  }
  const userDataDir = app.getPath('userData');
  const prefs = apiAccess.readPrefs(userDataDir, tokenCipher);
  const next = { ...prefs };
  if (opts.port !== undefined) next.port = opts.port;
  if (opts.enabled !== undefined) {
    next.enabled = opts.enabled;
    // Turning access off revokes the token; turning it on again issues a new one.
    if (!opts.enabled) next.token = null;
  }
  try {
    apiAccess.writePrefs(userDataDir, next, tokenCipher);
  } catch (err) {
    logError('[fire-tools] could not save the API access preference:', err);
    return { ...apiAccessState(prefs), ok: false, error: messageOf(err) };
  }
  logInfo(`[fire-tools] API access ${next.enabled ? 'enabled' : 'disabled'} on port ${next.port}`);
  return applyApiAccess();
}));

ipcMain.handle('fire-tools:api-access-regenerate', () => serializeApiAccess(() => {
  logInfo('[fire-tools] API access token regenerated');
  return applyApiAccess({ regenerate: true });
}));

// The token goes straight to the clipboard so it never enters the renderer.
ipcMain.handle('fire-tools:api-access-copy-token', () => {
  if (!clientApiToken) return { ok: false, error: 'API access is off.' };
  clipboard.writeText(clientApiToken);
  return { ok: true };
});

let mobileAccessQueue = Promise.resolve();
let deviceListener = { port: null, host: null, error: null };

// Mobile access changes touch the listener and files; run them in order.
function serializeMobileAccess(task) {
  const run = mobileAccessQueue.then(task, task);
  mobileAccessQueue = run.catch(() => {});
  return run;
}

async function createDatabaseBackup() {
  const result = await backup.createBackup({
    userDataDir: app.getPath('userData'),
    version: app.getVersion(),
  });
  const prefs = await updater.getPrefs();
  await backup.rotateBackups({
    userDataDir: app.getPath('userData'),
    keep: prefs && typeof prefs.keepBackups === 'number' ? prefs.keepBackups : 3,
  });
  return result;
}

function notifyMobileAccessChanged() {
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('fire-tools:mobile-access-changed');
}

// What paired devices are told when they ask where this desktop can be reached.
const phoneAddresses = mobileAccess.createAddressCache({
  load: async () => (await mobileAccessState(mobileAccess.readPrefs(app.getPath('userData')))).addresses,
});

async function closeDeviceListener() {
  deviceListener = { port: null, host: null, error: null };
  phoneAddresses.clear();
  if (embeddedServer) await embeddedServer.closeDeviceListener();
}

async function mobileAccessState(prefs, { detect = true } = {}) {
  const listening = deviceListener.port !== null;
  const tailscale = prefs.enabled && mobileAccess.usesTailscale(prefs.reach) && detect
    ? await mobileAccess.readTailscale({ port: prefs.port })
    : null;
  if (tailscale && tailscale.error) logWarn('[fire-tools] Tailscale could not be read:', tailscale.error);
  const addresses = listening
    ? mobileAccess.phoneOrigins({ reach: prefs.reach, port: prefs.port, publicUrl: prefs.publicUrl, tailscale })
    : [];
  // Without detection the Tailscale addresses are unknown: keep what devices were last told.
  if (detect) phoneAddresses.set(addresses);
  return {
    ok: true,
    enabled: prefs.enabled,
    available: Boolean(embeddedServer && deviceRegistry),
    reach: prefs.reach,
    port: prefs.port,
    defaultPort: mobileAccess.DEFAULT_PORT,
    listening,
    portError: deviceListener.error,
    publicUrl: prefs.publicUrl,
    addresses,
    tailscale,
    devices: deviceRegistry ? deviceRegistry.list() : [],
    pairing: deviceRegistry && listening ? deviceRegistry.activePairing() : null,
  };
}

// Applies the saved preference: opens, moves or closes the device listener.
async function applyMobileAccess(options) {
  const userDataDir = app.getPath('userData');
  const prefs = mobileAccess.readPrefs(userDataDir);
  if (prefs.error) logWarn('[fire-tools] mobile devices preference:', prefs.error);
  try {
    if (!prefs.enabled || !embeddedServer || !deviceRegistry) {
      if (deviceRegistry) deviceRegistry.cancelPairing();
      await closeDeviceListener();
      return mobileAccessState(prefs, options);
    }
    const host = mobileAccess.listenHost(prefs.reach);
    if (deviceListener.port !== prefs.port || deviceListener.host !== host) {
      deviceRegistry.cancelPairing();
      try {
        await embeddedServer.openDeviceListener({
          port: prefs.port,
          host,
          authenticate: (token) => deviceRegistry.authenticate(token),
          claimPairing: (code, name) => deviceRegistry.claim(code, name),
          revokeDevice: (id) => deviceRegistry.revoke(id),
          proveIdentity: (deviceId, nonce) => deviceRegistry.prove(deviceId, nonce),
          addresses: () => phoneAddresses.get(),
          onDevicesChanged: notifyMobileAccessChanged,
          createBackup: () => createDatabaseBackup().then(() => ({ ok: true }), (err) => {
            logError('[fire-tools] backup requested by a paired device failed:', err);
            return { ok: false, error: messageOf(err) };
          }),
          clientDir: path.join(__dirname, '..', 'dist-electron'),
          appVersion: app.getVersion(),
        });
        deviceListener = { port: prefs.port, host, error: null };
        logInfo(`[fire-tools] mobile devices listener on ${host}:${prefs.port}`);
      } catch (err) {
        await closeDeviceListener();
        deviceListener.error = err && err.code === 'EADDRINUSE' ? 'in_use' : messageOf(err);
        logWarn(`[fire-tools] mobile devices listener could not use port ${prefs.port}:`, err);
      }
    }
    return mobileAccessState(prefs, options);
  } catch (err) {
    logError('[fire-tools] could not apply mobile device access:', err);
    try { await closeDeviceListener(); } catch { /* reported above */ }
    return { ...(await mobileAccessState(prefs, { detect: false })), ok: false, error: messageOf(err) };
  }
}

ipcMain.handle('fire-tools:mobile-access-get', () => serializeMobileAccess(() => applyMobileAccess()));

ipcMain.handle('fire-tools:mobile-access-set', (_event, opts) => serializeMobileAccess(async () => {
  if (!opts || typeof opts !== 'object') return { ok: false, error: 'Expected { enabled?, reach?, port?, publicUrl? }.' };
  if (opts.enabled !== undefined && typeof opts.enabled !== 'boolean') return { ok: false, error: 'enabled must be a boolean.' };
  if (opts.reach !== undefined && !mobileAccess.isReach(opts.reach)) return { ok: false, error: 'reach must be "lan", "tailscale" or "both".' };
  if (opts.port !== undefined && !mobileAccess.isValidPort(opts.port)) {
    return { ok: false, error: 'Port must be a whole number between 1024 and 65535.' };
  }
  const userDataDir = app.getPath('userData');
  const prefs = mobileAccess.readPrefs(userDataDir);
  const next = { ...prefs };
  if (opts.enabled !== undefined) next.enabled = opts.enabled;
  if (opts.reach !== undefined) next.reach = opts.reach;
  if (opts.port !== undefined) next.port = opts.port;
  if (opts.publicUrl !== undefined) {
    const parsed = mobileAccess.normalizePublicUrl(opts.publicUrl);
    if (!parsed.ok) return { ok: false, error: 'invalid_public_url' };
    next.publicUrl = parsed.origin;
  }
  try {
    mobileAccess.writePrefs(userDataDir, next);
  } catch (err) {
    logError('[fire-tools] could not save the mobile devices preference:', err);
    return { ...(await mobileAccessState(prefs, { detect: false })), ok: false, error: messageOf(err) };
  }
  logInfo(`[fire-tools] mobile device access ${next.enabled ? 'enabled' : 'disabled'} (${next.reach}, port ${next.port})`);
  return applyMobileAccess();
}));

ipcMain.handle('fire-tools:mobile-access-pair', (_event, opts) => serializeMobileAccess(async () => {
  const access = opts && opts.access === 'read' ? 'read' : 'full';
  const state = await applyMobileAccess();
  if (!state.ok || !state.listening || !deviceRegistry) {
    return { ...state, ok: false, error: state.error || 'not_listening' };
  }
  const offer = deviceRegistry.startPairing(access);
  logInfo(`[fire-tools] mobile device pairing started (${access})`);
  return {
    ...state,
    pairing: { access: offer.access, expiresAt: offer.expiresAt },
    // The code is short lived and single use; device tokens never reach the renderer.
    offer: { code: offer.code, links: state.addresses.map((origin) => mobileAccess.pairingLink(origin, offer.code)) },
  };
}));

ipcMain.handle('fire-tools:mobile-access-cancel-pairing', () => serializeMobileAccess(() => {
  if (deviceRegistry) deviceRegistry.cancelPairing();
  return applyMobileAccess({ detect: false });
}));

ipcMain.handle('fire-tools:mobile-access-revoke', (_event, opts) => serializeMobileAccess(async () => {
  if (!opts || typeof opts.id !== 'string') return { ok: false, error: 'id required' };
  if (!deviceRegistry) return { ok: false, error: 'Mobile devices need the built-in database.' };
  try {
    deviceRegistry.revoke(opts.id);
    logInfo('[fire-tools] a paired device was removed');
  } catch (err) {
    logError('[fire-tools] could not remove a paired device:', err);
    return { ...(await applyMobileAccess({ detect: false })), ok: false, error: messageOf(err) };
  }
  return applyMobileAccess({ detect: false });
}));

ipcMain.handle('fire-tools:get-db-encryption-status', () => ({
  encrypted: embeddedServer ? embeddedServer.encrypted : false,
  safeStorageAvailable: safeStorage.isEncryptionAvailable(),
  hasStoredPassphrase: fs.existsSync(passphraseFilePath()),
}));

// Set / rotate / remove the database passphrase. Orchestrates the rekey on
// the embedded server with the keychain write so the two stay in sync: only
// persist the new passphrase to safeStorage if the rekey succeeded, and try
// to roll back the rekey if persisting fails.
ipcMain.handle('fire-tools:set-db-passphrase', async (_event, payload) => {
  if (!embeddedServer) {
    return { ok: false, code: 'server_not_ready', message: 'Embedded server is not running.' };
  }
  if (!payload || typeof payload !== 'object') {
    return { ok: false, code: 'invalid_request', message: 'Missing payload.' };
  }
  const { action, currentPassphrase, newPassphrase } = payload;
  if (action !== 'set' && action !== 'rotate' && action !== 'remove') {
    return { ok: false, code: 'invalid_action', message: `Unknown action: ${String(action)}` };
  }
  const needsNew = action === 'set' || action === 'rotate';
  if (needsNew && (typeof newPassphrase !== 'string' || newPassphrase.length < 8)) {
    return {
      ok: false,
      code: 'invalid_passphrase',
      message: 'New passphrase must be at least 8 characters long.',
    };
  }
  if ((action === 'rotate' || action === 'remove') && typeof currentPassphrase !== 'string') {
    return {
      ok: false,
      code: 'invalid_request',
      message: 'Current passphrase is required.',
    };
  }
  if (needsNew && !safeStorage.isEncryptionAvailable()) {
    return {
      ok: false,
      code: 'safe_storage_unavailable',
      message:
        'OS keychain is not available. On Linux, install a keyring (gnome-keyring or kwallet) and re-launch the app.',
    };
  }

  let result;
  try {
    result = await embeddedServer.rekey({ action, currentPassphrase, newPassphrase });
  } catch (err) {
    const code = err && err.code ? err.code : 'rekey_failed';
    const message = err && err.message ? err.message : 'Failed to update database passphrase.';
    return { ok: false, code, message };
  }

  try {
    if (action === 'remove') {
      removeStoredPassphrase();
    } else {
      savePassphrase(newPassphrase);
    }
  } catch (persistErr) {
    console.error('[fire-tools] rekey succeeded but persisting passphrase failed:', persistErr);
    // Attempt to roll back so the on-disk DB state matches what's in the keychain.
    let rollbackOk = false;
    try {
      if (action === 'set') {
        await embeddedServer.rekey({
          action: 'remove',
          currentPassphrase: newPassphrase,
        });
        rollbackOk = true;
      } else if (action === 'rotate') {
        await embeddedServer.rekey({
          action: 'rotate',
          currentPassphrase: newPassphrase,
          newPassphrase: currentPassphrase,
        });
        rollbackOk = true;
      } else if (action === 'remove') {
        // Removal succeeded but we couldn't delete the keychain blob; the DB
        // is now unencrypted but we still have an old encrypted blob on disk.
        // Best effort: try again to delete.
        removeStoredPassphrase();
        rollbackOk = true;
      }
    } catch (rollbackErr) {
      console.error('[fire-tools] rollback also failed:', rollbackErr);
    }
    return {
      ok: false,
      code: 'persist_failed',
      message: rollbackOk
        ? 'Failed to save the new passphrase to the OS keychain. Database was reverted; try again.'
        : `Failed to save passphrase AND failed to revert the database change. Recover from the backup at ${result.backupPath ?? '(no backup)'}.`,
      backupPath: result.backupPath ?? null,
    };
  }

  return {
    ok: true,
    encrypted: result.encrypted,
    backupPath: result.backupPath ?? null,
  };
});

ipcMain.handle('fire-tools:open-external', (_event, url) => {
  if (typeof url !== 'string') return false;
  if (!url.startsWith('http://') && !url.startsWith('https://')) return false;
  shell.openExternal(url);
  return true;
});

// --- Log file IPC -------------------------------------------------------
// Renderer ships fully formatted log lines (already PII-gated) to be
// appended to the shared on-disk log. setMaxMb adjusts the rotation
// threshold without restarting the app.
ipcMain.handle('fire-tools:log-append', (_event, line) => {
  if (typeof line !== 'string' || line.length === 0) return false;
  try { logFile.append(line); return true; } catch { return false; }
});

ipcMain.handle('fire-tools:log-set-max-mb', (_event, mb) => {
  const num = typeof mb === 'number' ? mb : Number(mb);
  if (!Number.isFinite(num) || num <= 0) return false;
  try { logFile.setMaxBytes(Math.floor(num) * 1024 * 1024); return true; } catch { return false; }
});

ipcMain.handle('fire-tools:log-get-info', () => {
  try {
    const info = logFile.getInfo();
    return { ok: true, ...info, maxMb: Math.round(info.maxBytes / (1024 * 1024)) };
  } catch (err) {
    return { ok: false, error: err && err.message ? err.message : String(err) };
  }
});

// Hold strong references to in-flight Notifications. Electron's docs warn
// that without this the GC can collect them before they're displayed,
// which is exactly what was happening on macOS — show() returned but the
// toast never reached NotificationCenter.
const liveNotifications = new Set();

// Show a native OS notification (macOS NotificationCenter / Windows Action
// Center / Linux libnotify). Title is required; everything else is opt-in.
function showNativeNotification(opts) {
  try {
    if (!Notification.isSupported()) {
      console.warn('[fire-tools] native notifications not supported on this platform');
      return false;
    }
    if (!opts || typeof opts.title !== 'string' || opts.title.length === 0) {
      return false;
    }
    const body = typeof opts.body === 'string' ? opts.body : '';
    const urgency =
      opts.urgency === 'low' || opts.urgency === 'critical'
        ? opts.urgency
        : 'normal';
    const notification = new Notification({
      title: opts.title,
      body,
      silent: false,
      urgency, // Linux only; ignored elsewhere
      // Explicit icon so macOS NotificationCenter (and other platforms)
      // show the Fire Tools logo even in dev mode where the bundle id
      // falls back to Electron's default.
      ...(brandIconImage ? { icon: brandIconImage } : {}),
    });
    liveNotifications.add(notification);
    const release = () => liveNotifications.delete(notification);
    notification.on('click', () => {
      focusMainWindow();
      release();
    });
    notification.on('close', release);
    notification.on('failed', (_e, error) => {
      console.error('[fire-tools] native notification failed:', error);
      release();
    });
    // Belt-and-braces: free the reference after a reasonable display window
    // even if the OS never fires close (some Linux notifiers don't).
    setTimeout(release, 30_000);
    notification.show();
    return true;
  } catch (err) {
    console.error('[fire-tools] failed to show native notification:', err);
    return false;
  }
}

ipcMain.handle('fire-tools:show-native-notification', (_event, opts) => {
  return showNativeNotification(opts);
});

// --- Auto-updater IPC ---------------------------------------------------
ipcMain.handle('fire-tools:updater-check', async () => {
  try {
    return await updater.check();
  } catch (err) {
    console.error('[fire-tools] updater check failed:', err);
    return { ok: false, error: err && err.message ? err.message : String(err) };
  }
});

ipcMain.handle('fire-tools:updater-download', async () => {
  try {
    return await updater.download();
  } catch (err) {
    console.error('[fire-tools] updater download failed:', err);
    return { ok: false, error: err && err.message ? err.message : String(err) };
  }
});

ipcMain.handle('fire-tools:updater-install', async () => {
  try {
    return await updater.quitAndInstall();
  } catch (err) {
    console.error('[fire-tools] updater install failed:', err);
    return { ok: false, error: err && err.message ? err.message : String(err) };
  }
});

ipcMain.handle('fire-tools:updater-state', () => updater.getState());

ipcMain.handle('fire-tools:updater-get-prefs', () => updater.getPrefs());

ipcMain.handle('fire-tools:updater-set-prefs', (_event, prefs) => {
  try {
    return updater.setPrefs(prefs || {});
  } catch (err) {
    console.error('[fire-tools] updater set-prefs failed:', err);
    return { ok: false, error: err && err.message ? err.message : String(err) };
  }
});

// --- Backup IPC ---------------------------------------------------------
ipcMain.handle('fire-tools:backups-list', async () => {
  try {
    const backups = await backup.listBackups({ userDataDir: app.getPath('userData') });
    return { ok: true, backups };
  } catch (err) {
    console.error('[fire-tools] backups list failed:', err);
    return { ok: false, error: err && err.message ? err.message : String(err) };
  }
});

ipcMain.handle('fire-tools:backups-create', async () => {
  try {
    return { ok: true, backup: await createDatabaseBackup() };
  } catch (err) {
    console.error('[fire-tools] backups create failed:', err);
    return { ok: false, error: err && err.message ? err.message : String(err) };
  }
});

ipcMain.handle('fire-tools:backups-restore', async (_event, opts) => {
  try {
    if (!opts || typeof opts.backupId !== 'string') {
      return { ok: false, error: 'backupId required' };
    }
    const result = await backup.restoreBackup({
      userDataDir: app.getPath('userData'),
      backupId: opts.backupId,
      currentVersion: app.getVersion(),
    });
    return { ok: true, ...result };
  } catch (err) {
    console.error('[fire-tools] backups restore failed:', err);
    return { ok: false, error: err && err.message ? err.message : String(err) };
  }
});

app.on('second-instance', () => {
  focusMainWindow();
});

app.whenReady().then(async () => {
  // Required for Windows toasts to register and group under the right
  // application identity. Must match electron-builder.yml `appId`.
  if (typeof app.setAppUserModelId === 'function') {
    app.setAppUserModelId('dev.mb-consulting.firetools');
  }

  // Make sure the Dock icon on macOS matches the brand, even in dev
  // where Electron would otherwise show its own logo.
  if (isMac && brandIconImage && app.dock && typeof app.dock.setIcon === 'function') {
    try {
      app.dock.setIcon(brandIconImage);
    } catch (err) {
      console.warn('[fire-tools] dock.setIcon failed:', err && err.message ? err.message : err);
    }
  }

  // Populate the macOS "About <app>" panel with real metadata.
  if (isMac) {
    app.setAboutPanelOptions({
      applicationName: 'Fire Tools',
      applicationVersion: app.getVersion(),
      version: `${process.versions.electron} (Electron)`,
      copyright: 'Privacy-first FIRE planning, all on your device.',
      website: DOCS_URL,
    });
  }

  // Honor system dark/light preference for native chrome.
  nativeTheme.themeSource = 'dark';

  await startEmbedded();
  await serializeApiAccess(() => applyApiAccess());
  await serializeMobileAccess(() => applyMobileAccess({ detect: false }));
  installMenu();
  createWindow();

  // Wire auto-updater after the window exists so it can broadcast events.
  updater
    .setupUpdater({
      getWindow: () => mainWindow,
      notify: (opts) => showNativeNotification(opts),
    })
    .catch((err) => {
      console.error('[fire-tools] failed to initialize auto-updater:', err);
    });

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
    else focusMainWindow();
  });
});

app.on('window-all-closed', () => {
  if (!isMac) app.quit();
});

app.on('before-quit', async (event) => {
  clientApiToken = null;
  try {
    apiAccess.removeDiscovery(app.getPath('userData'));
  } catch (err) {
    console.error('[fire-tools] could not remove the API connection file:', err);
  }
  try {
    if (deviceRegistry) deviceRegistry.flush();
  } catch (err) {
    console.error('[fire-tools] could not save paired device activity:', err);
  }
  if (!embeddedServer) return;
  const server = embeddedServer;
  embeddedServer = null;
  event.preventDefault();
  try {
    await server.close();
  } catch (err) {
    console.error('[fire-tools] error closing embedded backend:', err);
  }
  app.quit();
});

// Hardening: block creation of unauthorized webContents and navigation outside the app.
app.on('web-contents-created', (_event, contents) => {
  contents.on('will-navigate', (event, navigationUrl) => {
    const allowedDevOrigin = process.env.ELECTRON_RENDERER_URL;
    const isDevOrigin = allowedDevOrigin && navigationUrl.startsWith(allowedDevOrigin);
    const isFileOrigin = navigationUrl.startsWith('file://');
    if (!isDevOrigin && !isFileOrigin) {
      event.preventDefault();
      shell.openExternal(navigationUrl);
    }
  });
});

// Suppress unused-binding warnings (REPO_URL re-exported via menu.cjs for renderer).
void REPO_URL;
