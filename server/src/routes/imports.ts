import { Router, type Request } from 'express';
import type { Database } from 'better-sqlite3';
import { apiError, handler, resolveUserId } from '../http.js';
import { logger } from '../logger.js';
import { CsvFormatError, parseCsv, type CsvTable } from '../imports/csv.js';
import {
  BUILT_IN_CATEGORIES, DATASETS, DATASET_IDS, DATE_FORMATS, RowError, idPrefix, isDatasetId, templateCsv,
  type CategoryChoice, type ColumnSpec, type DatasetSpec, type DateFormat, type DecimalSeparator,
  type ImportContext, type ImportOptions, type ImportedRecord,
} from '../imports/datasets.js';
import { SyncEntityError, monthKey, type DomainHandler, type SyncDomain } from '../sync/shared.js';
import { expenseTrackerDomain } from '../sync/expenseTracker.js';
import { netWorthDomain } from '../sync/netWorth.js';

export const CSV_IMPORT_BODY_LIMIT_BYTES = 10 * 1024 * 1024;
export const isCsvImportRoute = (path: string): boolean => /^\/api\/v1\/imports\/csv(\/|$)/i.test(path);

const MAX_REPORTED_ERRORS = 50;

interface RowIssue {
  /** Line of the CSV file, counting the header as line 1. */
  line: number;
  column: string | null;
  message: string;
}

interface MonthSummary {
  month: string;
  records: number;
  total: number;
}

interface ImportResult {
  dataset: string;
  domain: SyncDomain;
  dryRun: boolean;
  applied: boolean;
  rows: number;
  created: number;
  updated: number;
  removed: number;
  currency: string;
  total: number;
  months: MonthSummary[];
  warnings: RowIssue[];
  revision: number;
}

interface DomainSql {
  handler: DomainHandler;
  monthColumn: string;
  monthTable: string;
  yearColumn: string;
  yearTable: string;
}

const DOMAIN_SQL: Partial<Record<SyncDomain, DomainSql>> = {
  expenseTracker: {
    handler: expenseTrackerDomain, monthColumn: 'expense_month_id', monthTable: 'expense_months',
    yearColumn: 'expense_year_id', yearTable: 'expense_years',
  },
  netWorth: {
    handler: netWorthDomain, monthColumn: 'net_worth_month_id', monthTable: 'net_worth_months',
    yearColumn: 'net_worth_year_id', yearTable: 'net_worth_years',
  },
};

/** Thrown inside the transaction of a dry run so every change is rolled back. */
class DryRunRollback extends Error {}

const invalidCsv = (dataset: string, issues: RowIssue[]) => {
  const count = issues.length;
  return apiError(400, 'invalid_body',
    `The ${dataset} CSV has ${count} problem${count === 1 ? '' : 's'}. Nothing was imported.`,
    { dataset, errorCount: count, errors: issues.slice(0, MAX_REPORTED_ERRORS) });
};

const normalizeHeader = (value: string): string => value.trim().toLowerCase().replace(/[\s-]+/g, '_');

const parseFlag = (req: Request, name: string): boolean => {
  const raw = req.query[name];
  if (raw === undefined || raw === '' || raw === 'false' || raw === '0') return false;
  if (raw === 'true' || raw === '1') return true;
  throw apiError(400, 'invalid_param', `Query "${name}" must be true or false.`);
};

const parseOptions = (req: Request): ImportOptions => {
  const decimalRaw = req.query.decimal ?? '.';
  const decimals: Record<string, DecimalSeparator> = { '.': '.', dot: '.', ',': ',', comma: ',' };
  const decimal = typeof decimalRaw === 'string' ? decimals[decimalRaw] : undefined;
  if (!decimal) throw apiError(400, 'invalid_param', 'Query "decimal" must be "dot" or "comma".');
  const dateFormat = (req.query.dateFormat ?? 'YYYY-MM-DD') as DateFormat;
  if (!DATE_FORMATS.includes(dateFormat)) {
    throw apiError(400, 'invalid_param', `Query "dateFormat" must be one of: ${DATE_FORMATS.join(', ')}.`);
  }
  return { decimal, dateFormat };
};

const parseDataset = (raw: string): DatasetSpec => {
  if (!isDatasetId(raw)) {
    throw apiError(404, 'not_found', `Unknown CSV dataset "${raw}". Use one of: ${DATASET_IDS.join(', ')}.`);
  }
  return DATASETS[raw];
};

