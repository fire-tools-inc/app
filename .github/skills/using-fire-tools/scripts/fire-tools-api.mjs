#!/usr/bin/env node
// Calls the Fire Tools local API for an agent without printing the access token.
// Usage:
//   node fire-tools-api.mjs status
//   node fire-tools-api.mjs new-id <kind>
//   node fire-tools-api.mjs <GET|POST|PUT|PATCH|DELETE> <path> [json | @file | -]
//   node fire-tools-api.mjs import-formats
//   node fire-tools-api.mjs import-template <dataset>
//   node fire-tools-api.mjs import <dataset> <file.csv> [--apply] [--replace] [--decimal comma] [--date-format DD/MM/YYYY]
// Paths are relative to the API base, e.g. /state/expenseTracker.
// `import` validates only (dry run) unless --apply is given.
// Exit codes: 0 success, 1 usage or connection problem, 2 the API returned an error.

import { readFileSync } from 'node:fs';
import { homedir, platform } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

const METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']);
const USAGE = `Usage: fire-tools-api.mjs status | new-id <kind> | <METHOD> <path> [json | @file | -]
       fire-tools-api.mjs import-formats | import-template <dataset>
       fire-tools-api.mjs import <dataset> <file.csv> [--apply] [--replace] [--decimal comma] [--date-format DD/MM/YYYY]`;
const DATA_NOTICE = 'Fire Tools keeps imported data on this device and publishes nothing. '
  + 'Anything the agent itself read (files, statements, API responses) went to its model provider, '
  + 'which may retain it unless Zero Data Retention applies. Checking that is up to the user.';
const ENABLE_HINT = 'Ask the user to open Fire Tools and turn on Settings > API access, '
  + 'or set FIRE_TOOLS_API_URL (and FIRE_TOOLS_API_TOKEN) for a self-hosted backend.';

function fail(message, code = 1) {
  process.stderr.write(`fire-tools-api: ${message}\n`);
  process.exit(code);
}

function discoveryFile() {
  if (process.env.FIRE_TOOLS_DISCOVERY_FILE) return process.env.FIRE_TOOLS_DISCOVERY_FILE;
  const home = homedir();
  if (platform() === 'darwin') return join(home, 'Library', 'Application Support', 'Fire Tools', 'local-api.json');
  if (platform() === 'win32') return join(process.env.APPDATA || join(home, 'AppData', 'Roaming'), 'Fire Tools', 'local-api.json');
  return join(process.env.XDG_CONFIG_HOME || join(home, '.config'), 'Fire Tools', 'local-api.json');
}

// Re-read on every call: the token changes when the user regenerates it or toggles access.
function connection() {
  const envUrl = process.env.FIRE_TOOLS_API_URL?.trim();
  if (envUrl) {
    return { baseUrl: envUrl.replace(/\/+$/, ''), token: process.env.FIRE_TOOLS_API_TOKEN?.trim() || null };
  }
  const file = discoveryFile();
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(file, 'utf8'));
  } catch (err) {
    if (err && err.code === 'ENOENT') fail(`API access is off (no ${file}). ${ENABLE_HINT}`);
    fail(`Could not read ${file}: ${err && err.message ? err.message : err}`);
  }
  if (!parsed || typeof parsed.apiBaseUrl !== 'string') fail(`${file} has no apiBaseUrl. ${ENABLE_HINT}`);
  return { baseUrl: parsed.apiBaseUrl.replace(/\/+$/, ''), token: typeof parsed.token === 'string' ? parsed.token : null };
}

function readBody(arg) {
  if (arg === undefined) return undefined;
  let raw = arg;
  if (arg === '-') raw = readFileSync(0, 'utf8');
  else if (arg.startsWith('@')) raw = readFileSync(arg.slice(1), 'utf8');
  try {
    return JSON.stringify(JSON.parse(raw));
  } catch (err) {
    fail(`The request body is not valid JSON: ${err.message}`);
  }
}

