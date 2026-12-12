#!/usr/bin/env node
// Admin for NxtLauncher custom theme orders (T-20261212-CT2). No admin web page in v1.
// Runs wrangler from api-orders/ against the local database and bucket by default.
//
//   node tools/orders.mjs list [status]            list orders (newest first)
//   node tools/orders.mjs show <ref>               one order with the brief
//   node tools/orders.mjs photos <ref> [dir]       download the photos (default ~/NxtDuo-orders/<ref>, never inside a git repo)
//   node tools/orders.mjs preview <ref> <video>    upload the preview video (mp4, mov or webm) to the order folder
//   node tools/orders.mjs pack <ref> <file.zip>    upload the theme pack (NOT downloadable until "status ready")
//   node tools/orders.mjs status <ref> <status>    received | in_progress | first_look | ready
//   node tools/orders.mjs refund <ref>             refund: delete everything now, keep only the payment record
//   node tools/orders.mjs delete-photos <ref>      delete the photos and the preview video now
//
// Order: received -> in_progress -> first_look (preview video sent) -> ready (buyer said OK).
// Waiting (first_look): original photos deleted 30 days after the preview; preview, pack, contact details stay.
// No reply for 6 months: the cron emails support@ a to-do to send the closing email from Zoho, then
// closes the order 7 days later as closed_no_reply (data deleted, no refund).
// received / in_progress are never closed by the cron; support@ gets alerts on day 7 and day 14.
// Flags: --remote  use the real Cloudflare database and bucket (founder only, after setup)
//        --dry-run print the wrangler commands, change nothing
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, mkdirSync, existsSync, realpathSync } from 'node:fs';
import { join, dirname, resolve, extname } from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { WIPE_SET, HAND_STEPS, orderFiles } from '../api-orders/src/wipe.js';

// The nearest folder at or above dir that holds a .git entry (repo or worktree), or null.
export function gitRepoAbove(dir) {
  for (let p = resolve(dir); ; p = dirname(p)) {
    if (existsSync(join(p, '.git'))) return p;
    if (dirname(p) === p) return null;
  }
}

const API_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'api-orders');
const WRANGLER = join(API_DIR, 'node_modules', '.bin', 'wrangler');
const DB = 'nxtduo-orders';
const BUCKET = 'nxtduo-orders';
const REF_RE = /^NX-[23456789A-HJ-NP-Z]{4}$/;
const STATUSES = ['received', 'in_progress', 'first_look', 'ready', 'refunded', 'closed_no_reply'];
const VIDEO = { '.mp4': 'video/mp4', '.mov': 'video/quicktime', '.webm': 'video/webm' };

export class AdminError extends Error {}
const die = (msg) => { throw new AdminError(msg); };
const day = (ms) => (ms ? new Date(ms).toISOString().slice(0, 10) : '-');
const money = (r) => (r.amount_micros == null ? 'unknown (see Play Console)' : `${(r.amount_micros / 1e6).toFixed(2)} ${r.currency}`);

// A theme pack must be a zip with plate.webp and spec.json (CT1 step 10).
function checkPack(buf) {
  if (buf.length < 4 || buf.readUInt32LE(0) !== 0x04034b50) die('Not a zip file.');
  const s = buf.toString('latin1');
  for (const f of ['plate.webp', 'spec.json']) if (!s.includes(f)) die(`Pack has no ${f}.`);
}
// mp4 and mov have "ftyp" at byte 4; webm starts with the EBML id.
function checkVideo(buf, ext) {
  const ok = ext === '.webm' ? buf.length > 4 && buf.readUInt32BE(0) === 0x1a45dfa3 : buf.length > 8 && buf.toString('latin1', 4, 8) === 'ftyp';
  if (!ok) die(`Not a ${ext.slice(1)} video.`);
}

