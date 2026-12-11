import { createHash } from 'node:crypto';
import { LEGACY_CATEGORY_ALIASES } from '../categoryAliases.js';
import { CURRENCIES, EXPENSE_TYPES, INCOME_SOURCES } from '../routes/expenseTracker.js';
import { ACCOUNT_TYPES, DEBT_TYPES, HOLDING_ASSET_CLASSES, PENSION_TYPES, TAX_TYPES } from '../routes/netWorth.js';
import { monthKey, pad2, type Entity, type SyncDomain } from '../sync/shared.js';

export const DATASET_IDS = ['income', 'expenses', 'net-worth', 'stocks', 'pensions'] as const;
export type DatasetId = (typeof DATASET_IDS)[number];
export const isDatasetId = (value: string): value is DatasetId => (DATASET_IDS as readonly string[]).includes(value);

export const DATE_FORMATS = ['YYYY-MM-DD', 'DD/MM/YYYY', 'MM/DD/YYYY'] as const;
export type DateFormat = (typeof DATE_FORMATS)[number];
export type DecimalSeparator = '.' | ',';

export interface ImportOptions {
  decimal: DecimalSeparator;
  dateFormat: DateFormat;
}

export interface CategoryChoice {
  id: string;
  name: string;
  defaultExpenseType: string;
}

export interface ImportContext {
  options: ImportOptions;
  /** Currency the destination tracker stores its amounts in. */
  baseCurrency: string;
  /** Built-in and custom expense categories; only the expenses dataset uses them. */
  categories: readonly CategoryChoice[];
}

export interface ColumnSpec {
  name: string;
  aliases?: readonly string[];
  required: boolean;
  description: string;
  values?: readonly string[];
  example: string;
}

/** One CSV row turned into one record of a domain collection. */
export interface ImportedRecord {
  collection: string;
  entity: Entity;
  year: number;
  month: number;
  /** Signed contribution to the month total shown in the summary (debts and taxes are negative). */
  amount: number;
}

export class RowError extends Error {
  constructor(readonly column: string | null, message: string) {
    super(message);
    this.name = 'RowError';
  }
}

export interface RowReader {
  /** Trimmed cell of a column, or '' when the column or the value is absent. */
  get(column: string): string;
  /** Position of this row among earlier rows with the same key, starting at 0. */
  occurrence(key: string): number;
}

export interface DatasetSpec {
  id: DatasetId;
  title: string;
  description: string;
  domain: SyncDomain;
  /** Collections this dataset writes, with their tables for change detection. */
  collections: Readonly<Record<string, string>>;
  columns: readonly ColumnSpec[];
  build(row: RowReader, context: ImportContext): ImportedRecord;
}

export const BUILT_IN_CATEGORIES: readonly CategoryChoice[] = [
  { id: 'NO_CATEGORY', name: 'No Category', defaultExpenseType: 'WANT' },
  { id: 'HOUSING', name: 'Housing', defaultExpenseType: 'NEED' },
  { id: 'UTILITIES', name: 'Utilities & Bills', defaultExpenseType: 'NEED' },
  { id: 'GROCERIES', name: 'Groceries', defaultExpenseType: 'NEED' },
  { id: 'DINING_OUT', name: 'Dining Out', defaultExpenseType: 'WANT' },
  { id: 'TRANSPORTATION', name: 'Transportation', defaultExpenseType: 'NEED' },
  { id: 'HEALTHCARE', name: 'Healthcare & Wellness', defaultExpenseType: 'NEED' },
  { id: 'PERSONAL_CARE', name: 'Personal Care', defaultExpenseType: 'WANT' },
  { id: 'INSURANCE', name: 'Insurance', defaultExpenseType: 'NEED' },
  { id: 'DEBT_PAYMENTS', name: 'Debt Payments', defaultExpenseType: 'NEED' },
  { id: 'EDUCATION', name: 'Education', defaultExpenseType: 'NEED' },
  { id: 'BUSINESS', name: 'Business & Fees', defaultExpenseType: 'NEED' },
  { id: 'SHOPPING', name: 'Shopping', defaultExpenseType: 'WANT' },
  { id: 'CLOTHING', name: 'Clothing & Accessories', defaultExpenseType: 'WANT' },
  { id: 'ELECTRONICS', name: 'Electronics & Tech', defaultExpenseType: 'WANT' },
  { id: 'ENTERTAINMENT', name: 'Entertainment', defaultExpenseType: 'WANT' },
  { id: 'LIFESTYLE_LEISURE', name: 'Lifestyle & Leisure', defaultExpenseType: 'WANT' },
  { id: 'MUSIC', name: 'Music', defaultExpenseType: 'NEED' },
  { id: 'COLLECTIBLES', name: 'Hobbies & Collectibles', defaultExpenseType: 'WANT' },
  { id: 'TRAVEL', name: 'Travel & Holidays', defaultExpenseType: 'WANT' },
  { id: 'SUBSCRIPTIONS', name: 'Subscriptions', defaultExpenseType: 'WANT' },
  { id: 'GIFTS_DONATIONS', name: 'Gifts & Donations', defaultExpenseType: 'WANT' },
  { id: 'OTHER', name: 'Other', defaultExpenseType: 'WANT' },
];

