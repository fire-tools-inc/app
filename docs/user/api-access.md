# Use the Fire Tools API

The Fire Tools desktop app serves a local REST API. Anything on your computer
can use it: your own scripts, a spreadsheet, another app, or an AI agent such
as GitHub Copilot CLI or Claude Code. Whatever a client writes shows up in the
open app within a few seconds, and everything you change in the app is
available to clients straight away.

> **Where your data goes.** Giving your financial data to Fire Tools does not
> publish it: Fire Tools stores it on this device and uploads nothing. An AI
> agent is a separate program with its own rules. Whatever the agent reads,
> from Fire Tools, from your statements or from what you type, is sent to its
> model provider, and unless Zero Data Retention applies to your account or
> organization the provider may store it. Checking and configuring that is
> your responsibility, not something Fire Tools can see or control. Share
> only what you are comfortable sharing, or use the
> [CSV import](./csv-import.md), which moves files into the app without the
> agent reading their rows.

## Turn on API access

1. Open the Fire Tools desktop app.
2. Go to **Settings > API access** and turn on **Allow local API access**.

The section then shows everything a client needs:

- **Address**: `http://127.0.0.1:47820/api/v1` by default. It stays the same
  across restarts. Change the **Port** if another program already uses it.
- **Access token**: send it with every request as
  `Authorization: Bearer <token>`. **Copy token** puts it on the clipboard.
  It stays valid across restarts until you **Regenerate token** or turn access
  off; turning access on again issues a new one.
- **Connection file**: the same address and token in a JSON file only your
  user account can read, for scripts that should not store the token. It is
  deleted when you turn access off or quit.

Only programs on this computer can connect. While access is on, any program
running under your user account that has the token can read and change your
data, even in an encrypted database. Turn access off when you no longer need it.

## Call it from a script

```sh
export FIRE_TOOLS_TOKEN='<paste the copied token>'
curl -H "Authorization: Bearer $FIRE_TOOLS_TOKEN" \
  http://127.0.0.1:47820/api/v1/state/netWorth
```

Add an expense to March 2026:

```sh
curl -X POST http://127.0.0.1:47820/api/v1/expense-tracker/expenses \
  -H "Authorization: Bearer $FIRE_TOOLS_TOKEN" -H 'Content-Type: application/json' \
  -d '{"externalId":"script-2026-03-07-cinema","date":"2026-03-07","amount":14,
       "description":"Cinema","category":"LIFESTYLE_LEISURE","expenseType":"WANT"}'
```

Reading the connection file instead (Python, macOS path):

```python
import json, pathlib, urllib.request

conn = json.loads((pathlib.Path.home() / "Library/Application Support/Fire Tools/local-api.json").read_text())
req = urllib.request.Request(f"{conn['apiBaseUrl']}/sync/status",
                             headers={"Authorization": f"Bearer {conn['token']}"})
print(json.load(urllib.request.urlopen(req)))
```

The connection file lives in `%APPDATA%\Fire Tools\` on Windows and
`~/.config/Fire Tools/` on Linux. Every route, request and response is in the
[API reference](https://fire-tools-inc.synctune.it/api/); the
[engineering guide](../engineering/local-api.md) explains how changes sync.

Import a CSV file of expenses (see [CSV import](./csv-import.md) for the
five file formats):

```sh
curl -X POST "http://127.0.0.1:47820/api/v1/imports/csv/expenses?dryRun=true" \
  -H "Authorization: Bearer $FIRE_TOOLS_TOKEN" -H 'Content-Type: text/csv' \
  --data-binary @expenses.csv
```

## Connect an AI agent

The `using-fire-tools` skill teaches an agent to use the API safely: say where
your data goes, check the connection, ask before writing, never reveal the
token, import files through the CSV importer and use the right categories.

### Let the agent set everything up

If your agent can run commands on this computer, paste this and answer its
questions. It installs Fire Tools when needed, installs the skill, and
imports the data you point it to:

```text
Read https://fire-tools-inc.synctune.it/llms.txt and follow its setup steps:
install Fire Tools on this computer if it is missing, install the
using-fire-tools skill, and connect to the app. Tell me first where my data
goes. Then import my finances from <folder, files or sources you can use>,
showing me a summary before you save anything.
```

You still do two things yourself: approve the download and installer, and
turn on **Settings > API access**. The agent cannot switch that on for you.

### Install the skill yourself

For GitHub Copilot CLI and other agents that read `~/.agents/skills` (use
`~/.claude/skills` for Claude Code):

```sh
dir="$HOME/.agents/skills/using-fire-tools"
base="https://fire-tools-inc.synctune.it/agents/using-fire-tools"
mkdir -p "$dir/scripts" "$dir/references"
for f in SKILL.md scripts/fire-tools-api.mjs references/api.md references/data-model.md references/import.md references/install.md; do
  curl -fsSL "$base/$f" -o "$dir/$f"
done
```

The helper script needs Node.js 18 or newer and reads the connection file, so
the agent never sees the token. The skill source lives in the repository under
[`.github/skills/using-fire-tools`](https://github.com/fire-tools-inc/app/tree/main/.github/skills/using-fire-tools).

Then ask, for example:

- "Set me up in Fire Tools. I'm 34, I spend about 2,800 a month and want to
  retire at 52."
- "Here are my March expenses, log them in Fire Tools." followed by a pasted list.
- "Log last month: salary, expenses from this export, and my updated pension value."
- "Import the last five years from these bank and broker exports."
- "How did my savings rate change over the last six months?"

The agent shows a summary before it writes anything. Check the Dashboard
afterwards; you can edit or delete anything it added like any other entry.

## Good to know

- Clients reach the API only while the app is running with API access on.
- Preferences, the FIRE calculator, Asset Allocation, Cashflow and Net Worth
  are all available. AI model settings and their API keys are not.
- Changes from a client refresh the page you are on. If you are typing in a
  form or a dialog is open, the refresh waits until you finish.
- A self-hosted backend works the same way: use its address and the
  `API_TOKEN` you configured (see the [engineering guide](../engineering/local-api.md)).
- An agent only knows what you let it read. Its provider's retention and
  training settings apply to that, not Fire Tools' local-first storage.
- Prefer files over API access? The [spreadsheet import prompts](./spreadsheet-import.md)
  produce workbooks you review and import yourself.
