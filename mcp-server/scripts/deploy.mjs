#!/usr/bin/env node
// Idempotent deploy of the Projeban worker + D1 database.
//
// Needs CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID in the environment.
// 1. find the D1 database "projeban" (create it if missing)
// 2. write wrangler.deploy.jsonc with its id
// 3. apply migrations (remote)
// 4. make sure the account has a workers.dev subdomain, then wrangler deploy
// 5. print the workers.dev URL (and write it to $GITHUB_OUTPUT as `url`)

import { execFileSync } from 'node:child_process';
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const DB_NAME = 'projeban';
const PLACEHOLDER_ID = '00000000-0000-0000-0000-000000000000';
const BASE_CONFIG = join(root, 'wrangler.jsonc');
const DEPLOY_CONFIG = join(root, 'wrangler.deploy.jsonc');

const { CLOUDFLARE_API_TOKEN: apiToken, CLOUDFLARE_ACCOUNT_ID: accountId } = process.env;
if (!apiToken || !accountId) {
  console.error('CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID must be set.');
  process.exit(1);
}

function wrangler(args, { capture = true } = {}) {
  console.log(`$ wrangler ${args.join(' ')}`);
  const out = execFileSync('npx', ['--no-install', 'wrangler', ...args], {
    cwd: root,
    encoding: 'utf8',
    env: { ...process.env, CI: 'true', WRANGLER_SEND_METRICS: 'false' },
    stdio: capture ? ['ignore', 'pipe', 'inherit'] : 'inherit',
    maxBuffer: 64 * 1024 * 1024,
  });
  if (capture) process.stdout.write(out);
  return out ?? '';
}

function parseJsonArray(text) {
  // First line that starts with "[" (skips banners/warnings).
  const start = text.search(/^\[/m);
  const end = text.lastIndexOf(']');
  if (start < 0 || end < start) throw new Error(`no JSON array in output:\n${text}`);
  return JSON.parse(text.slice(start, end + 1));
}

function findDb() {
  const list = parseJsonArray(wrangler(['d1', 'list', '--json']));
  const db = list.find((d) => d.name === DB_NAME);
  return db ? (db.uuid ?? db.id ?? db.database_id) : null;
}

async function cf(path, init = {}) {
  const r = await fetch(`https://api.cloudflare.com/client/v4${path}`, {
    ...init,
    headers: { Authorization: `Bearer ${apiToken}`, 'Content-Type': 'application/json', ...(init.headers ?? {}) },
  });
  const body = await r.json().catch(() => ({}));
  return { status: r.status, body };
}

/** A fresh account has no workers.dev subdomain; wrangler deploy then fails. */
async function ensureSubdomain() {
  const got = await cf(`/accounts/${accountId}/workers/subdomain`);
  if (got.status === 200 && got.body?.result?.subdomain) return got.body.result.subdomain;
  const wanted = process.env.WORKERS_SUBDOMAIN || `projeban-${accountId.slice(0, 8).toLowerCase()}`;
  console.log(`No workers.dev subdomain yet; registering "${wanted}"…`);
  const put = await cf(`/accounts/${accountId}/workers/subdomain`, {
    method: 'PUT',
    body: JSON.stringify({ subdomain: wanted }),
  });
  if (put.status >= 300 || !put.body?.success) {
    console.warn(`Could not register a workers.dev subdomain (${put.status}): ${JSON.stringify(put.body?.errors ?? put.body)}`);
    return null;
  }
  return put.body.result?.subdomain ?? wanted;
}

// 1. database
let dbId = findDb();
if (!dbId) {
  console.log(`D1 database "${DB_NAME}" not found; creating it…`);
  wrangler(['d1', 'create', DB_NAME]);
  dbId = findDb();
  if (!dbId) throw new Error('database was created but cannot be found');
}
console.log(`D1 database "${DB_NAME}": ${dbId}`);

// 2. config with the real id (the committed one keeps a placeholder)
const base = readFileSync(BASE_CONFIG, 'utf8');
if (!base.includes(PLACEHOLDER_ID)) throw new Error(`placeholder database_id not found in ${BASE_CONFIG}`);
writeFileSync(DEPLOY_CONFIG, base.replace(PLACEHOLDER_ID, dbId));

// 3. migrations
wrangler(['d1', 'migrations', 'apply', DB_NAME, '--remote', '--config', DEPLOY_CONFIG]);

// 4. deploy
const subdomain = await ensureSubdomain().catch((e) => {
  console.warn(`Could not check the workers.dev subdomain: ${e.message}`);
  return null;
});
const out = wrangler(['deploy', '--config', DEPLOY_CONFIG]);

// 5. URL
let url = /https:\/\/[a-z0-9.-]+\.workers\.dev/i.exec(out)?.[0];
if (!url && subdomain) url = `https://projeban.${subdomain}.workers.dev`;
if (!url) {
  console.warn('Deployed, but could not determine the workers.dev URL.');
  process.exit(0);
}
console.log(`\nDEPLOYED_URL=${url}`);
console.log(`Health:   ${url}/`);
console.log(`Claim:    curl -X POST ${url}/api/claim -H 'Content-Type: application/json' -d '{"token":"<32+ chars>"}'`);
console.log(`MCP:      ${url}/t/<token>/mcp`);
if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `url=${url}\n`);
