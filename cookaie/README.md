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

## Plans and billing (Stripe)
Plans: Free; Crew $29/mo per location (up to 5 users); Kitchen $59/mo per location (unlimited); Group $49/mo per location for 3+ stores. Paid plans start with the 7-day free trial; the first Stripe charge waits until the trial ends.

Card details are entered only on Stripe's hosted Checkout and Billing Portal pages. The Worker talks to Stripe with its secret key and keeps each store's plan in D1 from signed webhooks.

Add the two keys as **Secrets** (Cloudflare dashboard > Workers & Pages > cookaie > Settings > Variables and Secrets). Never commit them:
- `STRIPE_SECRET_KEY` (start with the test key, `sk_test_...`)
- `STRIPE_WEBHOOK_SECRET` (`whsec_...` from the webhook endpoint)
- The three price IDs are in wrangler.toml under [vars] (not secret). Do not also add them as Secrets.

Stripe webhook endpoint: `https://<your-domain>/api/stripe-webhook` with events `checkout.session.completed`, `customer.subscription.created`, `customer.subscription.updated`, `customer.subscription.deleted`. Turn on the Customer Portal in Stripe (Settings > Billing > Customer portal).

Until `STRIPE_SECRET_KEY` is set, the app works as before and nothing locks. Once it is set, a store whose trial has ended with no paid plan drops to the Free plan.

## Square connection (Crew and up)
Stores keep Square (even Square Free) for the register; CookAIe reads their menu and completed sales. Read-only scopes: MERCHANT_PROFILE_READ, ITEMS_READ, ORDERS_READ. Tokens are stored encrypted in D1 and refreshed before they expire.

Setup (Square Developer Dashboard, Sandbox first):
1. Create an application. On its OAuth page, set the Sandbox Redirect URL to `https://cook.finux.tech/api/square/callback`.
2. Add Secrets in Cloudflare: `SQUARE_APP_ID` (Sandbox Application ID) and `SQUARE_APP_SECRET` (Sandbox Application secret).
3. Optional: a webhook subscription for `oauth.authorization.revoked` to `https://cook.finux.tech/api/square-webhook`, with its signature key as the Secret `SQUARE_WEBHOOK_KEY`.
4. For real stores, switch `SQUARE_ENV` to "production" in wrangler.toml and use the Production ID, secret and redirect URL.
