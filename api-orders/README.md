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
   Then do what it prints: refund in Play Console, delete the ChatGPT chats, send the thank-you message.

The preview video shows the buyer's photos. It stays in `orders/<ref>/` and is deleted with the photos
(30 days after ready, or at once on refund). A refund that only Play reports (daily cron) is wiped the same way 30 days later.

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
The mock refuses to run on nxtduo.com.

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
