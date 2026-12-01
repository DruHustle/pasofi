# Unlimited timed bundles: implementation and activation record

**Status: implementation prepared; activation remains disabled.** This change adds
explicit time-only commercial and network contracts, compatible clients and
assigned USD prices. Database/browser/native CI and physical qualification are
separate acceptance gates. No production time-only sale or router activation is
established by this record. The source baseline was
`ee1e520546bb791174944969579c9c827e2b6819`.

## Requested offers and current presentation

One **Find your fit** section contains equal-width **Fixed Bundles** and
**Unlimited Bundles** tabs with matching card sizes. Horizontal swiping remains
available. Existing published metered offers and prices are preserved.

| Label | Validity seconds | USD price | Initial state |
| --- | ---: | ---: | --- |
| 30 mins | 1,800 | $0.50 | Unpublished; Coming soon |
| 1 hour | 3,600 | $0.75 | Unpublished; Coming soon |
| 5 hours | 18,000 | $1.50 | Unpublished; Coming soon |
| Day | 86,400 | $2.00 | Unpublished; Coming soon |
| Week | 604,800 | $6.00 | Unpublished; Coming soon |
| Month | 2,592,000 | $15.00 | Unpublished; Coming soon |

[Pricing rationale and current market observations](UNLIMITED_PRICING_2026-11-30.md)
compare these offers with the actual Fixed catalogue. Migration042 creates six
new unpublished versions with explicit `time_only` and null byte limits. Planned
UI cards remain separate from purchasable `Product` objects. Only an actual
server-published v2 product can enter checkout; its price and duration take
precedence over the planned display.

Public clients stay on contract v1 until the prepaid service is explicitly given
`PASOFI_ALLOWANCE_CONTRACT_V2_ENABLED=true`. New sales require that rollout gate,
`PASOFI_TIME_ONLY_SALES_ENABLED=true`,
`PASOFI_TIME_ONLY_NETWORK_ENABLED=true` and a valid nonempty
`PASOFI_TIME_ONLY_NETWORK_SITE_IDS_JSON`. Site-bound sale and issuance boundaries
require exact membership. All defaults are off, including in demo. The RADIUS
production overlay passes these explicit settings to prepaid, network and the
RADIUS authority; pre-existing physical qualification gates still apply.

The contract rollout gate defaults off, even in demo. Direct v2 requests do not
bypass its checks on publication, new quotes, provider attempts, agent offers,
stock allocations or cash sales. Explicit v2 metered requests remain available
for qualification. Owned reads, exact retries, paid voucher redemption, provider
fulfillment, invoices and accounting stay available independently of this gate.
After customer cutover, keep the contract gate enabled: pause new Unlimited sales
with their sales/network switches. Downgrading the advertised version would send
clients back to v1, whose truthful response to owned Unlimited terms is
`upgrade_required`.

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
- Previously released native clients extract only the machine error code, ignore a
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
catalogue, customer access, usage and network components. Changes in these paths must be verified together; schema nullability alone is not
an implementation. Legacy simulated EcoCash credit/checkout writers explicitly
reject time-only offers; that adapter is not enabled for live purchases.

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
4. Follow the staged coordinator procedure below. Apply the additive migrations
   and applications with `PASOFI_ALLOWANCE_CONTRACT_V2_ENABLED=false`; complete
   the exact internal gateway routes and separately qualified v2 RADIUS authority
   before the prepaid service advertises `allowanceContractVersion: 2`. Verify
   metered v1/v2 credential round trips in that deployment before publishing the
   capability to customers. Deploy compatible web/mobile clients with all
   time-only publication/sales and site issuance gates default off. Verify the
   older-client migration path; do not treat an unsigned build as a mobile release.
   Reads and fulfillment of already accepted payments must not depend on the
   flag allowing new sales remaining enabled.
5. Review the assigned six prices and the described timing/queue presentation.
   Migration042 creates new immutable unpublished versions; it does not replace
   metered versions. Qualify actual sales sites and allocate authorized stock where needed.
   Map locations are not evidence of site or router qualification.
