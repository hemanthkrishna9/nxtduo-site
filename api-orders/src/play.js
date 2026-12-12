// Google Play (Android Publisher API v3) behind a small interface, so tests and
// local runs use a mock and never call Google.
//
//   getPurchase(token)  -> { purchaseState, consumptionState, purchaseType?, orderId } | null (unknown token)
//   consume(token)      -> void, throws on failure
//   listVoided(sinceMs) -> [{ purchaseToken, orderId, voidedTimeMillis }]
//   getOrder(orderId)   -> { total: { currencyCode, units, nanos } } | null (orders.get; amount paid)
//
// purchaseState: 0 purchased, 1 canceled, 2 pending. purchaseType: 0 = test (license tester).

const API = 'https://androidpublisher.googleapis.com/androidpublisher/v3/applications';
const SCOPE = 'https://www.googleapis.com/auth/androidpublisher';

// Hosts of this computer only. Anything else (nxtduo.com, *.workers.dev, any other name) is not local.
export function isLocalHost(hostname) {
  const h = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
  return h === 'localhost' || h.endsWith('.localhost') || h === '::1' || /^127(\.\d{1,3}){3}$/.test(h);
}

// hostname: the request host, or '' for a cron run (no request). A cron run can only replay
// MOCK_VOIDED tokens; it cannot create or accept an order.
export function playFor(env, hostname) {
  if (env.PLAY_MODE === 'mock') {
    // Guard: a mock that accepts any token must never answer a request from a non-local host
    // (the real site, a workers.dev staging copy, anything).
    if (hostname !== '' && !isLocalHost(hostname)) throw new Error(`PLAY_MODE=mock is only allowed on localhost, not on ${hostname}`);
    return mockPlay(env);
  }
  return googlePlay(env);
}

// Token prefixes pick the answer: test-, pending-, canceled-, consumed-, invalid-, consumefail-.
export function mockPlay(env = {}) {
  const consumed = new Set();
  return {
    calls: [],
    async getPurchase(token) {
      this.calls.push(['get', token]);
      if (token.startsWith('invalid-')) return null;
      return {
        purchaseState: token.startsWith('pending-') ? 2 : token.startsWith('canceled-') ? 1 : 0,
        consumptionState: token.startsWith('consumed-') || consumed.has(token) ? 1 : 0,
        ...(token.startsWith('test-') ? { purchaseType: 0 } : {}),
        orderId: 'GPA.MOCK-' + token.slice(-8),
      };
    },
    async consume(token) {
      this.calls.push(['consume', token]);
      if (token.startsWith('consumefail-')) throw new Error('mock consume failure');
      consumed.add(token);
    },
    async getOrder(orderId) {
      this.calls.push(['order', orderId]);
      if (env.MOCK_ORDER_FAIL) throw new Error('mock order failure');
      return { orderId, total: { currencyCode: 'INR', units: '999', nanos: 0 } };
    },
    async listVoided() {
      this.calls.push(['voided']);
      return String(env.MOCK_VOIDED || '')
        .split(',').map((t) => t.trim()).filter(Boolean)
        .map((t) => ({ purchaseToken: t, orderId: 'GPA.MOCK', voidedTimeMillis: String(Date.now()) }));
    },
  };
}

// Real client. Not run in this branch: needs the PLAY_SERVICE_ACCOUNT secret.
export function googlePlay(env, fetchImpl = fetch) {
  const pkg = env.PACKAGE_NAME;
  const product = env.PRODUCT_ID;
  let cached = null;

  async function token() {
    if (cached && cached.exp > Date.now() + 60_000) return cached.value;
    if (!env.PLAY_SERVICE_ACCOUNT) throw new Error('PLAY_SERVICE_ACCOUNT secret missing');
    const sa = JSON.parse(env.PLAY_SERVICE_ACCOUNT);
    const assertion = await serviceAccountJwt(sa, Math.floor(Date.now() / 1000));
    const res = await fetchImpl(sa.token_uri || 'https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion }),
    });
    if (!res.ok) throw new Error('Google token error ' + res.status);
    const j = await res.json();
    cached = { value: j.access_token, exp: Date.now() + (j.expires_in || 3600) * 1000 };
    return cached.value;
  }

  async function call(method, path) {
    return fetchImpl(API + '/' + encodeURIComponent(pkg) + path, {
      method,
      headers: { Authorization: 'Bearer ' + (await token()) },
    });
  }

  const tokenPath = (t) => `/purchases/products/${encodeURIComponent(product)}/tokens/${encodeURIComponent(t)}`;

  return {
    async getPurchase(t) {
      const res = await call('GET', tokenPath(t));
      if (res.status === 400 || res.status === 404 || res.status === 410) return null;
      if (!res.ok) throw new Error('Play get error ' + res.status);
      return res.json();
    },
    async consume(t) {
      const res = await call('POST', tokenPath(t) + ':consume');
      if (!res.ok) throw new Error('Play consume error ' + res.status);
    },
    async getOrder(orderId) {
      const res = await call('GET', '/orders/' + encodeURIComponent(orderId));
      if (res.status === 404) return null;
      if (!res.ok) throw new Error('Play order error ' + res.status);
      return res.json();
    },
    async listVoided(sinceMs) {
      const out = [];
      let page = '';
      do {
        const q = new URLSearchParams({ startTime: String(sinceMs), type: '0', maxResults: '1000' });
        if (page) q.set('token', page);
        const res = await call('GET', '/purchases/voidedpurchases?' + q);
        if (!res.ok) throw new Error('Play voided error ' + res.status);
        const j = await res.json();
        out.push(...(j.voidedPurchases || []));
        page = j.tokenPagination?.nextPageToken || '';
      } while (page);
      return out;
    },
  };
}

// RS256 JWT for the Google OAuth "service account" flow, signed with WebCrypto.
export async function serviceAccountJwt(sa, nowSec) {
  const b64u = (s) => btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  const header = b64u(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const claims = b64u(JSON.stringify({
    iss: sa.client_email,
    scope: SCOPE,
    aud: sa.token_uri || 'https://oauth2.googleapis.com/token',
    iat: nowSec,
    exp: nowSec + 3600,
  }));
  const pem = sa.private_key.replace(/-----[^-]+-----/g, '').replace(/\s+/g, '');
  const der = Uint8Array.from(atob(pem), (c) => c.charCodeAt(0));
  const key = await crypto.subtle.importKey('pkcs8', der, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, new TextEncoder().encode(header + '.' + claims));
  return header + '.' + claims + '.' + b64u(String.fromCharCode(...new Uint8Array(sig)));
}
