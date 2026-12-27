# Tomato Live

Node.js backend for order dispatch and real-time tracking, with an in-memory local-test adapter and PostgreSQL persistence for durable deployments.

## Run

```bash
cp .env.example .env # optional: export its values in your shell
npm install
npm run db:migrate # requires PostgreSQL and DATABASE_URL
npm start
curl http://localhost:3000/health
```

## Vercel demo page

The repository includes a static project page for Vercel. `vercel.json` publishes only the `public/` directory, so Vercel serves the demo page instead of trying to run the long-lived API server as a serverless function. Deploy the API separately on Render or Railway, then set `CORS_ORIGINS` on the API service to the exact Vercel origin (for example, `https://tomato-livedemo.vercel.app`). On the demo page, enter the HTTPS API base URL to check `/health`; that URL is saved only in the visitor's browser. The demo page does not proxy API calls or expose authenticated order operations.

`npm test` runs the fast in-memory API smoke test. `npm run test:auth` verifies Auth0-style RS256/JWKS tokens against a local test issuer. `npm run test:stripe` exercises hosted Checkout, webhook replay safety, idempotent and pending refunds, pickup blocking, and dispute review against a local mock API. `npm run test:db` runs PostgreSQL integration checks for duplicate requests, concurrent claims, cross-instance SSE and rate limits, and restart persistence; it requires a migrated test database and `DATABASE_URL`.

## Evaluation bootstrap

Set `ENABLE_EVAL_ACTORS=true` to enable `POST /api/eval/actors`, which returns seeded customer, restaurant and rider IDs/tokens. Use every protected endpoint with `Authorization: Bearer <token>`. Create orders with an `Idempotency-Key` header. The default payment secret is `whsec_aiopen_r2_test`; set `X-Signature` to `t=<unix seconds>,v1=<hex HMAC-SHA256>` where the signed bytes are `<timestamp>.<raw JSON body>`. Timestamps more than five minutes old or in the future are rejected.

Protected API calls use `Authorization: Bearer <access-token>`; in production this must be an Auth0 access token for the configured API audience.

## Contract

- `POST /api/orders` — customer creates an order (`restaurant_id`, `total`, optional `pickup`/`dropoff`)
- `POST /api/orders/:id/checkout` — creates or reuses a hosted Stripe Checkout Session for the customer's order
- `POST /api/orders/:id/refund` — admin-only full refund for a paid order before pickup; requires an `Idempotency-Key`
- `POST /api/orders/:id/status` — restaurant/admin moves only through legal states
- `POST /api/riders/:id/location`, `GET /api/riders/:id/offers`, `POST /api/riders/:id/offers/:offerId/accept`
- `GET /api/orders/:id`, `GET /api/orders/:id/track` (Server-Sent Events)
- `POST /api/payments/webhook`, `GET /api/admin/disputes`, `POST /api/admin/disputes/:id/review`, `POST /api/support/ask`

### Storage and dispatch guarantees

Without `DATABASE_URL`, the server uses an in-memory adapter for local smoke tests only. With PostgreSQL configured, run `npm run db:migrate` before starting the service. Migrations are checksum-verified and transactional.

Orders, users, idempotency keys, payment events, offers, and rider locations are stored in PostgreSQL. Order transitions, payment-event deduplication, and offer acceptance use database transactions. A durable dispatch-job table lets workers recover ready orders and expired offers after restarts; row locks and unique pending-offer indexes prevent duplicate assignment across service instances. PostgreSQL rate-limit buckets are shared between instances, and `LISTEN`/`NOTIFY` broadcasts live order events to their SSE clients.

### Production notes

Production mode requires a live `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`, HTTPS `CHECKOUT_SUCCESS_URL`/`CHECKOUT_CANCEL_URL`, `DATABASE_URL`, `CORS_ORIGINS`, `AUTH0_ISSUER`, `AUTH0_AUDIENCE`, and an explicit HTTPS `AUTH0_ROLE_CLAIM` namespace. It rejects evaluation actors, verifies database migrations on startup, and validates bearer tokens using Auth0's RS256 JWKS with issuer and audience checks. The local HMAC tokens are accepted only when Auth0 is not configured and `NODE_ENV` is not `production`.

