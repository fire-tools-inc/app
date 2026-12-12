// Mobile devices: an opt-in listener that lets paired phones and tablets use
// this computer's Fire Tools data over the local network, through Tailscale,
// or both. Off by default. This module owns the saved preference, the addresses
// shown to the user and the read-only Tailscale detection; the paired devices
// themselves live in the backend's device registry.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');

const PREFS_FILE = 'mobile-access.json';
const DEVICES_FILE = 'paired-devices.json';
const DEFAULT_PORT = 47821;
const REACHES = ['lan', 'tailscale', 'both'];
// HTTPS ports to suggest for Tailscale Serve, in order of preference.
const SERVE_HTTPS_PORTS = [443, 8443, 10000];
const TAILSCALE_TIMEOUT_MS = 4000;

function prefsPath(userDataDir) {
  return path.join(userDataDir, PREFS_FILE);
}

function devicesPath(userDataDir) {
  return path.join(userDataDir, DEVICES_FILE);
}

function isValidPort(port) {
  return Number.isInteger(port) && port >= 1024 && port <= 65535;
}

function isReach(value) {
  return REACHES.includes(value);
}

/** True when devices on the same Wi-Fi or wired network may connect. */
function usesLan(reach) {
  return reach !== 'tailscale';
}

/** True when devices on the tailnet may connect. */
function usesTailscale(reach) {
  return reach === 'tailscale' || reach === 'both';
}

function errorMessage(err) {
  return err && err.message ? err.message : String(err);
}

/**
 * Accepts an `https://host[:port]` origin for a tunnel or reverse proxy the
 * user runs. Returns `{ ok, origin }`; an empty value clears the override.
 */
function normalizePublicUrl(raw) {
  if (raw === null || raw === undefined || String(raw).trim() === '') return { ok: true, origin: null };
  try {
    const url = new URL(String(raw).trim());
    if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash
      || (url.pathname !== '/' && url.pathname !== '')) {
      return { ok: false, origin: null };
    }
    return { ok: true, origin: url.origin };
  } catch {
    return { ok: false, origin: null };
  }
}

/** A missing file means disabled; any other problem is returned as `error` and also means disabled. */
function readPrefs(userDataDir) {
  const defaults = { enabled: false, reach: 'lan', port: DEFAULT_PORT, publicUrl: null, error: null };
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(prefsPath(userDataDir), 'utf8'));
  } catch (err) {
    if (err && err.code === 'ENOENT') return defaults;
    return { ...defaults, error: errorMessage(err) };
  }
  if (parsed === null || typeof parsed !== 'object') {
    return { ...defaults, error: 'The mobile devices preference is not an object.' };
  }
  return {
    enabled: parsed.enabled === true,
    reach: isReach(parsed.reach) ? parsed.reach : 'lan',
    port: isValidPort(parsed.port) ? parsed.port : DEFAULT_PORT,
    publicUrl: normalizePublicUrl(parsed.publicUrl).origin,
    error: null,
  };
}

function writePrefs(userDataDir, { enabled, reach, port, publicUrl }) {
  const payload = {
    enabled: enabled === true,
    reach: isReach(reach) ? reach : 'lan',
    port: isValidPort(port) ? port : DEFAULT_PORT,
    publicUrl: normalizePublicUrl(publicUrl).origin,
  };
  const file = prefsPath(userDataDir);
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 });
  try {
    fs.renameSync(tmp, file);
  } catch (err) {
    fs.rmSync(tmp, { force: true });
    throw err;
  }
  fs.chmodSync(file, 0o600);
}

function isPrivateIpv4(address) {
  return address.startsWith('192.168.') || address.startsWith('10.') || /^172\.(1[6-9]|2\d|3[01])\./.test(address);
}

/** `http://<address>:<port>` for every private IPv4 address of this computer. */
function lanOrigins(port, interfaces = os.networkInterfaces()) {
  const addresses = Object.values(interfaces).flatMap((entries) => (entries || [])
    .filter((entry) => (entry.family === 'IPv4' || entry.family === 4) && !entry.internal && isPrivateIpv4(entry.address))
    .map((entry) => entry.address));
  return [...new Set(addresses)].map((address) => `http://${address}:${port}`);
}

