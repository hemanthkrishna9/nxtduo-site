// tools/orders.mjs against a real SQLite database with the D1 migrations applied,
// and an in-memory bucket in place of wrangler + R2. Local only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync, readdirSync, writeFileSync, mkdtempSync, mkdirSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { main, AdminError, gitRepoAbove } from '../../tools/orders.mjs';
import { NO_REPLY_WIPE_SET } from '../src/wipe.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const MIG = join(HERE, '..', 'migrations');
const TMP = mkdtempSync(join(tmpdir(), 'orders-admin-'));
const file = (name, bytes) => { const p = join(TMP, name); writeFileSync(p, bytes); return p; };
const PACK = file('pack.zip', Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.from('plate.webp spec.json')]));
const MP4 = file('preview.mp4', Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from('ftypmp42 fake video')]));
const T = Date.UTC(2026, 11, 12);

function world() {
  const db = new DatabaseSync(':memory:');
  for (const f of readdirSync(MIG).sort()) db.exec(readFileSync(join(MIG, f), 'utf8'));
  db.prepare(`INSERT INTO orders (ref, purchase_token, play_order_id, client_order_id, amount_micros, currency, status, mood, idea, who,
      name, email, mobile, theme_name, consent_given, consent_at, photo_keys, photo_count, app_version, locale, recovery_hash, created_at, updated_at)
    VALUES ('NX-AB23', 'tok-1', 'GPA.3311', 'GPA.3311', 999000000, 'INR', 'in_progress', 'family', 'Kids on a beach', 'only_me',
      'Asha', 'asha@example.com', '+919876543210', 'Beach days', 1, ?, ?, 2, '1.0', 'en-IN', 'hash', ?, ?)`)
    .run(T, JSON.stringify(['orders/NX-AB23/photo-1.jpg', 'orders/NX-AB23/photo-2.jpg']), T, T);
  const bucket = new Map([['orders/NX-AB23/photo-1.jpg', 'p1'], ['orders/NX-AB23/photo-2.jpg', 'p2']]);
  const out = [];
  const io = {
    dry: false,
    now: () => T + 86400000,
    log: (l) => out.push(l),
    sql: (q) => (/^\s*SELECT/i.test(q) ? db.prepare(q).all().map((r) => ({ ...r })) : (db.prepare(q).run(), [])),
    r2put: (key, f) => bucket.set(key, readFileSync(f)),
    r2get: () => {},
    r2del: (key) => bucket.delete(key),
  };
  const run2 = (over, ...argv) => { out.length = 0; main(argv, { ...io, ...over }); return out.join('\n'); };
  const run = (...argv) => run2({}, ...argv);
  const row = () => ({ ...db.prepare(`SELECT * FROM orders WHERE ref = 'NX-AB23'`).get() });
  return { run, run2, row, bucket, db };
}

test('pack upload does not release the pack; only status ready does, after first_look', () => {
  const w = world();
  assert.match(w.run('pack', 'NX-AB23', PACK), /NOT downloadable yet/);
  assert.equal(w.row().status, 'in_progress');
  assert.equal(w.row().ready_at, null);
  assert.throws(() => w.run('status', 'NX-AB23', 'ready'), /comes after "first_look"/);
  assert.throws(() => w.run('status', 'NX-AB23', 'first_look'), /Upload the preview video first/);
  w.run('preview', 'NX-AB23', MP4);
  w.run('status', 'NX-AB23', 'first_look');
  assert.match(w.run('status', 'NX-AB23', 'ready'), /now ready/);
  assert.equal(w.row().status, 'ready');
  assert.equal(w.row().ready_at, T + 86400000);
  // A new pack on a ready order would be downloadable at once: refused.
  assert.throws(() => w.run('pack', 'NX-AB23', PACK), /status NX-AB23 first_look/);
});

test('ready needs the pack', () => {
  const w = world();
  w.run('preview', 'NX-AB23', MP4);
  w.run('status', 'NX-AB23', 'first_look');
  assert.throws(() => w.run('status', 'NX-AB23', 'ready'), /Upload the pack first/);
});

