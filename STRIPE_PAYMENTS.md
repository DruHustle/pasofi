# Stripe cards, Apple Pay and Google Pay

This integration extends the existing PasoFi checkout, order, reconciliation and
invoice ledger. It does not enable payments in any running environment. Base
production Compose still sets `PAMOFI_PAYMENTS_ENABLED=false` and
`PAMOFI_PAYMENT_MODE=disabled`.

## Payment flow and trust boundaries

1. The customer, including a guest using the existing private session, chooses a published bundle and an enabled,
   explicitly qualified sales location. The server freezes the price, currency,
   allowance and validity in the existing order. The browser supplies no amount.
2. Checkout commits one provider attempt before contacting Stripe. Its UUID is
   the Stripe idempotency key, with immutable order/customer/site metadata.
   Concurrent retries use the same attempt and PaymentIntent. An ambiguous
   initiation can be sent to Stripe again only while the order is payable,
   the quote is valid, and the original attempt is less than 23 hours old.
   Once any of those conditions lapses, the service retains the attempt for
   reconciliation. A known intent can still be retrieved and an already captured
   payment can still be credited after the quote expires.
3. The web app mounts Stripe's Payment Element for cards and eligible Apple Pay
   or Google Pay wallets. Native apps present
   Stripe PaymentSheet for cards and the available, configured platform wallet.
   Stripe owns card collection and authentication. No raw card number, CVC or
   wallet token passes through PasoFi's API.
4. Only the authenticated owner receives the original intent's client secret.
   It remains in component/native-call memory, not URLs, browser storage, database
   rows or logs. Reloading restores the original checkout key and asks the server
   for the same intent. Capacitor bridge argument logging is disabled even in
   debug builds, because its default debug logger would print native arguments.
5. `POST /callbacks/stripe` verifies Stripe's signature against the exact raw
   request bytes. A verified event is deduplicated durably and wakes the existing
   reconciliation worker. A fresh Stripe API retrieval must match the merchant,
   mode, intent, customer, order, site, method, amount and currency, and show the
   exact amount received on a paid, captured charge. A client completion screen
   cannot fulfill an order.
6. Existing transactions lock the attempt and order and issue one charge,
   entitlement and invoice. Duplicate or reordered events cannot issue another
   bundle. Refunds or disputes enter the existing reversal/review path: unused
   access can be withdrawn, while already consumed access requires review.

### Recovery rules

- **Stale or paused checkout.** Recovering an intent that still waits for card
  details (`requires_payment_method` or `requires_confirmation`) is refused when
  its quote is older than 24 hours, or when new payments or the site are paused.
  The service cancels it at Stripe first, so that card details entered later
  cannot be charged, and the reconciliation worker records the cancellation
  (releasing any agent stock). `POST /v1/orders/:id/checkout` then returns
  `409 {"error":"checkout_expired"}` (stale quote) or
  `409 {"error":"checkout_paused"}` (paused sale). The customer starts a new
  order once sales reopen. An intent in `requires_action` (3-D Secure in
  progress) is still presented, so nobody is cut off mid-authentication.
  `processing` and paid intents are never cancelled.
- **Invoices never block access.** Invoice issuance runs in a savepoint inside
  the fulfillment transaction. If it fails (for example, delivery keys are
  missing or unreadable), only the invoice rolls back. The charge, the
  entitlement and the agent settlement still commit, and the verified charge
  keeps a durable retry marker (`invoice_retry_at`, `invoice_retry_count`,
  `invoice_failure_code`). A housekeeping worker retries it with back-off
  (30 s, doubling, at most 1 h) until it succeeds. `paid_invoices.order_id`
  stays unique and retries run under the same order lock, so each order is
  numbered exactly once.
- **Inquiries.** A card-network inquiry (`warning_needs_response` or
  `warning_under_review`) pauses access like any open dispute. When it closes
  without a chargeback (`warning_closed`), the original entitlement is
  reinstated exactly as for a won dispute.
- **Partial refunds.** A partial refund after fulfillment leaves the bundle in
  place, flags the agent commission for review, and creates an unresolved
  `payment_reviews` row with reason `partial_refund` for operators. It does not
  change the customer's order status. A later full refund resolves that review
  and reverses the charge as usual.