const loadCategories = (db: Database, userId: number): CategoryChoice[] => {
  const custom = db.prepare('SELECT external_id, name, default_expense_type FROM custom_categories WHERE user_id = ?')
    .all(userId) as Array<{ external_id: string; name: string; default_expense_type: string }>;
  const renamed = db.prepare('SELECT category_id, name FROM category_overrides WHERE user_id = ? AND name IS NOT NULL')
    .all(userId) as Array<{ category_id: string; name: string }>;
  const builtIn = new Map(BUILT_IN_CATEGORIES.map(category => [category.id, category]));
  return [
    ...BUILT_IN_CATEGORIES,
    ...custom.map(row => ({ id: row.external_id, name: row.name, defaultExpenseType: row.default_expense_type })),
    ...renamed.flatMap(row => {
      const original = builtIn.get(row.category_id);
      return original ? [{ ...original, name: row.name }] : [];
    }),
  ];
};

const storedCurrency = (db: Database, userId: number, domain: SyncDomain): string | undefined => {
  const sql = domain === 'netWorth'
    ? 'SELECT default_currency AS currency FROM net_worth_config WHERE user_id = ?'
    : 'SELECT currency FROM expense_tracker_config WHERE user_id = ?';
  return (db.prepare(sql).get(userId) as { currency: string } | undefined)?.currency;
};

const settingsCurrency = (db: Database, userId: number): string =>
  (db.prepare('SELECT default_currency AS currency FROM user_settings WHERE user_id = ?').get(userId) as
    { currency: string } | undefined)?.currency ?? 'EUR';

/** A tracker nobody has set up yet starts in the currency chosen in Settings, like the app does. */
const ensureTrackerConfig = (db: Database, userId: number, sql: DomainSql, domain: SyncDomain, currency: string, now: Date): void => {
  if (storedCurrency(db, userId, domain)) return;
  const period = { currentYear: now.getUTCFullYear(), currentMonth: now.getUTCMonth() + 1 };
  sql.handler.applySet(db, userId, 'config', domain === 'netWorth'
    ? { defaultCurrency: currency, ...period, settings: { showPensionInNetWorth: true, includeUnrealizedGains: true } }
    : { currency, ...period });
};

interface ParsedRows {
  records: Array<ImportedRecord & { line: number }>;
  warnings: RowIssue[];
}

const readRows = (dataset: DatasetSpec, table: CsvTable, context: ImportContext): ParsedRows => {
  const issues: RowIssue[] = [];
  const warnings: RowIssue[] = [];
  const columnIndex = new Map<string, number>();
  const byHeader = new Map<string, ColumnSpec>();
  for (const column of dataset.columns) {
    for (const name of [column.name, ...(column.aliases ?? [])]) byHeader.set(name, column);
  }
  table.header.forEach((raw, index) => {
    const column = byHeader.get(normalizeHeader(raw));
    if (!column) {
      if (raw) warnings.push({ line: table.headerLine, column: raw, message: `Column "${raw}" is not used by the ${dataset.id} import.` });
    } else if (columnIndex.has(column.name)) {
      issues.push({ line: table.headerLine, column: raw, message: `Column "${column.name}" appears more than once.` });
    } else {
      columnIndex.set(column.name, index);
    }
  });
  for (const column of dataset.columns) {
    if (column.required && !columnIndex.has(column.name)) {
      issues.push({ line: table.headerLine, column: column.name, message: `Required column "${column.name}" is missing from the header row.` });
    }
  }
  if (issues.length) throw invalidCsv(dataset.id, issues);

  const occurrences = new Map<string, number>();
  const records: ParsedRows['records'] = [];
  for (const record of table.records) {
    if (record.cells.length > table.header.length) {
      issues.push({ line: record.line, column: null, message: `This row has ${record.cells.length} values but the header has ${table.header.length} columns.` });
      continue;
    }
    try {
      records.push({
        line: record.line,
        ...dataset.build({
          get: column => {
            const index = columnIndex.get(column);
            return index === undefined ? '' : (record.cells[index] ?? '').trim();
          },
          occurrence: key => {
            const seen = occurrences.get(key) ?? 0;
            occurrences.set(key, seen + 1);
            return seen;
          },
        }, context),
      });
    } catch (error) {
      if (!(error instanceof RowError)) throw error;
      issues.push({ line: record.line, column: error.column, message: error.message });
    }
  }
  if (issues.length) throw invalidCsv(dataset.id, issues);
  if (!records.length) {
    throw invalidCsv(dataset.id, [{ line: table.headerLine, column: null, message: 'The file has a header row but no data rows.' }]);
  }
  return { records, warnings };
};