6. Qualify the actual NAS/profile for no inherited byte cap, rate policy, expiry,
   reconnection and accounting. Hardware changes require the existing owner and
   recovery controls. Record installed-device and physical-router evidence
   separately from synthetic tests, then enable only the qualified scope and
   publish with recorded reasons. Pausing sales must preserve purchased records,
   pending fulfillment, recovery, refunds and network reconciliation.

Assigned prices, tested compatibility, deployed implementation and physical
qualification are separate activation prerequisites. The priced draft cards do
not establish service availability or physical acceptance.

## Staged rollout with the existing deployment coordinator

`local-tools/manual deployment/release-deploy.py` intentionally protects
`postgres`, `radius` and `radius-api`. Its normal runtime phases are network,
prepaid, then remaining applications and gateways. A completed application rollout
therefore does not prove the independently pinned RADIUS authority has changed.
Do not remove those protections or treat a new network image as authority evidence.

1. Prepare the exact qualified main-commit archive and manifest following
   [the existing upgrade guide](../local-tools/manual%20deployment/RELEASE_DEPLOY.md).
   Read the live stack, retained database identity, backup/restore evidence and
   prior operation outcome. Keep the contract gate false or absent, and all new
   time-only gates false/empty. The coordinator preserves existing environment
   files and gates; adding settings to repository Compose files does not modify
   a running installation.
2. Run the coordinator's normal preflight and apply for that reviewed source.
   Verify prepaid migrations `042`/`043`, network migration `007`, the recorded
   exact image IDs and all phase completion checks. Confirm the public
   `/api/capabilities` still advertises `allowanceContractVersion: 1`, the six
   existing Fixed products retain their terms and v1 purchase/recovery continues.
   New clients can be released at this preparatory stage because they follow v1
   until the deployment explicitly advertises v2.
3. Confirm the updated internal gateway serves the exact
   `/internal/v2/network/credentials` and `/internal/v2/radius/grants` routes with
   their existing signed service scopes. Confirm the public proxy and Compose web
   allowlists serve the precise `/api/v2` routes. A route's existence alone does
   not establish issuance or physical access.
4. For the separate authority upgrade, use the established pause/drain procedure
   in [the cash launch runbook](CASH_HOTSPOT_LAUNCH.md#3-qualify-the-separate-radius-authority-and-its-ensure-timer).
   Retain original image IDs, configuration/certificate mounts and the ensure
   timer state. Stop the exact installed ensure timer before the intentional
   replacement. Review a scoped `radius-api` replacement using the qualified
   network image, unchanged database/TLS/service authority and default-off
   time-only network gates. Preserve the FreeRADIUS transport, PostgreSQL and
   unrelated sites. Reconcile any uncertain session before reopening issuance.
5. Read back the actual `radius-api` image ID and its
   `org.opencontainers.image.revision` label, and match both to the reviewed
   source/build record. Requalify the installed `onesa-radius-ensure.py` pins to
   the exact accepted authority image and mount paths; never copy the historical
   checked-in pins over a newer installation. Verify existing transport bindings,
   trusted internal routes and the timer's test run before restoring its recorded
   schedule. Neither source checkout nor container health alone establishes this.
6. Record successful metered v1 and v2 credential/grant round trips through the
   actual deployed services, including replay/version behavior. Then set only
   `PASOFI_ALLOWANCE_CONTRACT_V2_ENABLED=true` in the existing prepaid deployment
   configuration and apply the reviewed scoped change. The RADIUS Compose overlay
   forwards this optional input to prepaid only; its default is false. Read back
   `/api/capabilities`, `/api/v2/bundles`, owned usage/history and exact service
   image identities. Keep Unlimited publication and sales disabled at this step.
7. Complete the installed-client migration and physical time-only site checks
   above before enabling any time-only sales/issuance gate or publishing a new
   bundle. Record per-site evidence and reasons. For an ordinary sales pause,
   leave the deployed v2 contract enabled so customer history and recovery stay
   on the supported contract.