// io: { sql(q) -> rows, r2put(key, file, type), r2get(key, file), r2del(key), log(line), now(), dry }
// Only validated values (ref, status, numbers, hex, fixed keys) ever go into SQL.
export function main(argv, io) {
  const [cmd, ...args] = argv.filter((a) => !a.startsWith('--'));
  const { sql, log, dry } = io;
  function refArg(i = 0) {
    const ref = String(args[i] || '').toUpperCase();
    if (!REF_RE.test(ref)) die('Give an order ref like NX-AB23.');
    return ref;
  }
  function one(ref) {
    const r = sql(`SELECT * FROM orders WHERE ref = '${ref}'`)[0];
    if (!r && !dry) die(`No order ${ref}.`);
    return r || { ref, status: 'received', photo_keys: '[]' };
  }
  const refundedStop = (r) => {
    if (r.status === 'refunded') die(`${r.ref} is refunded. Nothing can change on it.`);
    if (r.status === 'closed_no_reply') die(`${r.ref} was closed on ${day(r.wiped_at)}: no reply for 6 months after the preview. Its data is deleted. Nothing can change on it.`);
    if (r.wiped_at) die(`${r.ref}: its data was deleted on ${day(r.wiped_at)}. Refund it if needed: node tools/orders.mjs refund ${r.ref}`);
  };

  switch (cmd) {
    case 'list': {
      const st = args[0];
      if (st && !STATUSES.includes(st)) die('Status must be one of: ' + STATUSES.join(', '));
      const rows = sql(
        `SELECT ref, status, test, mood, who, photo_count, email_status, consumed_at, created_at, wiped_at FROM orders${st ? ` WHERE status = '${st}'` : ''} ORDER BY created_at DESC LIMIT 200`
      );
      for (const r of rows) {
        log([r.ref, r.status.padEnd(11), r.test ? 'TEST' : '    ', (r.mood || '-').padEnd(14), (r.who || '-').padEnd(8),
          `${r.photo_count} photos`, `mail:${r.email_status}`, r.consumed_at ? 'consumed' : 'NOT-CONSUMED', day(r.created_at), r.wiped_at ? 'DATA-DELETED' : ''].join('  ').trimEnd());
      }
      if (!dry && !rows.length) log('No orders.');
      break;
    }
    case 'show': {
      const r = one(refArg());
      for (const [k, v] of Object.entries(r)) if (k !== 'recovery_hash' && k !== 'purchase_token') log(`${k.padEnd(20)} ${v ?? ''}`);
      break;
    }
    case 'photos': {
      const ref = refArg();
      const r = one(ref);
      const keys = JSON.parse(r.photo_keys);
      // Never inside a git repo: this repo is public and its root is the live site.
      const dir = resolve(args[1] || join(io.home || homedir(), 'NxtDuo-orders', ref));
      const repo = gitRepoAbove(dir);
      if (repo) die(`${dir} is inside the git repo ${repo}. Buyers' photos must stay out of git. Use a folder outside it (default ~/NxtDuo-orders/${ref}).`);
      if (!keys.length && !dry) die(r.photos_deleted_at ? `Photos were deleted on ${day(r.photos_deleted_at)}.` : 'This order has no photos.');
      if (!dry) mkdirSync(dir, { recursive: true });
      for (const k of keys) io.r2get(k, join(dir, k.split('/').pop()));
      if (!dry) log(`Saved ${keys.length} photos in ${dir}. Delete this folder when the theme is done.`);
      break;
    }
    case 'preview': {
      const ref = refArg();
      const file = args[1];
      if (!file || !existsSync(file)) die('Give the preview video file.');
      const ext = extname(file).toLowerCase();
      if (!VIDEO[ext]) die('The preview must be .mp4, .mov or .webm.');
      checkVideo(readFileSync(file), ext);
      const r = one(ref);
      refundedStop(r);
      // While waiting for the buyer the photos go after 30 days, but a changed preview is still allowed.
      if (r.status === 'ready' && r.photos_deleted_at) die(`${ref} is finished: its photos were deleted on ${day(r.photos_deleted_at)}.`);
      const key = `orders/${ref}/preview${ext}`;
      if (r.preview_key && r.preview_key !== key) io.r2del(r.preview_key);
      io.r2put(key, resolve(file), VIDEO[ext]);
      const now = io.now();
      sql(`UPDATE orders SET preview_key = '${key}', preview_uploaded_at = ${now}, activity_at = ${now}, updated_at = ${now} WHERE ref = '${ref}'`);
      log(`Preview stored in the order folder (${key}). It is deleted with the photos.`);
      log(`Send it to the buyer, then: node tools/orders.mjs status ${ref} first_look`);
      break;
    }
    case 'pack': {
      const ref = refArg();
      const file = args[1];
      if (!file || !existsSync(file)) die('Give the pack zip file.');
      const buf = readFileSync(file);
      checkPack(buf);
      const sha = createHash('sha256').update(buf).digest('hex');
      const r = one(ref);
      refundedStop(r);
      if (r.status === 'ready') die(`${ref} is ready, so its pack can already be downloaded. To replace it, first: node tools/orders.mjs status ${ref} first_look`);
      const key = `orders/${ref}/pack.zip`;
      const now = io.now();
      io.r2put(key, resolve(file), 'application/zip');
      sql(`UPDATE orders SET pack_key = '${key}', pack_sha256 = '${sha}', pack_size = ${buf.length}, pack_uploaded_at = ${now}, pack_deleted_at = NULL, activity_at = ${now}, updated_at = ${now} WHERE ref = '${ref}'`);
      log(`Pack stored for ${ref}, NOT downloadable yet. sha256 ${sha}.`);
      log(`When the buyer says OK after the preview: node tools/orders.mjs status ${ref} ready`);
      break;
    }
    case 'status': {
      const ref = refArg();
      const st = args[1];
      if (st === 'refunded') die(`Refunds delete everything at once. Use: node tools/orders.mjs refund ${ref}`);
      if (st === 'closed_no_reply') die('closed_no_reply is set only by the daily clean-up (no reply 6 months after the preview, 7 days after the closing to-do).');
      if (!STATUSES.includes(st)) die('Status must be one of: received, in_progress, first_look, ready');
      const r = one(ref);
      if (!dry) {
        refundedStop(r);
        if (st === 'first_look' && !r.preview_key) die(`Upload the preview video first: node tools/orders.mjs preview ${ref} <video>`);
        if (st === 'ready' && r.status !== 'first_look') die(`"ready" comes after "first_look": the buyer must see the preview and say OK. ${ref} is ${r.status}.`);
        if (st === 'ready' && !r.pack_key) die(`Upload the pack first: node tools/orders.mjs pack ${ref} <file.zip>`);
      }
      const now = io.now();
      // first_look starts the waiting time (photos 30 days, closing to-do 6 months). Any status change
      // (the buyer replied, or a new preview) cancels a pending close.
      const extra = st === 'ready' ? `, ready_at = ${now}` : st === 'first_look' ? `, first_look_at = ${now}` : '';
      sql(`UPDATE orders SET status = '${st}'${extra}, close_todo_at = NULL, activity_at = ${now}, updated_at = ${now} WHERE ref = '${ref}'`);
      log(st === 'ready' ? `${ref} is now ready. The app can download the pack (sha256 ${r.pack_sha256}).` : `${ref} is now ${st}.`);
      break;
    }
    case 'refund': {
      const ref = refArg();
      const r = one(ref);
      const now = io.now();
      if (r.status === 'refunded' && r.wiped_at) {
        log(`${ref} was already refunded and deleted on ${day(r.wiped_at)}.`);
      } else {
        // 1. Block the download at once. 2. Delete the files. 3. Empty the row. Safe to run again.
        sql(`UPDATE orders SET status = 'refunded', refunded_at = COALESCE(refunded_at, ${now}), updated_at = ${now} WHERE ref = '${ref}'`);
        const keys = orderFiles(r);
        for (const k of keys) io.r2del(k);
        sql(`UPDATE orders SET ${WIPE_SET.replace(/\s+/g, ' ').replace(/\?1/g, String(now))} WHERE ref = '${ref}'`);
        log(`${ref} refunded. Deleted ${keys.length} files (photos, pack, preview video) and the brief, name, email and mobile.`);
      }
      log(`Kept (payment record): ${ref} · Play order ${r.play_order_id || '-'} · ${money(r)} · ordered ${day(r.created_at)} · refunded ${day(r.refunded_at || now)}`);
      log('Now, by hand:');
      log(`  1. Refund the order in Play Console (Order management → ${r.play_order_id || 'search ' + ref}), if not done yet.`);
      log(`  2. Send the thank-you message (reply to the order email for ${ref} in Zoho).`);
      HAND_STEPS(ref).forEach((s, i) => log(`  ${i + 3}. ${i ? '' : 'Then: '}${s}`));
      break;
    }
    case 'delete-photos': {
      const ref = refArg();
      const r = one(ref);
      const keys = orderFiles({ photo_keys: r.photo_keys, preview_key: r.preview_key });
      for (const k of keys) io.r2del(k);
      const now = io.now();
      sql(`UPDATE orders SET photo_keys = '[]', preview_key = NULL, photos_deleted_at = ${now}, updated_at = ${now} WHERE ref = '${ref}'`);
      log(`Deleted ${keys.length} files of ${ref} (photos and preview video).`);
      break;
    }
    default:
      log(readFileSync(fileURLToPath(import.meta.url), 'utf8').split('\n').slice(1, 20).map((l) => l.replace(/^\/\/ ?/, '')).join('\n'));
  }
}

