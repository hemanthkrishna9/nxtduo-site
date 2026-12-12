# api-orders: NxtLauncher custom theme orders

A separate Cloudflare Worker for `nxtduo.com/api/nxtlauncher/*` (ticket T-20261212-CT2).
It is not part of the static site: `/.assetsignore` keeps this folder off nxtduo.com.

- `src/index.js`: routes `POST /orders`, `GET /orders/{ref}`, `GET /orders/{ref}/pack`, and the crons.
- `src/validate.js`: form rules. `src/play.js`: Google Play client and mock. `src/mail.js`: order email. `src/wipe.js`: the refund wipe.
- `migrations/`: D1 tables. `test/`: Vitest in local Miniflare (local D1 + R2, mock Play, mock mail). `test-node/`: the admin script on SQLite.
- Admin: `node tools/orders.mjs` from the repo root (list, show, photos, preview, pack, status, refund, delete-photos).
- Order email: from **support@nxtduo.com** to **support@nxtduo.com** only. No other address.

## Order steps (founder 12 Dec)
1. `received` → `in_progress`: `node tools/orders.mjs status NX-AB23 in_progress`
2. Upload the preview video and the pack. Neither can be downloaded by the app yet:
   `node tools/orders.mjs preview NX-AB23 preview.mp4` and `node tools/orders.mjs pack NX-AB23 theme.zip`
3. Send the preview to the buyer, then `status NX-AB23 first_look`.
4. Buyer says OK: `status NX-AB23 ready`. Only this step lets the app download the pack.
5. Buyer does not like it: `node tools/orders.mjs refund NX-AB23`. It deletes at once the photos, pack, preview video,
   brief, name, email and mobile, and keeps only ref, Play order number, amount, dates and status `refunded`.
   Then do what it prints: refund in Play Console, send the thank-you message, delete the Zoho order emails,
   the ChatGPT chats, the preview in WhatsApp (if sent there) and `~/NxtDuo-orders/<ref>`.

The preview video shows the buyer's photos. It stays in `orders/<ref>/` and is deleted with the photos
(30 days after ready, or at once on refund).
`photos` saves to `~/NxtDuo-orders/<ref>` and refuses any folder inside a git repo (this repo is public and is the live site).

Daily cron (01:30 UTC), founder decision 12 Dec (final):
- A refund that only Play reports is wiped at once, like `refund`.
- Waiting for the buyer (first_look, counted from the last `status <ref> first_look`): the original photos are
  deleted after 30 days; the preview, pack and contact details stay.
- No reply 6 months after the preview: support@ gets a to-do "send the closing email from Zoho". 7 days after
  that email the order becomes `closed_no_reply` (no refund) and everything but the payment record is deleted.
  Any `status` change (buyer replied, or a new preview) cancels the pending close. The app reads the status;
  the pack route answers 410.
- received / in_progress (our side) are never closed or wiped. support@ gets an alert on day 7 ("theme due")
  and day 14 ("finish it or refund it"), counted from the order date, once each.
- Files under `orders/<ref>/` with no D1 row and older than 1 hour are deleted.
After any wipe the cron emails support@ the hand steps (refs only, no personal data).
Wrong recovery codes are limited per IP (20 an hour); there is no per-order lockout.

## Run locally
```
cd api-orders
npm install
cp .dev.vars.example .dev.vars      # PLAY_MODE=mock, MAIL_MODE=mock
npm test                            # all tests, local only
npm run migrate:local              # applies migrations 0001 and 0002
npx wrangler dev --local --ip 127.0.0.1
```
Mock Play tokens: `test-…` = license tester, `pending-…`, `canceled-…`, `consumed-…`, `invalid-…`, `consumefail-…`; any other token = real purchase.
Mock mail prints the email in the dev log. Run the daily cron: `curl "http://127.0.0.1:8787/cdn-cgi/local/scheduled?cron=30+1+*+*+*"` (no `cron` = hourly retries only).
The mock answers requests only on localhost / 127.0.0.1 / ::1; any other host (nxtduo.com, workers.dev) gets an error.

## Secrets (Worker secrets only, never in git)
- `PLAY_SERVICE_ACCOUNT`: the Google service-account JSON key.
- `ORDER_SIGNING_KEY`: random, 32+ characters. It makes recovery codes. Changing it breaks every existing code.

## Email setup (founder, Cloudflare dashboard). Mail stays on Zoho
Checked by DoH on 12 Dec: MX = mx.zoho.in / mx2 / mx3, root SPF = `v=spf1 include:zoho.in ~all`,
DMARC already set (`p=quarantine`, relaxed alignment).
1. Email → Email Sending → Onboard Domain → nxtduo.com. Cloudflare adds its records on `cf-bounce.nxtduo.com` only
   (MX, SPF, DKIM). It adds a DMARC record only if none exists; ours exists, so it is not changed.
2. **Never move or delete the root MX records.** Do not turn on Email Routing for nxtduo.com: it needs Cloudflare MX
   and would take mail away from Zoho.
3. Keep one root SPF record. If Cloudflare asks for a root SPF entry, merge it into the Zoho one:
   `v=spf1 include:zoho.in include:_spf.mx.cloudflare.net ~all`. Never add a second `v=spf1` record.
4. Workers Free plan: Cloudflare sends only to verified addresses. Add support@nxtduo.com as a destination address
   and click the link that arrives in the Zoho inbox.
5. Check: `dig MX nxtduo.com` still shows Zoho, and a test order email arrives in Zoho, not in spam.
Docs: developers.cloudflare.com/email-service/configuration/domains/
