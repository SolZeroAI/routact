# Stripe

The API talks to Stripe through one client (`apps/api/src/stripe/client.ts`) and receives Stripe's events at one webhook endpoint (`apps/api/src/stripe/webhook.ts`). Nothing charges anyone yet: billing builds on these two pieces.

## What's here

- **Client.** `stripeClient(env)` returns a Stripe SDK client that uses `fetch`, so it runs on Workers. It throws `STRIPE_NOT_CONFIGURED` until `STRIPE_SECRET_KEY` exists in the Secrets Store. The mode (sandbox or live) comes from the key's prefix.
- **API version.** The `stripe` package pins the API version it sends (`Stripe.API_VERSION`). To move to a newer version, upgrade the package, then set the webhook endpoint to the same version.
- **Webhook.** `POST /api/stripe/webhook` on the API Worker checks the `Stripe-Signature` header against `STRIPE_WEBHOOK_SECRET`, records the event in `stripe_event`, and runs the handler for its type from `STRIPE_HANDLERS`. There are no handlers yet, so each event is recorded and acknowledged.
  - Stripe delivers each event at least once, so a redelivery of an event that was already processed is acknowledged and skipped. Write handlers so running one twice does no harm.
  - A handler that throws makes the endpoint answer 500. The event keeps its error in `stripe_event.error`, and Stripe retries it with backoff for up to three days.
  - Until the signing secret is set, the endpoint answers 503, so Stripe keeps retrying instead of dropping events.
- **Admin check.** `GET /api/admin/stripe` (operators, behind Access) shows the key's mode, whether a call with it works, whether the signing secret is set, and the last 20 events the webhook recorded. Open `https://app.relayrunner.dev/api/admin/stripe` in a browser signed in to Access.

## Set up a Stripe sandbox

1. In the Stripe dashboard, open the Kinhin Relay sandbox.
2. Create a restricted key (Developers › API keys › Create restricted key). Give it **Write** on Customers, Checkout Sessions, SetupIntents, PaymentIntents and Customer portal, and **Read** on PaymentMethods and Charges. Billing needs those later; the admin check only lists customers.
3. Add a webhook endpoint (Developers › Webhooks › Add destination):
   - URL: `https://api.relayrunner.dev/api/stripe/webhook`
   - API version: the one `GET /api/admin/stripe` shows as `apiVersion`.
   - Events: pick any for now, such as `customer.created`. Billing will list the ones it handles.
4. Save both secrets in the account's Secrets Store (`eac3493b9fef4234a832f5f3fdcc8a41`), where the GitHub App keys are. `apps/api/wrangler.jsonc` binds them to `kinhin-relay-api` by name:

   ```sh
   set -a; source .env; set +a
   cf secrets-store secrets create eac3493b9fef4234a832f5f3fdcc8a41 \
     --body "$(jq -n --arg v "rk_test_..." '[{name: "STRIPE_SECRET_KEY", value: $v, scopes: ["workers"]}]')"
   cf secrets-store secrets create eac3493b9fef4234a832f5f3fdcc8a41 \
     --body "$(jq -n --arg v "whsec_..." '[{name: "STRIPE_WEBHOOK_SECRET", value: $v, scopes: ["workers"]}]')"
   ```

   Or add them in the Cloudflare dashboard under Secrets Store, with the Workers scope. Create them before this PR deploys: a Worker that binds a Secrets Store secret that doesn't exist may fail to deploy.

5. Open `/api/admin/stripe`. It should show `mode: "test"` and `keyWorks: true`. Send a test event from the endpoint's page in Stripe and reload: it shows up under `recentEvents`.

Live mode is the same steps with a live restricted key and a live webhook endpoint. Both secrets are replaced together in the store, since the signing secret belongs to one endpoint in one mode.

## Locally

`wrangler dev` reads a local Secrets Store. Seed it once with a sandbox key, then forward events with the Stripe CLI:

```sh
npx wrangler secrets-store secret create eac3493b9fef4234a832f5f3fdcc8a41 --name STRIPE_SECRET_KEY --scopes workers -c apps/api/wrangler.jsonc
stripe listen --forward-to http://localhost:8787/api/stripe/webhook
```

`stripe listen` prints a `whsec_...` signing secret: store it locally the same way as `STRIPE_WEBHOOK_SECRET`. `stripe trigger customer.created` sends an event through it.