/** Interface the listener binds: loopback when only Tailscale Serve fronts it, every interface once the local network is included. */
function listenHost(reach) {
  return usesLan(reach) ? '0.0.0.0' : '127.0.0.1';
}

/** This computer's tailnet IPv4 address (100.64.0.0/10) from `tailscale status`, or null. */
function tailnetIpv4(status) {
  const ips = status && status.Self && Array.isArray(status.Self.TailscaleIPs) ? status.Self.TailscaleIPs : [];
  const found = ips.find((ip) => {
    if (typeof ip !== 'string') return false;
    const parts = ip.split('.');
    if (parts.length !== 4 || !parts.every((part) => /^\d{1,3}$/.test(part) && Number(part) <= 255)) return false;
    return Number(parts[0]) === 100 && Number(parts[1]) >= 64 && Number(parts[1]) <= 127;
  });
  return found || null;
}

function tailscaleCandidates(platform = process.platform, env = process.env) {
  const exe = platform === 'win32' ? 'tailscale.exe' : 'tailscale';
  const fromPath = String(env.PATH || env.Path || '').split(path.delimiter).filter(Boolean).map((dir) => path.join(dir, exe));
  // A packaged desktop app often starts with a minimal PATH.
  const known = platform === 'win32'
    ? [path.join(env.ProgramFiles || 'C:\\Program Files', 'Tailscale', exe)]
    : platform === 'darwin'
      ? ['/opt/homebrew/bin/tailscale', '/usr/local/bin/tailscale', '/Applications/Tailscale.app/Contents/MacOS/Tailscale']
      : ['/usr/bin/tailscale', '/usr/sbin/tailscale', '/usr/local/bin/tailscale', '/snap/bin/tailscale'];
  return [...new Set([...fromPath, ...known])];
}

function findTailscale({ platform, env, exists = fs.existsSync } = {}) {
  return tailscaleCandidates(platform, env).find((candidate) => {
    try {
      return exists(candidate);
    } catch {
      return false;
    }
  }) || null;
}

function runJson(file, args) {
  return new Promise((resolve, reject) => {
    execFile(file, args, { timeout: TAILSCALE_TIMEOUT_MS, maxBuffer: 4 * 1024 * 1024, windowsHide: true }, (err, stdout) => {
      if (err) {
        reject(err);
        return;
      }
      try {
        resolve(JSON.parse(stdout || '{}'));
      } catch (parseError) {
        reject(parseError);
      }
    });
  });
}

function proxiesToPort(target, port) {
  if (typeof target !== 'string') return false;
  try {
    const url = new URL(target);
    return url.protocol === 'http:' && (url.hostname === '127.0.0.1' || url.hostname === 'localhost')
      && Number(url.port || 80) === port && (url.pathname === '/' || url.pathname === '');
  } catch {
    return false;
  }
}

/**
 * Reads a `tailscale serve status --json` document. Returns the HTTPS origin
 * that forwards `/` to this app's port (if any), whether that mount is public
 * through Funnel, and the HTTPS port to suggest for a new mount.
 */
function inspectServeConfig(config, port) {
  const web = config && typeof config.Web === 'object' && config.Web ? config.Web : {};
  const funnel = config && typeof config.AllowFunnel === 'object' && config.AllowFunnel ? config.AllowFunnel : {};
  const takenPorts = new Set();
  let serveUrl = null;
  let funnelOn = false;
  for (const [hostPort, site] of Object.entries(web)) {
    const root = site && site.Handlers && site.Handlers['/'];
    if (!root) continue;
    const separator = hostPort.lastIndexOf(':');
    const host = separator > 0 ? hostPort.slice(0, separator) : hostPort;
    const httpsPort = separator > 0 ? Number(hostPort.slice(separator + 1)) : 443;
    if (proxiesToPort(root.Proxy, port)) {
      if (!serveUrl) {
        serveUrl = httpsPort === 443 ? `https://${host}` : `https://${host}:${httpsPort}`;
        funnelOn = funnel[hostPort] === true;
      }
    } else {
      takenPorts.add(httpsPort);
    }
  }
  const suggestedHttpsPort = SERVE_HTTPS_PORTS.find((candidate) => !takenPorts.has(candidate)) || null;
  return { serveUrl, funnel: funnelOn, suggestedHttpsPort };
}

