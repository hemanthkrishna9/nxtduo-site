import { env } from 'cloudflare:test';
import { describe, it, expect } from 'vitest';
import { setup, brief, post, get, JPEG, token } from './helpers.js';
import { makeApp, LIMITS } from '../src/index.js';
import { mockPlay } from '../src/play.js';
import { WIPE_SET, orderFiles } from '../src/wipe.js';

const row = (ref) => env.DB.prepare('SELECT * FROM orders WHERE ref = ?').bind(ref).first();

describe('POST /orders: Play checks and idempotency', () => {
  it('same purchase token again returns the same ref and code, no second order or email', async () => {
    const s = setup();
    const tok = token();
    const a = await (await post(s.app, brief({ purchaseToken: tok }, [JPEG]))).json();
    const r2 = await post(s.app, brief({ purchaseToken: tok, name: 'Someone else' }, [JPEG, JPEG]));
    const b = await r2.json();
    expect(r2.status).toBe(201);
    expect(r2.headers.get('Idempotent-Replay')).toBe('true');
    expect(b).toEqual(a);
    const { results } = await env.DB.prepare('SELECT ref, name, photo_count FROM orders WHERE purchase_token = ?').bind(tok).all();
    expect(results).toEqual([{ ref: a.ref, name: 'Asha', photo_count: 1 }]);
    expect(s.mails).toHaveLength(1);
    expect(s.play.calls.filter((c) => c[0] === 'get')).toHaveLength(1);
  });
  it('a real (non-test) purchase is stored with test=0 and no TEST in the subject', async () => {
    const s = setup();
    const { ref } = await (await post(s.app, brief())).json();
    expect((await row(ref)).test).toBe(0);
    expect(s.mails[0].subject).toBe(`New theme order ${ref} — Family — Only me`);
  });
  it('unknown, pending, canceled and already-consumed purchases are refused', async () => {
    const s = setup();
    expect((await post(s.app, brief({ purchaseToken: token('invalid-') }))).status).toBe(402);
    const p = await post(s.app, brief({ purchaseToken: token('pending-') }));
    expect([p.status, (await p.json()).error]).toEqual([409, 'purchase_pending']);
    expect((await (await post(s.app, brief({ purchaseToken: token('canceled-') }))).json()).error).toBe('purchase_canceled');
    expect((await (await post(s.app, brief({ purchaseToken: token('consumed-') }))).json()).error).toBe('purchase_already_used');
    expect(s.play.calls.filter((c) => c[0] === 'consume')).toHaveLength(0);
  });
  it('order is kept when email fails; the cron sends it later', async () => {
    const failing = setup({ mailFails: true });
    const res = await post(failing.app, brief());
    expect(res.status).toBe(201);
    const { ref } = await res.json();
    expect((await row(ref)).email_status).toBe('pending');
    expect((await row(ref)).email_attempts).toBe(1);
    const ok = setup();
    await ok.app._jobs.retries(env);
    expect((await row(ref)).email_status).toBe('sent');
    expect(ok.mails.some((m) => m.subject.includes(ref))).toBe(true);
  });
  it('order is kept when consume fails; the cron consumes it later', async () => {
    const s = setup();
    const tok = token('consumefail-');
    const { ref } = await (await post(s.app, brief({ purchaseToken: tok }))).json();
    expect((await row(ref)).consumed_at).toBeNull();
    // Cron with a Play that now works and sees the purchase as consumed by the app.
    const later = makeApp({ play: { ...mockPlay(), async consume() { throw new Error('x'); }, async getPurchase() { return { purchaseState: 0, consumptionState: 1 }; } }, mailer: { async send() {} } });
    await later._jobs.retries(env);
    expect((await row(ref)).consumed_at).toBeTypeOf('number');
  });
  it('stores the amount paid from Play orders.get; the cron retries if Play fails', async () => {
    const s = setup();
    const { ref } = await (await post(s.app, brief())).json();
    expect([(await row(ref)).amount_micros, (await row(ref)).currency]).toEqual([999000000, 'INR']);
    const failing = makeApp({ play: mockPlay({ MOCK_ORDER_FAIL: '1' }), mailer: { async send() {} } });
    const r2 = await (await post(failing, brief())).json();
    expect(r2.ref).toBeTruthy(); // the order is still accepted
    expect((await row(r2.ref)).amount_micros).toBeNull();
    await s.app._jobs.retries(env);
    expect((await row(r2.ref)).amount_micros).toBe(999000000);
  });
  it('a refunded order with an unsent email is never emailed', async () => {
    const failing = setup({ mailFails: true });
    const { ref } = await (await post(failing.app, brief())).json();
    await env.DB.prepare(`UPDATE orders SET ${WIPE_SET} WHERE ref = ?2`).bind(Date.now(), ref).run();
    const ok = setup();
    await ok.app._jobs.retries(env);
    expect(ok.mails.some((m) => m.subject.includes(ref))).toBe(false);
  });
  it('rate limits POST per IP', async () => {
    const s = setup();
    let last;
    for (let i = 0; i <= LIMITS.postPerIpHour; i++) last = await post(s.app, brief({ mood: 'nope' }), { 'CF-Connecting-IP': '203.0.113.7' });
    expect(last.status).toBe(429);
  });
  it('refuses missing Content-Length, non-multipart and oversize bodies', async () => {
    const s = setup();
    const url = 'http://localhost/api/nxtlauncher/orders';
    expect((await s.app.fetch(new Request(url, { method: 'POST', body: '{}', headers: { 'Content-Type': 'application/json', 'Content-Length': '2' } }), env)).status).toBe(415);
    expect((await s.app.fetch(new Request(url, { method: 'POST', headers: { 'Content-Length': String(20e6), 'Content-Type': 'multipart/form-data; boundary=x' } }), env)).status).toBe(413);
  });
  it('mock Play is refused on every non-local host, workers.dev too', async () => {
    const { playFor } = await import('../src/play.js');
    for (const h of ['nxtduo.com', 'www.nxtduo.com', 'nxtduo-api-orders.someone.workers.dev', 'staging.example.com',
      'localhost.evil.com', '127.0.0.1.nip.io', '10.0.0.5', undefined]) {
      expect(() => playFor({ PLAY_MODE: 'mock' }, h), String(h)).toThrow(/only allowed on localhost/);
    }
    for (const h of ['localhost', 'api.localhost', '127.0.0.1', '[::1]', '']) {
      expect(() => playFor({ PLAY_MODE: 'mock' }, h), h).not.toThrow();
    }
  });
  it('a POST to a workers.dev host with PLAY_MODE=mock makes no order', async () => {
    const app = makeApp({ mailer: { async send() {} } }); // real playFor, env PLAY_MODE=mock
    const req = new Request('http://localhost/x', { method: 'POST', body: brief() });
    const body = await req.arrayBuffer();
    const res = await app.fetch(new Request('https://nxtduo-api-orders.x.workers.dev/api/nxtlauncher/orders', {
      method: 'POST', body, headers: { 'Content-Type': req.headers.get('Content-Type'), 'Content-Length': String(body.byteLength) },
    }), env);
    expect(res.status).toBe(500);
  });
});

