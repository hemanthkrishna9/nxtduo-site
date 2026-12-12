// NxtLauncher custom theme order API (T-20261212-CT2).
// Routes (under /api/nxtlauncher):
//   POST /orders               multipart brief + Play purchase token -> 201 {ref, recoveryCode, status}
//   GET  /orders/{ref}         header X-Recovery-Code -> {status, packSha256?}
//   GET  /orders/{ref}/pack    header X-Recovery-Code -> zip stream
// Cron: email/consume/amount retries (hourly); Play refunds, deletion rules, orphan sweep and the
// operator clean-up email (daily).
// Status: received -> in_progress -> first_look (preview video sent) -> ready (buyer said OK; pack
// downloadable) or refunded (tools/orders.mjs refund or a Play refund wipes the order at once, see wipe.js)
// or closed_no_reply (first_look, buyer silent for 6 months after the preview: support@ gets a to-do to
// send the closing email from Zoho, and 7 days later the order is closed and wiped, no refund; founder 12 Dec).
// received / in_progress are never closed or wiped by the cron: support@ gets alerts on day 7 and day 14.
import { json, newRef, recoveryCodeFor, recoveryHash, normalizeCode, ipKey, timingSafeEqualHex, REF_RE, DAY } from './util.js';
import { validateOrder, MAX_BODY_BYTES } from './validate.js';
import { playFor } from './play.js';
import { mailerFor, buildOrderEmail } from './mail.js';
import {
  WIPE_SET, NO_REPLY_WIPE_SET, HAND_STEPS, PHOTO_HAND_STEPS, orderFiles, monthsBefore, CLOSING_EMAIL,
  PHOTOS_AFTER_PREVIEW_DAYS, NO_REPLY_MONTHS, CLOSE_AFTER_TODO_DAYS, ALERT_DAYS,
} from './wipe.js';

const PREFIX = '/api/nxtlauncher';
export const LIMITS = {
  postPerIpHour: 10,
  // Per IP only. No per-order lockout: anyone who guessed a ref could lock its owner out.
  wrongCodePerIpHour: 20,
};
// Files under orders/<ref>/ with no D1 row (the Worker failed between upload and INSERT) are
// deleted once they are this old, so a POST that is still running is never hit.
export const ORPHAN_AGE = 60 * 60 * 1000;
const MAX_RETRIES = 20;

