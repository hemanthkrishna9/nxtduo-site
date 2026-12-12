// NxtLauncher custom theme order API (T-20261212-CT2).
// Routes (under /api/nxtlauncher):
//   POST /orders               multipart brief + Play purchase token -> 201 {ref, recoveryCode, status}
//   GET  /orders/{ref}         header X-Recovery-Code -> {status, packSha256?}
//   GET  /orders/{ref}/pack    header X-Recovery-Code -> zip stream
// Cron: email/consume/amount retries (hourly); Play refunds + deletion rules (daily).
// Status: received -> in_progress -> first_look (preview video sent) -> ready (buyer said OK; pack
// downloadable) or refunded (tools/orders.mjs refund wipes the order at once, see wipe.js).
import { json, newRef, recoveryCodeFor, recoveryHash, normalizeCode, ipKey, timingSafeEqualHex, REF_RE, DAY } from './util.js';
import { validateOrder, MAX_BODY_BYTES } from './validate.js';
import { playFor } from './play.js';
import { mailerFor, buildOrderEmail } from './mail.js';
import { WIPE_SET, orderFiles } from './wipe.js';

const PREFIX = '/api/nxtlauncher';
export const LIMITS = {
  postPerIpHour: 10,
  wrongCodePerRefHour: 5,
  wrongCodePerIpHour: 20,
};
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
           app_version, locale, recovery_hash, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, 'received', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).bind(
        ref, o.purchaseToken, p.orderId || null, o.orderId, test, o.mood, o.idea, o.who,
        o.name, o.email, o.mobile, o.themeName, o.consentGiven ? 1 : 0, o.consentGiven ? t : null,
        JSON.stringify(keys), keys.length, o.appVersion, o.locale, await recoveryHash(env, code), t, t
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
    // A refunded order is wiped: never send its (empty) brief.
    if (!o || o.email_status === 'sent' || o.status === 'refunded') return true;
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
    if ((await peek(env, 'code-ref:' + ref)) >= LIMITS.wrongCodePerRefHour ||
        (await peek(env, 'code-ip:' + ip)) >= LIMITS.wrongCodePerIpHour) {
      return json({ error: 'rate_limited' }, 429, { 'Retry-After': '3600' });
    }
    const o = REF_RE.test(ref)
      ? await env.DB.prepare('SELECT ref, status, recovery_hash, pack_key, pack_sha256, pack_size, pack_deleted_at FROM orders WHERE ref = ?').bind(ref).first()
      : null;
    if (!o || !timingSafeEqualHex(o.recovery_hash, await recoveryHash(env, code))) {
      await bump(env, 'code-ref:' + ref);
      await bump(env, 'code-ip:' + ip);
      return json({ error: 'not_found' }, 404); // same answer for unknown ref and wrong code
    }
    const packReady = o.status === 'ready' && o.pack_key && !o.pack_deleted_at;
    if (!wantPack) return json({ status: o.status, ...(packReady ? { packSha256: o.pack_sha256 } : {}) });

    if (o.status === 'refunded') return json({ error: 'refunded' }, 410);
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
    const toEmail = await env.DB.prepare(`SELECT ref FROM orders WHERE email_status = 'pending' AND status != 'refunded'`).all();
    for (const r of toEmail.results) await emailOne(env, r.ref);
    const noAmount = await env.DB.prepare(
      'SELECT ref, play_order_id FROM orders WHERE amount_micros IS NULL AND play_order_id IS NOT NULL AND created_at > ?'
    ).bind(now() - 30 * DAY).all();
    for (const r of noAmount.results) await amountOne(env, play, r.ref, r.play_order_id);
  }

  async function refunds(env) {
    const voided = await getPlay(env, '').listVoided(now() - 30 * DAY);
    let marked = 0;
    for (const v of voided) {
      const r = await env.DB.prepare(
        `UPDATE orders SET status = 'refunded', refunded_at = ?, updated_at = ? WHERE purchase_token = ? AND status != 'refunded'`
      ).bind(Number(v.voidedTimeMillis) || now(), now(), v.purchaseToken).run();
      marked += r.meta.changes || 0;
    }
    return marked;
  }

  async function deletions(env) {
    const t = now();
    const done = { photos: 0, packs: 0, wiped: 0, personal: 0 };
    // Photos and the preview video (it shows the photos): 30 days after ready.
    const ph = await env.DB.prepare(
      `SELECT ref, photo_keys, preview_key FROM orders WHERE photos_deleted_at IS NULL
         AND (photo_count > 0 OR preview_key IS NOT NULL) AND ready_at IS NOT NULL AND ready_at < ?`
    ).bind(t - 30 * DAY).all();
    for (const r of ph.results) {
      const keys = orderFiles({ photo_keys: r.photo_keys, preview_key: r.preview_key });
      if (keys.length) await env.ORDERS.delete(keys);
      await env.DB.prepare(`UPDATE orders SET photos_deleted_at = ?, photo_keys = '[]', preview_key = NULL, updated_at = ? WHERE ref = ?`).bind(t, t, r.ref).run();
      done.photos++;
    }
    // Pack (it contains the photos): 90 days after ready.
    const pk = await env.DB.prepare(
      'SELECT ref, pack_key FROM orders WHERE pack_key IS NOT NULL AND pack_deleted_at IS NULL AND ready_at IS NOT NULL AND ready_at < ?'
    ).bind(t - 90 * DAY).all();
    for (const r of pk.results) {
      await env.ORDERS.delete(r.pack_key);
      await env.DB.prepare('UPDATE orders SET pack_deleted_at = ?, updated_at = ? WHERE ref = ?').bind(t, t, r.ref).run();
      done.packs++;
    }
    // Refunds Play reported (not wiped by tools/orders.mjs refund): wipe 30 days after the refund,
    // keeping only the payment record.
    const old = await env.DB.prepare(
      `SELECT ref FROM orders WHERE status = 'refunded' AND wiped_at IS NULL AND refunded_at < ?`
    ).bind(t - 30 * DAY).all();
    for (const r of old.results) {
      await deletePrefix(env, `orders/${r.ref}/`);
      await env.DB.prepare(`UPDATE orders SET ${WIPE_SET} WHERE ref = ?2`).bind(t, r.ref).run();
      done.wiped++;
    }
    // Name, email, mobile: 1 year after ready.
    const pers = await env.DB.prepare(
      `UPDATE orders SET name = NULL, email = NULL, mobile = NULL, personal_deleted_at = ?1, updated_at = ?1
         WHERE personal_deleted_at IS NULL AND ready_at IS NOT NULL AND ready_at < ?2`
    ).bind(t, t - 365 * DAY).run();
    done.personal = pers.meta.changes || 0;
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

  async function scheduled(controller, env) {
    const daily = controller.cron === '30 1 * * *';
    if (daily) {
      try { console.log('refunds marked', await refunds(env)); } catch (err) { console.error('refunds failed', err && err.message); }
      console.log('deleted', JSON.stringify(await deletions(env)));
    }
    await retries(env);
  }

  return { fetch: fetchHandler, scheduled, _jobs: { retries, refunds, deletions } };
}

const app = makeApp();
export default { fetch: app.fetch, scheduled: app.scheduled };