const round = (value: number, digits: number): number => {
  const factor = 10 ** digits;
  return Math.round((value + Number.EPSILON) * factor) / factor;
};

const NUMBER_PATTERNS: Record<DecimalSeparator, { plain: RegExp; grouped: RegExp; group: RegExp }> = {
  '.': { plain: /^[+-]?\d+(\.\d+)?$/, grouped: /^[+-]?\d{1,3}(,\d{3})+(\.\d+)?$/, group: /,/g },
  ',': { plain: /^[+-]?\d+(,\d+)?$/, grouped: /^[+-]?\d{1,3}(\.\d{3})+(,\d+)?$/, group: /\./g },
};

/** Parses a number written with the chosen decimal separator; null when it is not one. */
export const parseNumber = (raw: string, decimal: DecimalSeparator): number | null => {
  const text = raw.replace(/[\s ']/g, '');
  const patterns = NUMBER_PATTERNS[decimal];
  let normalized: string;
  if (patterns.plain.test(text)) normalized = text;
  else if (patterns.grouped.test(text)) normalized = text.replace(patterns.group, '');
  else return null;
  const value = Number(decimal === ',' ? normalized.replace(',', '.') : normalized);
  return Number.isFinite(value) ? value : null;
};

const isCalendarDate = (year: number, month: number, day: number): boolean => {
  if (year < 1900 || year > 2200 || month < 1 || month > 12 || day < 1) return false;
  return day <= new Date(Date.UTC(year, month, 0)).getUTCDate();
};

const DATE_PATTERNS: Record<DateFormat, { pattern: RegExp; order: readonly [number, number, number] }> = {
  'YYYY-MM-DD': { pattern: /^(\d{4})-(\d{2})-(\d{2})$/, order: [1, 2, 3] },
  'DD/MM/YYYY': { pattern: /^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})$/, order: [3, 2, 1] },
  'MM/DD/YYYY': { pattern: /^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})$/, order: [3, 1, 2] },
};

/** Returns the date as YYYY-MM-DD, or null when it is not a real calendar date in the chosen format. */
export const parseDate = (raw: string, format: DateFormat): string | null => {
  const iso = DATE_PATTERNS['YYYY-MM-DD'];
  const candidates = format === 'YYYY-MM-DD' ? [iso] : [DATE_PATTERNS[format], iso];
  for (const { pattern, order } of candidates) {
    const match = pattern.exec(raw);
    if (!match) continue;
    const [year, month, day] = order.map(index => Number(match[index])) as [number, number, number];
    return isCalendarDate(year, month, day) ? `${year}-${pad2(month)}-${pad2(day)}` : null;
  }
  return null;
};

const stableId = (dataset: DatasetId, key: string): string =>
  `${idPrefix(dataset)}${createHash('sha256').update(key).digest('hex').slice(0, 20)}`;

/** Every record a dataset creates carries this id prefix, so a later import recognises its own rows. */
export const idPrefix = (dataset: DatasetId): string => `csv-${dataset}-`;

const normalizeKey = (value: string): string => value.trim().toLowerCase().replace(/\s+/g, ' ');

const requireText = (row: RowReader, column: string): string => {
  const value = row.get(column);
  if (!value) throw new RowError(column, `"${column}" is empty.`);
  return value;
};

const numberIn = (row: RowReader, column: string, context: ImportContext): number => {
  const raw = requireText(row, column);
  const value = parseNumber(raw, context.options.decimal);
  if (value === null) {
    const sample = context.options.decimal === ',' ? '1234,56' : '1234.56';
    throw new RowError(column, `"${raw}" is not a number. Write amounts like ${sample}, without currency symbols.`);
  }
  return value;
};

const optionalNumberIn = (row: RowReader, column: string, context: ImportContext): number | undefined =>
  row.get(column) ? numberIn(row, column, context) : undefined;

