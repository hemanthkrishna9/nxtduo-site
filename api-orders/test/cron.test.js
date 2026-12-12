import { env } from 'cloudflare:test';
import { describe, it, expect } from 'vitest';
import { setup, brief, post, JPEG, token } from './helpers.js';
import { makeApp, ORPHAN_AGE } from '../src/index.js';
import { mockPlay } from '../src/play.js';
import { DAY } from '../src/util.js';

const row = (ref) => env.DB.prepare('SELECT * FROM orders WHERE ref = ?').bind(ref).first();
const T0 = Date.UTC(2026, 11, 12);

async function newOrder(s, over = {}, photos = [JPEG, JPEG]) {
  const res = await post(s.app, brief(over, photos));
  return (await res.json()).ref;
}
async function addPack(ref, at) {
  await env.ORDERS.put(`orders/${ref}/pack.zip`, 'PK');
  await env.DB.prepare(`UPDATE orders SET status='ready', ready_at=?1, pack_key=?2, pack_sha256='x', pack_uploaded_at=?1 WHERE ref=?3`)
    .bind(at, `orders/${ref}/pack.zip`, ref).run();
}

const PERSONAL = ['name', 'email', 'mobile', 'idea', 'mood', 'who', 'theme_name', 'consent_at', 'pack_key', 'preview_key'];

describe('daily cron: refunds Play reports', () => {
  it('wipe at once: files, brief and personal data go; payment record, test flag and code hash stay', async () => {
    const s = setup({ now: T0 });
    const tok = token('test-');
    const ref = await newOrder(s, { purchaseToken: tok });
    await env.ORDERS.put(`orders/${ref}/preview.mp4`, 'video');
    await env.DB.prepare('UPDATE orders SET preview_key = ? WHERE ref = ?').bind(`orders/${ref}/preview.mp4`, ref).run();
    const hash = (await row(ref)).recovery_hash;
    const app = makeApp({ play: mockPlay({ MOCK_VOIDED: `unrelated-token,${tok}` }), mailer: { async send() {} }, now: () => T0 + DAY });
    expect(await app._jobs.refunds(env)).toEqual([ref]);
    const r = await row(ref);
    expect(r.status).toBe('refunded');
    expect(r.wiped_at).toBe(T0 + DAY); // the same day, not 30 days later
    expect((await env.ORDERS.list({ prefix: `orders/${ref}/` })).objects).toHaveLength(0);
    for (const k of PERSONAL) expect(r[k], k).toBeNull();
    expect(r.purchase_token).toBeNull();
    expect([r.play_order_id, r.amount_micros, r.currency, r.created_at]).toEqual([`GPA.MOCK-${tok.slice(-8)}`, 999000000, 'INR', T0]);
    expect([r.test, r.recovery_hash]).toEqual([1, hash]); // Fury default 3
    expect(await app._jobs.refunds(env)).toEqual([]); // no double wipe
  });
  it('the daily run emails support@ the hand steps (Zoho, ChatGPT, local folder), refs only', async () => {
    const s = setup({ now: T0 });
    const tok = token();
    const ref = await newOrder(s, { purchaseToken: tok });
    const mails = [];
    const app = makeApp({ play: mockPlay({ MOCK_VOIDED: tok }), mailer: { async send(m) { mails.push(m); } }, now: () => T0 + DAY });
    const todo = await app._jobs.daily(env);
    expect(todo.map((x) => x.ref)).toEqual([ref]);
    expect(mails).toHaveLength(1);
    expect(mails[0].subject).toMatch(/clean-up: 1 order/);
    expect(mails[0].text).toContain(ref);
    expect(mails[0].text).toMatch(/order emails for .* in Zoho/);
    expect(mails[0].text).toMatch(/ChatGPT/);
    expect(mails[0].text).toContain(`~/NxtDuo-orders/${ref}`);
    expect(mails[0].text).not.toMatch(/Asha|asha@|9876543210|beach/i);
    // Nothing to do: no email.
    await app._jobs.daily(env);
    expect(mails).toHaveLength(1);
  });
});

