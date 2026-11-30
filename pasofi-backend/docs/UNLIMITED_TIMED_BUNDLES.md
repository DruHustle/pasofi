# Unlimited timed bundles: implementation and activation record

**Status: design and preparation only.** Time-only allowances, the contracts below,
and their production gates are not implemented or enabled by this record. No new
prices are approved. Supplying prices alone will not make these offers sellable.
The source baseline reviewed was `c14ff3bdf3e8c70686b074c3b42954b5cd78ac7c`.

## Requested offers

Add a swipeable **Unlimited Data** row below the existing bundles, preserving the
existing published metered offers and prices.

| Label | Validity seconds | Price | Initial state |
| --- | ---: | --- | --- |
| 30 mins | 1,800 | Unconfirmed | Draft; purchases disabled |
| 1 hour | 3,600 | Unconfirmed | Draft; purchases disabled |
| 5 hours | 18,000 | Unconfirmed | Draft; purchases disabled |
| Day | 86,400 | Unconfirmed | Draft; purchases disabled |
| Week | 604,800 | Unconfirmed | Draft; purchases disabled |
| Month | 2,592,000 | Unconfirmed | Draft; purchases disabled |

Keep unpriced UI drafts separate from sellable `Product` objects and checkout
handlers. Show an explicit unavailable/price-unconfirmed state. Do not use a zero
price, an invented price, or a large finite byte allowance. The current admin API
requires a positive price and byte limit even for an unpublished database version;
therefore an unpriced UI draft is not a `bundle_versions` row.

## Timing and selection

Use the existing wall-clock validity model: payment or voucher redemption does
not start the timer. The first accepted Accounting-Start sets `activated_at` to
the original grant's `issued_at`; this conservatively includes any preparation
delay. Time then continues while disconnected. Day means 24 hours, Week 7 days,
and Month 30 days, not a calendar month or accumulated connected time.

Preserve the current activation queue unless a separate product decision changes
it: an eligible activated entitlement precedes unactivated entitlements, then
purchase time and ID determine order. Buying Unlimited does not automatically
replace an active metered plan. The purchase UI must make this clear. Preserve the
existing start-by deadline and one-active-connection rules.

Individual grants are currently limited to 24 hours and the RADIUS response
subtracts a 30-second safety margin. Longer offers require reconnection within
their original entitlement expiry. A shorter grant deadline must never reset or
replace the bundle's expiry.

## Allowance and compatibility contract

Use an explicit discriminator throughout immutable commercial terms:

```ts
type Allowance =
  | { allowance_type: 'metered'; byte_limit: string }
  | { allowance_type: 'time_only'; byte_limit: null };
```

For metered allowances, the byte string is a positive integer. Only `time_only`
permits null. Both require finite positive `validity_seconds`. Quotes that already
use camelCase carry the equivalent `allowanceType` and `byteLimit` fields. Include
the discriminator in immutable comparisons, hashes and idempotent replay checks;
use null-safe SQL equality. Do not convert null to `"null"`, zero, or infinity.

Introduce explicit `/api/v2` routes, mapped to owning-service `/v2` routes, for
catalogue, access, usage, and operations that expose or create changed terms:
orders and order quotes, agent checkout previews, cash references/receipts, voucher
redemption, and new network credential issuance. Reuse shared business handlers;
do not duplicate fulfillment logic. Audit payment-method lookup and order status
for their quote payloads as part of this boundary. Authentication, sessions,
recovery, invoice metadata/PDF download, disconnect and reconciliation do not need
a version change solely because a data allowance becomes time-only.

V2 usage must separate finite metered totals from time-only active/queued
entitlements, with activation, start-by and expiry timestamps. Report actual
measured usage independently. A time-only session has explicit mode and null
`reservedBytes`/`reservationOutstandingBytes`; its measured `chargedBytes` remains
an integer string. Never sum unlimited allowances into a finite GB balance.
Connection eligibility must come from the mode-aware server rules, not a client
test that finite remaining bytes are greater than zero.

Legacy behavior must remain deliberate:

- The v1 public catalogue returns metered products only. Existing metered clients
  and purchases retain their current contract.
- A v1 private response that would expose unsupported owned terms returns
  `426 {"error":"upgrade_required"}`; it must not omit owned purchases or invent
  finite terms. Reject incompatible new payment/redemption requests before their
  side effects. Retain recovery, help, invoice access and disconnect operations.
- The released native clients extract only the machine error code, ignore a
  server `message`, and have no `upgrade_required` mapping. Their Account view
  shows a generic retry message; usage polling marks the balance unverified.
  **A new error payload cannot remotely add a clear upgrade screen to those
  binaries.** Add explicit upgrade handling to the preparatory client release,
  stop futile usage retries for that state, and verify an approved migration path
  for older installations before activation. Versioned endpoints alone do not
  solve cross-device ownership of Unlimited purchases.
- Update Android and iOS `CustomerApiPolicy`, their tests, the Vercel/native proxy
  allowlists and query validation, and `pasofi-frontend/web/nginx.conf` for the
  precise new routes. Do not broaden arbitrary URL/header permissions. Preserve
  public-read classification, cookie isolation and owner-change cancellation.

