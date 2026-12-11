import { describe, it, expect } from 'vitest';
import request from 'supertest';
import { makeApp } from './helpers.js';
import { CsvFormatError, parseCsv } from '../src/imports/csv.js';
import { BUILT_IN_CATEGORIES, DATASET_IDS, parseDate, parseNumber } from '../src/imports/datasets.js';
import { importCsv } from '../src/routes/imports.js';
import { DATASETS } from '../src/imports/datasets.js';
import { EXPENSE_CATEGORIES } from '../../src/types/expenseTracker.js';

type App = Awaited<ReturnType<typeof makeApp>>['app'];

const base = '/api/v1/imports/csv';

const post = (app: App, dataset: string, csv: string, query: Record<string, string> = {}) =>
  request(app).post(`${base}/${dataset}`).query(query).set('Content-Type', 'text/csv').send(csv);

const state = async (app: App, domain: 'expenseTracker' | 'netWorth') =>
  (await request(app).get(`/api/v1/state/${domain}`)).body as { revision: number; data: any };

const monthOf = (data: any, year: number, month: number) =>
  data.years.find((entry: any) => entry.year === year)?.months.find((entry: any) => entry.month === month);

const EXPENSES = [
  'date,amount,description,category,type',
  '2026-03-01,1250,Rent,HOUSING,',
  '2026-03-07,18.50,Cinema,Lifestyle & Leisure,',
  '2026-03-07,4.20,Coffee,,',
  '2026-03-07,4.20,Coffee,,',
  '2026-04-02,61.35,"Supermarket, weekly shop",groceries,NEED',
].join('\n');

describe('CSV reader', () => {
  it('reads quoted values, escaped quotes, CRLF and a byte order mark', () => {
    const table = parseCsv('﻿name,note\r\n"Smith, ""Al""","two\nlines"\r\n\r\nplain , x \r\n');
    expect(table.header).toEqual(['name', 'note']);
    expect(table.records).toEqual([
      { line: 2, cells: ['Smith, "Al"', 'two\nlines'] },
      { line: 5, cells: ['plain', 'x'] },
    ]);
  });

  it('detects semicolon and tab delimiters from the header', () => {
    expect(parseCsv('a;b\n1,5;2').records[0]!.cells).toEqual(['1,5', '2']);
    expect(parseCsv('a\tb\n1\t2').delimiter).toBe('\t');
  });

  it('rejects an unterminated quote and an empty file with the line', () => {
    expect(() => parseCsv('a,b\n1,"open')).toThrowError(CsvFormatError);
    expect(() => parseCsv('  \n')).toThrowError(/first row must name the columns/);
  });

  it('parses numbers only in the chosen notation', () => {
    expect(parseNumber('1,234.56', '.')).toBe(1234.56);
    expect(parseNumber('-12.5', '.')).toBe(-12.5);
    expect(parseNumber('1.234,56', ',')).toBe(1234.56);
    expect(parseNumber('1234,56', '.')).toBeNull();
    expect(parseNumber('€ 12', '.')).toBeNull();
    expect(parseNumber('1e3', '.')).toBeNull();
  });

  it('accepts only real calendar dates', () => {
    expect(parseDate('2024-02-29', 'YYYY-MM-DD')).toBe('2024-02-29');
    expect(parseDate('2025-02-29', 'YYYY-MM-DD')).toBeNull();
    expect(parseDate('07/03/2026', 'DD/MM/YYYY')).toBe('2026-03-07');
    expect(parseDate('07/03/2026', 'MM/DD/YYYY')).toBe('2026-07-03');
    expect(parseDate('2026-03-07', 'DD/MM/YYYY')).toBe('2026-03-07');
    expect(parseDate('07/03/2026', 'YYYY-MM-DD')).toBeNull();
  });
});