The Stripe endpoint creates hosted Checkout Sessions with server-side order amounts and durable idempotency, then accepts Stripe-signed `checkout.session.completed`, `checkout.session.async_payment_succeeded`, `checkout.session.async_payment_failed`, `checkout.session.expired`, `refund.created`, `refund.updated`, and `charge.dispute.created`/`updated`/`closed` events. Configure those events in Stripe and point the endpoint to `POST /api/payments/webhook`. The webhook verifies the raw request signature, deduplicates event IDs, checks the session/order association, amount, and currency, and only marks an order paid after a successful payment event. `PAYMENT_CURRENCY` defaults to `usd`.

Unpaid orders can be cancelled; if an open Checkout Session exists, the API expires it with Stripe before changing the order state. A Stripe expiry failure returns an error and leaves the order unchanged. An Auth0 admin can request one full refund on a paid order before pickup, using an idempotency key. A successful refund cancels the order and releases any pending rider assignment; a pending refund blocks pickup until Stripe reports its outcome. Paid orders cannot be cancelled directly. Stripe disputes are persisted for an admin review queue; the API records review acknowledgement but dispute evidence and responses must still be handled in Stripe.

In Auth0, create an API with the audience used for `AUTH0_AUDIENCE`, then add and deploy the Post Login Action in [auth0/post-login-action.js](./auth0/post-login-action.js). Assign `app_metadata.role` only through trusted administrative provisioning; allowed roles are `customer`, `restaurant`, `rider`, and `admin`. Replace the example claim namespace in the Action with an HTTPS namespace you control and set the exact same value in `AUTH0_ROLE_CLAIM`. Authenticated identities are synchronized into PostgreSQL on their first request. The API does not handle passwords or issue login tokens.

Request-body size and API rate limits are configurable with `BODY_LIMIT_BYTES`, `RATE_LIMIT_MAX`, and `RATE_LIMIT_WINDOW_MS`. PostgreSQL mode uses a shared fixed-window limiter; the no-database development adapter is process-local. Configure `CORS_ORIGINS` as a comma-separated allowlist of exact origins (no trailing slash). SSE events are broadcast across instances but are not replayed after a client disconnect; reconnecting clients receive the latest order snapshot.

This project is not yet a complete production deployment. Remaining work includes independent payment reconciliation, production monitoring/alerts, backup and restore drills, and deployment/rollback rehearsals. These operations require configuring and validating the target cloud/database/Stripe/Auth0 environments. Use HTTPS at ingress and store secrets in a managed secret store.

### Deployment checklist

- Provision PostgreSQL with encrypted connections, automated backups, point-in-time recovery, and a least-privilege application role. Run migrations from a controlled deployment job using a migration-capable credential.
- Configure production secrets outside the image: PostgreSQL `DATABASE_URL`, Stripe API/webhook secrets, Auth0 issuer/audience/role namespace, checkout return URLs, and exact `CORS_ORIGINS`. Never use the example secrets or local Auth0 claim namespace in production.
- Build and scan the container with `docker build -t tomato-live:<version> .`. Run the migration job, then roll out the application image behind an HTTPS ingress and wait for `/ready` before shifting traffic.
- Use `/health` for process liveness and `/ready` for PostgreSQL/migration readiness. Collect structured application logs and PostgreSQL metrics; alert on readiness failures, elevated 5xx/429 responses, pool exhaustion, and dispatch queue age.
- Before launch, rehearse a database restore and application rollback in staging. Database migrations must remain backward-compatible with the previous app image during a rolling deployment.
- Configure Stripe's production webhook endpoint for checkout, refund, and dispute events, then run low-value end-to-end payment/refund tests before accepting real payments. Add independent reconciliation against Stripe's reports before full launch.
