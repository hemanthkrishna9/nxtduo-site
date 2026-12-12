// Order form checks. Field rules follow T-20261212-CT1 (app side).

export const MOODS = {
  love: 'Love',
  family: 'Family',
  devotion: 'Devotion',
  calm: 'Calm',
  bold: 'Bold',
  something_else: 'Something else',
};
export const WHO = { only_me: 'Only me', everyone: 'Everyone' };
export const MAX_PHOTOS = 3;
export const MAX_PHOTO_BYTES = 4 * 1024 * 1024;
export const MAX_BODY_BYTES = MAX_PHOTOS * MAX_PHOTO_BYTES + 256 * 1024;
const EMAIL_RE = /^[^\s@<>"',;]+@[^\s@<>"',;]+\.[^\s@<>"',;]{2,}$/;
const TOKEN_RE = /^[A-Za-z0-9._:\-]{10,2048}$/;

const len = (s) => [...s].length; // count characters, not UTF-16 units (Hindi, emoji)
const str = (form, k) => {
  const v = form.get(k);
  return typeof v === 'string' ? v.trim() : '';
};

// Returns 'image/jpeg' | 'image/webp' | null from the first bytes, not from the client's label.
export function sniffImage(bytes) {
  const b = new Uint8Array(bytes.slice(0, 12));
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
  const ascii = (i, n) => String.fromCharCode(...b.slice(i, i + n));
  if (ascii(0, 4) === 'RIFF' && ascii(8, 4) === 'WEBP') return 'image/webp';
  return null;
}

// form: FormData. Returns { ok:true, order, photos:[{bytes,type}] } or { ok:false, fields:{name:reason} }.
export async function validateOrder(form) {
  const f = {};
  const o = {
    purchaseToken: str(form, 'purchaseToken'),
    orderId: str(form, 'orderId') || null,
    mood: str(form, 'mood'),
    idea: str(form, 'idea'),
    who: str(form, 'who') || 'only_me',
    name: str(form, 'name'),
    email: str(form, 'email').toLowerCase(),
    mobile: str(form, 'mobile').replace(/[\s()-]/g, '') || null,
    themeName: str(form, 'themeName') || null,
    consentGiven: str(form, 'consentGiven') === 'true',
    appVersion: str(form, 'appVersion').slice(0, 32) || null,
    locale: str(form, 'locale').slice(0, 16) || null,
  };

  if (!TOKEN_RE.test(o.purchaseToken)) f.purchaseToken = 'invalid';
  if (o.orderId && o.orderId.length > 64) f.orderId = 'too_long';
  if (!MOODS[o.mood]) f.mood = 'invalid';
  if (len(o.idea) < 20) f.idea = 'too_short';
  else if (len(o.idea) > 600) f.idea = 'too_long';
  if (!WHO[o.who]) f.who = 'invalid';
  if (!o.name) f.name = 'required';
  else if (len(o.name) > 80) f.name = 'too_long';
  if (!o.email) f.email = 'required';
  else if (o.email.length > 254 || !EMAIL_RE.test(o.email)) f.email = 'invalid';
  if (o.mobile) {
    if (!/^\+\d{8,15}$/.test(o.mobile)) f.mobile = 'invalid';
    else if (o.mobile.startsWith('+91') && o.mobile.length !== 13) f.mobile = 'invalid';
  }
  if (o.themeName && len(o.themeName) > 24) f.themeName = 'too_long';

  // Field name "photos", repeated; "photos[]" is accepted too.
  const files = [...form.getAll('photos'), ...form.getAll('photos[]')].filter((p) => typeof p !== 'string');
  const photos = [];
  if (files.length > MAX_PHOTOS) f.photos = 'too_many';
  else {
    for (const file of files) {
      if (file.size > MAX_PHOTO_BYTES) { f.photos = 'too_large'; break; }
      if (file.size === 0) { f.photos = 'empty'; break; }
      const bytes = await file.arrayBuffer();
      const type = sniffImage(bytes);
      if (!type) { f.photos = 'not_jpeg_or_webp'; break; }
      photos.push({ bytes, type });
    }
  }

  // Server rule: photos -> private and consent given.
  if (files.length > 0) {
    if (o.who !== 'only_me') f.who = 'photos_need_only_me';
    if (!o.consentGiven) f.consentGiven = 'required_with_photos';
  }

  return Object.keys(f).length ? { ok: false, fields: f } : { ok: true, order: o, photos };
}
