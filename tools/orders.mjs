#!/usr/bin/env node
// Admin for NxtLauncher custom theme orders (T-20261212-CT2). No admin web page in v1.
// Runs wrangler from api-orders/ against the local database and bucket by default.
//
//   node tools/orders.mjs list [status]          list orders (newest first)
//   node tools/orders.mjs show <ref>             one order with the brief
//   node tools/orders.mjs photos <ref> [dir]     download the photos (default ./orders-photos/<ref>)
//   node tools/orders.mjs status <ref> <status>  received | in_progress | first_look | ready | refunded
//   node tools/orders.mjs pack <ref> <file.zip>  upload the theme pack, store its sha256
//   node tools/orders.mjs delete-photos <ref>    delete the photos now
//
// Flags: --remote  use the real Cloudflare database and bucket (founder only, after setup)
//        --dry-run print the wrangler commands, change nothing
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, mkdirSync, existsSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const API_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'api-orders');
const WRANGLER = join(API_DIR, 'node_modules', '.bin', 'wrangler');
const DB = 'nxtduo-orders';
const BUCKET = 'nxtduo-orders';
const REF_RE = /^NX-[23456789A-HJ-NP-Z]{4}$/;
const STATUSES = ['received', 'in_progress', 'first_look', 'ready', 'refunded'];

const argv = process.argv.slice(2);
const remote = argv.includes('--remote');
const dry = argv.includes('--dry-run');
const [cmd, ...args] = argv.filter((a) => !a.startsWith('--'));
const where = remote ? '--remote' : '--local';

function die(msg) {
  console.error(msg);
  process.exit(1);
}
function wrangler(list) {
  if (dry) {
    console.log('wrangler ' + list.map((a) => (/[\s"'*]/.test(a) ? JSON.stringify(a) : a)).join(' '));
    return '';
  }
  return execFileSync(WRANGLER, list, { cwd: API_DIR, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] });
}
// Only validated values (ref, status, numbers, hex) ever go into SQL.
function sql(q) {
  const out = wrangler(['d1', 'execute', DB, where, '--json', '--command', q]);
  return dry ? [] : JSON.parse(out)[0].results;
}
function refArg(i = 0) {
  const ref = String(args[i] || '').toUpperCase();
  if (!REF_RE.test(ref)) die('Give an order ref like NX-AB23.');
  return ref;
}
function one(ref) {
  const r = sql(`SELECT * FROM orders WHERE ref = '${ref}'`)[0];
  if (!r && !dry) die(`No order ${ref}.`);
  return r || { ref, photo_keys: '[]' };
}
const day = (ms) => (ms ? new Date(ms).toISOString().slice(0, 10) : '-');

// A theme pack must be a zip with plate.webp and spec.json (CT1 step 10).
function checkPack(buf) {
  if (buf.length < 4 || buf.readUInt32LE(0) !== 0x04034b50) die('Not a zip file.');
  const s = buf.toString('latin1');
  for (const f of ['plate.webp', 'spec.json']) if (!s.includes(f)) die(`Pack has no ${f}.`);
}

switch (cmd) {
  case 'list': {
    const st = args[0];
    if (st && !STATUSES.includes(st)) die('Status must be one of: ' + STATUSES.join(', '));
    const rows = sql(
      `SELECT ref, status, test, mood, who, photo_count, email_status, consumed_at, created_at FROM orders${st ? ` WHERE status = '${st}'` : ''} ORDER BY created_at DESC LIMIT 200`
    );
    for (const r of rows) {
      console.log(
        [r.ref, r.status.padEnd(11), r.test ? 'TEST' : '    ', r.mood.padEnd(14), r.who.padEnd(8), `${r.photo_count} photos`,
          `mail:${r.email_status}`, r.consumed_at ? 'consumed' : 'NOT-CONSUMED', day(r.created_at)].join('  ')
      );
    }
    if (!dry && !rows.length) console.log('No orders.');
    break;
  }
  case 'show': {
    const r = one(refArg());
    for (const [k, v] of Object.entries(r)) if (k !== 'recovery_hash' && k !== 'purchase_token') console.log(`${k.padEnd(20)} ${v ?? ''}`);
    break;
  }
  case 'photos': {
    const ref = refArg();
    const r = one(ref);
    const keys = JSON.parse(r.photo_keys);
    const dir = resolve(args[1] || join('orders-photos', ref));
    if (!keys.length && !dry) die(r.photos_deleted_at ? `Photos were deleted on ${day(r.photos_deleted_at)}.` : 'This order has no photos.');
    if (!dry) mkdirSync(dir, { recursive: true });
    for (const k of keys) wrangler(['r2', 'object', 'get', `${BUCKET}/${k}`, '--file', join(dir, k.split('/').pop()), where]);
    if (!dry) console.log(`Saved ${keys.length} photos in ${dir}. Delete this folder when the theme is done.`);
    break;
  }
  case 'status': {
    const ref = refArg();
    const st = args[1];
    if (!STATUSES.includes(st)) die('Status must be one of: ' + STATUSES.join(', '));
    const r = one(ref);
    if (st === 'ready' && !r.pack_key && !dry) die(`Upload the pack first: node tools/orders.mjs pack ${ref} <file.zip>`);
    const now = Date.now();
    const extra = st === 'ready' ? `, ready_at = ${now}` : st === 'refunded' ? `, refunded_at = ${now}` : '';
    sql(`UPDATE orders SET status = '${st}'${extra}, updated_at = ${now} WHERE ref = '${ref}'`);
    console.log(`${ref} is now ${st}.`);
    break;
  }
  case 'pack': {
    const ref = refArg();
    const file = args[1];
    if (!file || !existsSync(file)) die('Give the pack zip file.');
    const buf = readFileSync(file);
    checkPack(buf);
    const sha = createHash('sha256').update(buf).digest('hex');
    one(ref);
    const key = `orders/${ref}/pack.zip`;
    const now = Date.now();
    wrangler(['r2', 'object', 'put', `${BUCKET}/${key}`, '--file', resolve(file), '--content-type', 'application/zip', where]);
    sql(`UPDATE orders SET pack_key = '${key}', pack_sha256 = '${sha}', pack_size = ${buf.length}, pack_uploaded_at = ${now}, pack_deleted_at = NULL, updated_at = ${now} WHERE ref = '${ref}'`);
    console.log(`Pack uploaded for ${ref}. sha256 ${sha}. Now: node tools/orders.mjs status ${ref} ready`);
    break;
  }
  case 'delete-photos': {
    const ref = refArg();
    const keys = JSON.parse(one(ref).photo_keys);
    for (const k of keys) wrangler(['r2', 'object', 'delete', `${BUCKET}/${k}`, where]);
    const now = Date.now();
    sql(`UPDATE orders SET photo_keys = '[]', photos_deleted_at = ${now}, updated_at = ${now} WHERE ref = '${ref}'`);
    console.log(`Deleted ${keys.length} photos of ${ref}.`);
    break;
  }
  default:
    console.log(
      readFileSync(fileURLToPath(import.meta.url), 'utf8').split('\n').slice(1, 14).map((l) => l.replace(/^\/\/ ?/, '')).join('\n')
    );
}
