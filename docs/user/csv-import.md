# CSV import

Bring current and historical data into Fire Tools from plain CSV files:
income, expenses, net worth, stocks and pensions. The desktop app reads each
file with fixed rules, so the same file always gives the same result. Use it
from a script, from the command line, or let an AI agent drive it.

For Excel workbooks you import from inside the app, see
[Spreadsheet import](./spreadsheet-import.md).

> **Where your data goes.** Fire Tools keeps imported data on this device and
> publishes nothing. If an AI agent prepares or sends the files, whatever
> that agent reads goes to its model provider, which may store it unless Zero
> Data Retention applies to your account. Checking that is your
> responsibility. See [Use the Fire Tools API](./api-access.md).

## Before you start

1. Open the desktop app and turn on **Settings > API access**
   ([details](./api-access.md#turn-on-api-access)).
2. Export a JSON backup in **Settings > Data** before a large import.
3. Check the currency in **Settings > Currency**. Amounts are stored in the
   currency each tracker already uses.

## The five files

One CSV per kind of data. The first row names the columns; their order does
not matter and extra columns are ignored.

| File | One row is | Required columns | Optional columns |
| --- | --- | --- | --- |
| `income` | a payment you received | `date`, `amount`, `description` | `source`, `currency`, `fx_rate`, `id` |
| `expenses` | a purchase or bill | `date`, `amount`, `description` | `category`, `type`, `currency`, `fx_rate`, `id` |
| `net-worth` | a cash account, asset, debt or unpaid tax at the end of a month | `month`, `type`, `name`, `value` | `subtype`, `currency`, `fx_rate`, `id`, `note` |
| `stocks` | a holding at the end of a month | `month`, `shares`, `price`, and `ticker` or `name` | `class`, `isin`, `cost`, `currency`, `fx_rate`, `id`, `note` |
| `pensions` | a pension at the end of a month | `month`, `name`, `value` | `type`, `currency`, `fx_rate`, `id`, `note` |

Examples with fictional numbers:

```csv
date,amount,description,category,type
2026-03-01,1250.00,Rent,HOUSING,NEED
2026-03-07,18.50,Cinema,LIFESTYLE_LEISURE,WANT
```

```csv
month,type,name,value,subtype
2025-12,CASH,Savings account,8000,SAVINGS
2025-12,ASSET,Home,310000,REAL_ESTATE
2025-12,DEBT,Mortgage,190000,MORTGAGE
2026-01,CASH,Savings account,8400,SAVINGS
```

```csv
month,ticker,name,shares,price,class
2025-12,VWCE,All-world ETF,120,110.00,ETF
2026-01,VWCE,All-world ETF,125,118.40,ETF
```

For history, repeat each account, holding or pension once per month. The
latest month in the file is your current state.

### Format rules

- **Dates** are `YYYY-MM-DD`. Other files need `dateFormat=DD/MM/YYYY` or
  `MM/DD/YYYY`. **Months** are `YYYY-MM` or any date in that month.
- **Numbers** are `1234.56`. Files with `1234,56` need `decimal=comma`. Do not
  include currency symbols. Income and expense amounts are positive.
- **Delimiter** is a comma, semicolon or tab, detected from the header row.
- **Categories** accept the id or the name of a built-in or custom category.
  An empty cell becomes *No Category*; an unknown name is reported, not
  created. Create custom categories in the app first.
- **Type values**: `net-worth` `type` is `CASH`, `ASSET`, `DEBT` or `TAX`;
  debts and taxes are the amount owed, as a positive number. The allowed
  `source`, `subtype`, `class` and pension `type` values are listed by
  `GET /imports/csv`.
- **Another currency**: fill `currency` and `fx_rate` (the value of 1 unit of
  that currency in your Fire Tools currency). The amount is converted on
  import. A row in another currency without a rate is rejected.

`GET /imports/csv` returns every column, allowed value and your own
categories; `GET /imports/csv/{file}/template` returns a header row with one
example.

## Import a file

Check first, save second. `dryRun=true` validates the file against your data
and returns the summary without saving anything:

```sh
export FIRE_TOOLS_TOKEN='<paste the copied token>'
api=http://127.0.0.1:47820/api/v1

curl -X POST "$api/imports/csv/expenses?dryRun=true" \
  -H "Authorization: Bearer $FIRE_TOOLS_TOKEN" -H 'Content-Type: text/csv' \
  --data-binary @expenses.csv
```

```json
{ "dataset": "expenses", "dryRun": true, "applied": false, "rows": 2,
  "created": 2, "updated": 0, "removed": 0, "currency": "EUR", "total": 1268.5,
  "months": [{ "month": "2026-03", "records": 2, "total": 1268.5 }], "warnings": [] }
```

Compare the monthly totals with your statement, then run the same command
without `dryRun=true`. The app shows the new data within a few seconds.

With the agent skill installed, the helper script does the same without
handling the token, and validates only unless you add `--apply`:

```sh
node ~/.agents/skills/using-fire-tools/scripts/fire-tools-api.mjs import expenses expenses.csv
node ~/.agents/skills/using-fire-tools/scripts/fire-tools-api.mjs import expenses expenses.csv --apply
```

| Option | Script flag | Effect |
| --- | --- | --- |
| `dryRun=true` | default (omit `--apply`) | Validate and summarize, save nothing |
| `replace=true` | `--replace` | Also remove what an earlier import of this file type created in the months this file covers and that is no longer in the file |
| `decimal=comma` | `--decimal comma` | Read `1.234,56` |
| `dateFormat=DD/MM/YYYY` | `--date-format DD/MM/YYYY` | Read day-first dates (`MM/DD/YYYY` for month-first) |

## What an import changes

- A file is saved completely or not at all. One invalid row rejects the file
  and the answer lists every problem with its line and column.
- Importing adds and updates. Importing the same file again updates the same
  entries instead of duplicating them, so you can fix a category in the file
  and import again.
- Entries you typed in the app are never removed. `replace=true` only removes
  entries that came from an earlier import of the same file type, and only in
  the months the new file covers.
- `income` and `expenses` fill the Cashflow tracker. `net-worth`, `stocks` and
  `pensions` fill the same Net Worth months and can be imported in any order.
- Past Net Worth months created by an import are marked finalized. Months
  that already exist keep their state.
- Asset Allocation and the FIRE calculator are not changed.
- Give each transaction an `id` column (for example your bank's transaction
  id) if you expect to correct dates, amounts or descriptions later; without
  it a corrected row is a new entry.

## Let an AI agent do it

Install the `using-fire-tools` skill as described in
[Use the Fire Tools API](./api-access.md#connect-an-ai-agent), then ask, for
example:

- "Import my bank exports in `~/Finance/bank` into Fire Tools as income and
  expenses."
- "Backfill my net worth, holdings and pensions since 2021 from these broker
  and pension statements."

The agent reshapes your exports into the five files, runs the dry run, shows
you the summary and saves after you agree. The importer, not the model, parses
the rows, so amounts are not retyped or rounded by the agent. You stay
responsible for what you let the agent read; see the note at the top.

## Troubleshooting

| Message | Fix |
| --- | --- |
| *Required column "amount" is missing from the header row* | Rename the column in the first row; names are matched without case, spaces or hyphens. |
| *"…" is not a number* | Remove currency symbols, or pass `decimal=comma`. |
| *"…" is not a valid YYYY-MM-DD date* | Pass the `dateFormat` your file uses. |
| *"…" is not a known category* | Use a category name from the app, or leave the cell empty. |
| *This row is in USD but Fire Tools stores this data in EUR* | Add an `fx_rate` column or convert the amount. |
| *Another row already describes this item for 2026-01* | Keep one row per account, holding or pension per month. |
| *Send the CSV file as the request body with Content-Type: text/csv* | Use `--data-binary @file.csv` and the `text/csv` header. |
| `413 payload_too_large` | Files are limited to 10 MB; split by year. |
