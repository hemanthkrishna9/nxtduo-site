import { env } from 'cloudflare:test';
import { describe, it, expect } from 'vitest';
import { setup, brief, post, get, JPEG, token } from './helpers.js';

describe('proof: one license-tester order end to end', () => {
  it('creates the order, stores the photo privately, consumes, emails, returns status', async () => {
    const s = setup();
    const tok = token('test-');
    const res = await post(s.app, brief({ purchaseToken: tok }, [JPEG]));
    const body = await res.json();
    expect(res.status).toBe(201);
    expect(body.ref).toMatch(/^NX-[23456789A-HJ-NP-Z]{4}$/);
    expect(body.recoveryCode).toMatch(/^[23456789A-HJ-NP-Z]{8}$/);
    expect(body.status).toBe('received');

    const row = await env.DB.prepare('SELECT * FROM orders WHERE ref = ?').bind(body.ref).first();
    expect(row.test).toBe(1);
    expect(row.consent_given).toBe(1);
    expect(row.consumed_at).toBeTypeOf('number');
    expect(row.email_status).toBe('sent');
    expect(row.recovery_hash).not.toContain(body.recoveryCode);
    expect(await env.ORDERS.get(`orders/${body.ref}/photo-1.jpg`)).not.toBeNull();
    expect(s.play.calls.map((c) => c[0])).toEqual(['get', 'consume', 'order']);

    expect(s.mails).toHaveLength(1);
    console.log('--- email ---\n' + s.mails[0].subject + '\n\n' + s.mails[0].text);

    const st = await get(s.app, body.ref, body.recoveryCode);
    expect(st.status).toBe(200);
    expect(await st.json()).toEqual({ status: 'received' });
  });
});
