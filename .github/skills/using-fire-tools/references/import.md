# CSV import for agents

`POST /imports/csv/{dataset}` takes one CSV file as the request body
(`Content-Type: text/csv`, UTF-8, up to 10 MB) and writes it in one
transaction. The helper script wraps it:

```sh
node scripts/fire-tools-api.mjs import-formats               # columns, values, categories, templates
node scripts/fire-tools-api.mjs import-template stocks       # header + example row
node scripts/fire-tools-api.mjs import stocks stocks.csv     # dry run, saves nothing
node scripts/fire-tools-api.mjs import stocks stocks.csv --apply
```

The script reads the file from disk and prints only the summary, so the rows
do not pass through your context unless you open the file yourself.

## File rules

- First row: column names. Order is free; case, spaces and hyphens do not
  matter (`FX Rate` = `fx_rate`). Unknown columns are ignored with a warning.
- Delimiter: comma, semicolon or tab, detected from the header row. Quote
  values that contain the delimiter (`"Supermarket, weekly shop"`).
- Numbers: `1234.56` by default (`1,234.56` also works). Pass
  `--decimal comma` for `1234,56` and `1.234,56`. No currency symbols.
- Dates: `YYYY-MM-DD`, always accepted. Pass `--date-format DD/MM/YYYY` or
  `MM/DD/YYYY` for other files. Dates must exist in the calendar.
- Months (snapshot files): `YYYY-MM`, or any date in that month.
- Empty optional cells use the default in the tables below.
- One invalid row rejects the whole file. Nothing is saved until every row
  is valid.

## Currency

Fire Tools stores each tracker in one currency (shown as `currency` in the
import summary). Leave `currency` empty when the amounts are already in it.
For a row in another currency, fill `currency` and `fx_rate` (the value of 1
unit of the row currency in the tracker currency on that date); the amount is
converted on import. A foreign-currency row without `fx_rate` is an error:
never invent a rate, take it from the statement or ask the person. Supported
codes: `EUR`, `USD`, `GBP`, `CHF`, `JPY`, `AUD`, `CAD`.

## Datasets

### `income`