- **Housekeeping.** Beside the 2-second reconciliation worker, a one-minute
  housekeeping tick marks attempts stuck in `initiating` for over five minutes
  as `unknown` (far beyond any provider timeout), cancels abandoned agent card
  links (see below), and retries deferred invoices. It runs only where the
  reconciliation worker runs (`PAYMENT_RECONCILIATION_WORKER_ENABLED`), and
  makes no Stripe call while holding a database connection or lock.
- **Customer cancellation.** `POST /v1/orders/:id/expire-unused` checks the
  order under its lock, calls Stripe with no transaction open, then locks the
  order again. It closes the order only if the same intents are still the only
  open ones.

Card PaymentIntents cover cards, Apple Pay and Google Pay. New production
checkout starts at USD 1.00. The USD 0.50 Mini bundle remains available for
cash. `STRIPE_MINIMUM_USD_MINOR` can raise the Stripe floor for the merchant's
settlement currency. Stripe's account-specific limits still apply. The Stripe
sandbox defaults to USD 0.50 for amount-boundary and recovery tests.

An authenticated Stripe SDK `amount_too_small` validation response to the first
creation is retained with its provider request ID. If no concurrent or previous
ambiguous initiation exists, the attempt becomes `failed` with
`failureCode: "amount_too_small"`; an agent's reserved unit is restored once and
that handoff is closed. The customer may choose a larger bundle or cash. Stripe
does not retain validation failures in its idempotency cache, so a rejection of
an unknown or overlapping retry cannot prove that the original request created
nothing: it remains `unknown`, keeps stock reserved, and recovers only through
the original attempt. Timeouts, 5xx, unexpected error shapes, and errors carrying
an intent never become a definitive rejection.

## Configuration

All values must identify the same real merchant account. The application checks
the secret key's account ID and country through Stripe before using any intent.
There is no assumed merchant country. Use the merchant account's actual supported
country, not a sample test fixture's country or the hotspot's location.

| Setting | Purpose |
|---|---|
| `PAMOFI_PAYMENT_PROVIDER=stripe` | Select this provider explicitly |
| `PAMOFI_PAYMENTS_ENABLED` | Permit **new** checkout; default remains false |
| `PAMOFI_PAYMENT_MODE=sandbox` | Only accepted in existing `APP_ENV=demo`, `NODE_ENV=development` |
| `PAMOFI_PAYMENT_MODE=production` | Only accepted in production with explicit qualification |
| `STRIPE_PRODUCTION_QUALIFIED=true` | Operator attestation after recorded test/device acceptance; credentials alone do not enable live checkout |
| `STRIPE_ACCOUNT_ID` | Exact `acct_…` merchant ID |
| `STRIPE_MERCHANT_COUNTRY` | Actual two-letter uppercase merchant country |
| `STRIPE_MINIMUM_USD_MINOR` | Integer USD cents, 50–99,999,999. Production defaults to and enforces at least 100. The sandbox default is 50. |
| `STRIPE_PUBLISHABLE_KEY` | Matching `pk_test_…` or `pk_live_…`; returned to the owning checkout |
| `STRIPE_SECRET_KEY` | Matching server-only key. Demo accepts restricted and temporary claimable Stripe test keys. Production accepts `sk_live_` or a restricted `rk_live_` key (preferred; see below) and loads it through `STRIPE_SECRET_KEY_FILE`. |
| `STRIPE_WEBHOOK_SECRET` | Endpoint-specific signing secret; production loads it through `STRIPE_WEBHOOK_SECRET_FILE` |
| `STRIPE_QUALIFIED_SITE_IDS_JSON` | Nonempty JSON array of explicitly accepted site UUIDs |
| `PAMOFI_CUSTOMER_NETWORK_ENABLED=true` | Required for live checkout; supplied by the qualified RADIUS overlay |
| `PAMOFI_RADIUS_QUALIFIED=true` | Required for live checkout; the actual private RADIUS authority must be qualified |
| `PAMOFI_ROUTER_CONTROL_QUALIFIED=true` | Required for live checkout; the private RouterOS reconciler must be qualified for session termination |
| `STRIPE_APPLE_PAY_ENABLED` | Advertise Apple Pay configuration only when true |
| `STRIPE_APPLE_PAY_MERCHANT_ID` | Provisioned Apple merchant identifier; must match the signed app's entitlement |
| `STRIPE_GOOGLE_PAY_ENABLED` | Permit the Google Pay option; SDK still checks device availability |
| `STRIPE_WEB_WALLETS_ENABLED` | List Apple Pay and Google Pay as choices on the website; set only after the web wallet provisioning below |
| `PAMOFI_STRIPE_EGRESS_SUBNET` | Required explicit, reviewed private IPv4 CIDR for the opt-in provider bridge; no automatic allocation |