describe('GET /imports/csv', () => {
  it('describes the five datasets, and every template imports cleanly', async () => {
    const { app } = await makeApp();
    const res = await request(app).get(base);
    expect(res.status).toBe(200);
    expect(res.body.datasets.map((dataset: { id: string }) => dataset.id)).toEqual([...DATASET_IDS]);
    for (const dataset of res.body.datasets) {
      const template = await request(app).get(`${base}/${dataset.id}/template`);
      expect(template.headers['content-type']).toMatch(/text\/csv/);
      expect(template.text).toBe(dataset.template);
      const dryRun = await post(app, dataset.id, template.text, { dryRun: 'true' });
      expect(dryRun.status, JSON.stringify(dryRun.body)).toBe(200);
      expect(dryRun.body).toMatchObject({ rows: 1, created: 1, applied: false, warnings: [] });
    }
  });

  it('lists custom categories as accepted expense categories', async () => {
    const { app } = await makeApp();
    await request(app).post('/api/v1/expense-tracker/custom-categories')
      .send({ externalId: 'custom-pets', name: 'Pets', icon: 'pets', color: '#0aa', defaultExpenseType: 'NEED' });
    const res = await request(app).get(base);
    const expenses = res.body.datasets.find((dataset: { id: string }) => dataset.id === 'expenses');
    const category = expenses.columns.find((column: { name: string }) => column.name === 'category');
    expect(category.values).toContain('custom-pets');
    expect(category.values).toContain('GROCERIES');
  });

  it('keeps the built-in category list in step with the app', () => {
    expect(BUILT_IN_CATEGORIES).toEqual(EXPENSE_CATEGORIES.map(({ id, name, defaultExpenseType }) => ({ id, name, defaultExpenseType })));
  });

  it('answers 404 for an unknown dataset', async () => {
    const { app } = await makeApp();
    for (const res of [await post(app, 'crypto', 'a\n1'), await request(app).get(`${base}/crypto/template`)]) {
      expect(res.status).toBe(404);
      expect(res.body.error.code).toBe('not_found');
    }
  });
});

