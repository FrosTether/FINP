# CookAIe (Fare & Square)

Kitchen register, prep board, counts, deliveries and food-cost math in one offline-first page, plus a tiny Worker that records free 7-day trial sign-ups. No payments.

- `public/index.html` is the whole app (vanilla JS, no build step).
- `public/vendor/tesseract/` is Tesseract.js 7.0.0 for reading photos of receipts and menus, loaded only when someone reads a photo. Apache License 2.0, see `public/vendor/tesseract/LICENSE.txt`.
- `worker.js` serves the app and handles `POST /api/signup` into the D1 database `cookaie-db`.

## Deploy

1. `npx wrangler@latest deploy` (from this folder). The first run signs you in and creates the database. It prints a `workers.dev` address to try.
2. To use cook.finux.tech, uncomment the `[[routes]]` block in `wrangler.toml` and run the deploy again. If another Worker or Pages project already uses cook.finux.tech, remove the domain there first.

## Roll back

The old Cook demo is still in `sites/cook`. To put it back, remove the cook.finux.tech domain from the `cookaie` Worker and attach it to wherever the demo was served from before.

## See sign-ups

`npx wrangler d1 execute cookaie-db --remote --command "select store, owner, email, trial_end, status from signups order by created desc"`