| Column | Required | Notes |
| --- | --- | --- |
| `date` | yes | Day the money arrived |
| `amount` | yes | Positive |
| `description` | yes | Also accepted as `name` |
| `source` | no | `SALARY`, `FREELANCE`, `BUSINESS`, `INVESTMENTS`, `RENTAL`, `PENSION`, `SOCIAL_SECURITY`, `BONUS`, `GIFT`, `OTHER` (default) |
| `currency`, `fx_rate` | no | See [Currency](#currency) |
| `id` | no | Your stable id for the row, such as a bank transaction id |

### `expenses`

| Column | Required | Notes |
| --- | --- | --- |
| `date` | yes | Day of the purchase |
| `amount` | yes | Positive. Leave refunds out or import them as income |
| `description` | yes | Also accepted as `name` |
| `category` | no | Category id or display name, built-in or custom (see [data-model.md](data-model.md#expense-categories)); empty is `NO_CATEGORY`. An unknown name is an error, not a new category |
| `type` | no | `NEED` or `WANT`; empty uses the category default |
| `currency`, `fx_rate` | no | See [Currency](#currency) |
| `id` | no | Your stable id for the row |

### `net-worth`

One row per item per month, with its balance at the end of that month.

| Column | Required | Notes |
| --- | --- | --- |
| `month` | yes | Also accepted as `date` |
| `type` | yes | `CASH` (accounts), `ASSET` (anything valued as one amount: home, car, collectibles), `DEBT`, `TAX` (unpaid taxes) |
| `name` | yes | Keep it identical every month |
| `value` | yes | Also `balance` or `amount`. Debts and taxes are the amount owed as a positive number |
| `subtype` | no | Default `OTHER`. CASH: `SAVINGS`, `CHECKING`, `BROKERAGE`, `CREDIT_CARD`. ASSET: `REAL_ESTATE`, `VEHICLE`, `COLLECTIBLE`, `ART`, `COMMODITIES`, `PRIVATE_EQUITY`, `CRYPTO`, `STOCKS`, `BONDS`, `ETF`. DEBT: `MORTGAGE`, `CAR_LOAN`, `STUDENT_LOAN`, `PERSONAL_LOAN`, `CREDIT_CARD`. TAX: `INCOME_TAX`, `PROPERTY_TAX`, `CAPITAL_GAINS_TAX` |
| `currency`, `fx_rate`, `id`, `note` | no | |

### `stocks`

One row per holding per month, for anything with units and a unit price
(stocks, ETFs, bonds, crypto).

| Column | Required | Notes |
| --- | --- | --- |
| `month` | yes | Also accepted as `date` |
| `ticker` | ticker or name | Also `symbol`; stored upper case |
| `name` | ticker or name | Empty uses the ticker |
| `shares` | yes | Units at month end. Also `quantity` or `units` |
| `price` | yes | Price of one unit at month end |
| `class` | no | `STOCKS` (default), `ETF`, `BONDS`, `CRYPTO`, `COMMODITIES`, `REAL_ESTATE`, `PRIVATE_EQUITY`, `OTHER` |
| `isin` | no | |
| `cost` | no | Average purchase price of one unit |
| `currency`, `fx_rate`, `id`, `note` | no | The rate converts `price` and `cost` |

### `pensions`

| Column | Required | Notes |
| --- | --- | --- |
| `month` | yes | Also accepted as `date` |
| `name` | yes | Keep it identical every month |
| `value` | yes | Value at month end, not negative |
| `type` | no | `STATE`, `PRIVATE`, `EMPLOYER`, `OTHER` (default) |
| `currency`, `fx_rate`, `id`, `note` | no | |

## What an import changes

- **Adds and updates only**, unless `--replace` is given. Every imported
  record gets an id that starts with `csv-<dataset>-`, derived from the row:
  the month and name (or ticker) for snapshots, the date, amount and
  description for income and expenses, or your `id` column when present. The
  same row therefore always lands on the same record.
- **Importing again** updates those records. Changing the category, type,
  value or note of a row and importing again edits it in place. Changing the
  date, amount or description of a transaction without an `id` column creates
  a new record; use `--replace` to drop the old one.
- **`--replace`** also removes `csv-<dataset>-` records in the months the file
  covers that the file no longer contains (a sold holding, a deleted
  expense). Months outside the file and records entered in the app or written
  by another route are never touched. The dry run reports the count as
  `removed`.
- **Months**: Net Worth months that the import creates and that are before
  the current month are saved as finalized, like history imported from a
  spreadsheet. Months that already exist keep their state.
- **Empty tracker**: the first import sets the tracker up in the currency
  from Settings.
- Asset Allocation (the current portfolio and targets) is not changed by
  these files. Update it with `PATCH /state/assetAllocation` when the person
  wants today's holdings there too.

## Summary

```json
{ "dataset": "expenses", "domain": "expenseTracker", "dryRun": true, "applied": false,
  "rows": 5, "created": 5, "updated": 0, "removed": 0, "currency": "EUR", "total": 1338.25,
  "months": [{ "month": "2026-03", "records": 4, "total": 1276.9 },
             { "month": "2026-04", "records": 1, "total": 61.35 }],
  "warnings": [], "revision": 12 }
```

`total` adds the amounts of the rows; in `net-worth` debts and taxes count as
negative. Compare the monthly totals with the person's statement before
applying.

## Problems

```json
{ "error": { "code": "invalid_body",
    "message": "The expenses CSV has 2 problems. Nothing was imported.",
    "details": { "dataset": "expenses", "errorCount": 2, "errors": [
      { "line": 3, "column": "date", "message": "\"2026-02-30\" is not a valid YYYY-MM-DD date." },
      { "line": 7, "column": "category", "message": "\"PLAYTHINGS\" is not a known category. ..." } ] } } }
```

`line` counts from the header row as line 1. At most 50 problems are listed;
`errorCount` is the full number. Fix the file with a script and rerun the dry
run. Do not delete rows to make a file pass without telling the person.