const dateIn = (row: RowReader, context: ImportContext): string => {
  const raw = requireText(row, 'date');
  const date = parseDate(raw, context.options.dateFormat);
  if (!date) throw new RowError('date', `"${raw}" is not a valid ${context.options.dateFormat} date.`);
  return date;
};

const monthIn = (row: RowReader, context: ImportContext): { year: number; month: number } => {
  const raw = requireText(row, 'month');
  const short = /^(\d{4})-(\d{2})$/.exec(raw);
  const date = short ? parseDate(`${raw}-01`, 'YYYY-MM-DD') : parseDate(raw, context.options.dateFormat);
  if (!date) {
    throw new RowError('month', `"${raw}" is not a month. Use YYYY-MM, or a ${context.options.dateFormat} date in that month.`);
  }
  return { year: Number(date.slice(0, 4)), month: Number(date.slice(5, 7)) };
};

const enumIn = (row: RowReader, column: string, allowed: ReadonlySet<string>, fallback: string): string => {
  const raw = row.get(column);
  if (!raw) return fallback;
  const value = raw.toUpperCase().replace(/[\s-]+/g, '_');
  if (!allowed.has(value)) {
    throw new RowError(column, `"${raw}" is not a valid ${column}. Use one of: ${[...allowed].join(', ')}.`);
  }
  return value;
};

/** Multiplier that turns a row amount into the tracker currency: 1, or the row's fx_rate. */
const conversionRate = (row: RowReader, context: ImportContext): number => {
  const raw = row.get('currency');
  const currency = raw ? raw.toUpperCase() : context.baseCurrency;
  if (!CURRENCIES.has(currency)) {
    throw new RowError('currency', `"${raw}" is not a supported currency. Use one of: ${[...CURRENCIES].join(', ')}.`);
  }
  const rate = optionalNumberIn(row, 'fx_rate', context);
  if (rate !== undefined && rate <= 0) throw new RowError('fx_rate', 'fx_rate must be greater than 0.');
  if (currency === context.baseCurrency) return 1;
  if (rate === undefined) {
    throw new RowError('currency', `This row is in ${currency} but Fire Tools stores this data in ${context.baseCurrency}. `
      + `Add an fx_rate column with the value of 1 ${currency} in ${context.baseCurrency}, or convert the amount first.`);
  }
  return rate;
};

const optionalText = (row: RowReader, column: string): string | undefined => row.get(column) || undefined;

const withoutUndefined = (entity: Record<string, unknown>): Entity =>
  Object.fromEntries(Object.entries(entity).filter(([, value]) => value !== undefined));

const CURRENCY_COLUMNS: readonly ColumnSpec[] = [
  {
    name: 'currency', required: false, example: '', values: [...CURRENCIES],
    description: 'Currency of the row. Empty means the currency Fire Tools already uses for this data.',
  },
  {
    name: 'fx_rate', required: false, example: '',
    description: 'Value of 1 unit of the row currency in the Fire Tools currency. Required when they differ.',
  },
];

const ID_COLUMN: ColumnSpec = {
  name: 'id', required: false, example: '',
  description: 'Your own stable identifier for the row, for example a bank transaction id. Importing the same id again updates the record.',
};

const NOTE_COLUMN: ColumnSpec = { name: 'note', required: false, example: '', description: 'Free text kept with the record.' };

const MONTH_COLUMN: ColumnSpec = {
  name: 'month', aliases: ['date'], required: true, example: '2026-03',
  description: 'Month of the snapshot as YYYY-MM (a full date in that month also works). Use one row per item per month.',
};

const TRANSACTION_COLUMNS: readonly ColumnSpec[] = [
  { name: 'date', required: true, example: '2026-03-25', description: 'Day of the transaction.' },
  {
    name: 'amount', required: true, example: '3400.00',
    description: 'Positive amount. Negative amounts are rejected.',
  },
  { name: 'description', aliases: ['name'], required: true, example: 'Salary', description: 'What the transaction was.' },
];

interface Transaction {
  date: string;
  year: number;
  month: number;
  amount: number;
  description: string;
  id: string;
}