describe('POST /imports/csv/expenses and income', () => {
  it('imports expenses into their months with categories and default types', async () => {
    const { app } = await makeApp();
    const res = await post(app, 'expenses', EXPENSES);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toMatchObject({
      dataset: 'expenses', domain: 'expenseTracker', dryRun: false, applied: true,
      rows: 5, created: 5, updated: 0, removed: 0, currency: 'EUR', total: 1338.25,
      months: [{ month: '2026-03', records: 4, total: 1276.9 }, { month: '2026-04', records: 1, total: 61.35 }],
    });
    const { data, revision } = await state(app, 'expenseTracker');
    expect(revision).toBe(res.body.revision);
    const march = monthOf(data, 2026, 3).expenses;
    expect(march.map((expense: any) => [expense.description, expense.category, expense.expenseType, expense.amount])).toEqual([
      ['Rent', 'HOUSING', 'NEED', 1250],
      ['Cinema', 'LIFESTYLE_LEISURE', 'WANT', 18.5],
      ['Coffee', 'NO_CATEGORY', 'WANT', 4.2],
      ['Coffee', 'NO_CATEGORY', 'WANT', 4.2],
    ]);
    expect(monthOf(data, 2026, 4).expenses[0]).toMatchObject({
      description: 'Supermarket, weekly shop', category: 'GROCERIES', expenseType: 'NEED', date: '2026-04-02', currency: 'EUR',
    });
    expect(march.every((expense: any) => expense.id.startsWith('csv-expenses-'))).toBe(true);
  });

  it('updates instead of duplicating when the same file is imported again', async () => {
    const { app } = await makeApp();
    await post(app, 'expenses', EXPENSES);
    const recategorized = EXPENSES.replace('Coffee,,\n2026-03-07,4.20,Coffee,,', 'Coffee,DINING_OUT,\n2026-03-07,4.20,Coffee,DINING_OUT,');
    const again = await post(app, 'expenses', recategorized);
    expect(again.body).toMatchObject({ rows: 5, created: 0, updated: 5 });
    const march = monthOf((await state(app, 'expenseTracker')).data, 2026, 3).expenses;
    expect(march).toHaveLength(4);
    expect(march.filter((expense: any) => expense.category === 'DINING_OUT')).toHaveLength(2);
  });

  it('validates a dry run against the database and saves nothing', async () => {
    const { app } = await makeApp();
    const res = await post(app, 'expenses', EXPENSES, { dryRun: 'true' });
    expect(res.body).toMatchObject({ dryRun: true, applied: false, rows: 5, created: 5, total: 1338.25, revision: 0 });
    expect(await state(app, 'expenseTracker')).toMatchObject({ revision: 0, data: null });
  });

  it('rejects the whole file and reports every invalid row with its line', async () => {
    const { app } = await makeApp();
    const csv = [
      'date,amount,description,category',
      '2026-03-01,10,Bread,GROCERIES',
      '2026-02-30,10,Milk,GROCERIES',
      '2026-03-02,-5,Refund,GROCERIES',
      '2026-03-03,abc,Cheese,GROCERIES',
      '2026-03-04,3,,GROCERIES',
      '2026-03-05,3,Toys,PLAYTHINGS',
    ].join('\n');
    const res = await post(app, 'expenses', csv);
    expect(res.status).toBe(400);
    expect(res.body.error).toMatchObject({ code: 'invalid_body', details: { dataset: 'expenses', errorCount: 5 } });
    expect(res.body.error.message).toBe('The expenses CSV has 5 problems. Nothing was imported.');
    expect(res.body.error.details.errors.map((issue: any) => [issue.line, issue.column])).toEqual([
      [3, 'date'], [4, 'amount'], [5, 'amount'], [6, 'description'], [7, 'category'],
    ]);
    expect((await state(app, 'expenseTracker')).data).toBeNull();
  });

  it('names missing and duplicate columns, and warns about unused ones', async () => {
    const { app } = await makeApp();
    const missing = await post(app, 'expenses', 'date,description\n2026-03-01,Rent');
    expect(missing.status).toBe(400);
    expect(missing.body.error.details.errors).toEqual([
      { line: 1, column: 'amount', message: 'Required column "amount" is missing from the header row.' },
    ]);
    const duplicate = await post(app, 'expenses', 'date,amount,description,name\n2026-03-01,1,Rent,Rent');
    expect(duplicate.body.error.details.errors[0].message).toBe('Column "description" appears more than once.');
    const unused = await post(app, 'income', 'Date,Amount,Description,Balance after\n2026-03-25,3400,Salary,9000', { dryRun: 'true' });
    expect(unused.body.warnings).toEqual([
      { line: 1, column: 'Balance after', message: 'Column "Balance after" is not used by the income import.' },
    ]);
    const empty = await post(app, 'income', 'date,amount,description\n');
    expect(empty.body.error.details.errors[0].message).toBe('The file has a header row but no data rows.');
  });

  it('reads semicolon files with comma decimals and day-first dates when asked', async () => {
    const { app } = await makeApp();
    const csv = 'date;amount;description;source\n25/03/2026;3.400,50;Salary;salary\n28/03/2026;120;Dividend;INVESTMENTS';
    const res = await post(app, 'income', csv, { decimal: 'comma', dateFormat: 'DD/MM/YYYY' });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.total).toBe(3520.5);
    const incomes = monthOf((await state(app, 'expenseTracker')).data, 2026, 3).incomes;
    expect(incomes.map((income: any) => [income.date, income.amount, income.source])).toEqual([
      ['2026-03-25', 3400.5, 'SALARY'], ['2026-03-28', 120, 'INVESTMENTS'],
    ]);
    const wrong = await post(app, 'income', csv);
    expect(wrong.status).toBe(400);
    expect(wrong.body.error.details.errors[0]).toMatchObject({ line: 2, column: 'date' });
  });

  it('uses custom categories by id or name and keeps an own id stable', async () => {
    const { app } = await makeApp();
    await request(app).post('/api/v1/expense-tracker/custom-categories')
      .send({ externalId: 'custom-pets', name: 'Pets', icon: 'pets', color: '#0aa', defaultExpenseType: 'NEED' });
    const first = await post(app, 'expenses', 'id,date,amount,description,category\ntx-1,2026-03-01,30,Vet,pets\ntx-2,2026-03-02,12,Food,custom-pets');
    expect(first.status, JSON.stringify(first.body)).toBe(200);
    const corrected = await post(app, 'expenses', 'id,date,amount,description,category\ntx-1,2026-03-01,35,Vet visit,Pets');
    expect(corrected.body).toMatchObject({ created: 0, updated: 1 });
    const expenses = monthOf((await state(app, 'expenseTracker')).data, 2026, 3).expenses;
    expect(expenses.map((expense: any) => [expense.description, expense.amount, expense.category, expense.expenseType]))
      .toEqual(expect.arrayContaining([['Vet visit', 35, 'custom-pets', 'NEED'], ['Food', 12, 'custom-pets', 'NEED']]));
    expect(expenses).toHaveLength(2);
    const repeated = await post(app, 'expenses', 'id,date,amount,description\ntx-9,2026-03-01,1,A\ntx-9,2026-03-02,2,B');
    expect(repeated.status).toBe(400);
  });

  it('converts another currency with fx_rate and refuses to guess a rate', async () => {
    const { app } = await makeApp();
    const converted = await post(app, 'expenses', 'date,amount,description,currency,fx_rate\n2026-03-01,100,Hotel,USD,0.92\n2026-03-02,10,Tram,EUR,');
    expect(converted.status, JSON.stringify(converted.body)).toBe(200);
    expect(converted.body).toMatchObject({ currency: 'EUR', total: 102 });
    const missing = await post(app, 'expenses', 'date,amount,description,currency\n2026-03-01,100,Hotel,USD');
    expect(missing.status).toBe(400);
    expect(missing.body.error.details.errors[0]).toMatchObject({ line: 2, column: 'currency' });
    expect(missing.body.error.details.errors[0].message).toContain('fx_rate');
    const unknown = await post(app, 'expenses', 'date,amount,description,currency\n2026-03-01,100,Hotel,XYZ');
    expect(unknown.body.error.details.errors[0].message).toContain('not a supported currency');
  });

  it('sets up an empty tracker in the currency chosen in Settings', async () => {
    const { app } = await makeApp();
    await request(app).patch('/api/v1/settings').send({ currencySettings: { defaultCurrency: 'USD' } });
    const res = await post(app, 'income', 'date,amount,description\n2026-03-25,3400,Salary');
    expect(res.body.currency).toBe('USD');
    const { data } = await state(app, 'expenseTracker');
    expect(data.currency).toBe('USD');
    expect(monthOf(data, 2026, 3).incomes[0]).toMatchObject({ currency: 'USD', source: 'OTHER' });
  });

  it('removes its own earlier rows only with replace, and only in the months the file covers', async () => {
    const { app } = await makeApp();
    await post(app, 'expenses', EXPENSES);
    await request(app).post('/api/v1/expense-tracker/expenses').send({
      externalId: 'manual-1', date: '2026-03-09', amount: 9, description: 'Typed in the app',
      category: 'OTHER', expenseType: 'WANT',
    });
    const smaller = 'date,amount,description,category\n2026-03-01,1250,Rent,HOUSING';
    const additive = await post(app, 'expenses', smaller);
    expect(additive.body).toMatchObject({ updated: 1, removed: 0 });
    const preview = await post(app, 'expenses', smaller, { replace: 'true', dryRun: 'true' });
    expect(preview.body).toMatchObject({ removed: 3, applied: false });
    expect(monthOf((await state(app, 'expenseTracker')).data, 2026, 3).expenses).toHaveLength(5);
    const replaced = await post(app, 'expenses', smaller, { replace: 'true' });
    expect(replaced.body).toMatchObject({ updated: 1, removed: 3 });
    const { data } = await state(app, 'expenseTracker');
    expect(monthOf(data, 2026, 3).expenses.map((expense: any) => expense.description).sort()).toEqual(['Rent', 'Typed in the app']);
    expect(monthOf(data, 2026, 4).expenses).toHaveLength(1);
  });
});