Sandbox Stripe attempts use the distinct `stripe_test` ledger identity and their
invoices are marked simulated. Sandbox mode is rejected for a production ledger,
even if test credentials are present. Existing mock-only demonstration remains
available; legacy providers remain disabled.

Live **new checkout** fails closed unless all three customer-network/RADIUS/RouterOS flags above are explicitly `true`, in addition to the merchant attestation and nonempty qualified-site list. The RADIUS overlay supplies the first two flags to prepaid; the RouterOS overlay supplies the third to prepaid and enables the network reconciler with the same attestation. Applying only the Stripe overlay, or setting merchant credentials/`STRIPE_PRODUCTION_QUALIFIED` without the physical-service gates, cannot expose live checkout. Keep each flag false until the corresponding site evidence is recorded. The Stripe adapter remains configured for signed callbacks and reconciliation of existing money while new checkout is paused by `PAMOFI_PAYMENTS_ENABLED` or any of these physical-service gates.

The optional production overlay is
`pasofi-backend/infra/production/stripe-payments.compose.yaml`. It reads two private
secret files through the existing production entrypoint. Store their values using
the installation's existing protected secret custody process; never place them in
the repository, a frontend environment file, command arguments, shell history or
an artifact. Apply all migrations through `040_provider_initiation_rejection.sql` and the reviewed runtime
grants through the existing dedicated migrator before enabling the new version.

The base application and database bridges are internal. The optional overlay adds
one external-routing bridge to `prepaid-access` only, with an explicit default
gateway priority (Compose 2.33.1 or newer). It publishes no port and leaves every
other service's networks unchanged. Before adding the overlay, compare the chosen
CIDR with **all** host routes, existing Docker subnets, site LANs and Tailscale
routes; record the non-overlap proof. Never copy a sample CIDR or let Docker choose
this network automatically. This bridge provides outbound routing, not a domain
firewall. Retain the host's reviewed egress policy and qualify DNS/TLS access from
the actual prepaid container to `api.stripe.com:443` before any test payment. The
Stripe SDK uses its fixed HTTPS API endpoint; no customer-selected URL is used.

To pause **new** payments, set `PAMOFI_PAYMENTS_ENABLED=false` while retaining the
configured provider, mode, qualification and secrets. Signed callbacks and
reconciliation remain active for existing money. Do not erase the provider
configuration as an ordinary sales pause.
The service also keeps reconciling captured money and refunds if Stripe disables
new merchant charges. Every new live intent creation separately checks the current
charge-acceptance capability. If a long provider/database outage exhausts a worker
job, a freshly verified resend of its original Stripe event revives that dead job;
ordinary duplicate delivery preserves active leases and completed jobs.

## Restricted live key permissions

Stripe recommends a restricted key (`rk_live_…`). PasoFi makes only these calls,
so grant exactly these permissions and leave everything else at **None**:

| Resource | Permission | Used for |
| --- | --- | --- |
| PaymentIntents | Write | Create the bound card intent and read it back for fulfillment |
| Charges | Read | `latest_charge` expansion when verifying a payment |
| Disputes | Read | Dispute review of fulfilled access |
| Account (own) | Read | Confirm the configured account ID and country before using any intent |

A missing permission fails closed: Stripe returns a permission error and no
bundle is issued.

## Stripe webhook endpoint

Register the endpoint on the Oracle HTTPS API host:

`https://<actual-api-host>/callbacks/stripe`

Use **Your account** snapshot events, not Connect or organization-wide events.
Pin the endpoint to the integration's Stripe API version `2026-10-28.endive` and
subscribe to:

- `payment_intent.created`
- `payment_intent.succeeded`
- `payment_intent.payment_failed`
- `payment_intent.processing`
- `payment_intent.canceled`
- `charge.refunded`
- `charge.dispute.created`
- `charge.dispute.updated`
- `charge.dispute.closed`

