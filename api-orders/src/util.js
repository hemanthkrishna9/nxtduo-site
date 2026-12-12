// Small shared helpers: JSON replies, codes, hashes.

export const ALPHABET = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ'; // 32 chars, no 0/O/1/I
export const REF_RE = /^NX-[23456789A-HJ-NP-Z]{4}$/;
export const STATUSES = ['received', 'in_progress', 'first_look', 'ready', 'refunded', 'closed_no_reply'];
export const DAY = 24 * 60 * 60 * 1000;

const enc = new TextEncoder();

export function json(body, status = 200, headers = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers },
  });
}

export function randomCode(len) {
  const bytes = crypto.getRandomValues(new Uint8Array(len));
  return [...bytes].map((b) => ALPHABET[b & 31]).join('');
}

export function newRef() {
  return 'NX-' + randomCode(4);
}

export function hex(buf) {
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export async function sha256Hex(data) {
  return hex(await crypto.subtle.digest('SHA-256', typeof data === 'string' ? enc.encode(data) : data));
}

async function hmac(secret, message) {
  const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return new Uint8Array(await crypto.subtle.sign('HMAC', key, enc.encode(message)));
}

export function signingKey(env) {
  const k = env.ORDER_SIGNING_KEY;
  if (!k || k.length < 32) throw new Error('ORDER_SIGNING_KEY secret missing or shorter than 32 chars');
  return k;
}

// Same purchase token -> same code, so a retried POST can return it again
// although only a hash is stored.
export async function recoveryCodeFor(env, purchaseToken) {
  const mac = await hmac(signingKey(env), 'rc:' + purchaseToken);
  return [...mac.slice(0, 8)].map((b) => ALPHABET[b & 31]).join('');
}

export async function recoveryHash(env, code) {
  return hex(await hmac(signingKey(env), 'rh:' + code));
}

export function normalizeCode(raw) {
  return String(raw || '').toUpperCase().replace(/[\s-]/g, '');
}

export async function ipKey(env, request) {
  const ip = request.headers.get('CF-Connecting-IP') || 'local';
  return hex(await hmac(signingKey(env), 'ip:' + ip)).slice(0, 32);
}

export function timingSafeEqualHex(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}