test('preview video is stored in the order folder and deleted with the photos', () => {
  const w = world();
  w.run('preview', 'NX-AB23', MP4);
  assert.ok(w.bucket.has('orders/NX-AB23/preview.mp4'));
  assert.equal(w.row().preview_key, 'orders/NX-AB23/preview.mp4');
  assert.throws(() => w.run('preview', 'NX-AB23', PACK), /must be \.mp4/);
  assert.throws(() => w.run('preview', 'NX-AB23', file('x.mp4', 'not a video at all')), /Not a mp4 video/);
  w.run('delete-photos', 'NX-AB23');
  assert.equal(w.bucket.size, 0);
  assert.equal(w.row().preview_key, null);
});

test('refund deletes everything at once and keeps only the payment record', () => {
  const w = world();
  w.run('preview', 'NX-AB23', MP4);
  w.run('pack', 'NX-AB23', PACK);
  w.run('status', 'NX-AB23', 'first_look');
  const said = w.run('refund', 'NX-AB23');
  assert.equal(w.bucket.size, 0, 'photos, pack and preview are gone');
  const r = w.row();
  assert.equal(r.status, 'refunded');
  for (const k of ['purchase_token', 'client_order_id', 'mood', 'idea', 'who', 'theme_name', 'name', 'email', 'mobile',
    'consent_given', 'consent_at', 'app_version', 'locale', 'pack_key', 'pack_sha256', 'preview_key']) assert.equal(r[k], null, k);
  assert.equal(r.photo_keys, '[]');
  assert.equal(r.photo_count, 0);
  // Kept: ref, Play order number, amount, dates, status.
  assert.deepEqual([r.ref, r.play_order_id, r.amount_micros, r.currency, r.created_at], ['NX-AB23', 'GPA.3311', 999000000, 'INR', T]);
  assert.equal(r.refunded_at, T + 86400000);
  assert.equal(r.wiped_at, T + 86400000);
  assert.doesNotMatch(JSON.stringify(r), /Asha|asha@|9876543210|beach/i);
  // Reminders for the operator.
  assert.match(said, /Play Console/);
  assert.match(said, /GPA\.3311/);
  assert.match(said, /999\.00 INR/);
  assert.match(said, /ChatGPT/);
  assert.match(said, /thank-you message/);
  // Running it again is safe; nothing can change on a refunded order.
  assert.match(w.run('refund', 'NX-AB23'), /already refunded/);
  assert.throws(() => w.run('status', 'NX-AB23', 'in_progress'), /refunded/);
  assert.throws(() => w.run('pack', 'NX-AB23', PACK), /refunded/);
  assert.throws(() => w.run('preview', 'NX-AB23', MP4), /refunded/);
});

test('status refunded is not a plain status change', () => {
  const w = world();
  assert.throws(() => w.run('status', 'NX-AB23', 'refunded'), (e) => e instanceof AdminError && /refund NX-AB23/.test(e.message));
  assert.equal(w.row().status, 'in_progress');
});

// ---------- Doctor Strange fixes (12 Dec) ----------
const REPO = join(HERE, '..', '..');

test('photos: default folder is ~/NxtDuo-orders/<ref>, outside the repo', () => {
  const w = world();
  const home = mkdtempSync(join(tmpdir(), 'home-'));
  const said = w.run2({ home }, 'photos', 'NX-AB23');
  assert.match(said, new RegExp(`Saved 2 photos in ${join(home, 'NxtDuo-orders', 'NX-AB23')}`));
  assert.ok(existsSync(join(home, 'NxtDuo-orders', 'NX-AB23')));
  assert.equal(gitRepoAbove(join(home, 'NxtDuo-orders', 'NX-AB23')), null);
});

test('photos: refuses any folder inside a git repo (this repo, or a relative path from it)', () => {
  const w = world();
  assert.throws(() => w.run('photos', 'NX-AB23', join(REPO, 'orders-photos', 'NX-AB23')), /inside the git repo/);
  assert.throws(() => w.run('photos', 'NX-AB23', join(REPO, 'assets')), /inside the git repo/);
  const home = mkdtempSync(join(tmpdir(), 'home-'));
  mkdirSync(join(home, 'proj', '.git'), { recursive: true });
  assert.throws(() => w.run2({ home }, 'photos', 'NX-AB23', join(home, 'proj', 'x')), /inside the git repo/);
});

test('orders-photos and NxtDuo-orders are in both .gitignore and .assetsignore', () => {
  const lines = (f) => readFileSync(join(REPO, f), 'utf8').split('\n').map((l) => l.trim().replace(/\/$/, ''));
  for (const f of ['.gitignore', '.assetsignore']) {
    for (const p of ['orders-photos', 'NxtDuo-orders']) assert.ok(lines(f).includes(p), `${p} in ${f}`);
  }
});