async function call(method, path, body, contentType = 'application/json') {
  // Only relative API paths, so the token can never be sent to another host.
  if (!path.startsWith('/') || path.startsWith('//') || path.split(/[?#]/)[0].split('/').includes('..')) {
    fail(`Path must be relative to the API base and start with "/" (got "${path}").`);
  }
  const { baseUrl, token } = connection();
  const headers = { Accept: 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  if (body !== undefined) headers['Content-Type'] = contentType;
  let response;
  try {
    response = await fetch(`${baseUrl}${path}`, { method, headers, body });
  } catch (err) {
    fail(`Fire Tools is not reachable at ${baseUrl} (${err.cause?.code || err.message}). Is the app running? ${ENABLE_HINT}`);
  }
  const text = await response.text();
  let payload = text;
  try {
    payload = text ? JSON.parse(text) : null;
  } catch {
    // Non-JSON bodies are printed as received.
  }
  return { status: response.status, ok: response.ok, payload };
}

function print(value) {
  process.stdout.write(`${typeof value === 'string' ? value : JSON.stringify(value, null, 2)}\n`);
}

function rejectToken() {
  fail(`The token was rejected. API access may have been turned off or the token regenerated. ${ENABLE_HINT}`, 2);
}

function finish(result) {
  if (result.status === 401) rejectToken();
  if (result.payload !== null) print(result.payload);
  if (!result.ok) {
    process.stderr.write(`fire-tools-api: HTTP ${result.status}\n`);
    process.exit(2);
  }
}

// The file goes from disk to the local API; only the summary is printed.
async function importCsv(args) {
  const flags = { apply: false, replace: false, decimal: null, dateFormat: null };
  const positional = [];
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === '--apply') flags.apply = true;
    else if (arg === '--replace') flags.replace = true;
    else if (arg === '--decimal' || arg === '--date-format') {
      const value = args[index += 1];
      if (!value) fail(`${arg} needs a value.`);
      flags[arg === '--decimal' ? 'decimal' : 'dateFormat'] = value;
    } else if (arg.startsWith('--')) fail(`Unknown option "${arg}". Run with --help.`);
    else positional.push(arg);
  }
  const [dataset, file] = positional;
  if (!dataset || !file || positional.length > 2) fail('Usage: import <dataset> <file.csv> [--apply] [--replace] [--decimal comma] [--date-format DD/MM/YYYY]');
  if (!/^[a-z-]+$/.test(dataset)) fail(`"${dataset}" is not a dataset. Run import-formats for the list.`);
  let csv;
  try {
    csv = readFileSync(file, 'utf8');
  } catch (err) {
    fail(`Could not read ${file}: ${err && err.message ? err.message : err}`);
  }
  const query = new URLSearchParams();
  if (!flags.apply) query.set('dryRun', 'true');
  if (flags.replace) query.set('replace', 'true');
  if (flags.decimal) query.set('decimal', flags.decimal);
  if (flags.dateFormat) query.set('dateFormat', flags.dateFormat);
  const suffix = query.toString() ? `?${query}` : '';
  const result = await call('POST', `/imports/csv/${dataset}${suffix}`, csv, 'text/csv');
  if (result.ok && !flags.apply) {
    process.stderr.write('fire-tools-api: dry run, nothing was saved. Show the summary to the user and rerun with --apply after a yes.\n');
  }
  if (result.ok && flags.apply) process.stderr.write(`fire-tools-api: ${DATA_NOTICE}\n`);
  finish(result);
}

async function main() {
  const [command, ...rest] = process.argv.slice(2);
  if (!command || command === '--help' || command === '-h') {
    print(USAGE);
    return;
  }
  if (command === 'import') return importCsv(rest);
  if (command === 'import-formats') return finish(await call('GET', '/imports/csv'));
  if (command === 'import-template') {
    if (!/^[a-z-]+$/.test(rest[0] || '')) fail('Usage: import-template <dataset>. Run import-formats for the list.');
    return finish(await call('GET', `/imports/csv/${rest[0]}/template`));
  }
  if (command === 'new-id') {
    const kind = (rest[0] || 'item').toLowerCase().replace(/[^a-z0-9-]/g, '-');
    print(`agent-${kind}-${randomUUID()}`);
    return;
  }
  const isStatus = command === 'status';
  const method = isStatus ? 'GET' : command.toUpperCase();
  const path = isStatus ? '/sync/status' : rest[0];
  if (!METHODS.has(method)) fail(`Unknown command "${command}". Run with --help.`);
  if (!path) fail('Missing API path, e.g. /state/expenseTracker');
  finish(await call(method, path, isStatus ? undefined : readBody(rest[1])));
}

main().catch((err) => fail(err && err.stack ? err.stack : String(err)));
