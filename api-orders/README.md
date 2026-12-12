# api-orders: NxtLauncher custom theme orders

A separate Cloudflare Worker for `nxtduo.com/api/nxtlauncher/*` (ticket T-20261212-CT2).
It is not part of the static site: `/.assetsignore` keeps this folder off nxtduo.com.

- `src/index.js`: routes `POST /orders`, `GET /orders/{ref}`, `GET /orders/{ref}/pack`, and the crons.
- `src/validate.js`: form rules. `src/play.js`: Google Play client and mock. `src/mail.js`: order email.
- `migrations/`: D1 tables. `test/`: Vitest in local Miniflare (local D1 + R2, mock Play, mock mail).
- Admin: `node tools/orders.mjs` from the repo root (list, show, photos, status, pack, delete-photos).

## Run locally
```
cd api-orders
npm install
cp .dev.vars.example .dev.vars      # PLAY_MODE=mock, MAIL_MODE=mock
npm test                            # all tests, local only
npx wrangler d1 migrations apply nxtduo-orders --local
npx wrangler dev --local --ip 127.0.0.1
```
Mock Play tokens: `test-…` = license tester, `pending-…`, `canceled-…`, `consumed-…`, `invalid-…`, `consumefail-…`; any other token = real purchase.
Mock mail prints the email in the dev log. Run the daily cron: `curl "http://127.0.0.1:8787/cdn-cgi/local/scheduled?cron=30+1+*+*+*"` (no `cron` = hourly retries only).
The mock refuses to run on nxtduo.com.

## Secrets (Worker secrets only, never in git)
- `PLAY_SERVICE_ACCOUNT`: the Google service-account JSON key.
- `ORDER_SIGNING_KEY`: random, 32+ characters. It makes recovery codes. Changing it breaks every existing code.
