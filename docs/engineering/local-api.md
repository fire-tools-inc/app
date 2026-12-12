# Local API and storage sync

Fire Tools exposes one REST API (`/api/v1`, described in
[OpenAPI](https://fire-tools-inc.synctune.it/api/)) for the app itself and
any other client: scripts, other apps, custom frontends and AI agents.
Whatever a client writes through it is what the
app shows: the database is the source of truth whenever a backend is
reachable.

## Storage model

| Mode | Source of truth | Renderer storage |
| --- | --- | --- |
| Desktop (embedded backend) | SQLite in the profile directory | Encrypted cache plus outbox |
| Web or desktop with a custom backend URL | That backend's database | Encrypted cache plus outbox |
| Web without a backend | Encrypted browser storage | Authoritative, as before |
| Public demo | Bundled sample data | Read-only |

Five domains are synchronized: preferences (`settings`), FIRE calculator
(`calculator`), Asset Allocation (`assetAllocation`), Cashflow
(`expenseTracker`) and Net Worth (`netWorth`). Scenarios, debt payoff plans,
the audit log, notifications, questionnaire results and navigation state stay
in the renderer. Device settings never leave the device: backend address and
token, updater, logging and AI model settings (including API keys).

### How a change travels

1. A page saves through the existing `saveXxx()` helper. The helper writes the
   encrypted cache, diffs the new document against the last known one and
   appends an entity-level changeset to a persisted outbox.
2. The sync engine (`src/utils/backendSync/`) sends queued changesets with
   `PATCH /state/{domain}`, retrying with backoff while offline. A rejected
   change (4xx) is listed in Settings with the server's reason and the domain
   is reloaded from the database.
3. Every write to a domain table, from any route, bumps that domain's revision
   through SQLite triggers. The app polls `GET /sync/status` every three
   seconds while visible and on focus, reloads changed domains with
   `GET /state/{domain}` and refreshes the current page. The refresh waits
   while a dialog is open or a form field has focus.

### First start after upgrading

For each domain the app compares its cache with the database:

- Database not yet initialized and the device has data: the desktop app makes
  a database backup, then uploads the device copy (before this release the
  app never displayed database data). With a custom backend that already
  holds data, the app asks which copy to keep.
- Database not initialized and the device is empty: the database copy is used,
  so a script or agent can onboard someone before the app is first opened.
- Database initialized: the database copy wins. If this device holds
  different data it never synchronized with this database, the app asks which
  copy to keep instead of overwriting either.

## Authentication

- The desktop app starts its backend on a random loopback port with a random
  bearer token per launch. The renderer gets both through the preload bridge;
  other local clients use a separate, stable address and token (see below).
- A standalone backend requires `Authorization: Bearer <API_TOKEN>` when the
  `API_TOKEN` environment variable is set. Set it whenever the backend is
  reachable beyond loopback. In the app, enter the token under
  **Settings > Backend** next to the custom URL.
- `GET /api/v1/health` stays public for health checks.

## API access for other clients (desktop)

**Settings > API access** is off by default. When on, the main process:

- serves the same Express app on a second, fixed loopback listener
  (`127.0.0.1:47820` by default, changeable in Settings). If the port is taken,
  Settings says so and clients fall back to the app's temporary address until
  another port is chosen;
- issues a client token that the backend accepts next to the app's own token.
  It is saved in `api-access.json` (mode `0600`, encrypted with the OS keychain
  through Electron `safeStorage` when available) so it survives restarts. It is
  revoked the moment access is turned off or **Regenerate token** is used;
- writes the connection file `local-api.json` (mode `0600`) next to the
  database, removed when access is turned off or the app quits:

```json
{ "schemaVersion": 1, "app": "Fire Tools", "appVersion": "x.y.z",
  "apiBaseUrl": "http://127.0.0.1:47820/api/v1", "token": "<client secret>",
  "stablePort": true, "pid": 12345, "startedAt": "...", "guideUrl": "...", "openapiUrl": "..." }
```

**Copy token** writes the token to the clipboard from the main process, so it
never enters the renderer. While access is on, any process running as the same
OS user that has the token can use the API, including when the database is
passphrase-encrypted; the settings copy says so. Code: `electron/apiAccess.cjs`,
`EmbeddedServer.openPublicListener()`, IPC `fire-tools:api-access-*`.

## Mobile devices (desktop)

**Settings > Mobile devices** is off by default and separate from API access.
When on, the main process opens a third listener, the **device gateway**
(`server/src/deviceGateway.ts`), in front of the same Express app:

| Reach | Bind address | Transport | How a phone gets there |
| --- | --- | --- | --- |
| `lan` | `0.0.0.0:47821` | plain HTTP | `http://<private address>:47821` |
| `tailscale` | `127.0.0.1:47821` | HTTPS, terminated by Tailscale | `tailscale serve --bg 47821`, run by the user |
| `both` | `0.0.0.0:47821` | both of the above | every address above; before Tailscale Serve is set up, `http://<tailnet IPv4>:47821` (WireGuard-encrypted by Tailscale) |

`both` is Tailscale on top of the local network. Addresses are listed tailnet
first: the entered HTTPS address, else the Tailscale Serve mount, else this
computer's tailnet IPv4 address from `tailscale status` (`Self.TailscaleIPs`),
which reaches the listener directly because it is bound to every interface.

The gateway, in order:

1. refuses any source address outside loopback, RFC 1918, link-local, CGNAT
   (`100.64.0.0/10`, the Tailscale range) and their IPv6 equivalents with
   `403 network_not_allowed`;
2. answers `GET /api/v1/health` with status and version only;
3. answers `POST /api/v1/device-pairings/claim` (10 requests a minute per
   address) by exchanging the one-time code for a device token, and tells the
   device every address of this desktop;
4. answers `POST /api/v1/device-proofs` (60 requests a minute per address):
   proof for a paired device that this desktop holds its pairing, see
   [Following the desktop between networks](#following-the-desktop-between-networks);
5. requires a device token for everything else under `/api/v1`
   (`401 unauthorized`; 30 failures in 5 minutes per address are rate limited);
6. serves `GET|DELETE /api/v1/device` and `POST /api/v1/device/backups` itself;
7. refuses every non-GET request from a view-only device
   (`403 read_only_device`) and every `/admin/*` and `/receipt-pairings`
   request (`403 desktop_only`);
8. removes `x-user-id`, marks the request as authenticated and hands it to the
   main API, so a device never needs or sees the app's own token;
8. serves the built web client (`dist-electron`) under `/app/` with a strict
   Content-Security-Policy and
   `<meta name="fire-tools-client" content="device">` injected into
   `index.html`.

### Following the desktop between networks

With **Connection: Both** a desktop has several addresses: a Tailscale one and
one or more on the local network. `POST /device-pairings/claim` and
`GET /device` return them in `addresses`, best first (the same list Settings
shows; the Electron main process caches it for a minute so a device asking does
not run the Tailscale CLI each time). The Android app keeps the list and, when
the address it uses stops answering, moves to another one.

Private addresses are not unique: on another network `192.168.1.20` is someone
else's computer, and `100.64.0.0/10` is also what mobile carriers use when
Tailscale is off. So a device never sends its token to an address it has not
checked in the current session. It first asks `POST /device-proofs` with its
device id and a fresh nonce, and compares the answer with

```text
hex(HMAC-SHA256(key: SHA-256(token), message: "fire-tools-desktop-proof-v1\n<deviceId>\n<nonce>"))
```

The desktop stores the SHA-256 of each token, so it can compute this and no
other host can. `404 device_unknown` means the desktop removed the device.
The proof tells the right desktop from another host; it does not protect plain
HTTP from someone on the same network, who can read the token in later
requests. Only the Tailscale addresses are encrypted.

Pairing and devices (`server/src/deviceRegistry.ts`, file
`paired-devices.json`, mode `0600`, next to the database):

- A pairing code has 8 characters from an alphabet without look-alikes, lasts
  10 minutes, works once and is cancelled after 5 wrong attempts. Only one
  pairing is open at a time and it lives in memory.
- A device token is 32 random bytes. Only its SHA-256 hash is stored, with the
  device id, name, access level (`full` or `read`), pairing time and last
  connection. At most 20 devices can be paired.
- Turning the setting off closes the listener and keeps the devices; removing
  a device deletes its hash.

Tailscale (`electron/mobileAccess.cjs`): the app only reads
`tailscale status --json --peers=false` and `tailscale serve status --json` to
find the tailnet name and whether a Serve mount already forwards to the port.
It shows the command to run and never changes the Tailscale configuration. A
Funnel mount on the same address is reported as a danger. Preferences are in
`mobile-access.json` (`enabled`, `reach`, `port`, optional HTTPS `publicUrl`).

The web client in device mode (`src/utils/deviceClient.ts`,
`src/components/DeviceGate.tsx`): detects the meta marker, uses `HashRouter`,
keeps `localStorage` authoritative, is never the demo, and shows the pairing
screen until `fire-tools-device-pairing` holds a token. `getApiBackend()` then
returns `{ baseUrl: location.origin + '/api/v1', token, mode: 'device' }` and
the regular sync engine runs against it. Differences from the desktop renderer:

- a device never silently replaces desktop data: any difference at first sync
  becomes the "which copy" prompt, and choosing the device's copy calls
  `POST /device/backups` first;
- a view-only device only hydrates from the desktop;
- `403 read_only_device` is a rejected change (listed, then the desktop copy is
  reloaded), not a lost token;
- `401` shows the pairing screen again with the option to erase local data.

IPC: `fire-tools:mobile-access-get|set|pair|cancel-pairing|revoke` and the
`fire-tools:mobile-access-changed` event. User guide:
[Use Fire Tools on your phone or tablet](../user/mobile-devices.md).

## Endpoints for clients

| Purpose | Route |
| --- | --- |
| Connection and change detection | `GET /sync/status` |
| Whole domain as the app sees it | `GET /state/{domain}` |
| Batch changes in one transaction | `PATCH /state/{domain}` |
| Replace a domain (destructive) | `PUT /state/{domain}` |
| Single records | the existing domain routes, e.g. `POST /expense-tracker/expenses` |
| Current and historical data from CSV files | `GET /imports/csv`, `POST /imports/csv/{dataset}` |

Changesets have `set` (singletons), `upsert` (collections of records keyed by
id) and `delete` (keys). Records use the app's own shapes plus `year`/`month`
for month-scoped records and `position` for list order. The full table of
collections and a worked onboarding example are in the
[API reference for agents](https://github.com/fire-tools-inc/app/blob/main/.github/skills/using-fire-tools/references/api.md).

Routes for questionnaire results, notifications, Monte Carlo runs and portfolio
metadata are stored in the database but not displayed by the app yet; their
OpenAPI descriptions say so.

### CSV import

`POST /imports/csv/{dataset}` (`server/src/routes/imports.ts`) takes a
`text/csv` body of up to 10 MB for `income`, `expenses`, `net-worth`, `stocks`
or `pensions`. It is deterministic by design: no model, heuristics or network
calls take part.

- `server/src/imports/csv.ts` reads the file (quotes, BOM, CRLF, delimiter
  detected from the header). `server/src/imports/datasets.ts` declares each
  dataset's columns and turns a row into one entity of a sync collection.
- Every row is validated first; any problem answers `400 invalid_body` with
  `details.errors[{ line, column, message }]` and nothing is written.
- The write reuses the domain handlers behind `PATCH /state/{domain}` in one
  immediate transaction, so validators, revision triggers and the app's
  refresh behave as for any other client. `dryRun=true` runs the same
  transaction and rolls it back.
- Record ids are `csv-{dataset}-` plus a hash of the row identity (month and
  name or ticker, or date, amount and description, or the `id` column), which
  makes a re-import an update. `replace=true` deletes only records with that
  prefix, in the months the file covers.
- Amounts are converted to the tracker currency with the row's `fx_rate`;
  there is no rate lookup. A tracker without a config row gets one in the
  currency from settings. Net worth months created before the current month
  are stored as frozen.
- New datasets or columns: update `datasets.ts`, `docs/api/openapi.yaml`,
  [the user guide](../user/csv-import.md) and the skill's
  `references/import.md` together. `server/test/imports.test.ts` checks that
  the built-in category list matches `src/types/expenseTracker.ts`.

## Agent skill

[`.github/skills/using-fire-tools`](https://github.com/fire-tools-inc/app/tree/main/.github/skills/using-fire-tools)
is an [Agent Skills](https://agentskills.io/specification) package for people
who want an agent to operate their Fire Tools data. The site publishes it at
`/agents/using-fire-tools/` and lists it in `/llms.txt`. Its helper script reads
the connection file, adds the token and refuses absolute URLs so the token
never leaves the machine. Its `import` command posts a CSV file from disk to
the import route as a dry run unless `--apply` is passed, and prints only the
summary, so file rows do not enter the model context. The skill makes the
agent state, before touching financial data, that Fire Tools keeps data local
while the agent's model provider may retain what the agent reads. Install
steps for users:
[Use the Fire Tools API](../user/api-access.md#connect-an-ai-agent).

## Try it with curl

```sh
file="$HOME/Library/Application Support/Fire Tools/local-api.json"
base=$(node -p "require(process.argv[1]).apiBaseUrl" "$file")
auth="Authorization: Bearer $(node -p "require(process.argv[1]).token" "$file")"
curl -s -H "$auth" "$base/sync/status"
curl -s -H "$auth" "$base/state/netWorth"
```

Test against a copy of your profile, not your real data:
[Test a branch with a copy of your data](https://github.com/fire-tools-inc/app/blob/main/electron/README.md).
