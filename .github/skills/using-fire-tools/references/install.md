# Install and connect Fire Tools

For an agent asked to set Fire Tools up from scratch. Do the steps in order
and stop where the person has to act; some steps are theirs by design.

## 1. Tell the person where their data goes

Before anything else, say this in your own words and wait for an OK:

- Fire Tools is local-first. It stores data in a database on this computer
  and does not upload or publish it.
- You, the agent, are a different matter. Whatever you read while helping
  (statements, exports, balances, API responses) is sent to your model
  provider. Unless Zero Data Retention applies to their account or
  organization, the provider may store it.
- Checking the provider's retention and training settings is their
  responsibility. If they are unsure, offer the file route in step 6, where
  you see file headers and totals, not the rows.

## 2. Check for the app

| OS | Installed when this exists |
| --- | --- |
| macOS | `/Applications/Fire Tools.app` |
| Windows | usually `%LOCALAPPDATA%\Programs\Fire Tools\Fire Tools.exe`, or a Start menu entry named Fire Tools |
| Linux | an AppImage the person chose, usually in `~/Applications` or `~/Downloads` |

Already connected? `node scripts/fire-tools-api.mjs status` answering with
five domains means you can skip to step 5.

## 3. Install it

Use only the official releases:
<https://github.com/fire-tools-inc/app/releases/latest>. Ask before
downloading, and name the file and its size.

| OS | Asset |
| --- | --- |
| macOS, Apple Silicon | `Fire.Tools-<version>-arm64-mac.dmg` |
| macOS, Intel | `Fire.Tools-<version>-x64-mac.dmg` |
| Windows x64 | `Fire.Tools-Setup-<version>-x64.exe` |
| Linux x64 | the `.AppImage` file (glibc 2.35 or newer) |

If the release has no asset for this platform, say so and stop; do not build
from source unless the person asks.

- macOS: open the DMG and move **Fire Tools** to **Applications**. If
  Gatekeeper blocks the first start, show the person the
  [macOS install notes](https://github.com/fire-tools-inc/app#install-on-macos)
  and let them decide. Do not remove quarantine attributes on your own.
- Windows: the person runs the installer and answers its prompts.
- Linux: make the AppImage executable and start it.

The packaged app needs no Node.js or database. The helper script in this
skill needs Node.js 18 or newer.

## 4. The person turns on API access

This step is theirs. Ask them to open Fire Tools, go to
**Settings > API access** and turn on **Allow local API access**. It is off
by default and you must not try to switch it on through files or scripts.
Never ask for the token; the helper script reads it from the connection file.

## 5. Install this skill and connect

Skip if `scripts/fire-tools-api.mjs` is already next to this file. Otherwise
copy the skill into the directory your agent loads skills from
(`~/.claude/skills` for Claude Code, `~/.agents/skills` for GitHub Copilot
CLI and others):

```sh
dir="$HOME/.agents/skills/using-fire-tools"
base="https://fire-tools-inc.synctune.it/agents/using-fire-tools"
mkdir -p "$dir/scripts" "$dir/references"
for f in SKILL.md scripts/fire-tools-api.mjs references/api.md references/data-model.md references/import.md references/install.md; do
  curl -fsSL "$base/$f" -o "$dir/$f"
done
node "$dir/scripts/fire-tools-api.mjs" status
```

A JSON object with `instanceId` and five `domains` means you are connected.

## 6. Bring the data in

Ask what the person wants in Fire Tools and where it lives. Then:

- **Files or sources you can export from** (bank and broker exports, another
  budgeting app, a spreadsheet): build one CSV per dataset and use the
  [CSV import](import.md). Dry run, show the summary, apply after a yes.
- **Things only the person knows** (age, retirement target, monthly
  spending): interview them as described under *Onboard a new user* in
  [SKILL.md](../SKILL.md).

Use only sources the person pointed you to or approved. Do not go looking
through their files, mail or accounts for financial data on your own.

## 7. Verify and close

Read back totals per domain, ask the person to compare the Dashboard, and
remind them they can turn API access off again in Settings when you are done.