const isPastMonth = (year: number, month: number, now: Date): boolean =>
  year < now.getUTCFullYear() || (year === now.getUTCFullYear() && month < now.getUTCMonth() + 1);

/** Months that predate today are saved as finalized when the import creates them, like the workbook import. */
const freezeNewPastMonths = (db: Database, userId: number, sql: DomainSql, records: ParsedRows['records'], now: Date): void => {
  const existing = new Set((db.prepare(`SELECT y.year AS year, m.month AS month FROM ${sql.monthTable} m
    JOIN ${sql.yearTable} y ON y.id = m.${sql.yearColumn} WHERE y.user_id = ?`).all(userId) as Array<{ year: number; month: number }>)
    .map(row => monthKey(row.year, row.month)));
  const created = new Map<string, { year: number; month: number; isFrozen: true }>();
  for (const { year, month } of records) {
    const key = monthKey(year, month);
    if (!existing.has(key) && isPastMonth(year, month, now)) created.set(key, { year, month, isFrozen: true });
  }
  if (created.size) sql.handler.upsert(db, userId, 'months', [...created.values()]);
};

const importedIds = (db: Database, userId: number, table: string, prefix: string): Set<string> =>
  new Set((db.prepare(`SELECT external_id FROM ${table} WHERE user_id = ? AND substr(external_id, 1, ?) = ?`)
    .all(userId, prefix.length, prefix) as Array<{ external_id: string }>).map(row => row.external_id));

/** Earlier imports of this dataset, in the months the file covers, that the file no longer contains. */
const staleIds = (
  db: Database, userId: number, sql: DomainSql, table: string, prefix: string,
  months: ReadonlySet<string>, keep: ReadonlySet<string>,
): string[] => {
  const rows = db.prepare(`SELECT t.external_id AS id, y.year AS year, m.month AS month FROM ${table} t
    JOIN ${sql.monthTable} m ON m.id = t.${sql.monthColumn}
    JOIN ${sql.yearTable} y ON y.id = m.${sql.yearColumn}
    WHERE t.user_id = ? AND substr(t.external_id, 1, ?) = ?`).all(userId, prefix.length, prefix) as
    Array<{ id: string; year: number; month: number }>;
  return rows.filter(row => months.has(monthKey(row.year, row.month)) && !keep.has(row.id)).map(row => row.id);
};

const summarize = (records: ParsedRows['records']): { months: MonthSummary[]; total: number } => {
  const byMonth = new Map<string, MonthSummary>();
  for (const record of records) {
    const month = monthKey(record.year, record.month);
    const summary = byMonth.get(month) ?? { month, records: 0, total: 0 };
    summary.records += 1;
    summary.total += record.amount;
    byMonth.set(month, summary);
  }
  const cents = (value: number): number => Math.round(value * 100) / 100;
  const months = [...byMonth.values()].sort((a, b) => a.month.localeCompare(b.month))
    .map(summary => ({ ...summary, total: cents(summary.total) }));
  return { months, total: cents(records.reduce((sum, record) => sum + record.amount, 0)) };
};

export interface ImportRequest {
  dataset: DatasetSpec;
  csv: string;
  options: ImportOptions;
  dryRun: boolean;
  replace: boolean;
  now?: Date;
}