If the service loses the creation response, the creation event can recover the
original intent before the customer has entered payment details. The service
retrieves the intent from Stripe and checks the stored purchase terms. Access
is issued only after a separate check confirms capture.

Both gateway variants expose only this exact callback path for POST. The Vercel
browser API proxy does not accept arbitrary callbacks. Signature verification is
the callback's authentication; browser cookies and bearer credentials are removed
at the proxy boundary. Raw payloads are not stored. The application responds only
after the event identifier and reconciliation request commit together. Transient
Stripe or database errors return a retryable error to Stripe.

## Web wallet provisioning

Register each HTTPS origin that displays the web Payment Element as a Stripe
payment method domain on the same account. Stripe can then show Apple Pay and
Google Pay when the browser, device and wallet are eligible. Test each wallet
and card fallback on a supported device for each checkout origin.

## Agent card and wallet sales

An approved agent with recent MFA selects an assigned site and bundle, then
creates a private customer payment link or QR code. The customer opens it on
their own device or pastes it into the native checkout. The agent never receives
the customer's Stripe client secret, card details, wallet authorization or
customer session. Guest purchase remains available without an Onesa login.

The link freezes the agent/version, site, bundle terms and commission rate for
15 minutes. It does not collect money or reserve stock by itself. One customer
order can claim the link; exact request-key retries recover that original order.
The server checks the link's source again when creating and recovering payment.
The code is removed from the browser URL on entry and is not sent through Onesa
sign-in URLs or saved in persistent browser storage.

The first provider attempt reserves one item from the same inventory used by
cash sales. The verified charge consumes that reservation and earns commission
in the fulfillment transaction. The agent can recover a pending link after a
reload and inspect existing payments while new sales are paused. Digital payments
do not add cash to an agent's shift. The customer receives the existing private
bundle entitlement and paid invoice.

Closing a wallet or declining a card does not release stock at once: the
original intent may still be payable. Only fresh, fully bound provider evidence
of terminal cancellation can release the reservation and permanently close that
sale. One hour after both the link and its quote have expired, housekeeping asks
Stripe to cancel an intent that is still waiting for card details, including
one with only a declined, unpaid charge. The worker then verifies the
cancellation and returns the unit to the agent's stock. Intents in
`requires_action`, `processing` or `succeeded` are never cancelled; they are
rechecked on later passes. An attempt whose Stripe reference was never learned
cannot be cancelled this way and stays reserved for reconciliation.
Uncertain replies retain the reservation for reconciliation. A refunded or
disputed fulfilling charge reverses or reviews its original commission; a second
charge cannot earn a second commission. Partial refunds require review.

| Route | Purpose |
|---|---|
| `POST /v1/staff/agent-checkouts` | Create or replay a scoped agent link using `Idempotency-Key` and `{siteId,bundleId}` |
| `GET /v1/staff/agent-checkouts` | Read the agent's scoped sale history and commission state |
| `GET /v1/staff/agent-checkouts/:id` | Read payment status; recover the creator's still-unclaimed private link |
| `POST /v1/agent-checkouts/preview` | Read bounded public quote terms using `{id,code}`; no customer order details |
| `POST /v1/orders` | Existing customer order route, with optional `agentCheckout:{id,code}` |

Apply migration `039_agent_checkouts.sql` through the existing dedicated
migrator before deploying this service version. Migration
`051_payment_recovery.sql` adds the `partial_refund` review reason and the
invoice retry marker on `verified_charges`; it only touches existing tables, so
the runtime grant manifest is unchanged. Its immutable attribution and
payment-attempt fences protect mixed-version rollouts. Use the existing reviewed
runtime grant updater; the application does not gain migration or deletion roles.
The configured public origin for native-compatible full links is
`https://pasofi.mobile.onesa.eu`.

The full `verify.mjs --integration --browser` gate now includes a separate
Stripe service phase with actual identity/MFA, customer and agent APIs,
PostgreSQL, signed webhook processing, inventory and invoices. Its Stripe SDK
transport and browser Payment Element are explicitly synthetic. It covers direct
and agent card, Apple Pay and Google Pay transport cases, single fulfillment,
commission, refund and duplicate-event behavior; it does not qualify an actual
wallet or merchant. Real sandbox and signed-device results remain separate
acceptance records.

## Native provisioning and acceptance

