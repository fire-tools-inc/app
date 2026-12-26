#!/usr/bin/env node
// Checks that every local link, asset and #anchor of the landing page resolves
// in the built site. Run build-landing.mjs and build-docs.mjs first.
import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const siteRoot = resolve(repoRoot, process.env.PAGES_OUT_DIR || 'dist');
const page = resolve(siteRoot, 'index.html');

if (!existsSync(page)) {
  console.error(`[check-website] ${page} does not exist. Build the site first.`);
  process.exit(1);
}

const html = readFileSync(page, 'utf8');
const ids = new Set([...html.matchAll(/\sid="([^"]+)"/g)].map((match) => match[1]));
const refs = new Set([...html.matchAll(/\s(?:href|src)="([^"]*)"/g)].map((match) => match[1]));
const errors = [];
let checked = 0;

for (const ref of refs) {
  if (/^(?:[a-z][a-z\d+.-]*:|\/\/)/i.test(ref)) continue;
  checked += 1;
  if (ref.startsWith('#')) {
    if (!ids.has(ref.slice(1))) errors.push(`missing anchor ${ref}`);
    continue;
  }
  const path = ref.split(/[?#]/)[0];
  const target = resolve(siteRoot, path.startsWith('/') ? `.${path}` : path);
  const fromRoot = relative(siteRoot, target);
  // The app build owns demo/, and its routes only exist in the router.
  if (fromRoot === 'demo' || fromRoot.startsWith('demo/')) continue;
  const file = existsSync(target) && statSync(target).isDirectory() ? resolve(target, 'index.html') : target;
  if (!existsSync(file)) errors.push(`missing ${ref}`);
}

if (checked === 0) errors.push('no local links found, the page looks empty');

if (errors.length > 0) {
  console.error(`[check-website] failed:\n- ${errors.join('\n- ')}`);
  process.exit(1);
}
console.log(`[check-website] ${checked} local links and assets resolve.`);