describe('GET /orders/{ref} and /pack', () => {
  async function order(s) {
    return (await post(s.app, brief({}, [JPEG]))).json();
  }
  async function makeReady(ref, bytes = new TextEncoder().encode('PK\x03\x04 fake zip')) {
    const sha = [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))].map((b) => b.toString(16).padStart(2, '0')).join('');
    await env.ORDERS.put(`orders/${ref}/pack.zip`, bytes);
    await env.DB.prepare(`UPDATE orders SET status='ready', ready_at=?, pack_key=?, pack_sha256=?, pack_size=?, pack_uploaded_at=? WHERE ref=?`)
      .bind(Date.now(), `orders/${ref}/pack.zip`, sha, bytes.length, Date.now(), ref).run();
    return sha;
  }

  it('wrong or missing recovery code gets nothing; unknown ref looks the same', async () => {
    const s = setup();
    const { ref } = await order(s);
    expect((await get(s.app, ref)).status).toBe(401);
    const wrong = await get(s.app, ref, 'AAAAAAAA', '10.1.1.1');
    expect(wrong.status).toBe(404);
    expect(await wrong.json()).toEqual({ error: 'not_found' });
    expect((await get(s.app, 'NX-2222', 'AAAAAAAA', '10.1.1.2')).status).toBe(404);
    expect((await get(s.app, ref + '/pack', 'AAAAAAAA', '10.1.1.3')).status).toBe(404);
  });
  it('code is accepted in lower case and with a dash', async () => {
    const s = setup();
    const { ref, recoveryCode } = await order(s);
    const pretty = (recoveryCode.slice(0, 4) + '-' + recoveryCode.slice(4)).toLowerCase();
    expect((await get(s.app, ref.toLowerCase(), pretty)).status).toBe(200);
  });
  it('wrong codes from many IPs cannot lock the owner out of the order (no per-ref lockout)', async () => {
    const s = setup();
    const { ref, recoveryCode } = await order(s);
    expect(LIMITS.wrongCodePerRefHour).toBeUndefined();
    for (let i = 0; i < 30; i++) expect((await get(s.app, ref, 'BBBBBBBB', '10.2.0.' + i)).status).toBe(404);
    expect((await get(s.app, ref, recoveryCode, '10.2.1.1')).status).toBe(200);
  });
  it('rate limits wrong codes per IP', async () => {
    const s = setup();
    const { ref, recoveryCode } = await order(s);
    for (let i = 0; i < LIMITS.wrongCodePerIpHour; i++) await get(s.app, ref, 'BBBBBBBB', '10.3.0.1');
    expect((await get(s.app, ref, recoveryCode, '10.3.0.1')).status).toBe(429);
    expect((await get(s.app, ref, recoveryCode, '10.3.0.2')).status).toBe(200); // the owner on another IP
    s.advance(3600_000);
    expect((await get(s.app, ref, recoveryCode, '10.3.0.1')).status).toBe(200);
  });
  it('ready order returns packSha256 and streams the pack with the same sha', async () => {
    const s = setup();
    const { ref, recoveryCode } = await order(s);
    expect((await get(s.app, ref + '/pack', recoveryCode)).status).toBe(409);
    const sha = await makeReady(ref);
    expect(await (await get(s.app, ref, recoveryCode)).json()).toEqual({ status: 'ready', packSha256: sha });
    const res = await get(s.app, ref + '/pack', recoveryCode);
    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Type')).toBe('application/zip');
    const got = [...new Uint8Array(await crypto.subtle.digest('SHA-256', await res.arrayBuffer()))].map((b) => b.toString(16).padStart(2, '0')).join('');
    expect(got).toBe(sha);
  });
  it('an uploaded pack is not downloadable before status ready (first_look)', async () => {
    const s = setup();
    const { ref, recoveryCode } = await order(s);
    await makeReady(ref);
    await env.DB.prepare(`UPDATE orders SET status='first_look', ready_at=NULL WHERE ref=?`).bind(ref).run();
    expect(await (await get(s.app, ref, recoveryCode)).json()).toEqual({ status: 'first_look' });
    expect((await get(s.app, ref + '/pack', recoveryCode)).status).toBe(409);
  });
  it('after the refund wipe: GET says refunded, pack is 410, no files left', async () => {
    const s = setup();
    const { ref, recoveryCode } = await order(s);
    await makeReady(ref);
    await env.ORDERS.put(`orders/${ref}/preview.mp4`, 'video');
    await env.DB.prepare(`UPDATE orders SET preview_key=? WHERE ref=?`).bind(`orders/${ref}/preview.mp4`, ref).run();
    // What tools/orders.mjs refund does: delete every file, then the shared wipe.
    await env.ORDERS.delete(orderFiles(await row(ref)));
    await env.DB.prepare(`UPDATE orders SET ${WIPE_SET} WHERE ref = ?2`).bind(Date.now(), ref).run();
    expect((await env.ORDERS.list({ prefix: `orders/${ref}/` })).objects).toHaveLength(0);
    expect(await (await get(s.app, ref, recoveryCode)).json()).toEqual({ status: 'refunded' });
    const res = await get(s.app, ref + '/pack', recoveryCode);
    expect([res.status, (await res.json()).error]).toEqual([410, 'refunded']);
    const r = await row(ref);
    expect([r.name, r.email, r.mobile, r.idea, r.purchase_token]).toEqual([null, null, null, null, null]);
    expect([r.play_order_id, r.amount_micros, r.currency]).toEqual([expect.stringMatching(/^GPA\./), 999000000, 'INR']);
  });
  it('silent buyer (founder 12 Dec, final): first_look, closed 7 days after the 6-month to-do -> GET closed_no_reply, pack 410, no refund', async () => {
    const s = setup();
    const { ref, recoveryCode } = await order(s);
    await makeReady(ref);
    await env.ORDERS.put(`orders/${ref}/preview.mp4`, 'video');
    const t = Date.now();
    await env.DB.prepare(`UPDATE orders SET status='first_look', ready_at=NULL, preview_key=?, first_look_at=?, activity_at=? WHERE ref=?`)
      .bind(`orders/${ref}/preview.mp4`, t, t, ref).run();
    expect(await (await get(s.app, ref, recoveryCode)).json()).toEqual({ status: 'first_look' });
    // 31 days: still waiting (no close at 30 days any more).
    await makeApp({ play: mockPlay(), mailer: { async send() {} }, now: () => t + 31 * 86400000 })._jobs.daily(env);
    expect(await (await get(s.app, ref, recoveryCode)).json()).toEqual({ status: 'first_look' });
    await makeApp({ play: mockPlay(), mailer: { async send() {} }, now: () => t + 185 * 86400000 })._jobs.daily(env); // closing to-do
    const done = await makeApp({ play: mockPlay(), mailer: { async send() {} }, now: () => t + 193 * 86400000 })._jobs.deletions(env);
    expect(done.todo.find((x) => x.ref === ref).why).toMatch(/closed_no_reply/);
    expect(await (await get(s.app, ref, recoveryCode)).json()).toEqual({ status: 'closed_no_reply' });
    const res = await get(s.app, ref + '/pack', recoveryCode);
    expect([res.status, (await res.json()).error]).toEqual([410, 'closed_no_reply']);
    const r = await row(ref);
    expect(r.refunded_at).toBeNull();
    expect(r.purchase_token).toBeTruthy();
    expect((await env.ORDERS.list({ prefix: `orders/${ref}/` })).objects).toHaveLength(0);
  });
  it('refunded order blocks the pack', async () => {
    const s = setup();
    const { ref, recoveryCode } = await order(s);
    await makeReady(ref);
    await env.DB.prepare(`UPDATE orders SET status='refunded', refunded_at=? WHERE ref=?`).bind(Date.now(), ref).run();
    expect(await (await get(s.app, ref, recoveryCode)).json()).toEqual({ status: 'refunded' });
    const res = await get(s.app, ref + '/pack', recoveryCode);
    expect([res.status, (await res.json()).error]).toEqual([410, 'refunded']);
  });
});