/** Commands the user runs; Fire Tools never changes the Tailscale configuration itself. */
function serveCommands(port, httpsPort) {
  if (!httpsPort) return { start: null, stop: null };
  return {
    start: httpsPort === 443 ? `tailscale serve --bg ${port}` : `tailscale serve --bg --https=${httpsPort} ${port}`,
    stop: `tailscale serve --https=${httpsPort} off`,
  };
}

/**
 * Read-only look at Tailscale on this computer. Never throws: a missing or
 * unresponsive client is reported in the result.
 */
async function readTailscale({ port, find = findTailscale, run = runJson } = {}) {
  const base = {
    installed: false, running: false, dnsName: null, ip: null, serveUrl: null, funnel: false,
    commands: serveCommands(port, 443), error: null,
  };
  const cli = find();
  if (!cli) return base;
  const result = { ...base, installed: true };
  try {
    const status = await run(cli, ['status', '--json', '--peers=false']);
    result.running = status && status.BackendState === 'Running';
    const dnsName = status && status.Self && typeof status.Self.DNSName === 'string' ? status.Self.DNSName.replace(/\.$/, '') : '';
    result.dnsName = dnsName || null;
    result.ip = result.running ? tailnetIpv4(status) : null;
  } catch (err) {
    return { ...result, error: errorMessage(err) };
  }
  if (!result.running) return result;
  try {
    const serve = inspectServeConfig(await run(cli, ['serve', 'status', '--json']), port);
    result.serveUrl = serve.serveUrl;
    result.funnel = serve.funnel;
    result.commands = serveCommands(port, serve.suggestedHttpsPort);
  } catch (err) {
    result.error = errorMessage(err);
  }
  return result;
}

/**
 * Origins a phone can open, most useful first: the encrypted tailnet address,
 * then the local network. Without Tailscale Serve, a listener that is also
 * open to the local network is reachable at this computer's tailnet address.
 */
function phoneOrigins({ reach, port, publicUrl, tailscale, interfaces }) {
  const origins = [];
  if (usesTailscale(reach)) {
    const direct = usesLan(reach) && tailscale && tailscale.running && tailscale.ip ? `http://${tailscale.ip}:${port}` : null;
    const origin = publicUrl || (tailscale && tailscale.serveUrl) || direct;
    if (origin) origins.push(origin);
  }
  if (usesLan(reach)) origins.push(...lanOrigins(port, interfaces));
  return origins;
}

/** Link that opens the phone app and pairs it; the code is single use and short lived. */
function pairingLink(origin, code) {
  return `${origin}/app/?pair=${encodeURIComponent(code)}`;
}

/**
 * Remembers the addresses phones are told about for a short while, so a device
 * asking for them does not run the Tailscale CLI on every request.
 */
function createAddressCache({ load, ttlMs = 60_000, now = Date.now }) {
  let addresses = [];
  let readAt = null;
  let pending = null;
  const set = (next) => {
    addresses = [...next];
    readAt = now();
  };
  return {
    set,
    clear() {
      addresses = [];
      readAt = null;
    },
    get() {
      if (readAt !== null && now() - readAt < ttlMs) return Promise.resolve([...addresses]);
      if (!pending) {
        pending = Promise.resolve().then(load).then((next) => {
          set(next);
          return [...addresses];
        }).finally(() => { pending = null; });
      }
      return pending;
    },
  };
}

module.exports = {
  DEFAULT_PORT,
  DEVICES_FILE,
  createAddressCache,
  REACHES,
  devicesPath,
  findTailscale,
  inspectServeConfig,
  isReach,
  isValidPort,
  lanOrigins,
  listenHost,
  normalizePublicUrl,
  pairingLink,
  phoneOrigins,
  readPrefs,
  readTailscale,
  serveCommands,
  tailscaleCandidates,
  usesLan,
  usesTailscale,
  writePrefs,
};
