import { describe, it, expect, onTestFinished } from 'vitest';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import request from 'supertest';
import { makeApp } from './helpers.js';

const SCRIPT = path.resolve(import.meta.dirname, '../../.github/skills/using-fire-tools/scripts/fire-tools-api.mjs');

interface Run { code: number; stdout: string; stderr: string }

const setup = async () => {
  const { app } = await makeApp();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fire-tools-skill-'));
  onTestFinished(() => fs.rmSync(dir, { recursive: true, force: true }));
  const baseUrl = `http://127.0.0.1:${(app.address() as AddressInfo).port}/api/v1`;
  const run = (...args: string[]) => new Promise<Run>((resolve) => {
    execFile(process.execPath, [SCRIPT, ...args], {
      env: { ...process.env, FIRE_TOOLS_API_URL: baseUrl, FIRE_TOOLS_API_TOKEN: '' },
    }, (error, stdout, stderr) => resolve({ code: error ? Number(error.code) : 0, stdout, stderr }));
  });
  const write = (name: string, content: string): string => {
    const file = path.join(dir, name);
    fs.writeFileSync(file, content);
    return file;
  };
  return { app, run, write };
};

describe('using-fire-tools helper: CSV import commands', () => {
  it('validates by default and saves only with --apply, then states where the data went', async () => {
    const { app, run, write } = await setup();
    const file = write('income.csv', 'date,amount,description,source\n2026-03-25,3400,Salary,SALARY\n');

    const preview = await run('import', 'income', file);
    expect(preview.code, preview.stderr).toBe(0);
    expect(JSON.parse(preview.stdout)).toMatchObject({ dryRun: true, applied: false, rows: 1, total: 3400 });
    expect(preview.stderr).toContain('dry run, nothing was saved');
    expect((await request(app).get('/api/v1/state/expenseTracker')).body.data).toBeNull();

    const applied = await run('import', 'income', file, '--apply');
    expect(applied.code, applied.stderr).toBe(0);
    expect(JSON.parse(applied.stdout)).toMatchObject({ applied: true, created: 1 });
    expect(applied.stderr).toContain('keeps imported data on this device');
    expect(applied.stderr).toContain('Zero Data Retention');
    const { data } = (await request(app).get('/api/v1/state/expenseTracker')).body;
    expect(data.years[0].months[0].incomes).toMatchObject([{ description: 'Salary', amount: 3400 }]);
  });

  it('passes format options and reports row problems with exit code 2', async () => {
    const { run, write } = await setup();
    const file = write('expenses.csv', 'date;amount;description\n07/03/2026;18,50;Cinema\n');
    const wrong = await run('import', 'expenses', file);
    expect(wrong.code).toBe(2);
    expect(JSON.parse(wrong.stdout).error.details.errors[0]).toMatchObject({ line: 2, column: 'date' });
    const right = await run('import', 'expenses', file, '--decimal', 'comma', '--date-format', 'DD/MM/YYYY', '--replace');
    expect(right.code, right.stderr).toBe(0);
    expect(JSON.parse(right.stdout)).toMatchObject({ rows: 1, total: 18.5, removed: 0 });
  });

  it('prints the formats and a template, and rejects bad usage without calling the API', async () => {
    const { run } = await setup();
    const formats = await run('import-formats');
    expect(JSON.parse(formats.stdout).datasets.map((dataset: { id: string }) => dataset.id))
      .toEqual(['income', 'expenses', 'net-worth', 'stocks', 'pensions']);
    const template = await run('import-template', 'pensions');
    expect(template.stdout.split('\n')[0]).toBe('month,name,value,type,currency,fx_rate,id,note');
    expect((await run('import', 'income')).code).toBe(1);
    expect((await run('import', 'income', '/nonexistent/file.csv')).code).toBe(1);
    expect((await run('import', '../state', 'x.csv')).code).toBe(1);
    expect((await run('import', 'income', 'x.csv', '--force')).stderr).toContain('Unknown option');
  });
});
