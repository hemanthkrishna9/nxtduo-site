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
});

// Founder decision 12 Dec (final): wait for silent buyers; never auto-close our own delays.
const clock = (mails = [], fail = false) => (d) =>
  makeApp({ play: mockPlay(), mailer: { async send(m) { if (fail) throw new Error('smtp down'); mails.push(m); } }, now: () => T0 + d * DAY });
async function firstLook(ref, at) {
  await env.ORDERS.put(`orders/${ref}/preview.mp4`, 'video');
  await env.ORDERS.put(`orders/${ref}/pack.zip`, 'PK');
  await env.DB.prepare(`UPDATE orders SET status = 'first_look', first_look_at = ?1, activity_at = ?1, preview_key = ?2, pack_key = ?3 WHERE ref = ?4`)
    .bind(at, `orders/${ref}/preview.mp4`, `orders/${ref}/pack.zip`, ref).run();
}
const SIX_MONTHS = Date.UTC(2027, 5, 12) - T0; // 12 Dec 2026 -> 12 Jun 2027

describe('daily cron: our-side delays (received / in_progress)', () => {
  for (const status of ['received', 'in_progress']) {
    it(`${status}: never closed or wiped; one alert on day 7 (theme due) and one on day 14 (finish or refund)`, async () => {
      const s = setup({ now: T0 });
      const ref = await newOrder(s);
      await env.DB.prepare('UPDATE orders SET status = ? WHERE ref = ?').bind(status, ref).run();
      const mails = [];
      const at = clock(mails);
      const alerts = () => mails.filter((m) => m.subject.startsWith('Theme orders waiting on us'));
      await at(6.9)._jobs.daily(env);
      expect(alerts()).toHaveLength(0);
      await at(7.1)._jobs.daily(env);
      expect(alerts()).toHaveLength(1);
      expect(alerts()[0].text).toContain(`${ref} (${status}, day 7): theme due.`);
      await at(8)._jobs.daily(env);
      expect(alerts()).toHaveLength(1); // once only
      await at(14.1)._jobs.daily(env);
      expect(alerts()).toHaveLength(2);
      expect(alerts()[1].text).toContain(`${ref} (${status}, day 14): finish it or refund it (node tools/orders.mjs refund ${ref}).`);
      for (const d of [15, 60, 400]) await at(d)._jobs.daily(env);
      expect(alerts()).toHaveLength(2);
      const r = await row(ref);
      expect([r.status, r.wiped_at, r.email]).toEqual([status, null, 'asha@example.com']);
      expect(await env.ORDERS.get(`orders/${ref}/photo-1.jpg`)).not.toBeNull();
      expect(mails.map((m) => m.text).join('\n')).not.toMatch(/Asha|asha@|9876543210|beach/i);
    });
  }
  it('first seen after day 14 (cron was down): only the day-14 alert, both marked', async () => {
    const s = setup({ now: T0 });
    const ref = await newOrder(s);
    const mails = [];
    await clock(mails)(20)._jobs.daily(env);
    expect(mails).toHaveLength(1);
    expect(mails[0].text).toContain(`${ref} (received, day 14)`);
    await clock(mails)(21)._jobs.daily(env);
    expect(mails).toHaveLength(1);
  });
  it('a failed alert email is sent again the next day', async () => {
    const s = setup({ now: T0 });
    const ref = await newOrder(s);
    await clock([], true)(8)._jobs.daily(env);
    expect((await row(ref)).alert7_at).toBeNull();
    const mails = [];
    await clock(mails)(9)._jobs.daily(env);
    expect(mails[0].text).toContain(`${ref} (received, day 7)`);
  });
});

