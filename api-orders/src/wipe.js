// Wipes (founder 12 Dec, final; Doctor Strange review 12 Dec):
//  - refund (ours via tools/orders.mjs refund, or reported by Play): delete everything at once and keep only
//    the payment record: ref, Play order number, amount, dates and status=refunded.
//  - silent buyer (founder 12 Dec, final): first_look with no reply for 6 months after the preview.
//    The cron emails support@ a to-do to send the closing email from Zoho; 7 days later the order
//    becomes closed_no_reply (no refund) and the same data is deleted. The purchase token stays, so a
//    later Play refund still matches.
//  - received / in_progress (our side): never closed or wiped by the cron; support@ gets alerts on day 7 and 14.
// No Worker or Node APIs here, so both can import it.

// Original photos: 30 days after the preview is sent (the theme is made by then).
export const PHOTOS_AFTER_PREVIEW_DAYS = 30;
// Silent buyer: the closing to-do goes out 6 months after the preview; the close follows 7 days later.
export const NO_REPLY_MONTHS = 6;
export const CLOSE_AFTER_TODO_DAYS = 7;
// Our-side alerts for received / in_progress orders, counted from the day the order came in.
export const ALERT_DAYS = [7, 14];

// The time `months` calendar months before t (ms).
export function monthsBefore(t, months) {
  const d = new Date(t);
  d.setUTCMonth(d.getUTCMonth() - months);
  return d.getTime();
}

// The founder's words (12 Dec). The operator sends it from Zoho; the Worker cannot email buyers.
export const CLOSING_EMAIL = 'We did not hear from you, so we are closing this order.';

// Data columns. ?1 = now (ms). Also kept, for the app and the books: test, recovery_hash
// (so GET still answers), and the email/consume counters (no personal data).
const DATA_WIPE = `client_order_id = NULL,
  mood = NULL, idea = NULL, who = NULL, theme_name = NULL,
  name = NULL, email = NULL, mobile = NULL,
  consent_given = NULL, consent_at = NULL, app_version = NULL, locale = NULL, email_error = NULL,
  photo_keys = '[]', photo_count = 0, pack_key = NULL, pack_sha256 = NULL, pack_size = NULL, preview_key = NULL,
  photos_deleted_at = COALESCE(photos_deleted_at, ?1), pack_deleted_at = COALESCE(pack_deleted_at, ?1),
  personal_deleted_at = COALESCE(personal_deleted_at, ?1), wiped_at = ?1, updated_at = ?1`;

// SET clause for a refund.
export const WIPE_SET = `status = 'refunded', refunded_at = COALESCE(refunded_at, ?1), purchase_token = NULL, ${DATA_WIPE}`;

// SET clause for a silent buyer: first_look, closing to-do sent 7+ days ago -> closed_no_reply.
// Same data wipe; the purchase token stays (a later Play refund still matches). No refund.
export const NO_REPLY_WIPE_SET = `status = 'closed_no_reply', ${DATA_WIPE}`;

// Every stored file of the order: photos, theme pack, preview video.
export function orderFiles(row) {
  const keys = JSON.parse(row.photo_keys || '[]');
  if (row.pack_key) keys.push(row.pack_key);
  if (row.preview_key) keys.push(row.preview_key);
  return keys;
}

// What the operator must do by hand after a wipe (Zoho, ChatGPT and this computer are outside the Worker).
export const HAND_STEPS = (ref) => [
  `Delete the order emails for ${ref} in Zoho (they hold the name, email, mobile and idea), and the preview video if you sent it by email.`,
  `If you sent the preview video by WhatsApp, delete it in that chat.`,
  `Delete this order's chats and images in ChatGPT.`,
  `Delete ~/NxtDuo-orders/${ref} on your computer if you downloaded the photos.`,
];

// After the original photos are deleted 30 days after the preview. The order emails, the preview and the
// pack stay until handover or close, so the buyer can still be reached and get the theme.
export const PHOTO_HAND_STEPS = (ref) => [
  `Delete the buyer's original photos you uploaded in this order's ChatGPT chats.`,
  `Delete ~/NxtDuo-orders/${ref} on your computer if you downloaded the photos.`,
  `Keep the Zoho order emails and the preview: the buyer has not replied yet.`,
];