// ---------- CLI: wrangler against local (default) or --remote ----------
function wranglerIo(argv) {
  const dry = argv.includes('--dry-run');
  const where = argv.includes('--remote') ? '--remote' : '--local';
  const run = (list) => {
    if (dry) {
      console.log('wrangler ' + list.map((a) => (/[\s"'*]/.test(a) ? JSON.stringify(a) : a)).join(' '));
      return '';
    }
    return execFileSync(WRANGLER, list, { cwd: API_DIR, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] });
  };
  return {
    dry,
    now: () => Date.now(),
    log: (l) => console.log(l),
    sql: (q) => {
      const out = run(['d1', 'execute', DB, where, '--json', '--command', q]);
      return dry ? [] : JSON.parse(out)[0].results;
    },
    r2put: (key, file, type) => run(['r2', 'object', 'put', `${BUCKET}/${key}`, '--file', file, '--content-type', type, where]),
    r2get: (key, file) => run(['r2', 'object', 'get', `${BUCKET}/${key}`, '--file', file, where]),
    r2del: (key) => run(['r2', 'object', 'delete', `${BUCKET}/${key}`, where]),
  };
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  const argv = process.argv.slice(2);
  try {
    main(argv, wranglerIo(argv));
  } catch (err) {
    if (!(err instanceof AdminError)) throw err;
    console.error(err.message);
    process.exit(1);
  }
}