describe('POST /imports/csv/net-worth, stocks and pensions', () => {
  const NET_WORTH = [
    'month,type,name,value,subtype,note',
    '2024-12,CASH,Savings account,8000,SAVINGS,',
    '2024-12,ASSET,Home,310000,REAL_ESTATE,Estimate',
    '2024-12,DEBT,Mortgage,-190000,MORTGAGE,',
    '2024-12,TAX,Income tax,1200,INCOME_TAX,',
    '2025-01,CASH,Savings account,8400,SAVINGS,',
  ].join('\n');
  const STOCKS = [
    'month,ticker,name,shares,price,class,isin,cost',
    '2024-12,vwce,All-world ETF,120,110.00,ETF,ie00bk5bqt80,96.10',
    '2025-01,VWCE,All-world ETF,125,118.40,ETF,IE00BK5BQT80,97.00',
  ].join('\n');
  const PENSIONS = 'month,name,value,type\n2024-12,Employer plan,21000,EMPLOYER\n2025-01,Employer plan,21350,EMPLOYER';

  it('builds historical months from the three files and finalizes the past months it creates', async () => {
    const { app } = await makeApp();
    for (const [dataset, csv] of [['net-worth', NET_WORTH], ['stocks', STOCKS], ['pensions', PENSIONS]] as const) {
      const res = await post(app, dataset, csv);
      expect(res.status, JSON.stringify(res.body)).toBe(200);
    }
    const { data } = await state(app, 'netWorth');
    const december = monthOf(data, 2024, 12);
    expect(december.isFrozen).toBe(true);
    expect(december.cashEntries).toMatchObject([{ accountName: 'Savings account', accountType: 'SAVINGS', balance: 8000, currency: 'EUR' }]);
    expect(december.assets).toEqual(expect.arrayContaining([
      expect.objectContaining({ ticker: '', name: 'Home', shares: 1, pricePerShare: 310000, assetClass: 'REAL_ESTATE', note: 'Estimate' }),
      expect.objectContaining({
        ticker: 'VWCE', name: 'All-world ETF', shares: 120, pricePerShare: 110, assetClass: 'ETF',
        isin: 'IE00BK5BQT80', acquisitionPrice: 96.1,
      }),
    ]));
    expect(december.debts).toMatchObject([{ name: 'Mortgage', debtType: 'MORTGAGE', currentBalance: 190000 }]);
    expect(december.taxes).toMatchObject([{ name: 'Income tax', taxType: 'INCOME_TAX', amount: 1200, isPaid: false }]);
    expect(december.pensions).toMatchObject([{ name: 'Employer plan', currentValue: 21000, pensionType: 'EMPLOYER' }]);
    const january = monthOf(data, 2025, 1);
    expect(january.assets).toMatchObject([{ ticker: 'VWCE', shares: 125, pricePerShare: 118.4 }]);
    expect(january.pensions[0].currentValue).toBe(21350);
  });

  it('summarizes net worth with debts and taxes as negative amounts', async () => {
    const { app } = await makeApp();
    const res = await post(app, 'net-worth', NET_WORTH, { dryRun: 'true' });
    expect(res.body.months).toEqual([
      { month: '2024-12', records: 4, total: 126800 },
      { month: '2025-01', records: 1, total: 8400 },
    ]);
  });

  it('leaves an existing month open and keeps what was entered in the app', async () => {
    const { app } = await makeApp();
    await request(app).patch('/api/v1/state/netWorth').send({
      upsert: {
        months: [{ year: 2024, month: 12, isFrozen: false }],
        cashEntries: [{ id: 'manual-cash', year: 2024, month: 12, accountName: 'Wallet', accountType: 'OTHER', balance: 50, currency: 'EUR' }],
      },
    });
    await post(app, 'net-worth', NET_WORTH, { replace: 'true' });
    const december = monthOf((await state(app, 'netWorth')).data, 2024, 12);
    expect(december.isFrozen).toBe(false);
    expect(december.cashEntries.map((entry: any) => entry.accountName).sort()).toEqual(['Savings account', 'Wallet']);
  });

  it('does not finalize the current month', async () => {
    const { db } = await makeApp();
    const now = new Date(Date.UTC(2025, 0, 15));
    importCsv(db, 1, { dataset: DATASETS.pensions, csv: PENSIONS, options: { decimal: '.', dateFormat: 'YYYY-MM-DD' }, dryRun: false, replace: false, now });
    const months = db.prepare(`SELECT y.year, m.month, m.is_frozen FROM net_worth_months m
      JOIN net_worth_years y ON y.id = m.net_worth_year_id ORDER BY y.year, m.month`).all();
    expect(months).toEqual([{ year: 2024, month: 12, is_frozen: 1 }, { year: 2025, month: 1, is_frozen: 0 }]);
  });

  it('refreshes a snapshot in place and prunes sold holdings with replace', async () => {
    const { app } = await makeApp();
    await post(app, 'stocks', `${STOCKS}\n2025-01,BND,Bond ETF,10,70,BONDS,,`);
    const res = await post(app, 'stocks', 'month,ticker,shares,price\n2025-01,VWCE,130,119', { replace: 'true' });
    expect(res.body).toMatchObject({ created: 0, updated: 1, removed: 1 });
    const { data } = await state(app, 'netWorth');
    expect(monthOf(data, 2025, 1).assets).toMatchObject([{ ticker: 'VWCE', name: 'VWCE', shares: 130, pricePerShare: 119, assetClass: 'STOCKS' }]);
    expect(monthOf(data, 2024, 12).assets).toHaveLength(1);
  });

  it('rejects two rows for the same item in one month and invalid values', async () => {
    const { app } = await makeApp();
    const duplicate = await post(app, 'pensions', 'month,name,value\n2025-01,Plan,1\n2025-01,plan,2');
    expect(duplicate.status).toBe(400);
    expect(duplicate.body.error.details.errors[0]).toMatchObject({ line: 3, column: 'name' });
    const invalid = await post(app, 'net-worth', 'month,type,name,value,subtype\n2025-13,CASH,A,1,\n2025-01,GOLD,B,1,\n2025-01,CASH,C,1,MORTGAGE');
    expect(invalid.body.error.details.errors.map((issue: any) => [issue.line, issue.column])).toEqual([
      [2, 'month'], [3, 'type'], [4, 'subtype'],
    ]);
    const stock = await post(app, 'stocks', 'month,ticker,name,shares,price\n2025-01,,,1,1\n2025-01,X,,-1,1');
    expect(stock.body.error.details.errors.map((issue: any) => issue.column)).toEqual(['ticker', 'shares']);
    expect((await state(app, 'netWorth')).data).toBeNull();
  });

  it('converts holdings priced in another currency', async () => {
    const { app } = await makeApp();
    const res = await post(app, 'stocks', 'month,ticker,shares,price,cost,currency,fx_rate\n2025-01,AAPL,10,200,150,USD,0.9');
    expect(res.body).toMatchObject({ currency: 'EUR', total: 1800 });
    const holding = monthOf((await state(app, 'netWorth')).data, 2025, 1).assets[0];
    expect(holding).toMatchObject({ pricePerShare: 180, acquisitionPrice: 135, currency: 'EUR' });
  });
});

