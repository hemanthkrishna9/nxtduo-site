import { describe, it, expect } from 'vitest';
import { setup, brief, post, JPEG, WEBP, PNG } from './helpers.js';
import { validateOrder, sniffImage, MAX_PHOTO_BYTES } from '../src/validate.js';

const bad = async (over, photos = []) => (await validateOrder(brief(over, photos))).fields || {};

describe('validation', () => {
  it('accepts a full valid brief and a minimal one', async () => {
    expect((await validateOrder(brief())).ok).toBe(true);
    expect((await validateOrder(brief({ mobile: undefined, themeName: undefined, orderId: undefined }))).ok).toBe(true);
  });
  it('mood must be one of the 6 tiles', async () => {
    expect((await bad({ mood: 'happy' })).mood).toBe('invalid');
    expect((await bad({ mood: undefined })).mood).toBe('invalid');
    expect((await validateOrder(brief({ mood: 'something_else' }))).ok).toBe(true);
  });
  it('idea is 20-600 characters, counted as characters (Hindi)', async () => {
    expect((await bad({ idea: 'too short' })).idea).toBe('too_short');
    expect((await bad({ idea: 'x'.repeat(601) })).idea).toBe('too_long');
    expect((await validateOrder(brief({ idea: 'प'.repeat(600) }))).ok).toBe(true);
  });
  it('name and email required, email format checked', async () => {
    expect((await bad({ name: ' ' })).name).toBe('required');
    expect((await bad({ email: undefined })).email).toBe('required');
    expect((await bad({ email: 'asha@' })).email).toBe('invalid');
    expect((await bad({ email: 'a b@x.com' })).email).toBe('invalid');
  });
  it('mobile optional; +91 needs exactly 10 digits', async () => {
    expect((await bad({ mobile: '+91 98765 4321' })).mobile).toBe('invalid');
    expect((await bad({ mobile: '98765' })).mobile).toBe('invalid');
    expect((await validateOrder(brief({ mobile: '+91 98765 43210' }))).order.mobile).toBe('+919876543210');
  });
  it('theme name max 24 characters', async () => {
    expect((await bad({ themeName: 'x'.repeat(25) })).themeName).toBe('too_long');
  });
  it('who must be only_me or everyone', async () => {
    expect((await bad({ who: 'friends' })).who).toBe('invalid');
  });
  it('max 3 photos, each <= 4 MB, JPEG or WebP by content (not by label)', async () => {
    expect((await bad({}, [JPEG, JPEG, JPEG, JPEG])).photos).toBe('too_many');
    const big = new Uint8Array(MAX_PHOTO_BYTES + 1); big.set(JPEG);
    expect((await bad({}, [big])).photos).toBe('too_large');
    expect((await bad({}, [{ bytes: PNG, type: 'image/jpeg' }])).photos).toBe('not_jpeg_or_webp');
    expect((await validateOrder(brief({}, [JPEG, WEBP, JPEG]))).ok).toBe(true);
    expect(sniffImage(WEBP.buffer)).toBe('image/webp');
    const f = brief({}, [JPEG]);
    f.append('photos[]', new File([JPEG], 'b.jpg'));
    expect((await validateOrder(f)).photos).toHaveLength(2);
  });
});

describe('server photo rules', () => {
  it('photos with Everyone are rejected (400)', async () => {
    const s = setup();
    const res = await post(s.app, brief({ who: 'everyone' }, [JPEG]));
    expect(res.status).toBe(400);
    expect((await res.json()).fields.who).toBe('photos_need_only_me');
    expect(s.play.calls).toHaveLength(0); // rejected before Play is asked
  });
  it('photos without consent are rejected (400)', async () => {
    const s = setup();
    const res = await post(s.app, brief({ consentGiven: 'false' }, [JPEG]));
    expect(res.status).toBe(400);
    expect((await res.json()).fields.consentGiven).toBe('required_with_photos');
  });
  it('Everyone without photos is fine', async () => {
    const s = setup();
    expect((await post(s.app, brief({ who: 'everyone' }))).status).toBe(201);
  });
});
