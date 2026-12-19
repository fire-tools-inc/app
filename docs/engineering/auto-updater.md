# Auto-updater design

Tracking issue: [#236](https://github.com/fire-tools-inc/app/issues/236).
Applies to the **Electron desktop build only**; the web build self-refreshes
on reload and ignores `settings.updater.*`.

## Goals

1. The packaged app can update itself from GitHub Releases without the user
   having to download installers manually.
2. **One backup minimum** — a release can never destroy the user's data. A
   pre-install backup is taken every time and at least one snapshot is kept
   alive at all times, even when retention is misconfigured.
3. Backups must be **restorable** — the user can roll back to any saved
   snapshot from inside the app, with a *safety* snapshot of the current
   state taken first.
4. The user keeps control: an opt-out toggle, configurable retention, and
   a "notify only" mode for users who never want background downloads.

## Architecture

```
┌────────────────────┐   IPC    ┌────────────────────┐
│  Renderer (React)  │ <──────► │  Main (Electron)   │
│                    │          │                    │
│ UpdateNotification │  events  │ electron/updater   │ ──► electron-updater
│ SettingsPage       │ ──────►  │ electron/backup    │ ──► fs (atomic)
│ src/utils/updater  │ ──IPC──► │ electron/main      │
└────────────────────┘          └────────────────────┘
```

- **`electron/updater.cjs`** wraps `autoUpdater` from `electron-updater`.
  macOS uses our `MacUpdater` subclass instead of its Squirrel.Mac installer.
  - Forces `autoDownload = false` so we always show the banner first.
  - Disables installation on ordinary app quit on every platform, so every
    install must go through the backup gate and **Install & restart**.
  - Emits `update-available`, `download-progress`, `update-downloaded`,
    `error` to all renderer `webContents`.
  - Exposes `checkForUpdates`, `downloadUpdate`, and `quitAndInstall`.
  - `quitAndInstall` calls `backup.createBackup` + `backup.rotateBackups`
    **before** handing control to the installer. If the backup fails we
    surface `backupFailed` and refuse to install.
- **`electron/mac-updater.cjs`** extends the exported `AppUpdater` class:
  reuses its public GitHub provider, version checks, download cache, progress
  and SHA-512 validation, and selects the ZIP matching the running architecture.
  It does not read the bundled `app-update.yml`, which electron-builder omits
  from `--dir` builds.
- **`electron/mac-install.cjs`** verifies and stages the macOS bundle, then runs
  a standalone helper outside the installed app to replace it after shutdown.
- **`electron/backup.cjs`** is a pure-Node module (no Electron imports) so
  it can be unit-tested under vitest with `@vitest-environment node`. See
  [Manifest schema](#manifest-schema) below.
- **`electron/main.cjs`** registers IPC channels in `app.whenReady`:
  - `updater:check`, `updater:download`, `updater:install`,
    `updater:getStatus`
  - `backup:create`, `backup:list`, `backup:restore`, `backup:rotate`,
    `backup:getDir`
- **`electron/preload.cjs`** whitelists those channels and exposes them
  as `window.fireTools.updater.*` and `window.fireTools.backup.*`.
- **`src/utils/updater.ts`** is a thin renderer-side bridge with typed
  helpers; it falls back to no-ops in the web build (where
  `window.fireTools` is undefined).
- **`src/components/UpdateNotification.tsx`** subscribes to events and
  renders the in-app banner (download / install / dismiss).
- **`src/components/SettingsPage.tsx`** — *Updates & backups* section
  surfaces every knob plus the backup table with Restore action.

## Settings (`UserSettings.updater`)

Defined in `src/utils/cookieSettings.ts`:

```ts
interface UpdaterSettings {
  autoCheck: boolean;     // default true  — check on startup + interval
  autoDownload: boolean;  // default false — auto-download approved updates
  notifyOnly: boolean;    // default false — never download/install
  keepBackups: number;    // default 3, clamped to [1, 100]
}
```

`mergeUpdaterSettings(input)` is the single, idempotent normalizer:
- Wrong types fall back to defaults.
- `keepBackups` is floored, clamped, and **never goes below `1`** —
  passing `0`, `-5`, `NaN`, or `Infinity` all resolve to the minimum.

## Backup layout

```
<userData>/backups/
  2025-01-15T12-34-56-789Z-1.2.3/
    manifest.json
    firetools.db
    firetools.db-wal       (only if present)
    firetools.db-shm       (only if present)
    window-state.json      (if present)
    auto-update.json       (if present)
  2025-01-14T09-12-44-001Z-1.2.2/
    ...
```

The directory name is `<ISO-timestamp>-<version>`, sortable
lexicographically — the listing is returned newest-first.

> **Note**: cookie-backed renderer settings (`fire-calculator-settings`)
> live in the browser cookie store, not in `userData`, so they are not
> part of the snapshot. Users who clear cookies still need to re-enter
> them. The DB and `auto-update.json` are the durable record.

### Manifest schema

`manifest.json` (`schema: 1`):

```json
{
  "schema": 1,
  "id": "2025-01-15T12-34-56-789Z-1.2.3",
  "timestamp": "2025-01-15T12:34:56.789Z",
  "version": "1.2.3",
  "files": [
    { "name": "firetools.db",     "bytes": 1572864, "sha256": "..." },
    { "name": "firetools.db-wal", "bytes":    8192, "sha256": "..." },
    { "name": "window-state.json","bytes":     128, "sha256": "..." }
  ],
  "totalBytes": 1581184
}
```

A snapshot is **valid** when every file listed in the manifest exists on
disk and re-hashes to the same SHA-256. `listBackups` returns
`valid: false` (+ `error`) for any snapshot that fails this check, so the
UI can disable Restore.

## Atomicity

`createBackup`:

1. Writes to `backups/.tmp-<id>/`.
2. Copies each source file in turn, hashing as it goes.
3. Writes `manifest.json` last.
4. Renames the tmp dir to the final `<id>/`. The rename is the
   commit point — partial backups never appear in `listBackups`.

`restoreBackup`:

1. Calls `createBackup({ version: '<current>-prerestore' })` first as a
   safety net.
2. Verifies the chosen backup is valid.
3. For each file in the manifest, copies into `<userData>/.restore-<id>/`
   then renames over the live file.
4. Returns the `safetyBackupId` so the UI can offer a single-click undo.

## Rotation invariant

`rotateBackups({ keep })`:

- Clamps `keep` to `[1, 100]`. `keep <= 0` → `1`. `keep > 100` → `100`.
- Sorts backups by timestamp descending and removes everything past
  index `keep - 1`.
- Returns `{ kept, removed }`.

> The clamp guarantees the app can **never** wipe every backup, even if
> a future caller passes `0` or a corrupt setting sneaks through.

## Failure modes & recovery

| Failure                       | Behaviour                                                        |
|-------------------------------|------------------------------------------------------------------|
| Network error during check    | Logged, banner not shown, user can retry from Settings           |
| Download error                | `updater:error` event → banner shows retry option                |
| Backup fails before install   | Install **aborted**, banner shows "Backup failed" with details   |
| macOS staging fails           | Error shown before quitting; original app remains untouched     |
| macOS replace/relaunch fails  | Original bundle restored when possible; failure logged and shown on next launch |
| DB corrupted after update     | Settings → Backups → Restore previous snapshot (one click)       |
| User aborts restore midway    | Pre-restore safety snapshot is intact; Restore is rename-based   |

## Testing

- `tests/shared/electron-backup.test.ts` (node env) — backup/list/rotate
  /restore including the min-1 invariant and `.tmp-` cleanup.
- `tests/shared/electron-mac-updater.test.ts` covers public release selection,
  checksum rejection, helper handoff, shutdown ordering, bundle replacement,
  rollback and persisted errors. Its native ZIP/signature and real-Electron
  ASAR cleanup cases also run in the path-scoped macOS CI job.
- `tests/shared/electron-updater.test.ts` covers the mandatory backup gate and
  awaiting asynchronous installation failures.
- `tests/pages/settings/cookieSettings.test.ts` — `mergeUpdaterSettings`
  defaults, clamping, NaN handling, and round-trip through save/load.
- `tests/shared/i18n.test.ts` — strict parity across the 5 locales for
  the new `update.*` / `settings.updater.*` keys.

## Distribution

`electron-builder.yml` publishes to GitHub Releases:

```yaml
publish:
  - provider: github
    owner: fire-tools-inc
    repo: app
```

`.github/workflows/release.yml` uploads the `*.yml` and `*.blockmap`
files alongside the installer so `electron-updater` can resolve the
latest version.

### macOS without Apple signing

The app and its updates are ad-hoc signed, with **no Developer ID, Apple
account, notarization or Gatekeeper assessment required by the release
pipeline**. Ad-hoc signatures keep the bundle executable on macOS and preserve
its notification identity; they do not establish publisher trust.

Squirrel.Mac matches an update against the installed app's designated
requirement. An ad-hoc requirement is tied to a build-specific `cdhash`, so a
different build cannot satisfy it. Our macOS updater therefore uses the
exported `electron-updater.AppUpdater` download infrastructure but never hands
the ZIP to Squirrel or ShipIt. Windows and Linux retain their existing
`electron-updater` installers.

The macOS flow is:

1. Check stable releases in the public `fire-tools-inc/app` repository over
   HTTPS. Select `Fire.Tools-<version>-<running-arch>-mac.zip`; an Intel process
   under Rosetta keeps using the compatible Intel build.
2. Reject a missing architecture, foreign download source or missing SHA-512.
   Download with the manifest checksum and retain the standard progress events.
3. On **Install & restart**, take and rotate the existing database backup.
   Re-hash the cached ZIP to detect changes since download.
4. Extract into a private staging directory alongside the installed app, on
   the same volume. `ditto --noqtn` does not propagate archive quarantine.
   Reject unexpected archive paths, bundle identifiers, versions, executables
   or damaged ad-hoc signatures before quitting.
5. Copy the standalone helper outside the old app and wait for its startup
   acknowledgement. Quit normally, allowing the embedded backend to close.
6. The helper waits for the old PID to exit, moves the original bundle aside,
   atomically renames the staged bundle into place and relaunches it. If
   replacement or launching fails, it attempts to restore the previous app.
   No user-data directory is replaced.

Physical bundle operations use Electron's `original-fs`; its ASAR-aware
filesystem can otherwise leave `app.asar` behind during recursive cleanup.
Only reading the packaged helper source uses the ASAR-aware API.

The app folder must be writable by the current user; updating from a read-only
DMG or an administrator-owned location is refused before shutdown. There is
no privilege escalation. If the running app does not exit within two minutes,
the helper leaves it unchanged.

Post-shutdown failures are written to `<userData>/mac-update-install.log` and
`mac-update-error.json`. The next launch consumes that error record and shows
the failure in the existing update UI. A failed rollback preserves the staging
directory and reports its recovery path.

**Trust boundary:** HTTPS and SHA-512 protect transport and payload integrity,
not an independent publisher identity. The checksum and payload come from the
same GitHub release, so trusting updates means trusting this repository, its
release maintainers and GitHub. Protect release-writing access accordingly.
No GitHub token is required on the user's machine.

**First install and migration:** macOS can still quarantine a manually
downloaded app. Follow the
[app-local Gatekeeper instructions](../user/README.md#macos-gatekeeper)
only after trusting the official download; never disable Gatekeeper globally.
Older installs that still use Squirrel.Mac require one manual replacement with
the first release containing this updater. Subsequent updates use the flow
above without Apple credentials.

### Artifact naming (do not break the updater)

Artifact file names **must not contain spaces**. `electron-builder.yml`
pins a space-free `artifactName` (`Fire.Tools-...`) for exactly this
reason. A space in `productName` ("Fire Tools") is otherwise mangled
three different ways and the updater 404s:

| Stage | Name |
|-------|------|
| on-disk artifact (default `${productName}` template) | `Fire Tools-...` (space) |
| `latest*.yml` `url` (electron-builder sanitizes) | `Fire-Tools-...` (hyphen) |
| uploaded GitHub release asset (Releases rewrites) | `Fire.Tools-...` (dot) |

`electron-updater` fetches the manifest `url` (hyphen) which never
matches the uploaded asset (dot) -> `404`. Pinning dot-based artifact
names makes the manifest URL and uploaded asset match. The release
workflow's **Verify update manifests reference staged assets** step still
fails the build if any `latest*.yml` entry has no matching staged file,
so this can't silently ship again.

## Local testing

The updater is disabled by default in `npm run electron:dev` because
unpacked apps cannot meaningfully self-replace. Two env flags opt in:

- `FIRETOOLS_UPDATER_FORCE_DEV=1` — runs a real check against the
  configured GitHub repo. Requires `electron/dev-app-update.yml` (already
  committed). Only useful once a release published via the
  `release.yml` workflow exists; older releases (e.g. `v1.1.0`) lack the
  `latest-mac.yml` / `latest.yml` metadata and will 404.
- `FIRETOOLS_UPDATER_MOCK=1` — simulates the full lifecycle
  (`checking → available → downloading → downloaded`) without contacting
  GitHub. `quitAndInstall` is a no-op so the dev app keeps running, but
  the pre-install backup **does** execute — inspect it under
  `<userData>/backups/`. Use this to verify the UI banner, settings
  toggles, and backup rotation end-to-end on a developer machine.

Example:

```sh
FIRETOOLS_UPDATER_MOCK=1 npm run electron:dev
```

Then open Settings → Updates & Backups, click **Check for updates**, and
walk through the simulated download/install. After clicking
**Install & restart**, a new backup directory will appear under
`~/Library/Application Support/Electron/backups/` (macOS) or the
equivalent `userData` path on your OS.