describe('POST /imports/csv request handling', () => {
  it('needs the CSV file as a text body', async () => {
    const { app } = await makeApp();
    const json = await request(app).post(`${base}/income`).send({ csv: 'date,amount,description' });
    expect(json.status).toBe(400);
    expect(json.body.error).toEqual({ code: 'invalid_body', message: 'Send the CSV file as the request body with Content-Type: text/csv.' });
    const empty = await post(app, 'income', '   ');
    expect(empty.status).toBe(400);
  });

  it('rejects unknown option values', async () => {
    const { app } = await makeApp();
    const csv = 'date,amount,description\n2026-03-25,1,Salary';
    for (const query of [{ dryRun: 'maybe' }, { decimal: 'point' }, { dateFormat: 'YY-MM-DD' }]) {
      const res = await post(app, 'income', csv, query);
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('invalid_param');
    }
  });

  it('reports a broken quote as an invalid file', async () => {
    const { app } = await makeApp();
    const res = await post(app, 'income', 'date,amount,description\n2026-03-25,1,"Salary');
    expect(res.status).toBe(400);
    expect(res.body.error.details.errors).toEqual([{ line: 2, column: null, message: 'A quoted value is never closed.' }]);
  });

  it('answers 413 above the import size limit', async () => {
    const { app } = await makeApp();
    const res = await post(app, 'income', `date,amount,description\n${'x'.repeat(10 * 1024 * 1024)}`);
    expect(res.status).toBe(413);
    expect(res.body.error).toEqual({ code: 'payload_too_large', message: 'Request body exceeds the 10 MB limit.' });
  });
});