const transactionIn = (dataset: DatasetId, row: RowReader, context: ImportContext): Transaction => {
  const date = dateIn(row, context);
  const rawAmount = numberIn(row, 'amount', context);
  if (rawAmount < 0) {
    throw new RowError('amount', 'Amounts must be positive. Leave refunds out, or import money received as income.');
  }
  const description = requireText(row, 'description');
  const amount = round(rawAmount * conversionRate(row, context), 2);
  const ownId = row.get('id');
  if (ownId && row.occurrence(`id|${ownId}`) > 0) throw new RowError('id', `An earlier row already uses the id "${ownId}".`);
  const contentKey = `${date}|${amount}|${normalizeKey(description)}`;
  const id = ownId
    ? stableId(dataset, `id|${ownId}`)
    : stableId(dataset, `${contentKey}|${row.occurrence(contentKey)}`);
  return { date, year: Number(date.slice(0, 4)), month: Number(date.slice(5, 7)), amount, description, id };
};

const resolveCategory = (raw: string, categories: readonly CategoryChoice[]): CategoryChoice => {
  const asId = raw.toUpperCase().replace(/[\s-]+/g, '_');
  const target = LEGACY_CATEGORY_ALIASES[asId] ?? asId;
  const name = normalizeKey(raw);
  const match = categories.find(category => category.id === raw || category.id.toUpperCase() === target)
    ?? categories.find(category => normalizeKey(category.name) === name);
  if (!match) {
    throw new RowError('category', `"${raw}" is not a known category. Use a category id or name from GET /imports/csv, `
      + 'create the custom category in Fire Tools first, or leave the cell empty for No Category.');
  }
  return match;
};

const snapshotId = (dataset: DatasetId, row: RowReader, year: number, month: number, key: string): string => {
  const ownId = row.get('id');
  const period = monthKey(year, month);
  const identity = ownId ? `${period}|id|${ownId}` : `${period}|${key}`;
  if (row.occurrence(identity) > 0) {
    throw new RowError(ownId ? 'id' : 'name', `Another row already describes this item for ${period}. Keep one row per item per month.`);
  }
  return stableId(dataset, identity);
};

const NET_WORTH_TYPES = new Set(['CASH', 'ASSET', 'DEBT', 'TAX']);
const NET_WORTH_SUBTYPES: Record<string, { allowed: ReadonlySet<string>; fallback: string }> = {
  CASH: { allowed: ACCOUNT_TYPES, fallback: 'OTHER' },
  ASSET: { allowed: HOLDING_ASSET_CLASSES, fallback: 'OTHER' },
  DEBT: { allowed: DEBT_TYPES, fallback: 'OTHER' },
  TAX: { allowed: TAX_TYPES, fallback: 'OTHER' },
};

const incomeDataset: DatasetSpec = {
  id: 'income',
  title: 'Income',
  description: 'Money received, one row per payment. Fills the Cashflow tracker for every month in the file.',
  domain: 'expenseTracker',
  collections: { incomes: 'income_entries' },
  columns: [
    ...TRANSACTION_COLUMNS,
    {
      name: 'source', required: false, example: 'SALARY', values: [...INCOME_SOURCES],
      description: 'Kind of income. Empty means OTHER.',
    },
    ...CURRENCY_COLUMNS,
    ID_COLUMN,
  ],
  build: (row, context) => {
    const transaction = transactionIn('income', row, context);
    const { year, month, amount, id, date, description } = transaction;
    return {
      collection: 'incomes', year, month, amount,
      entity: {
        id, type: 'income', year, month, date, amount, description,
        source: enumIn(row, 'source', INCOME_SOURCES, 'OTHER'), currency: context.baseCurrency,
      },
    };
  },
};

const expensesDataset: DatasetSpec = {
  id: 'expenses',
  title: 'Expenses',
  description: 'Money spent, one row per purchase or bill. Fills the Cashflow tracker for every month in the file.',
  domain: 'expenseTracker',
  collections: { expenses: 'expense_entries' },
  columns: [
    { ...TRANSACTION_COLUMNS[0]!, example: '2026-03-07' },
    { ...TRANSACTION_COLUMNS[1]!, example: '18.50' },
    { ...TRANSACTION_COLUMNS[2]!, example: 'Cinema' },
    {
      name: 'category', required: false, example: 'LIFESTYLE_LEISURE',
      description: 'Category id or name, built-in or custom. Empty means No Category.',
    },
    {
      name: 'type', aliases: ['expense_type'], required: false, example: 'WANT', values: [...EXPENSE_TYPES],
      description: 'NEED or WANT. Empty uses the default of the category.',
    },
    ...CURRENCY_COLUMNS,
    ID_COLUMN,
  ],
  build: (row, context) => {
    const transaction = transactionIn('expenses', row, context);
    const { year, month, amount, id, date, description } = transaction;
    const rawCategory = row.get('category');
    const category = rawCategory
      ? resolveCategory(rawCategory, context.categories)
      : context.categories.find(candidate => candidate.id === 'NO_CATEGORY')!;
    return {
      collection: 'expenses', year, month, amount,
      entity: {
        id, type: 'expense', year, month, date, amount, description, category: category.id,
        expenseType: enumIn(row, 'type', EXPENSE_TYPES, category.defaultExpenseType), currency: context.baseCurrency,
      },
    };
  },
};

