// Wipes (founder 12 Dec, final; Doctor Strange review 12 Dec):
//  - refund (ours via tools/orders.mjs refund, or reported by Play): delete everything at once and keep only
//    the payment record: ref, Play order number, amount, dates and status=refunded.
//  - unfinished order (received / in_progress / first_look, no activity for 30 days): the same data is
//    deleted; the purchase token stays, so a later refund still matches. first_look (preview sent,
//    buyer silent) becomes closed_no_reply, no refund (founder 12 Dec); received / in_progress keep their status.
// No Worker or Node APIs here, so both can import it.

export const UNFINISHED_DAYS = 30;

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

// SET clause for an unfinished order (received / in_progress: status unchanged).
export const UNFINISHED_WIPE_SET = DATA_WIPE;

// SET clause for a silent buyer (founder 12 Dec: "silent buyer = no refund"): first_look with no reply
// for 30 days is closed as closed_no_reply. Same data wipe; the purchase token stays (a later Play
// refund still matches). No refund.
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