/** Validates the whole file, then writes it in one transaction; a dry run rolls the transaction back. */
export const importCsv = (db: Database, userId: number, request: ImportRequest): ImportResult => {
  const { dataset, options, dryRun, replace } = request;
  const now = request.now ?? new Date();
  const sql = DOMAIN_SQL[dataset.domain]!;
  let table: CsvTable;
  try {
    table = parseCsv(request.csv);
  } catch (error) {
    if (!(error instanceof CsvFormatError)) throw error;
    throw invalidCsv(dataset.id, [{ line: error.line, column: null, message: error.message }]);
  }

  let result: ImportResult | undefined;
  try {
    db.transaction(() => {
      if (!db.prepare('SELECT 1 FROM users WHERE id = ?').get(userId)) {
        throw apiError(404, 'not_found', `User ${userId} does not exist.`);
      }
      const currency = storedCurrency(db, userId, dataset.domain) ?? settingsCurrency(db, userId);
      const context: ImportContext = { options, baseCurrency: currency, categories: loadCategories(db, userId) };
      const { records, warnings } = readRows(dataset, table, context);
      const prefix = idPrefix(dataset.id);
      const lineOf = new Map(records.map(record => [String(record.entity.id), record.line]));
      const months = new Set(records.map(record => monthKey(record.year, record.month)));
      let created = 0;
      let removed = 0;

      ensureTrackerConfig(db, userId, sql, dataset.domain, currency, now);
      if (dataset.domain === 'netWorth') freezeNewPastMonths(db, userId, sql, records, now);
      for (const [collection, tableName] of Object.entries(dataset.collections)) {
        const entities = records.filter(record => record.collection === collection).map(record => record.entity);
        const before = importedIds(db, userId, tableName, prefix);
        created += entities.filter(entity => !before.has(String(entity.id))).length;
        try {
          if (entities.length) sql.handler.upsert(db, userId, collection, entities);
        } catch (error) {
          if (!(error instanceof SyncEntityError)) throw error;
          throw invalidCsv(dataset.id, [{ line: lineOf.get(error.key ?? '') ?? table.headerLine, column: null, message: error.message }]);
        }
        if (replace) {
          const stale = staleIds(db, userId, sql, tableName, prefix, months, new Set(lineOf.keys()));
          for (const id of stale) sql.handler.remove(db, userId, collection, id);
          removed += stale.length;
        }
      }

      result = {
        dataset: dataset.id, domain: dataset.domain, dryRun, applied: !dryRun, rows: records.length,
        created, updated: records.length - created, removed, currency, ...summarize(records), warnings, revision: 0,
      };
      if (dryRun) throw new DryRunRollback();
    }).immediate();
  } catch (error) {
    if (!(error instanceof DryRunRollback)) throw error;
  }
  const revision = (db.prepare('SELECT revision FROM sync_domains WHERE user_id = ? AND domain = ?')
    .get(userId, dataset.domain) as { revision: number } | undefined)?.revision ?? 0;
  return { ...result!, revision };
};

const describeDataset = (dataset: DatasetSpec, categories: readonly CategoryChoice[]) => ({
  id: dataset.id,
  title: dataset.title,
  description: dataset.description,
  domain: dataset.domain,
  path: `/imports/csv/${dataset.id}`,
  columns: dataset.columns.map(column => ({
    name: column.name,
    required: column.required,
    description: column.description,
    ...(column.aliases?.length ? { aliases: column.aliases } : {}),
    ...(column.values ? { values: column.values } : {}),
    ...(dataset.id === 'expenses' && column.name === 'category'
      ? { values: [...new Set(categories.map(category => category.id))] }
      : {}),
  })),
  template: templateCsv(dataset),
});

export const buildImportsRouter = (db: Database): Router => {
  const router = Router();

  router.get('/imports/csv', handler((req, res) => {
    const categories = loadCategories(db, resolveUserId(req));
    res.json({
      maxBytes: CSV_IMPORT_BODY_LIMIT_BYTES,
      options: {
        dryRun: 'true validates the file and returns the summary without saving anything.',
        replace: 'true also removes records an earlier import of this dataset created in the months this file covers and that the file no longer contains. Records entered in the app are never removed.',
        decimal: 'dot (default, 1234.56) or comma (1234,56).',
        dateFormat: `${DATE_FORMATS.join(', ')}. The default is YYYY-MM-DD, which is always accepted.`,
      },
      datasets: DATASET_IDS.map(id => describeDataset(DATASETS[id], categories)),
    });
  }));

  router.get('/imports/csv/:dataset/template', handler((req, res) => {
    const dataset = parseDataset(req.params.dataset as string);
    res.type('text/csv').send(templateCsv(dataset));
  }));

  router.post('/imports/csv/:dataset', handler((req, res) => {
    const userId = resolveUserId(req);
    const dataset = parseDataset(req.params.dataset as string);
    const options = parseOptions(req);
    const dryRun = parseFlag(req, 'dryRun');
    const replace = parseFlag(req, 'replace');
    if (typeof req.body !== 'string' || !req.body.trim()) {
      throw apiError(400, 'invalid_body', 'Send the CSV file as the request body with Content-Type: text/csv.');
    }
    const result = importCsv(db, userId, { dataset, csv: req.body, options, dryRun, replace });
    logger.systemEvent('imports', dryRun ? 'csv-dry-run' : 'csv-import',
      `${dataset.id}: ${result.rows} rows, ${result.created} created, ${result.updated} updated, ${result.removed} removed`);
    res.json(result);
  }));

  return router;
};