The replacement app identifier is `onesa.pasofi`. See
`pasofi-frontend/mobile/NATIVE_BUILDS.md` for the exact SDK pins, return URL,
entitlement/build setting and native signing requirements added with this change.
The apps also require the separately qualified [native customer connection](NATIVE_CUSTOMER_CONNECTION.md)
through the public Vercel proxy. Its private cookie and session-retry transport is
implemented behind default-off deployment gates; merchant credentials alone do
not enable it. A true mobile capability records configured proxy qualification,
not proof of the current device's session or wallet acceptance.

Apple's account owner or an authorized developer must provision the actual
merchant ID, create/upload the Stripe payment processing certificate, enable
Apple Pay for the app identifier and regenerate the signing profile. These are
merchant/developer account operations; a source build does not perform them.

Google Pay production use needs the merchant's approved Google Pay configuration
and a properly signed release app. The native SDK uses its test environment for
Stripe test checkout and its production environment only for qualified live
checkout. Device and supported-card availability determine whether a wallet is
shown. Card fallback remains available when the wallet cannot be used.

## Required acceptance record before live activation

Use an isolated demo database, Stripe test keys and a test endpoint signing secret.
Record the source commit, Stripe test account ID, site IDs, native app build IDs
and the test event/intent identifiers. Do not include client secrets or raw events
in the record.

- Web card success, decline, 3DS success/cancellation, reload and lost checkout
  response; the original intent/key must be reused.
- iPhone Apple Pay success/cancellation and unavailable-wallet card fallback,
  using the actual provisioned merchant ID and signed app.
- Android Google Pay test success/cancellation and unavailable-wallet card
  fallback, using the actual signed app and merchant country.
- A client success callback before webhook processing must show unconfirmed
  payment and no usable bundle.
- Duplicate and out-of-order webhook delivery, stale/invalid signature, wrong
  merchant/mode/customer/order/amount/currency, and provider/database timeouts.
- An accepted webhook whose worker exhausts retries, followed by resending the
  same event after recovery; verify one fulfillment. Restrict new merchant charges
  in a synthetic test and confirm existing captured money/refunds still reconcile.
- Confirm the reviewed egress CIDR overlaps no host/Docker/site/Tailscale route,
  DNS and HTTPS work from prepaid, no additional service gained provider egress,
  and the base configuration stays closed when the optional overlay is absent.
- Complete checkout from an actual unpaid HotSpot guest, including Stripe.js or
  native Stripe endpoints and the card issuer's 3DS/SCA challenge and return path.
  Backend egress does not prove that a captive customer can reach those services.
  If the supported flow uses another available internet connection, document and
  test that customer path explicitly. Any exact router walled-garden exception
  requires its own qualification; this change does not broaden router access.
- Exactly one entitlement and invoice after verified payment; test invoice marked
  simulated. Existing voucher, cash, session and quota behavior remains intact.
- Refund/dispute of unused access and review of consumed access. Verify that
  pausing new payments retains callbacks/status/reconciliation.
- Inspect device and service logs for absence of keys, client secrets, raw events
  and card data; verify the native customer-cookie transport is already qualified.

Automated tests use synthetic provider responses and isolated database/browser
fixtures. They do not claim merchant enrollment, a real wallet authorization or a
live charge. No live transaction is part of implementation or CI.

## Primary integration references

- [Docker Compose default-gateway priority](https://docs.docker.com/reference/compose-file/services/#gw_priority)
- [Stripe PaymentIntents](https://docs.stripe.com/payments/payment-intents)
- [Stripe API idempotency retention](https://docs.stripe.com/api/idempotent_requests)
- [Stripe settlement-currency minimum charge amounts](https://docs.stripe.com/currencies#minimum-and-maximum-charge-amounts)
- [Stripe amount validation error codes](https://docs.stripe.com/error-codes)
- [Stripe webhook signatures, retries and ordering](https://docs.stripe.com/webhooks)
- [Stripe.js Content Security Policy](https://docs.stripe.com/security/guide)
- [Stripe native PaymentSheet](https://docs.stripe.com/payments/mobile/accept-payment)
- [Apple Pay provisioning](https://developer.apple.com/help/account/capabilities/configure-apple-pay)
- [Google Pay Android production readiness](https://developers.google.com/pay/api/android/guides/test-and-deploy/integration-checklist)
