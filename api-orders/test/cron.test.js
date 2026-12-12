import { env } from 'cloudflare:test';
import { describe, it, expect } from 'vitest';
import { setup, brief, post, JPEG, token } from './helpers.js';
import { makeApp } from '../src/index.js';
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

describe('daily cron: refunds', () => {
  it('marks orders refunded from the Play voided purchases list', async () => {
    const s = setup({ now: T0 });
    const tok = token();
    const ref = await newOrder(s, { purchaseToken: tok }, []);
    const app = makeApp({ play: mockPlay({ MOCK_VOIDED: `unrelated-token,${tok}` }), mailer: { async send() {} }, now: () => T0 + DAY });
    expect(await app._jobs.refunds(env)).toBe(1);
    expect((await row(ref)).status).toBe('refunded');
    expect(await app._jobs.refunds(env)).toBe(0); // no double marking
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
  it('a refund Play reported is wiped 30 days later, keeping only the payment record', async () => {
    const s = setup({ now: T0 });
    const ref = await newOrder(s);
    await env.DB.prepare(`UPDATE orders SET status='refunded', refunded_at=? WHERE ref=?`).bind(T0, ref).run();
    const at = (d) => makeApp({ play: mockPlay(), mailer: { async send() {} }, now: () => T0 + d * DAY });
    await at(29)._jobs.deletions(env);
    expect(await row(ref)).not.toBeNull();
    expect((await row(ref)).email).toBe('asha@example.com');
    await at(31)._jobs.deletions(env);
    const r = await row(ref);
    expect((await env.ORDERS.list({ prefix: `orders/${ref}/` })).objects).toHaveLength(0);
    expect([r.status, r.refunded_at, r.amount_micros, r.wiped_at]).toEqual(['refunded', T0, 999000000, T0 + 31 * DAY]);
    expect([r.name, r.email, r.mobile, r.idea, r.mood, r.purchase_token]).toEqual([null, null, null, null, null, null]);
    expect(r.play_order_id).toBeTruthy();
  });
  it('open orders (not ready, not refunded) are not touched', async () => {
    const s = setup({ now: T0 });
    const ref = await newOrder(s);
    await makeApp({ play: mockPlay(), mailer: { async send() {} }, now: () => T0 + 400 * DAY })._jobs.deletions(env);
    expect(await env.ORDERS.get(`orders/${ref}/photo-1.jpg`)).not.toBeNull();
    expect((await row(ref)).email).toBe('asha@example.com');
  });
});
