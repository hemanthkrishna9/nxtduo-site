import { describe, it, expect } from 'vitest';
import { env } from 'cloudflare:test';
import { buildOrderEmail, toMime, mailerFor } from '../src/mail.js';
import { serviceAccountJwt, googlePlay } from '../src/play.js';

describe('email', () => {
  const o = { ref: 'NX-AB23', test: 1, mood: 'devotion', who: 'only_me', idea: 'Shiva at dawn.\r\nBcc: x@y.z', name: 'Ravi', email: 'r@x.in', mobile: null, theme_name: null, photo_count: 0, consent_given: 0, created_at: 0 };
  it('subject format, TEST marker, no photo links', () => {
    const m = buildOrderEmail(o);
    expect(m.subject).toBe('TEST — New theme order NX-AB23 — Devotion — Only me');
    expect(m.text).toContain('0 photos — get them with tools/orders.mjs photos NX-AB23');
    expect(m.text).not.toMatch(/https?:\/\//);
  });
  it('user text cannot add mail headers (body is base64)', () => {
    const m = buildOrderEmail(o);
    const raw = toMime({ from: 'support@nxtduo.com', to: 'support@nxtduo.com', subject: m.subject, text: m.text, messageId: 'a@nxtduo.com' });
    const head = raw.split('\r\n\r\n')[0];
    expect(head).not.toMatch(/Bcc:/i);
    expect(head).toContain('Content-Transfer-Encoding: base64');
  });
});

describe('sender and recipient', () => {
  it('order mail goes from and to support@nxtduo.com only (wrangler.jsonc vars)', async () => {
    expect([env.MAIL_FROM, env.MAIL_TO]).toEqual(['support@nxtduo.com', 'support@nxtduo.com']);
    const sent = [];
    const fake = { ...env, MAIL_MODE: 'cloudflare', EMAIL: { async send(m) { sent.push(m); } } };
    await mailerFor(fake).send({ subject: 'New theme order NX-AB23', text: 'x', id: 'NX-AB23' });
    expect([sent[0].from, sent[0].to]).toEqual(['support@nxtduo.com', 'support@nxtduo.com']);
  });
});

describe('Google Play client (no network)', () => {
  it('signs a service-account JWT that verifies with the public key', async () => {
    const kp = await crypto.subtle.generateKey({ name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }, true, ['sign', 'verify']);
    const pkcs8 = btoa(String.fromCharCode(...new Uint8Array(await crypto.subtle.exportKey('pkcs8', kp.privateKey))));
    const sa = { client_email: 'orders@example.iam.gserviceaccount.com', private_key: `-----BEGIN PRIVATE KEY-----\n${pkcs8}\n-----END PRIVATE KEY-----\n` };
    const jwt = await serviceAccountJwt(sa, 1_800_000_000);
    const [h, c, sig] = jwt.split('.');
    const claims = JSON.parse(atob(c.replace(/-/g, '+').replace(/_/g, '/')));
    expect(claims).toMatchObject({ iss: sa.client_email, scope: 'https://www.googleapis.com/auth/androidpublisher', exp: 1_800_003_600 });
    const raw = Uint8Array.from(atob(sig.replace(/-/g, '+').replace(/_/g, '/')), (x) => x.charCodeAt(0));
    expect(await crypto.subtle.verify('RSASSA-PKCS1-v1_5', kp.publicKey, raw, new TextEncoder().encode(h + '.' + c))).toBe(true);
  });
  it('calls the right Android Publisher URLs (fake fetch)', async () => {
    const kp = await crypto.subtle.generateKey({ name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }, true, ['sign']);
    const pkcs8 = btoa(String.fromCharCode(...new Uint8Array(await crypto.subtle.exportKey('pkcs8', kp.privateKey))));
    const seen = [];
    const fake = async (url, init) => {
      seen.push(`${init.method} ${url}`);
      if (url.includes('oauth2')) return Response.json({ access_token: 'at', expires_in: 3600 });
      if (url.includes('voidedpurchases')) return Response.json({ voidedPurchases: [{ purchaseToken: 't1' }] });
      if (url.endsWith(':consume')) return new Response('');
      if (url.includes('/tokens/bad')) return new Response('{}', { status: 400 });
      if (url.includes('/orders/')) return Response.json({ total: { currencyCode: 'INR', units: '999', nanos: 0 } });
      return Response.json({ purchaseState: 0, consumptionState: 0, purchaseType: 0, orderId: 'GPA.1' });
    };
    const p = googlePlay({ PACKAGE_NAME: 'com.nxtduo.launcher', PRODUCT_ID: 'custom_theme', PLAY_SERVICE_ACCOUNT: JSON.stringify({ client_email: 'a@b', private_key: pkcs8 }) }, fake);
    expect((await p.getPurchase('tok1')).purchaseType).toBe(0);
    expect(await p.getPurchase('bad')).toBeNull();
    await p.consume('tok1');
    expect(await p.listVoided(5)).toEqual([{ purchaseToken: 't1' }]);
    expect((await p.getOrder('GPA.1')).total.units).toBe('999');
    const base = 'https://androidpublisher.googleapis.com/androidpublisher/v3/applications/com.nxtduo.launcher/purchases';
    expect(seen).toContain(`GET ${base}/products/custom_theme/tokens/tok1`);
    expect(seen).toContain(`POST ${base}/products/custom_theme/tokens/tok1:consume`);
    expect(seen.some((x) => x.startsWith(`GET ${base}/voidedpurchases?startTime=5&type=0`))).toBe(true);
    expect(seen).toContain('GET https://androidpublisher.googleapis.com/androidpublisher/v3/applications/com.nxtduo.launcher/orders/GPA.1');
    expect(seen.filter((x) => x.includes('oauth2'))).toHaveLength(1); // token cached
  });
});