describe('daily cron: deletion rules', () => {
  it('photos 30 days after ready; pack 90 days after ready; name/email/mobile 1 year after ready', async () => {
    const s = setup({ now: T0 });
    const ref = await newOrder(s);
    await addPack(ref, T0);
    await env.ORDERS.put(`orders/${ref}/preview.mp4`, 'video');
    await env.DB.prepare('UPDATE orders SET preview_key = ? WHERE ref = ?').bind(`orders/${ref}/preview.mp4`, ref).run();
    const at = (d) => makeApp({ play: mockPlay(), mailer: { async send() {} }, now: () => T0 + d * DAY });

    await at(29)._jobs.deletions(env);
    expect(await env.ORDERS.get(`orders/${ref}/photo-1.jpg`)).not.toBeNull();
    expect(await env.ORDERS.get(`orders/${ref}/preview.mp4`)).not.toBeNull();

    await at(31)._jobs.deletions(env);
    expect(await env.ORDERS.get(`orders/${ref}/photo-1.jpg`)).toBeNull();
    expect(await env.ORDERS.get(`orders/${ref}/photo-2.jpg`)).toBeNull();
    expect(await env.ORDERS.get(`orders/${ref}/preview.mp4`)).toBeNull(); // preview goes with the photos
    expect((await row(ref)).preview_key).toBeNull();
    expect(await env.ORDERS.get(`orders/${ref}/pack.zip`)).not.toBeNull();
    expect((await row(ref)).photos_deleted_at).toBeTypeOf('number');

    await at(91)._jobs.deletions(env);
    expect(await env.ORDERS.get(`orders/${ref}/pack.zip`)).toBeNull();
    expect((await row(ref)).email).toBe('asha@example.com');

    await at(366)._jobs.deletions(env);
    const r = await row(ref);
    expect([r.name, r.email, r.mobile]).toEqual([null, null, null]);
    expect(r.idea).toBeTruthy(); // the brief itself is kept for the order record
  });
  it('a refunded order that is somehow not wiped is wiped on the next run (no 30-day wait)', async () => {
    const s = setup({ now: T0 });
    const ref = await newOrder(s);
    await env.DB.prepare(`UPDATE orders SET status='refunded', refunded_at=? WHERE ref=?`).bind(T0, ref).run();
    const done = await makeApp({ play: mockPlay(), mailer: { async send() {} }, now: () => T0 + DAY })._jobs.deletions(env);
    expect(done.wiped).toBe(1);
    const r = await row(ref);
    expect((await env.ORDERS.list({ prefix: `orders/${ref}/` })).objects).toHaveLength(0);
    expect([r.status, r.refunded_at, r.amount_micros, r.wiped_at]).toEqual(['refunded', T0, 999000000, T0 + DAY]);
    for (const k of PERSONAL) expect(r[k], k).toBeNull();
  });
  for (const status of ['received', 'in_progress', 'first_look']) {
    it(`unfinished order (${status}) with no activity for 30 days: data wiped, payment record kept`, async () => {
      const s = setup({ now: T0 });
      const ref = await newOrder(s);
      await env.ORDERS.put(`orders/${ref}/preview.mp4`, 'video');
      await env.ORDERS.put(`orders/${ref}/pack.zip`, 'PK');
      await env.DB.prepare(`UPDATE orders SET status = ?, preview_key = ?, pack_key = ? WHERE ref = ?`)
        .bind(status, `orders/${ref}/preview.mp4`, `orders/${ref}/pack.zip`, ref).run();
      const at = (d) => makeApp({ play: mockPlay(), mailer: { async send() {} }, now: () => T0 + d * DAY });
      expect((await at(29)._jobs.deletions(env)).unfinished).toBe(0);
      expect((await row(ref)).email).toBe('asha@example.com');
      const done = await at(31)._jobs.deletions(env);
      // first_look = preview sent, buyer silent: closed_no_reply, no refund (founder 12 Dec).
      const closed = status === 'first_look';
      expect([done.unfinished, done.noReply]).toEqual(closed ? [0, 1] : [1, 0]);
      expect(done.todo.find((x) => x.ref === ref).why).not.toMatch(/refund/i);
      expect(done.todo.map((x) => x.ref)).toContain(ref);
      const r = await row(ref);
      expect((await env.ORDERS.list({ prefix: `orders/${ref}/` })).objects).toHaveLength(0);
      for (const k of PERSONAL) expect(r[k], k).toBeNull();
      expect([r.status, r.amount_micros, r.created_at, r.wiped_at, r.refunded_at])
        .toEqual([closed ? 'closed_no_reply' : status, 999000000, T0, T0 + 31 * DAY, null]);
      expect(r.play_order_id).toBeTruthy();
      expect(r.purchase_token).toBeTruthy(); // so a later Play refund still finds it
      const again = await at(32)._jobs.deletions(env); // once only
      expect([again.unfinished, again.noReply]).toEqual([0, 0]);
    });
  }
  it('activity (status, preview, pack) restarts the 30 days', async () => {
    const s = setup({ now: T0 });
    const ref = await newOrder(s);
    await env.DB.prepare(`UPDATE orders SET status = 'in_progress', activity_at = ? WHERE ref = ?`).bind(T0 + 20 * DAY, ref).run();
    const at = (d) => makeApp({ play: mockPlay(), mailer: { async send() {} }, now: () => T0 + d * DAY });
    expect((await at(45)._jobs.deletions(env)).unfinished).toBe(0);
    expect((await row(ref)).email).toBe('asha@example.com');
    expect((await at(51)._jobs.deletions(env)).unfinished).toBe(1);
  });
  it('closed_no_reply: the operator email lists the hand steps and never says "refund"', async () => {
    const s = setup({ now: T0 });
    const ref = await newOrder(s);
    await env.DB.prepare(`UPDATE orders SET status = 'first_look' WHERE ref = ?`).bind(ref).run();
    const mails = [];
    await makeApp({ play: mockPlay(), mailer: { async send(m) { mails.push(m); } }, now: () => T0 + 31 * DAY })._jobs.daily(env);
    const m = mails.find((x) => x.subject.startsWith('Order clean-up'));
    expect(m.text).toContain(`${ref} (no reply 30 days after the preview; order closed (closed_no_reply), data deleted)`);
    expect(m.text).toContain('Delete the order emails');
    expect(`${m.subject} ${m.text}`).not.toMatch(/refund/i);
  });
  it('a Play refund on a closed_no_reply order still marks it refunded', async () => {
    const s = setup({ now: T0 });
    const tok = token();
    const ref = await newOrder(s, { purchaseToken: tok });
    await env.DB.prepare(`UPDATE orders SET status = 'first_look' WHERE ref = ?`).bind(ref).run();
    await makeApp({ play: mockPlay(), mailer: { async send() {} }, now: () => T0 + 31 * DAY })._jobs.deletions(env);
    expect((await row(ref)).status).toBe('closed_no_reply');
    const app = makeApp({ play: mockPlay({ MOCK_VOIDED: tok }), mailer: { async send() {} }, now: () => T0 + 40 * DAY });
    expect(await app._jobs.refunds(env)).toEqual([ref]);
    expect((await row(ref)).status).toBe('refunded');
  });
  it('a wiped unfinished order sends no order email on retry', async () => {
    const s = setup({ now: T0, mailFails: true });
    const ref = await newOrder(s);
    expect((await row(ref)).email_status).toBe('pending');
    const mails = [];
    await makeApp({ play: mockPlay(), mailer: { async send() {} }, now: () => T0 + 31 * DAY })._jobs.deletions(env);
    await makeApp({ play: mockPlay(), mailer: { async send(m) { mails.push(m); } }, now: () => T0 + 31 * DAY })._jobs.retries(env);
    expect(mails).toHaveLength(0);
  });
  it('a Play refund on a wiped unfinished order still marks it refunded', async () => {
    const s = setup({ now: T0 });
    const tok = token();
    const ref = await newOrder(s, { purchaseToken: tok });
    await makeApp({ play: mockPlay(), mailer: { async send() {} }, now: () => T0 + 31 * DAY })._jobs.deletions(env);
    const app = makeApp({ play: mockPlay({ MOCK_VOIDED: tok }), mailer: { async send() {} }, now: () => T0 + 40 * DAY });
    expect(await app._jobs.refunds(env)).toEqual([ref]);
    expect((await row(ref)).status).toBe('refunded');
  });
});

describe('daily cron: orphan files (upload done, no D1 row)', () => {
  it('deletes files under a ref with no row once they are older than an hour; keeps real orders', async () => {
    const s = setup({ now: Date.now() });
    const ref = await newOrder(s);
    await env.ORDERS.put('orders/NX-ZZZZ/photo-1.jpg', 'orphan');
    await env.ORDERS.put('orders/NX-ZZZZ/photo-2.jpg', 'orphan');
    const at = (ms) => makeApp({ play: mockPlay(), mailer: { async send() {} }, now: () => Date.now() + ms });
    expect((await at(0)._jobs.deletions(env)).orphans).toBe(0); // may be a POST still running
    expect(await env.ORDERS.get('orders/NX-ZZZZ/photo-1.jpg')).not.toBeNull();
    expect((await at(ORPHAN_AGE + 60_000)._jobs.deletions(env)).orphans).toBe(2);
    expect((await env.ORDERS.list({ prefix: 'orders/NX-ZZZZ/' })).objects).toHaveLength(0);
    expect(await env.ORDERS.get(`orders/${ref}/photo-1.jpg`)).not.toBeNull();
  });
});