describe('daily cron: waiting for the buyer after the preview (first_look)', () => {
  it('original photos go 30 days after the preview; preview, pack and contact details stay', async () => {
    const s = setup({ now: T0 });
    const ref = await newOrder(s);
    await firstLook(ref, T0 + 2 * DAY);
    const mails = [];
    const at = clock(mails);
    expect((await at(31.9)._jobs.deletions(env)).previewPhotos).toBe(0);
    expect(await env.ORDERS.get(`orders/${ref}/photo-1.jpg`)).not.toBeNull();
    await at(32.1)._jobs.daily(env);
    expect(await env.ORDERS.get(`orders/${ref}/photo-1.jpg`)).toBeNull();
    expect(await env.ORDERS.get(`orders/${ref}/photo-2.jpg`)).toBeNull();
    expect(await env.ORDERS.get(`orders/${ref}/preview.mp4`)).not.toBeNull();
    expect(await env.ORDERS.get(`orders/${ref}/pack.zip`)).not.toBeNull();
    const r = await row(ref);
    expect([r.status, r.photo_keys, r.email, r.name, r.preview_key, r.wiped_at]).toEqual(['first_look', '[]', 'asha@example.com', 'Asha', `orders/${ref}/preview.mp4`, null]);
    const m = mails.find((x) => x.subject.startsWith('Order clean-up'));
    expect(m.text).toContain(`${ref} (original photos deleted 30 days after the preview; still waiting for the buyer)`);
    expect(m.text).toContain('Keep the Zoho order emails');
    expect(m.text).not.toContain('Delete the order emails');
    // Still waiting at 5 months: nothing else happens.
    await at(150)._jobs.daily(env);
    expect((await row(ref)).status).toBe('first_look');
  });
  it('6 months after the preview: closing to-do to support@, then closed_no_reply 7 days later, no refund', async () => {
    const s = setup({ now: T0 });
    const ref = await newOrder(s);
    await firstLook(ref, T0);
    const mails = [];
    const at = clock(mails);
    const six = SIX_MONTHS / DAY;
    await at(six - 0.1)._jobs.daily(env);
    expect(mails.filter((m) => m.subject.startsWith('Send the closing email'))).toHaveLength(0);
    await at(six + 0.1)._jobs.daily(env);
    const todo = mails.filter((m) => m.subject.startsWith('Send the closing email'));
    expect(todo).toHaveLength(1);
    expect(todo[0].subject).toBe(`Send the closing email from Zoho: ${ref}`);
    expect(todo[0].text).toContain('"We did not hear from you, so we are closing this order."');
    expect(todo[0].text).toContain(`${ref}: preview sent 2026-12-12`);
    expect(todo[0].text).toContain('On 2027-06-19 the daily clean-up closes these orders as closed_no_reply');
    expect(todo[0].text).not.toMatch(/Asha|asha@|9876543210|beach/i);
    expect((await row(ref)).close_todo_at).toBe(T0 + (six + 0.1) * DAY);
    await at(six + 1)._jobs.daily(env);
    expect(mails.filter((m) => m.subject.startsWith('Send the closing email'))).toHaveLength(1); // once only
    expect((await at(six + 7)._jobs.deletions(env)).closed).toBe(0); // not yet 7 days
    expect((await row(ref)).email).toBe('asha@example.com');
    mails.length = 0;
    await at(six + 7.2)._jobs.daily(env);
    const r = await row(ref);
    expect([r.status, r.refunded_at, r.amount_micros]).toEqual(['closed_no_reply', null, 999000000]);
    expect(r.purchase_token).toBeTruthy(); // a later Play refund still finds it
    for (const k of PERSONAL) expect(r[k], k).toBeNull();
    expect((await env.ORDERS.list({ prefix: `orders/${ref}/` })).objects).toHaveLength(0);
    const m = mails.find((x) => x.subject.startsWith('Order clean-up'));
    expect(m.text).toContain(`${ref} (no reply 6 months after the preview; order closed (closed_no_reply), data deleted)`);
    expect(m.text).toContain('Delete the order emails');
    expect(`${m.subject} ${m.text}`).not.toMatch(/refund/i);
  });
  it('the buyer replies within the 7 days (status changed): the order is not closed', async () => {
    const s = setup({ now: T0 });
    const ref = await newOrder(s);
    await firstLook(ref, T0);
    const at = clock();
    const six = SIX_MONTHS / DAY;
    await at(six + 0.1)._jobs.daily(env);
    // What `tools/orders.mjs status <ref> ready` does to these columns.
    await env.DB.prepare(`UPDATE orders SET status = 'ready', ready_at = ?1, close_todo_at = NULL WHERE ref = ?2`).bind(T0 + (six + 2) * DAY, ref).run();
    await at(six + 8)._jobs.daily(env);
    const r = await row(ref);
    expect([r.status, r.wiped_at]).toEqual(['ready', null]);
    expect(await env.ORDERS.get(`orders/${ref}/pack.zip`)).not.toBeNull();
  });
  it('a failed closing to-do email does not start the 7 days; it is sent the next day', async () => {
    const s = setup({ now: T0 });
    const ref = await newOrder(s);
    await firstLook(ref, T0);
    const six = SIX_MONTHS / DAY;
    await clock([], true)(six + 0.1)._jobs.daily(env);
    expect((await row(ref)).close_todo_at).toBeNull();
    await clock()(six + 30)._jobs.deletions(env);
    expect((await row(ref)).status).toBe('first_look'); // never closed without the to-do
    const mails = [];
    await clock(mails)(six + 31)._jobs.daily(env);
    expect(mails.some((m) => m.subject === `Send the closing email from Zoho: ${ref}`)).toBe(true);
  });
  it('preview photos gone early, then ready: the preview still goes 30 days after ready', async () => {
    const s = setup({ now: T0 });
    const ref = await newOrder(s);
    await firstLook(ref, T0);
    await clock()(31)._jobs.deletions(env);
    await env.DB.prepare(`UPDATE orders SET status = 'ready', ready_at = ? WHERE ref = ?`).bind(T0 + 40 * DAY, ref).run();
    await clock()(69)._jobs.deletions(env);
    expect(await env.ORDERS.get(`orders/${ref}/preview.mp4`)).not.toBeNull();
    expect((await clock()(71)._jobs.deletions(env)).photos).toBe(1);
    expect(await env.ORDERS.get(`orders/${ref}/preview.mp4`)).toBeNull();
    expect(await env.ORDERS.get(`orders/${ref}/pack.zip`)).not.toBeNull();
    expect((await row(ref)).photos_deleted_at).toBe(T0 + 31 * DAY); // first deletion date kept
  });
  it('a Play refund on a closed_no_reply order still marks it refunded', async () => {
    const s = setup({ now: T0 });
    const tok = token();
    const ref = await newOrder(s, { purchaseToken: tok });
    await firstLook(ref, T0);
    await env.DB.prepare(`UPDATE orders SET close_todo_at = ? WHERE ref = ?`).bind(T0 + 180 * DAY, ref).run();
    await clock()(188)._jobs.deletions(env);
    expect((await row(ref)).status).toBe('closed_no_reply');
    const app = makeApp({ play: mockPlay({ MOCK_VOIDED: tok }), mailer: { async send() {} }, now: () => T0 + 190 * DAY });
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