test('refund: hand steps include the Zoho emails, ChatGPT and the local photo folder', () => {
  const w = world();
  const said = w.run('refund', 'NX-AB23');
  assert.match(said, /thank-you message/);
  assert.match(said, /Then: Delete the order emails for NX-AB23 in Zoho/);
  assert.match(said, /ChatGPT/);
  assert.match(said, /~\/NxtDuo-orders\/NX-AB23/);
  assert.ok(said.indexOf('thank-you') < said.indexOf('in Zoho (they hold'), 'thank-you before deleting the Zoho emails');
  // Fury default 3: test flag and recovery-code hash stay.
  assert.equal(w.row().recovery_hash, 'hash');
  assert.equal(w.row().test, 0);
});

test('activity: status, preview and pack set activity_at', () => {
  const w = world();
  assert.equal(w.row().activity_at, null);
  w.run('preview', 'NX-AB23', MP4);
  assert.equal(w.row().activity_at, T + 86400000);
  w.run2({ now: () => T + 2 * 86400000 }, 'pack', 'NX-AB23', PACK);
  assert.equal(w.row().activity_at, T + 2 * 86400000);
  w.run2({ now: () => T + 3 * 86400000 }, 'status', 'NX-AB23', 'first_look');
  assert.equal(w.row().activity_at, T + 3 * 86400000);
});

test('status first_look starts the wait (first_look_at); any status change cancels a pending close', () => {
  const w = world();
  w.run('preview', 'NX-AB23', MP4);
  w.run2({ now: () => T + 3 * 86400000 }, 'status', 'NX-AB23', 'first_look');
  assert.equal(w.row().first_look_at, T + 3 * 86400000);
  w.db.exec(`UPDATE orders SET close_todo_at = ${T + 200 * 86400000} WHERE ref = 'NX-AB23'`);
  w.run2({ now: () => T + 201 * 86400000 }, 'status', 'NX-AB23', 'in_progress');
  assert.equal(w.row().close_todo_at, null);
  assert.equal(w.row().first_look_at, T + 3 * 86400000);
  w.db.exec(`UPDATE orders SET close_todo_at = 1 WHERE ref = 'NX-AB23'`);
  w.run2({ now: () => T + 202 * 86400000 }, 'status', 'NX-AB23', 'first_look'); // a new preview restarts the wait
  assert.deepEqual([w.row().first_look_at, w.row().close_todo_at], [T + 202 * 86400000, null]);
});

test('waiting for the buyer: photos deleted after 30 days, a changed preview can still be uploaded', () => {
  const w = world();
  w.db.exec(`UPDATE orders SET status = 'first_look', photo_keys = '[]', photos_deleted_at = ${T} WHERE ref = 'NX-AB23'`);
  assert.match(w.run('preview', 'NX-AB23', MP4), /Preview stored/);
  w.db.exec(`UPDATE orders SET status = 'ready' WHERE ref = 'NX-AB23'`);
  assert.throws(() => w.run('preview', 'NX-AB23', MP4), /is finished/);
});

test('closed_no_reply (silent buyer): set only by the cron, no more work, messages never say "refund"', () => {
  const w = world();
  assert.throws(() => w.run('status', 'NX-AB23', 'closed_no_reply'), /only by the daily clean-up/);
  w.db.exec(`UPDATE orders SET status = 'first_look' WHERE ref = 'NX-AB23'`);
  w.db.exec(`UPDATE orders SET ${NO_REPLY_WIPE_SET.replace(/\?1/g, String(T))} WHERE ref = 'NX-AB23'`);
  assert.equal(w.row().status, 'closed_no_reply');
  assert.equal(w.row().refunded_at, null);
  for (const argv of [['status', 'NX-AB23', 'ready'], ['preview', 'NX-AB23', MP4], ['pack', 'NX-AB23', PACK]]) {
    assert.throws(() => w.run(...argv), (e) => /no reply for 6 months after the preview/.test(e.message) && !/refund/i.test(e.message));
  }
  assert.match(w.run('list', 'closed_no_reply'), /NX-AB23\s+closed_no_reply/);
});