export function makeApp(deps = {}) {
  const getPlay = (env, host) => deps.play || playFor(env, host);
  const getMailer = (env) => deps.mailer || mailerFor(env);
  const now = () => (deps.now ? deps.now() : Date.now());

  async function fetchHandler(request, env) {
    const url = new URL(request.url);
    const path = url.pathname.startsWith(PREFIX) ? url.pathname.slice(PREFIX.length) : null;
    if (path === null) return json({ error: 'not_found' }, 404);
    try {
      if (path === '/orders' || path === '/orders/') {
        if (request.method !== 'POST') return json({ error: 'method_not_allowed' }, 405, { Allow: 'POST' });
        return await createOrder(request, env, url.hostname);
      }
      const m = path.match(/^\/orders\/([^/]+)(\/pack)?\/?$/);
      if (m) {
        if (request.method !== 'GET') return json({ error: 'method_not_allowed' }, 405, { Allow: 'GET' });
        return await readOrder(request, env, m[1].toUpperCase(), Boolean(m[2]));
      }
      return json({ error: 'not_found' }, 404);
    } catch (err) {
      console.error('order api error', err && err.message);
      return json({ error: 'server_error' }, 500);
    }
  }

  // ---------- rate limits (D1, fixed 1-hour windows) ----------
  const windowStart = () => Math.floor(now() / 3600_000) * 3600;
  async function bump(env, bucket) {
    const r = await env.DB.prepare(
      `INSERT INTO rate_limits (bucket, window_start, count) VALUES (?, ?, 1)
       ON CONFLICT(bucket, window_start) DO UPDATE SET count = count + 1 RETURNING count`
    ).bind(bucket, windowStart()).first();
    return r.count;
  }
  async function peek(env, bucket) {
    const r = await env.DB.prepare('SELECT count FROM rate_limits WHERE bucket = ? AND window_start = ?')
      .bind(bucket, windowStart()).first();
    return r ? r.count : 0;
  }

  // ---------- POST /orders ----------
  async function createOrder(request, env, host) {
    const ip = await ipKey(env, request);
    if ((await bump(env, 'post:' + ip)) > LIMITS.postPerIpHour) return json({ error: 'rate_limited' }, 429, { 'Retry-After': '3600' });

    const size = Number(request.headers.get('Content-Length'));
    if (!size) return json({ error: 'length_required' }, 411);
    if (size > MAX_BODY_BYTES) return json({ error: 'too_large' }, 413);
    if (!(request.headers.get('Content-Type') || '').startsWith('multipart/form-data')) return json({ error: 'multipart_required' }, 415);

    let form;
    try { form = await request.formData(); } catch { return json({ error: 'bad_form' }, 400); }
    const v = await validateOrder(form);
    if (!v.ok) return json({ error: 'invalid', fields: v.fields }, 400);
    const o = v.order;

    // Idempotent: the same purchase token always gets the same order back.
    const existing = await env.DB.prepare('SELECT ref, status FROM orders WHERE purchase_token = ?').bind(o.purchaseToken).first();
    if (existing) return created(env, existing.ref, o.purchaseToken, existing.status, true);

    const play = getPlay(env, host);
    const p = await play.getPurchase(o.purchaseToken);
    if (!p) return json({ error: 'purchase_not_found' }, 402);
    if (p.purchaseState === 2) return json({ error: 'purchase_pending' }, 409);
    if (p.purchaseState !== 0) return json({ error: 'purchase_canceled' }, 409);
    if (p.consumptionState === 1) return json({ error: 'purchase_already_used' }, 409);
    const test = p.purchaseType === 0 ? 1 : 0;

    // Photos go to the private bucket first, under a fresh ref.
    const t = now();
    let ref;
    for (let i = 0; i < 8 && !ref; i++) {
      const cand = newRef();
      if (!(await env.DB.prepare('SELECT 1 FROM orders WHERE ref = ?').bind(cand).first())) ref = cand;
    }
    if (!ref) throw new Error('could not find a free ref');
    const keys = [];
    for (const [i, ph] of v.photos.entries()) {
      const key = `orders/${ref}/photo-${i + 1}.${ph.type === 'image/webp' ? 'webp' : 'jpg'}`;
      await env.ORDERS.put(key, ph.bytes, { httpMetadata: { contentType: ph.type } });
      keys.push(key);
    }

    const code = await recoveryCodeFor(env, o.purchaseToken);
    try {
      await env.DB.prepare(
        `INSERT INTO orders (ref, purchase_token, play_order_id, client_order_id, test, status, mood, idea, who,
           name, email, mobile, theme_name, consent_given, consent_at, photo_keys, photo_count,
           app_version, locale, recovery_hash, created_at, updated_at, activity_at)
         VALUES (?, ?, ?, ?, ?, 'received', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).bind(
        ref, o.purchaseToken, p.orderId || null, o.orderId, test, o.mood, o.idea, o.who,
        o.name, o.email, o.mobile, o.themeName, o.consentGiven ? 1 : 0, o.consentGiven ? t : null,
        JSON.stringify(keys), keys.length, o.appVersion, o.locale, await recoveryHash(env, code), t, t, t
      ).run();
    } catch (err) {
      // Lost a race with a parallel POST for the same token: drop our photos, return theirs.
      if (keys.length) await env.ORDERS.delete(keys);
      const again = await env.DB.prepare('SELECT ref, status FROM orders WHERE purchase_token = ?').bind(o.purchaseToken).first();
      if (again) return created(env, again.ref, o.purchaseToken, again.status, true);
      throw err;
    }

    // Order is saved. Consume, amount and email may fail; the hourly cron retries them.
    await consumeOne(env, play, ref, o.purchaseToken);
    await amountOne(env, play, ref, p.orderId);
    await emailOne(env, ref);
    return created(env, ref, o.purchaseToken, 'received', false);
  }

  async function created(env, ref, token, status, replay) {
    const recoveryCode = await recoveryCodeFor(env, token);
    return json({ ref, recoveryCode, status }, 201, replay ? { 'Idempotent-Replay': 'true' } : {});
  }

  async function consumeOne(env, play, ref, token) {
    try {
      await play.consume(token);
      await env.DB.prepare('UPDATE orders SET consumed_at = ?, updated_at = ? WHERE ref = ?').bind(now(), now(), ref).run();
      return true;
    } catch (err) {
      // Already consumed (for example by the app's backup consume) counts as done.
      try {
        const p = await play.getPurchase(token);
        if (p && p.consumptionState === 1) {
          await env.DB.prepare('UPDATE orders SET consumed_at = ?, updated_at = ? WHERE ref = ?').bind(now(), now(), ref).run();
          return true;
        }
      } catch {}
      await env.DB.prepare('UPDATE orders SET consume_attempts = consume_attempts + 1 WHERE ref = ?').bind(ref).run();
      console.error('consume failed', ref, err && err.message);
      return false;
    }
  }

  // Amount paid, from Play orders.get "total" (kept in the payment record after a refund).
  async function amountOne(env, play, ref, orderId) {
    if (!orderId) return false;
    try {
      const ord = await play.getOrder(orderId);
      const m = ord && ord.total;
      if (!m || !m.currencyCode) return false;
      const micros = Number(m.units || 0) * 1e6 + Math.round(Number(m.nanos || 0) / 1000);
      await env.DB.prepare('UPDATE orders SET amount_micros = ?, currency = ?, updated_at = ? WHERE ref = ?')
        .bind(micros, m.currencyCode, now(), ref).run();
      return true;
    } catch (err) {
      console.error('order amount failed', ref, err && err.message);
      return false;
    }
  }

  async function emailOne(env, ref) {
    const o = await env.DB.prepare('SELECT * FROM orders WHERE ref = ?').bind(ref).first();
    // A wiped order (refund or closed_no_reply): never send its (empty) brief.
    if (!o || o.email_status === 'sent' || o.status === 'refunded' || o.wiped_at) return true;
    try {
      const { subject, text } = buildOrderEmail(o);
      await getMailer(env).send({ subject, text, id: ref });
      await env.DB.prepare(`UPDATE orders SET email_status = 'sent', emailed_at = ?, email_error = NULL, updated_at = ? WHERE ref = ?`)
        .bind(now(), now(), ref).run();
      return true;
    } catch (err) {
      const attempts = o.email_attempts + 1;
      await env.DB.prepare('UPDATE orders SET email_attempts = ?, email_status = ?, email_error = ? WHERE ref = ?')
        .bind(attempts, attempts >= MAX_RETRIES ? 'failed' : 'pending', String(err && err.message).slice(0, 200), ref).run();
      console.error('email failed', ref, err && err.message);
      return false;
    }
  }

  // ---------- GET /orders/{ref} and /pack ----------
  async function readOrder(request, env, ref, wantPack) {
    const code = normalizeCode(request.headers.get('X-Recovery-Code'));
    if (!code) return json({ error: 'recovery_code_required' }, 401);
    const ip = await ipKey(env, request);
    if ((await peek(env, 'code-ip:' + ip)) >= LIMITS.wrongCodePerIpHour) {
      return json({ error: 'rate_limited' }, 429, { 'Retry-After': '3600' });
    }
    const o = REF_RE.test(ref)
      ? await env.DB.prepare('SELECT ref, status, recovery_hash, pack_key, pack_sha256, pack_size, pack_deleted_at FROM orders WHERE ref = ?').bind(ref).first()
      : null;
    if (!o || !timingSafeEqualHex(o.recovery_hash, await recoveryHash(env, code))) {
      await bump(env, 'code-ip:' + ip);
      return json({ error: 'not_found' }, 404); // same answer for unknown ref and wrong code
    }
    const packReady = o.status === 'ready' && o.pack_key && !o.pack_deleted_at;
    if (!wantPack) return json({ status: o.status, ...(packReady ? { packSha256: o.pack_sha256 } : {}) });

    if (o.status === 'refunded') return json({ error: 'refunded' }, 410);
    if (o.status === 'closed_no_reply') return json({ error: 'closed_no_reply' }, 410);
    if (o.status !== 'ready' || !o.pack_key) return json({ error: 'not_ready' }, 409);
    if (o.pack_deleted_at) return json({ error: 'pack_expired' }, 410);
    const obj = await env.ORDERS.get(o.pack_key);
    if (!obj) return json({ error: 'pack_missing' }, 404);
    return new Response(obj.body, {
      headers: {
        'Content-Type': 'application/zip',
        'Content-Length': String(obj.size),
        'Content-Disposition': `attachment; filename="${o.ref}.zip"`,
        'X-Pack-Sha256': o.pack_sha256,
        'Cache-Control': 'private, no-store',
      },
    });
  }

  // ---------- cron ----------
  async function retries(env) {
    const play = getPlay(env, '');
    const toConsume = await env.DB.prepare(
      `SELECT ref, purchase_token FROM orders WHERE consumed_at IS NULL AND status != 'refunded' AND consume_attempts < ?`
    ).bind(MAX_RETRIES).all();
    for (const r of toConsume.results) await consumeOne(env, play, r.ref, r.purchase_token);
    const toEmail = await env.DB.prepare(`SELECT ref FROM orders WHERE email_status = 'pending' AND status != 'refunded' AND wiped_at IS NULL`).all();
    for (const r of toEmail.results) await emailOne(env, r.ref);
    const noAmount = await env.DB.prepare(
      'SELECT ref, play_order_id FROM orders WHERE amount_micros IS NULL AND play_order_id IS NOT NULL AND created_at > ?'
    ).bind(now() - 30 * DAY).all();
    for (const r of noAmount.results) await amountOne(env, play, r.ref, r.play_order_id);
  }

  // Refunds Play reports (Voided Purchases): wipe at once, same as tools/orders.mjs refund
  // (Fury default 2). Returns the wiped refs; the operator gets the hand steps by email.
  async function refunds(env) {
    const voided = await getPlay(env, '').listVoided(now() - 30 * DAY);
    const refs = [];
    for (const v of voided) {
      // Unknown token, or already wiped by a refund (the token is NULL then): nothing to do.
      const o = await env.DB.prepare('SELECT ref FROM orders WHERE purchase_token = ?').bind(v.purchaseToken).first();
      if (!o) continue;
      await refundWipe(env, o.ref, Number(v.voidedTimeMillis) || now());
      refs.push(o.ref);
    }
    return refs;
  }

  // 1. Block the pack. 2. Delete every file. 3. Empty the row. Safe to run again.
  async function refundWipe(env, ref, refundedAt) {
    const t = now();
    await env.DB.prepare(`UPDATE orders SET status = 'refunded', refunded_at = COALESCE(refunded_at, ?), updated_at = ? WHERE ref = ?`)
      .bind(refundedAt, t, ref).run();
    await deletePrefix(env, `orders/${ref}/`);
    await env.DB.prepare(`UPDATE orders SET ${WIPE_SET} WHERE ref = ?2`).bind(t, ref).run();
  }

  async function deletions(env) {
    const t = now();
    const done = { photos: 0, previewPhotos: 0, packs: 0, wiped: 0, closed: 0, personal: 0, orphans: 0, todo: [], closeTodo: [], alerts: [] };
    // Original photos only: 30 days after the preview was sent, while we wait for the buyer. The preview,
    // pack and contact details stay until handover or close (founder 12 Dec).
    const pv = await env.DB.prepare(
      `SELECT ref, photo_keys FROM orders WHERE status = 'first_look' AND photo_keys != '[]'
         AND first_look_at IS NOT NULL AND first_look_at < ?`
    ).bind(t - PHOTOS_AFTER_PREVIEW_DAYS * DAY).all();
    for (const r of pv.results) {
      const keys = JSON.parse(r.photo_keys);
      if (keys.length) await env.ORDERS.delete(keys);
      await env.DB.prepare(`UPDATE orders SET photos_deleted_at = ?1, photo_keys = '[]', updated_at = ?1 WHERE ref = ?2`).bind(t, r.ref).run();
      done.previewPhotos++;
      done.todo.push({ ref: r.ref, why: `original photos deleted ${PHOTOS_AFTER_PREVIEW_DAYS} days after the preview; still waiting for the buyer`, steps: PHOTO_HAND_STEPS });
    }
    // Photos and the preview video (it shows the photos): 30 days after ready.
    const ph = await env.DB.prepare(
      `SELECT ref, photo_keys, preview_key FROM orders WHERE (photo_keys != '[]' OR preview_key IS NOT NULL)
         AND ready_at IS NOT NULL AND ready_at < ?`
    ).bind(t - 30 * DAY).all();
    for (const r of ph.results) {
      const keys = orderFiles({ photo_keys: r.photo_keys, preview_key: r.preview_key });
      if (keys.length) await env.ORDERS.delete(keys);
      await env.DB.prepare(`UPDATE orders SET photos_deleted_at = COALESCE(photos_deleted_at, ?1), photo_keys = '[]', preview_key = NULL, updated_at = ?1 WHERE ref = ?2`).bind(t, r.ref).run();
      done.photos++;
      done.todo.push({ ref: r.ref, why: 'photos and preview deleted 30 days after ready' });
    }
    // Pack (it contains cut-outs from the photos): 90 days after ready.
    const pk = await env.DB.prepare(
      'SELECT ref, pack_key FROM orders WHERE pack_key IS NOT NULL AND pack_deleted_at IS NULL AND ready_at IS NOT NULL AND ready_at < ?'
    ).bind(t - 90 * DAY).all();
    for (const r of pk.results) {
      await env.ORDERS.delete(r.pack_key);
      await env.DB.prepare('UPDATE orders SET pack_deleted_at = ?, updated_at = ? WHERE ref = ?').bind(t, t, r.ref).run();
      done.packs++;
    }
    // Safety net: a refunded order that is not wiped yet is wiped now.
    const left = await env.DB.prepare(`SELECT ref FROM orders WHERE status = 'refunded' AND wiped_at IS NULL`).all();
    for (const r of left.results) {
      await refundWipe(env, r.ref, t);
      done.wiped++;
      done.todo.push({ ref: r.ref, why: 'refunded; data deleted' });
    }
    // Silent buyer, step 2: the closing to-do went to support@ 7+ days ago and the buyer still has not
    // replied (status is still first_look): closed_no_reply, everything but the payment record deleted.
    const closing = await env.DB.prepare(
      `SELECT ref FROM orders WHERE status = 'first_look' AND wiped_at IS NULL
         AND close_todo_at IS NOT NULL AND close_todo_at < ?`
    ).bind(t - CLOSE_AFTER_TODO_DAYS * DAY).all();
    for (const r of closing.results) {
      await deletePrefix(env, `orders/${r.ref}/`);
      await env.DB.prepare(`UPDATE orders SET ${NO_REPLY_WIPE_SET} WHERE ref = ?2`).bind(t, r.ref).run();
      done.closed++;
      done.todo.push({ ref: r.ref, why: `no reply ${NO_REPLY_MONTHS} months after the preview; order closed (closed_no_reply), data deleted` });
    }
    // Silent buyer, step 1: 6 months after the preview. The caller emails the to-do and then sets close_todo_at.
    const silent = await env.DB.prepare(
      `SELECT ref, first_look_at, test FROM orders WHERE status = 'first_look' AND wiped_at IS NULL
         AND close_todo_at IS NULL AND first_look_at IS NOT NULL AND first_look_at < ? ORDER BY first_look_at`
    ).bind(monthsBefore(t, NO_REPLY_MONTHS)).all();
    done.closeTodo = silent.results;
    // Our side (received / in_progress): never closed or wiped. Alerts on day 7 and day 14 after the order
    // came in, once each. The caller emails them and then sets alert7_at / alert14_at.
    const [d7, d14] = ALERT_DAYS;
    const late = await env.DB.prepare(
      `SELECT ref, status, test, created_at, alert7_at, alert14_at FROM orders WHERE status IN ('received','in_progress')
         AND ((alert7_at IS NULL AND created_at < ?1) OR (alert14_at IS NULL AND created_at < ?2)) ORDER BY created_at`
    ).bind(t - d7 * DAY, t - d14 * DAY).all();
    done.alerts = late.results.map((r) => ({ ...r, day: r.created_at < t - d14 * DAY ? d14 : d7 }));
    // Name, email, mobile: 1 year after ready.
    const pers = await env.DB.prepare(
      `UPDATE orders SET name = NULL, email = NULL, mobile = NULL, personal_deleted_at = ?1, updated_at = ?1
         WHERE personal_deleted_at IS NULL AND ready_at IS NOT NULL AND ready_at < ?2`
    ).bind(t, t - 365 * DAY).run();
    done.personal = pers.meta.changes || 0;
    done.orphans = await sweepOrphans(env, t);
    // Old rate-limit rows.
    await env.DB.prepare('DELETE FROM rate_limits WHERE window_start < ?').bind(Math.floor(t / 1000) - 2 * 86400).run();
    return done;
  }

  async function deletePrefix(env, prefix) {
    let cursor;
    do {
      const l = await env.ORDERS.list({ prefix, cursor });
      if (l.objects.length) await env.ORDERS.delete(l.objects.map((x) => x.key));
      cursor = l.truncated ? l.cursor : undefined;
    } while (cursor);
  }

  // Files under orders/<ref>/ whose ref has no D1 row (uploaded, then the INSERT never happened).
  async function sweepOrphans(env, t) {
    const known = new Map();
    let cursor, n = 0;
    do {
      const l = await env.ORDERS.list({ prefix: 'orders/', cursor });
      const gone = [];
      for (const obj of l.objects) {
        const ref = obj.key.split('/')[1];
        if (!known.has(ref)) known.set(ref, Boolean(await env.DB.prepare('SELECT 1 FROM orders WHERE ref = ?').bind(ref).first()));
        if (!known.get(ref) && obj.uploaded.getTime() < t - ORPHAN_AGE) gone.push(obj.key);
      }
      if (gone.length) await env.ORDERS.delete(gone);
      n += gone.length;
      cursor = l.truncated ? l.cursor : undefined;
    } while (cursor);
    return n;
  }

  // One email to support@ with the steps the Worker cannot do. Refs only, no personal data.
  async function sendTodo(env, todo) {
    if (!todo.length) return false;
    const text = [
      'The daily clean-up deleted order data in Cloudflare. Now do these by hand:',
      '',
      ...todo.flatMap(({ ref, why, steps }) => [`${ref} (${why}):`, ...(steps || HAND_STEPS)(ref).map((s) => '  - ' + s), '']),
    ].join('\n');
    await getMailer(env).send({ subject: `Order clean-up: ${todo.length} order${todo.length > 1 ? 's' : ''} to finish by hand`, text, id: 'cleanup-' + now() });
    return true;
  }

  // Silent buyers, 6 months after the preview. The Worker cannot email buyers, so support@ gets a to-do.
  // Refs only. The close date is counted from this email, so close_todo_at is set only after it is sent.
  async function sendClosingTodo(env, rows) {
    if (!rows.length) return false;
    const t = now();
    const ymd = (ms) => new Date(ms).toISOString().slice(0, 10);
    const refs = rows.map((r) => r.ref);
    const text = [
      `No reply for ${NO_REPLY_MONTHS} months after the preview. Send the closing email to each order below from Zoho`,
      '(reply to its order email) with this text:',
      '',
      `  "${CLOSING_EMAIL}"`,
      '',
      ...rows.map((r) => `${r.ref}${r.test ? ' (TEST)' : ''}: preview sent ${ymd(r.first_look_at)}`),
      '',
      `On ${ymd(t + CLOSE_AFTER_TODO_DAYS * DAY)} the daily clean-up closes these orders as closed_no_reply (no refund) and deletes their data.`,
      'If a buyer replies before then, change the status and the order stays open:',
      '  node tools/orders.mjs status <ref> ready   (buyer says OK)   or   status <ref> in_progress   (buyer wants changes)',
    ].join('\n');
    await getMailer(env).send({ subject: `Send the closing email from Zoho: ${refs.join(', ')}`, text, id: 'closing-' + t });
    for (const ref of refs) {
      await env.DB.prepare(`UPDATE orders SET close_todo_at = ?1, updated_at = ?1 WHERE ref = ?2 AND close_todo_at IS NULL`).bind(t, ref).run();
    }
    return true;
  }

  // Our-side delays (received / in_progress). Never auto-closed; the founder gets alerts on day 7 and 14.
  async function sendAlerts(env, rows) {
    if (!rows.length) return false;
    const t = now();
    const line = (r) => `${r.ref}${r.test ? ' (TEST)' : ''} (${r.status}, day ${r.day}): ` + (r.day >= ALERT_DAYS[1]
      ? `finish it or refund it (node tools/orders.mjs refund ${r.ref}).`
      : 'theme due.');
    const text = [
      'These theme orders are waiting on us. The clean-up never closes or deletes them.',
      '',
      ...rows.map(line),
    ].join('\n');
    const worst = Math.max(...rows.map((r) => r.day));
    await getMailer(env).send({ subject: `Theme orders waiting on us (day ${worst}): ${rows.map((r) => r.ref).join(', ')}`, text, id: 'alerts-' + t });
    for (const r of rows) {
      const set = r.day >= ALERT_DAYS[1] ? 'alert7_at = COALESCE(alert7_at, ?1), alert14_at = ?1' : 'alert7_at = ?1';
      await env.DB.prepare(`UPDATE orders SET ${set} WHERE ref = ?2`).bind(t, r.ref).run();
    }
    return true;
  }

  async function daily(env) {
    let refunded = [];
    try { refunded = await refunds(env); } catch (err) { console.error('refunds failed', err && err.message); }
    const done = await deletions(env);
    const todo = [...refunded.map((ref) => ({ ref, why: 'refunded by Google Play; data deleted' })), ...done.todo];
    console.log('refunds wiped', refunded.length, 'deleted', JSON.stringify({ ...done, todo: todo.length, closeTodo: done.closeTodo.length, alerts: done.alerts.length }));
    try { await sendTodo(env, todo); } catch (err) { console.error('clean-up email failed', err && err.message); }
    // A failed send is retried the next day: nothing is marked until the email goes out.
    try { await sendClosingTodo(env, done.closeTodo); } catch (err) { console.error('closing to-do email failed', err && err.message); }
    try { await sendAlerts(env, done.alerts); } catch (err) { console.error('alert email failed', err && err.message); }
    return todo;
  }

  async function scheduled(controller, env) {
    if (controller.cron === '30 1 * * *') await daily(env);
    await retries(env);
  }

  return { fetch: fetchHandler, scheduled, _jobs: { retries, refunds, deletions, daily } };
}

const app = makeApp();
export default { fetch: app.fetch, scheduled: app.scheduled };
