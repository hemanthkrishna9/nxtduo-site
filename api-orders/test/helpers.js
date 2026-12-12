import { env } from 'cloudflare:test';
import { makeApp } from '../src/index.js';
import { mockPlay } from '../src/play.js';

export const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 16, 74, 70, 73, 70, 0, 1, 1, 0]);
export const WEBP = new Uint8Array([...new TextEncoder().encode('RIFF'), 20, 0, 0, 0, ...new TextEncoder().encode('WEBPVP8 '), 0, 0]);
export const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);

let n = 0;
export const token = (prefix = '') => `${prefix}tok-${Date.now()}-${++n}-abcdefghij`;

export function brief(over = {}, photos = []) {
  const f = new FormData();
  const base = {
    purchaseToken: token(), orderId: 'GPA.1234', mood: 'family',
    idea: 'Our two kids on a beach at sunset, warm colours, soft motion.',
    who: 'only_me', name: 'Asha', email: 'asha@example.com', mobile: '+919876543210',
    themeName: 'Beach days', consentGiven: photos.length ? 'true' : 'false', appVersion: '1.0 (22)', locale: 'en-IN',
    ...over,
  };
  for (const [k, v] of Object.entries(base)) if (v !== undefined) f.append(k, v);
  photos.forEach((p, i) => f.append('photos', new File([p.bytes || p], `p${i}.jpg`, { type: p.type || 'image/jpeg' })));
  return f;
}

export async function post(app, form, headers = {}) {
  // Build the body so Content-Length is set, as OkHttp does.
  const req = new Request('http://localhost/api/nxtlauncher/orders', { method: 'POST', body: form });
  const body = await req.arrayBuffer();
  return app.fetch(new Request(req.url, {
    method: 'POST', body,
    headers: { 'Content-Type': req.headers.get('Content-Type'), 'Content-Length': String(body.byteLength), 'CF-Connecting-IP': '10.0.0.' + (++n % 250), ...headers },
  }), env);
}

export function get(app, path, code, ip = '10.9.9.9') {
  const headers = { 'CF-Connecting-IP': ip };
  if (code !== undefined) headers['X-Recovery-Code'] = code;
  return app.fetch(new Request('http://localhost/api/nxtlauncher/orders/' + path, { headers }), env);
}

export function setup(opts = {}) {
  const mails = [];
  const play = mockPlay(opts.env || {});
  const mailer = { async send(m) { if (opts.mailFails) throw new Error('smtp down'); mails.push(m); } };
  let t = opts.now || Date.now();
  const app = makeApp({ play, mailer, now: () => t });
  return { app, play, mails, advance: (ms) => { t += ms; }, setNow: (v) => { t = v; } };
}
