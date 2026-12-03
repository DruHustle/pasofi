# Customer activity and automatic sale attribution

These additive contracts distinguish purchase attribution, network access and
usage history. A bundle is still selected for network access by its customer,
validity and remaining allowance, without filtering by the site where it was
sold. They do not qualify a physical hotspot, geolocation or payment provider.

## Site context and sale attribution

`GET /v1/sites` remains a public, cookie-independent catalogue of enabled
`{id,name}` sales locations. It also returns the provider-routing context and
the cash context used by earlier clients.

```json
{
  "purchaseContext": {
    "asOf": "2026-11-29T10:00:00.000Z",
    "cash": {
      "status": "ready",
      "site": {"id": "11111111-1111-4111-8111-111111111111", "name": "Example location"},
      "source": "sole_qualified_site"
    },
    "online": {"status": "unavailable", "reason": "no_qualified_site"}
  }
}
```

Each channel requires its existing sales gates and an enabled sales location.
Cash eligibility requires the operator's cash-site acceptance. Direct online
checkout uses the provider's qualified sales locations for payment-method
eligibility. A public fallback is available when exactly one location
qualifies for that channel. The buyer checkout leaves this routing context
out of the form. Direct online payments carry no selling-agent attribution.

The existing private `GET /v1/network/session` adds `customerId` and the same
`purchaseContext`. It first prefers a single owned active grant with a NAS,
accounting received within 90 seconds, an unexpired deadline and entitlement,
and no hold, anomaly or disconnect request. Its selection source is
`network_session`. Pending, stale and unverified grants cannot prove a location.
Multiple unresolved grants produce `ambiguous_session`. Multiple qualifying
locations without a healthy owned connection produce `ambiguous_sites`.

The online client uses the private result when an account is established.
Private errors or an unexpected `customerId` fail closed. The `asOf` timestamp
bounds the observation. Saved online orders and approved agent checkout offers
keep their original payment context and terms.

When `agentCashPairing` is available, the customer creates a private cash
reference by choosing a bundle. Sale location comes from the approved agent's
selected selling location, with an open shift and stock at that location.
A pending bundle-only reference has no sale location. The completed receipt
records the seller and location from the committed sale. Older pending
references that already carry a site can be recovered with their original
terms. Site approval and eligibility are checked at confirmation.

No SSID, BSSID, IP-to-location guess, client coordinate or native geolocation
permission is introduced. Native `/sites` and `/payments/methods` remain public
reads without the private account cookie.

## Payment-method eligibility

`GET /v1/payments/methods?siteId=...&bundleId=...` retains its existing response
and adds `unavailableReason`. An eligible method gives `null`; an empty list
identifies one of `site_not_qualified`, `currency_not_supported`,
`amount_below_minimum`, `amount_above_maximum`, or `no_qualified_method`.
The amount cases include `minimumMinor` or `maximumMinor`, respectively, and
`currency`. Values come from the configured eligible providers, never from
frontend assumptions. Failed reads remain errors, distinct from a successful
empty list. This does not change catalogue prices: a USD 0.50 bundle remains
USD 0.50 even when the card merchant minimum is USD 1.00.

## Activity scope

`GET /v1/usage` remains the current allowance contract used by existing clients
and network safety checks. The new history view is
`GET /v1/usage?view=activity`, with optional `limit` (1–100, default 25) and
`offset` (0–1,000,000, default 0). Pagination without this view and combinations
with `entitlementIds` are invalid. No request parameter chooses an account or
guest/member scope.

The identity service verifies the private session and supplies `guest` to the
prepaid service over the existing authenticated internal resolver. It rechecks
the active token after external identity verification. Missing classification
returns `503 identity_unavailable` for activity, never account-history access.

Every response includes `customerId` and `asOf`. Guest responses have exactly:

```text
scope: "session"
availability: "current" | "none" | "unverified" | "ambiguous"
session: ActivitySession | null
```

Only a unique healthy current owned network session is included. Closed,
stale, held, revoked, expired or ambiguous sessions expose no usage counters.
Guest activity contains no lifetime, allowance, entitlement-history or
pagination fields. It does not fall back to the allowance snapshot.

Member responses contain `scope:"account"`, exact decimal-string
`lifetimeAccountedBytes`, `sessions`, `hasMore` and `nextOffset`. History includes
all owned states, in descending `issuedAt,grantId` order, with bounded pagination.
The lifetime total is independent of the page. No other account's rows are used.

`ActivitySession` contains `grantId`, `siteId`, nullable `siteName`, `state`,
`issuedAt`, nullable `closedAt` and `lastAccountingAt`, exact decimal-string
`chargedBytes`, and `connected`. A historical row is not a claim of present
connectivity. Each activity read uses one PostgreSQL statement snapshot and a
local two-second statement timeout.

## Cash purchase without a customer app

When `paperCashReceipts` is advertised, an approved agent may explicitly select
`delivery:"paper"` on the existing staff cash-sale route. This mode accepts no
pairing code or phone number. The original `receipt` default still requires
private customer pairing, and SMS retains its independent delivery gates.

Paper delivery is stored in both the sale and its delivery record and is part
of the existing request fingerprint. An idempotency key cannot switch between
paper and paired delivery. Staff approval/MFA, assigned site, accepted cash
location, open shift, stock, published price/currency, exact cash confirmation
and pause serialization all remain required. The sale response contains no
voucher. Only the existing authorized private receipt endpoint returns its
voucher for the selling agent or authorized administrator to print or hand to
the customer. The public invoice never grants voucher or network authority.
The delivery worker receives `channel:"none"`; no SMS is sent for paper.

The customer can later redeem that bearer voucher once through the existing
customer flow. A paper sale does not create a customer session or connect a
device. Actual access to the captive portal after free trial/data exhaustion
still needs the site's independently verified pre-login network configuration.

## Deployment order and verification boundary

Deploy the additive identity resolver before enabling the new activity client.
Apply migration `041_paper_cash_receipts.sql` with the dedicated prepaid
migrator, then deploy prepaid. It expands two delivery check constraints and
adds the paper/unpaired invariant; it adds no columns, tables or runtime grants.
The existing notification binary already handles the `channel:"none"`
projection. No provider, router or email qualification is changed by this code.

Apply the agent cash pairing migration before deploying the prepaid API that
advertises `agentCashPairing`. Deploy the web and mobile clients after the new
API is available. Older clients retain their existing allowance and
paired-receipt contracts. Retain the expanded schema to preserve paper and
bundle-only pairing records. The existing controls can pause new cash sales
while preserving recovery of paid receipts.

Integration fixtures use only owned disposable PostgreSQL databases and
synthetic identities, accounting and provider responses. They establish the
software contracts, not physical paper handoff, live payment, email delivery,
hotspot availability or authenticated native-device behavior.