test('migration 0004 keeps existing rows and their columns', () => {
  const db = new DatabaseSync(':memory:');
  const files = readdirSync(MIG).sort();
  for (const f of files.filter((x) => x < '0004')) db.exec(readFileSync(join(MIG, f), 'utf8'));
  db.exec(`INSERT INTO orders (ref, purchase_token, amount_micros, currency, status, recovery_hash, created_at, updated_at, preview_key, activity_at, wiped_at)
    VALUES ('NX-AB23', 'tok', 999000000, 'INR', 'first_look', 'h', 1, 2, 'orders/NX-AB23/preview.mp4', 3, NULL)`);
  for (const f of files.filter((x) => x >= '0004')) db.exec(readFileSync(join(MIG, f), 'utf8'));
  const r = db.prepare(`SELECT * FROM orders`).get();
  assert.deepEqual([r.amount_micros, r.currency, r.preview_key, r.activity_at, r.status], [999000000, 'INR', 'orders/NX-AB23/preview.mp4', 3, 'first_look']);
  db.exec(`UPDATE orders SET status = 'closed_no_reply'`);
  assert.throws(() => db.exec(`UPDATE orders SET status = 'other'`), /CHECK/);
});

test('migration 0005 backfills first_look_at for orders already waiting', () => {
  const db = new DatabaseSync(':memory:');
  const files = readdirSync(MIG).sort();
  for (const f of files.filter((x) => x < '0005')) db.exec(readFileSync(join(MIG, f), 'utf8'));
  db.exec(`INSERT INTO orders (ref, purchase_token, status, recovery_hash, created_at, updated_at, activity_at)
    VALUES ('NX-AB23', 't1', 'first_look', 'h', 1, 2, 3), ('NX-AB24', 't2', 'in_progress', 'h', 1, 2, 3)`);
  for (const f of files.filter((x) => x >= '0005')) db.exec(readFileSync(join(MIG, f), 'utf8'));
  const rows = db.prepare(`SELECT ref, first_look_at, close_todo_at, alert7_at, alert14_at FROM orders ORDER BY ref`).all().map((r) => ({ ...r }));
  assert.deepEqual(rows, [
    { ref: 'NX-AB23', first_look_at: 3, close_todo_at: null, alert7_at: null, alert14_at: null },
    { ref: 'NX-AB24', first_look_at: null, close_todo_at: null, alert7_at: null, alert14_at: null },
  ]);
});

test('privacy page (built HTML) states the rules the code follows', () => {
  const html = readFileSync(join(REPO, 'nxtlauncher', 'privacy', 'index.html'), 'utf8').replace(/\s+/g, ' ');
  assert.match(html, /preview video of it by email or WhatsApp/);
  assert.match(html, /WhatsApp \(Meta, if we send the preview video by WhatsApp\)/);
  assert.match(html, /Zoho \(our email/);
  assert.match(html, /order emails in our mailbox[^<]*30 days after your theme is ready/);
  assert.match(html, /contains cut-outs from your photos: 90 days after it is ready/);
  assert.match(html, /Google Play refunds an order in another way: everything at once/);
  // Founder 12 Dec (final): wait; photos 30 days after the preview; close 6 months + 7 days, no refund.
  assert.doesNotMatch(html, /for 30 days after we send the preview, we close the order/);
  assert.doesNotMatch(html, /nothing happens on it for 30 days/);
  assert.match(html, /We delete your original photos 30 days after we send the preview, because your theme is already made\./);
  assert.match(html, /We keep the theme, the preview video and your contact details until we hand over the theme\./);
  assert.match(html, /6 months after the preview, we email you that we are closing the order\. 7 days later we close it, without a refund, and delete everything except the payment record above\./);
  assert.match(html, /If you do not reply for 6 months after the preview: everything, except the payment record above, 7 days after we email you/);
  assert.match(html, /If you do not reply to the preview for 6 months, we email you, close the order and delete its data\./);
  assert.doesNotMatch(html, /everything 30 days after the refund/);
  assert.doesNotMatch(html, /the only outside services are/);
  assert.match(html, /Custom theme orders, and only those, also use Cloudflare, Zoho, OpenAI and WhatsApp/);
  // Founder-approved sentence kept word for word.
  assert.match(html, /Only our design team sees your photos\. We use ChatGPT \(OpenAI\) to help make your theme, with training turned off\. We delete your photos 30 days after your theme is ready\./);
});