const netWorthDataset: DatasetSpec = {
  id: 'net-worth',
  title: 'Net worth',
  description: 'Month-end balances of cash accounts, other assets, debts and unpaid taxes. '
    + 'Fills Net Worth months; use the stocks and pensions files for holdings with shares and for pensions.',
  domain: 'netWorth',
  collections: { assets: 'asset_holdings', cashEntries: 'cash_entries', debts: 'debt_entries', taxes: 'tax_entries' },
  columns: [
    MONTH_COLUMN,
    {
      name: 'type', aliases: ['kind'], required: true, example: 'CASH', values: [...NET_WORTH_TYPES],
      description: 'CASH for accounts, ASSET for anything valued as one amount (home, car, collectibles), DEBT for money owed, TAX for unpaid taxes.',
    },
    { name: 'name', required: true, example: 'Savings account', description: 'Account, asset, debt or tax name. Keep it the same every month.' },
    {
      name: 'value', aliases: ['balance', 'amount'], required: true, example: '8000.00',
      description: 'Balance or value at the end of the month. Debts and taxes are the amount owed, written as a positive number.',
    },
    {
      name: 'subtype', aliases: ['class', 'category'], required: false, example: 'SAVINGS',
      description: `Empty means OTHER. CASH: ${[...ACCOUNT_TYPES].join(', ')}. ASSET: ${[...HOLDING_ASSET_CLASSES].join(', ')}. `
        + `DEBT: ${[...DEBT_TYPES].join(', ')}. TAX: ${[...TAX_TYPES].join(', ')}.`,
    },
    ...CURRENCY_COLUMNS,
    ID_COLUMN,
    NOTE_COLUMN,
  ],
  build: (row, context) => {
    const { year, month } = monthIn(row, context);
    const type = enumIn(row, 'type', NET_WORTH_TYPES, '');
    if (!type) throw new RowError('type', `"type" is empty. Use one of: ${[...NET_WORTH_TYPES].join(', ')}.`);
    const name = requireText(row, 'name');
    const subtypes = NET_WORTH_SUBTYPES[type]!;
    const subtype = enumIn(row, 'subtype', subtypes.allowed, subtypes.fallback);
    const raw = numberIn(row, 'value', context);
    const owed = type === 'DEBT' || type === 'TAX';
    const value = round((owed ? Math.abs(raw) : raw) * conversionRate(row, context), 2);
    const id = snapshotId('net-worth', row, year, month, `${type}|${normalizeKey(name)}`);
    const common = { id, year, month, currency: context.baseCurrency, note: optionalText(row, 'note') };
    if (type === 'CASH') {
      return {
        collection: 'cashEntries', year, month, amount: value,
        entity: withoutUndefined({ ...common, accountName: name, accountType: subtype, balance: value }),
      };
    }
    if (type === 'ASSET') {
      return {
        collection: 'assets', year, month, amount: value,
        entity: withoutUndefined({ ...common, ticker: '', name, shares: 1, pricePerShare: value, assetClass: subtype }),
      };
    }
    if (type === 'DEBT') {
      return {
        collection: 'debts', year, month, amount: -value,
        entity: withoutUndefined({ ...common, name, debtType: subtype, currentBalance: value }),
      };
    }
    return {
      collection: 'taxes', year, month, amount: -value,
      entity: withoutUndefined({ ...common, name, taxType: subtype, amount: value, isPaid: false }),
    };
  },
};