## Storage and fulfillment changes

Add migrations in the owning services; do not rewrite historical migrations or
published terms. Backfill existing allowances as `metered`. Copy the mode and
nullable limit through `bundle_versions`, `purchase_orders`,
`purchase_entitlements`, `agent_sales`, `receipt_pairings`, `agent_checkouts`, and
any supported EcoCash credit snapshots. Simulated credits must remain ineligible
for real network access. A narrower digital-only implementation must explicitly
reject time-only cash/agent paths until their snapshots and fulfillment support
are complete.

Make `access_grants` reservations nullable only for time-only grants. Widen measured
`consumed_bytes`, `charged_bytes` and operator-resolution measurements to an integer
numeric representation that accommodates accepted counters and accumulated grants.
Each directional counter can be uint64; their sum can exceed signed bigint.
Metered quota bounds remain enforced. Time-only usage must not be clipped to a
reservation or flagged merely for exceeding one.

Preserve verified provider retrieval, amount/currency/order/site binding, guest
ownership, duplicate-event handling, reversals, stock and commission controls.
Use a new invoice snapshot schema for time-only terms and render both old and new
snapshots; retain historical invoice contents and PDFs. Staff catalogue editing
needs allowance type plus minute/hour/day duration inputs.

Primary implementation areas are prepaid `app.ts`, `commerce.ts`, `checkout.ts`,
`payments.ts`, `vouchers.ts`, `cash-references.ts`, `agent-checkouts.ts`, `invoices.ts`,
`invoice-pdf.ts`, `lifecycle.ts`, `grants.ts`, `usage.ts`, `network-lifecycle.ts`,
`radius-internal.ts` and `network-admin.ts`, plus the mirrored web/mobile business,
catalogue, customer access, usage and network components. Existing code contains
finite-byte assumptions in all of these paths; schema nullability alone is not
an implementation.

## Network enforcement

Persist an `access_contract_version` on issued network credentials, defaulting
historical credentials to 1. A v2 credential route uses a distinct signed internal
issue/replay scope and persists version 2. Exact retry must preserve the version;
RADIUS must read it from stored credential authority, not from arbitrary login
attributes. Use an explicit v2 internal grant route/scope and a response with
`contractVersion: 2`, `allowanceType`, and positive-string or null `reservedBytes`.
Old service instances must fail closed rather than strip an unknown request field.

A legacy grant request must reject an unsupported next entitlement before reserving
it; do not silently skip or reorder the customer's activation queue. For an
explicit time-only grant, omit both `Mikrotik-Total-Limit` and
`Mikrotik-Total-Limit-Gigawords`. Retain `Session-Timeout`, Class/generation,
60-second interim accounting, existing speed policy, NAS binding and post-issue
credential revalidation. Unlimited data does not imply unlimited speed.

Preserve monotonic counter checks, holds, replay fencing, late/after-stop anomaly
handling, and independently verified closure. A Stop packet alone still cannot
release a session. Accounting, disconnect, final settlement and reconciliation
must continue for both modes when new sales or issuance is paused.

## Required verification and activation sequence

1. Implement and test additive migrations and immutable term propagation using
   disposable databases. Prove existing metered rows, prices and invoices remain
   unchanged, including after upgrade and mixed-mode purchases.
2. Test both contracts: legacy catalogue remains usable; incompatible owned terms
   produce an explicit error rather than omission; mutation rejection occurs
   before payment/redemption; v2 history, quotes, invoices and usage remain truthful.
   Exercise both native allowlists and proxy routing with released-client fixtures.
3. Test time-only activation, offline expiry, FIFO selection, reconnects, counters
   beyond a metered allowance and signed-bigint range, revocation, replay, delayed
   accounting, restart/uncertain sessions, and final operator settlement. Assert
   absence of both RADIUS byte-cap attributes, correct finite Session-Timeout and
   unchanged metered responses. Test old/new credential-version replay conflicts.
4. Deploy additive service support and compatible web/mobile clients with all new
   time-only publication/sales and site issuance gates default off. Verify the
   older-client migration path; do not treat an unsigned build as a mobile release.
   Reads and fulfillment of already accepted payments must not depend on the
   flag allowing new sales remaining enabled.
5. Confirm six prices and the described timing/queue presentation. Create new
   immutable unpublished versions with the approved terms; do not replace metered
   versions. Qualify actual sales sites and allocate authorized stock where needed.
   Map locations are not evidence of site or router qualification.
6. Qualify the actual NAS/profile for no inherited byte cap, rate policy, expiry,
   reconnection and accounting. Hardware changes require the existing owner and
   recovery controls. Record installed-device and physical-router evidence
   separately from synthetic tests, then enable only the qualified scope and
   publish with recorded reasons. Pausing sales must preserve purchased records,
   pending fulfillment, recovery, refunds and network reconciliation.

Prices, compatibility, implementation and physical qualification are separate
activation prerequisites. None is established by the draft row or this document.
