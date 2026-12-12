// Refund wipe (founder 12 Dec, final): delete everything for the order at once and keep
// only the payment record: ref, Play order number, amount, dates and status=refunded.
// Used by tools/orders.mjs refund (now) and the daily cron (Play refunds, after 30 days).
// No Worker or Node APIs here, so both can import it.

// SET clause. ?1 = now (ms). Also kept, for the app and the books: test, recovery_hash
// (so GET still answers "refunded"), and the email/consume counters (no personal data).
export const WIPE_SET = `status = 'refunded', refunded_at = COALESCE(refunded_at, ?1),
  purchase_token = NULL, client_order_id = NULL,
  mood = NULL, idea = NULL, who = NULL, theme_name = NULL,
  name = NULL, email = NULL, mobile = NULL,
  consent_given = NULL, consent_at = NULL, app_version = NULL, locale = NULL, email_error = NULL,
  photo_keys = '[]', photo_count = 0, pack_key = NULL, pack_sha256 = NULL, pack_size = NULL, preview_key = NULL,
  photos_deleted_at = COALESCE(photos_deleted_at, ?1), pack_deleted_at = COALESCE(pack_deleted_at, ?1),
  personal_deleted_at = COALESCE(personal_deleted_at, ?1), wiped_at = ?1, updated_at = ?1`;

// Every stored file of the order: photos, theme pack, preview video.
export function orderFiles(row) {
  const keys = JSON.parse(row.photo_keys || '[]');
  if (row.pack_key) keys.push(row.pack_key);
  if (row.preview_key) keys.push(row.preview_key);
  return keys;
}
