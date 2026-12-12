# Mobile app — separate repo, Flutter

Tracking issue: [#134](https://github.com/fire-tools-inc/app/issues/134).

## Why a separate repo

- Mobile toolchains (Xcode, Android SDK, Gradle, CocoaPods, signing
  identities, store fastlane configs) are heavy and irrelevant to web /
  desktop contributors.
- App-store CI (TestFlight upload, Play internal track, privacy
  manifests, screenshot pipelines) is mobile-specific.
- Release cadence is different: store review cycles vs. web hotfixes.

The sibling repo is
[`fire-tools-mobile`](https://github.com/fire-tools-inc/fire-tools-mobile). It
consumes the same OpenAPI contract this repo defines. Its first version is an
Android app that [pairs with the desktop app](#pairing-with-the-desktop-app-no-server);
the rest of this page is the plan it grows towards.

## Stack

- **Flutter 3** (stable channel) for the UI — single Dart codebase that
  targets iOS, Android, and (later) macOS / Windows / Linux if needed.
- **`dio`** as the HTTP client.
- **OpenAPI Generator (Dart-Dio)** to generate the API client from
  [`docs/api/openapi.yaml`](../api/openapi.yaml). Pin the contract
  version in the mobile repo's `pubspec.yaml` and refresh via a CI
  script when this repo cuts a release.
- **`flutter_secure_storage`** for any sensitive client-side data
  (Keychain on iOS, EncryptedSharedPreferences on Android).
- **`fl_chart`** for the calculator/Monte-Carlo visualisations
  (matching what the React app does with Recharts).
- **`riverpod`** for state management, chosen by the mobile repo.

Where the first version of the mobile repo differs from this plan: its API
client is written by hand on `dio` (generating it from `openapi.yaml` is a
next step), it has no charts yet, and its copy of the data is a JSON file in
app-private storage instead of SQLite.

## How it talks to the backend

Two supported run modes — same as the desktop app:

1. **Self-hosted backend.** Point the mobile app at a user-supplied
   `https://…/api/v1` base URL (the local Docker Compose stack, a
   personal VPS, etc.). Auth = bearer token reserved by the contract.
2. **Standalone, fallback storage.** A pure-Flutter local data layer
   (SQLite via `sqflite`, optionally encrypted with `sqlcipher`) that
   mirrors a strict subset of the schema for users who don't want to
   run a server. This is the mobile equivalent of the current web app's
   encrypted-cookie mode.

The API contract in
[`docs/api/openapi.yaml`](../api/openapi.yaml) is the source of truth.
Any breaking change must bump the OpenAPI version *here* before the
mobile repo regenerates its client.

## Pairing with the desktop app (no server)

Tracking issue: [#300](https://github.com/fire-tools-inc/app/issues/300).

The desktop app can serve its data to devices on the same network or tailnet
(**Settings > Mobile devices**, off by default). Today the device opens the web
client the desktop serves at `/app/`; see the
[user guide](../user/mobile-devices.md) and the
[engineering notes](../engineering/local-api.md#mobile-devices-desktop). A
native `fire-tools-mobile` app uses the same listener and the same API, so it
needs no backend of its own:

1. **Find the desktop.** Scan the QR code from Settings. It encodes
   `<origin>/app/?pair=<CODE>`: the origin is the API host (`<origin>/api/v1`)
   and `pair` is the one-time code. Register the link as an Android App Link
   or iOS Universal Link only for origins the user already paired with;
   otherwise read it with an in-app scanner. Also offer typing the address and
   code.
2. **Pair.** `POST /api/v1/device-pairings/claim` with
   `{ "code": "<CODE>", "deviceName": "<name>" }` returns
   `{ "token": "...", "device": { "id", "name", "access" }, "addresses": [...] }`
   once. Store the token with `flutter_secure_storage`, never in plain
   preferences. `addresses` lists every origin of the desktop, best first;
   `GET /device` returns the current list later.
   **Follow the desktop.** Keep the addresses and move to another one when the
   current one stops answering. Never send the token to an address that was
   not checked in this session: private addresses are reused on other
   networks. Ask `POST /device-proofs` first, as
   [the local API page](../engineering/local-api.md#following-the-desktop-between-networks)
   describes.
3. **Call the API** with `Authorization: Bearer <token>`: `GET /sync/status`,
   `GET|PATCH|PUT /state/{domain}` and the granular routes, exactly as in
   `openapi.yaml`.
4. **Respect the access level.** `access: "read"` devices get
   `403 read_only_device` for anything but GET: hide or disable editing.
5. **Pick a hierarchy at first sync.** When the device already has data that
   differs from the desktop's, ask the user which copy to keep. Desktop first:
   replace local data from `GET /state/{domain}`. Mobile first: call
   `POST /device/backups`, and only when it answers `201` send
   `PUT /state/{domain}`. Two-way merging of different histories is out of
   scope: there is no server to arbitrate.
6. **Handle removal.** `401 unauthorized` means the desktop removed the
   device: drop the token, offer to erase local data and pair again.
   `DELETE /device` unpairs from the device side.

Transport: over Tailscale Serve the origin is `https://<name>.<tailnet>.ts.net`
with a publicly trusted certificate, so no cleartext exception is needed. On
plain Wi-Fi the origin is `http://<private address>:47821`; an Android app
needs a network security config that allows cleartext for user-entered private
addresses in that mode, and should say that the connection is not encrypted.
The desktop can offer both at once (**Connection: Both**). Before Tailscale
Serve is set up it then also offers `http://<tailnet IPv4>:47821`: plain HTTP
inside the tunnel Tailscale encrypts, so the app should present it as a
Tailscale connection, not as an unencrypted one.

Error codes specific to this listener: `pairing_invalid`, `pairing_locked`,
`device_limit_reached`, `rate_limited`, `read_only_device`, `desktop_only`,
`network_not_allowed`, `backup_failed`, `backup_unavailable`,
`device_unknown`.

## Why Flutter instead of a webview wrapper

- Native look + feel, real platform widgets, no jank on long lists or
  charts.
- One Dart codebase covers iOS *and* Android (and optionally desktop
  targets later) without dragging the React/Vite toolchain along.
- App-store reviewers don't reject "webview-of-a-website" submissions
  the way they do with thin wrappers.
- Offline mode, secure storage, background tasks, and biometric auth
  all have first-party Flutter plugins.

## Contract sharing

This repo owns:

- `docs/api/openapi.yaml` — REST contract
- `docs/database/schema.sql` — DB schema (SQLite-first,
  Postgres-compatible)
- `src/types/*.ts` — TypeScript shapes that mirror the above

The mobile repo will:

- Regenerate its Dart client from `openapi.yaml` (script committed
  there).
- Mirror the small "local mode" subset of the schema in its own
  `sqflite` migrations — not import the SQL file directly, because
  the mobile schema is intentionally narrower.

## Not in this repo

- The mobile app's code, dependency versions and CI: they live in
  `fire-tools-mobile`.
- App-store metadata, signing certs, fastlane pipelines.