const stocksDataset: DatasetSpec = {
  id: 'stocks',
  title: 'Stocks and other holdings',
  description: 'Positions held at the end of each month, with shares and unit price (stocks, ETFs, bonds, crypto). '
    + 'Fills the holdings of Net Worth months.',
  domain: 'netWorth',
  collections: { assets: 'asset_holdings' },
  columns: [
    MONTH_COLUMN,
    { name: 'ticker', aliases: ['symbol'], required: false, example: 'VWCE', description: 'Ticker symbol. Required when name is empty.' },
    { name: 'name', required: false, example: 'All-world ETF', description: 'Holding name. Empty uses the ticker.' },
    { name: 'shares', aliases: ['quantity', 'units'], required: true, example: '120', description: 'Units held at the end of the month.' },
    { name: 'price', aliases: ['price_per_share'], required: true, example: '118.40', description: 'Price of one unit at the end of the month.' },
    {
      name: 'class', aliases: ['asset_class'], required: false, example: 'ETF', values: [...HOLDING_ASSET_CLASSES],
      description: 'Asset class. Empty means STOCKS.',
    },
    { name: 'isin', required: false, example: 'IE00BK5BQT80', description: 'ISIN of the security.' },
    { name: 'cost', aliases: ['acquisition_price'], required: false, example: '96.10', description: 'Average purchase price of one unit.' },
    ...CURRENCY_COLUMNS,
    ID_COLUMN,
    NOTE_COLUMN,
  ],
  build: (row, context) => {
    const { year, month } = monthIn(row, context);
    const ticker = row.get('ticker').toUpperCase();
    const name = row.get('name') || ticker;
    if (!name) throw new RowError('ticker', 'Give a ticker or a name.');
    const shares = numberIn(row, 'shares', context);
    if (shares < 0) throw new RowError('shares', 'Shares cannot be negative.');
    const rate = conversionRate(row, context);
    const price = numberIn(row, 'price', context);
    if (price < 0) throw new RowError('price', 'Price cannot be negative.');
    const cost = optionalNumberIn(row, 'cost', context);
    if (cost !== undefined && cost < 0) throw new RowError('cost', 'Cost cannot be negative.');
    const pricePerShare = round(price * rate, 6);
    const id = snapshotId('stocks', row, year, month, ticker ? `ticker|${ticker}` : `name|${normalizeKey(name)}`);
    return {
      collection: 'assets', year, month, amount: round(shares * pricePerShare, 2),
      entity: withoutUndefined({
        id, year, month, ticker, name, shares, pricePerShare,
        acquisitionPrice: cost === undefined ? undefined : round(cost * rate, 6),
        currency: context.baseCurrency, assetClass: enumIn(row, 'class', HOLDING_ASSET_CLASSES, 'STOCKS'),
        isin: optionalText(row, 'isin')?.toUpperCase(), note: optionalText(row, 'note'),
      }),
    };
  },
};

const pensionsDataset: DatasetSpec = {
  id: 'pensions',
  title: 'Pensions',
  description: 'Value of each pension at the end of each month. Fills the pensions of Net Worth months.',
  domain: 'netWorth',
  collections: { pensions: 'pension_entries' },
  columns: [
    MONTH_COLUMN,
    { name: 'name', required: true, example: 'Employer plan', description: 'Pension name. Keep it the same every month.' },
    { name: 'value', aliases: ['balance', 'amount'], required: true, example: '21000.00', description: 'Value at the end of the month.' },
    {
      name: 'type', aliases: ['pension_type'], required: false, example: 'EMPLOYER', values: [...PENSION_TYPES],
      description: 'Kind of pension. Empty means OTHER.',
    },
    ...CURRENCY_COLUMNS,
    ID_COLUMN,
    NOTE_COLUMN,
  ],
  build: (row, context) => {
    const { year, month } = monthIn(row, context);
    const name = requireText(row, 'name');
    const raw = numberIn(row, 'value', context);
    if (raw < 0) throw new RowError('value', 'A pension value cannot be negative.');
    const value = round(raw * conversionRate(row, context), 2);
    const id = snapshotId('pensions', row, year, month, normalizeKey(name));
    return {
      collection: 'pensions', year, month, amount: value,
      entity: withoutUndefined({
        id, year, month, name, currentValue: value, currency: context.baseCurrency,
        pensionType: enumIn(row, 'type', PENSION_TYPES, 'OTHER'), note: optionalText(row, 'note'),
      }),
    };
  },
};

export const DATASETS: Readonly<Record<DatasetId, DatasetSpec>> = {
  income: incomeDataset,
  expenses: expensesDataset,
  'net-worth': netWorthDataset,
  stocks: stocksDataset,
  pensions: pensionsDataset,
};

const csvCell = (value: string): string => (/[",\n\r]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value);

/** Header row plus one fictional example row. */
export const templateCsv = (dataset: DatasetSpec): string =>
  `${dataset.columns.map(column => csvCell(column.name)).join(',')}\n`
  + `${dataset.columns.map(column => csvCell(column.example)).join(',')}\n`;
