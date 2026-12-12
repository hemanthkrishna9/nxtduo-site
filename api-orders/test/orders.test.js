import { env } from 'cloudflare:test';
import { describe, it, expect } from 'vitest';
import { setup, brief, post, get, JPEG, token } from './helpers.js';
import { makeApp, LIMITS } from '../src/index.js';
import { mockPlay } from '../src/play.js';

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
  it('mock Play is refused on nxtduo.com', async () => {
    const { playFor } = await import('../src/play.js');
    expect(() => playFor({ PLAY_MODE: 'mock' }, 'nxtduo.com')).toThrow(/not allowed/);
    expect(() => playFor({ PLAY_MODE: 'mock' }, 'localhost')).not.toThrow();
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
  it('rate limits wrong codes per order, even from many IPs', async () => {
    const s = setup();
    const { ref, recoveryCode } = await order(s);
    for (let i = 0; i < LIMITS.wrongCodePerRefHour; i++) await get(s.app, ref, 'BBBBBBBB', '10.2.0.' + i);
    expect((await get(s.app, ref, recoveryCode, '10.2.1.1')).status).toBe(429);
    s.advance(3600_000);
    expect((await get(s.app, ref, recoveryCode, '10.2.1.1')).status).toBe(200);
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
