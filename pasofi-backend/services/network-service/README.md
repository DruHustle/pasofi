# network-service

Independent build: `npm ci && npm run build`. The service owns its database, NAS registry, temporary network credentials and router observations. The prepaid-access service owns customers' entitlements and the usage ledger. No cross-service database access is required.

`DATABASE_POOL_MAX` sets the size of the service's database pool. Unset or empty means 6; any other value must be an integer from 1 to 50, or the service refuses to start. The production default fits the runtime role's `CONNECTION LIMIT 12`, which this service shares with both RADIUS authority processes (3 connections each, not configurable) (`infra/production/roles.sql`) and the database's `max_connections=80`; raise it only together with those limits.

Apply migrations separately with the migration identity before starting runtime processes. The local demo uses a disposable database owner; the [production foundation](../../infra/production/README.md) separates owner, migration and restricted runtime roles. Production network access remains disabled until the actual router, private transport and accounting behavior pass acceptance. See [build status](../../docs/BUILD_STATUS.md) and the [first-router inspection](../../pasofi-routeros/site-01/INSPECTION.md).

## Customer credentials and registered sites

The ordinary HTTP service exposes two **private** routes: `GET /internal/v1/network/sites` and `POST /internal/v1/network/credentials`. Only prepaid-access can call them using a short-lived HS256 service token with the exact issuer, subject, audience and `network:sites`, `network:credentials` or `network:credentials:replay` scope. They are not public gateway routes. Customer-facing `/api/network/*` requests go through prepaid-access, which verifies the customer session, usable entitlement, existing grants and account holds.

Both `PAMOFI_CUSTOMER_NETWORK_ENABLED=true` and the applicable RADIUS gate are required. Demo uses `APP_ENV=demo`, `NODE_ENV=development` and `INTERNAL_RADIUS_ENABLED=true`; non-demo requires `PAMOFI_RADIUS_QUALIFIED=true`. Missing keys, database or service authentication fail closed. Configure a dedicated random `INTERNAL_NETWORK_SECRET` of at least 32 bytes.

The enabled NAS registry supplies `accessPoints: [{nasId,siteId,siteName,name,loginUrl}]`, with one choice per registered gateway whose HTTPS HotSpot URL is safe. The legacy `sites: [{id,name,loginUrl}]` list contains only sites with exactly one enabled NAS. Registering several gateways at one sales site must not silently select the first router. Registry inclusion does not prove physical reachability or customer qualification. Login URLs must end exactly in `/login`, without a query, fragment or embedded credentials; customers cannot supply an endpoint.

Credential requests take `customerId`, `siteId`, a UUID `requestKey`, and optional `nasId`. New clients send the exact site/NAS pair. A legacy request without `nasId` can replay its original owned credential; a new request requires one enabled NAS at that site, otherwise `nas_selection_required`. Under the credential/registry locks, the service validates the selected pair and registered URL. Responses contain `siteId` and `nasId` with the credential and URL. Reusing a key for another NAS is an idempotency conflict.

New issuance creates a two-minute NAS-bound random username/password, stores a SHA-256 verifier and AES-256-GCM delivery copy, and is limited to ten credentials per customer per minute. When prepaid-access also names the browser window (`windowKey`), the limit is ten per window and fifty per customer, because several people can share a bundle. Replays preserve the original secret and expiry. Disabled NAS entries, mismatched retries, expired/revoked credentials and unavailable encryption keys are rejected.

For an eligible existing pending reservation, prepaid-access sends the private `replayCredentialId` with the distinct `network:credentials:replay` scope. This is the credential ID stored in the locked grant's `request_key`, not the browser's request key. The network service must find that exact credential for the authenticated customer and original browser key; a missing or different credential is rejected before any insertion. The replay field and replay scope must appear together; either mismatched combination is denied before SQL. Older network versions reject this new scope even if their request validator removes the new field, so a mixed deployment cannot turn a replay-only request into issuance. This internal replay authority never appears in the public request schema. It creates no grant, accounting-session ID or extended deadline.

Deploy network first, then prepaid, then web/mobile. New clients require `accessPoints` and do not infer a NAS from a legacy deduplicated list. The selection/replay change needs no new migration; release preflight must still check migrations from the actual deployed baseline. The production launch, accounting and physical acceptance gates remain unchanged.

`RADIUS_CREDENTIAL_KEYS` is a JSON object mapping positive integer key versions to independent 64-hex-character keys; `RADIUS_CREDENTIAL_KEY_VERSION` selects new issuance. Retain old keys until their delivery windows have expired, then rotate deliberately. Production loads these values from individual secret files through the common entrypoint. Never put a real key, password, voucher or router credential in Git, URLs or logs.

## RADIUS listener and accounting

The separate `dist/radius-server.js` process terminates mutual TLS for FreeRADIUS. Configure `RADIUS_CA_FILE`, `RADIUS_SERVER_CERT_FILE`, `RADIUS_SERVER_KEY_FILE`, the exact SHA-256 `RADIUS_CLIENT_FINGERPRINT`, its own network `DATABASE_URL`, `PREPAID_URL` and the scoped service secret. It is not automatically started by the ordinary HTTP process. Its bind address defaults to loopback. A production listener requires the explicit qualification gate and an HTTPS prepaid endpoint with certificate verification; demo HTTP is allowed only behind the demo gates.

FreeRADIUS supplies the NAS name through its authenticated client mapping. The
authority accepts `X-PasoFi-NAS` and the existing `X-PamoFi-NAS` spelling, one
header per request, after verifying the configured client certificate. Authorization
binds the credential, registered NAS/site, ledger grant, generation and session.
V2 replies use a `pasofi:` prefix in the opaque `Class` attribute. The authority
accepts both prefixes for accounting and v1 replies retain the existing prefix.
Keep an authority that supports both prefixes available for rollback once v2
sessions are issued. Replies include a conservative session deadline and
metered grants include RouterOS byte limits. Accounting combines octets and
gigawords and acknowledges only after a durable ledger write. Start,
Interim-Update, Stop and NAS Accounting-On/Off are supported. RouterOS repeats
Accounting-On for more than a minute, so it can arrive after people have signed
in again. It therefore only marks the open grants of that NAS, and the worker
below asks the router which of them are really over; credentials older than two
minutes are revoked. See [the packet lab](../../pasofi-radius/README.md)
for real FreeRADIUS coverage.

An Access-Accept carries the end of the bundle as `Reply-Message`
`PF:ends=YYYY-MM-DDTHH:MM:SSZ` once the ledger sends it. The router's status page
reads it; `Session-Timeout` is only the end of this connection. For a bundle that
several phones may use at once the number follows: `PF:ends=…Z;phones=3`.

## Several phones on one bundle

The ledger counts how many phones may use a bundle at once and decides who gets a
place. Its switch is `PASOFI_PHONES_PER_BUNDLE` in prepaid-access; this service has
none. It always sends what the ledger needs, and a ledger that does not know the
fields ignores them:

| Field | What it is | Sent with |
| --- | --- | --- |
| `phoneKey` | HMAC-SHA256 over customer and Wi-Fi address, key derived from `INTERNAL_NETWORK_SECRET`. The same phone has the same key at every site, and another one for another customer | every sign-in whose router names the address |
| `windowKey` | Which browser window the phone was joined with. Prepaid-access makes it and sends it with the request for sign-in details; it is stored with them, goes to the known phone, and from there back to the ledger | sign-ins for which one is stored |
| `take` | The person asks for the place of another phone | `take-<address>` |

Both keys are 64 hex characters, never appear in an answer or a log, and are
deleted with the phone after 30 days. A new `INTERNAL_NETWORK_SECRET` gives every phone
a new key: then a phone counts as another one until its old connection has ended.

The migration `011_phones_per_bundle.sql` comes first. The place of this service and of both
listeners in a release, and the way back, are in [the one
order](../../local-tools/manual%20deployment/RELEASE_DEPLOY.md#one-order-for-the-release-of-january-2027). Before an older
version of this service or of a listener runs again, the ledger's switch must no longer be `on`.

## Known phones

`PASOFI_KNOWN_PHONES` lets a phone that signed in with a bundle come back online
without a page: `off` (default), `learn` (remember phones, let none in by
address) or `on`. Any other value stops the listener from starting. Only the
RADIUS listeners read it, each site's its own (the table below). A change works
only after that listener is recreated; a restart keeps the old value. Do it in a quiet
hour, and let `learn` run for some days before `on`: see [the order at a
site](../../pasofi-routeros/portal/known-phones/README.md#the-order-at-a-site).

After an ordinary Access-Accept the listener stores a hash of the Wi-Fi address
that the router reported, different per site, with the customer. The key comes
from `INTERNAL_NETWORK_SECRET`, so both processes need the same one, and a new
secret forgets every phone. The address itself is never stored or logged. A phone
belongs to its latest customer. How many phones a customer has depends on the
bundle, whose number the ledger names with each accepted sign-in:

| The ledger's answer | Known phones of this customer |
| --- | --- |
| no number, or one phone | the latest one. That holds for all sites together, and the same phone at another site counts as another phone |
| more than one phone | the latest ten at each site. Ten, because a phone can change its address |

With a number in the answer, this phone is also forgotten for other customers at
every site, so a phone that was sold or lent does not come back with its former
owner's bundle. A sign-in with valid details that the ledger refuses with `phones`
or `wait` makes the phone known too and forgets no other one: the router's page goes
on with its address. So a listener that is switched off stores nothing, but after an
ordinary sign-in it still deletes by these rules what other sites know. It does so
beside the answer; `not forgotten` in the log counts the times it failed. Phones are
deleted after 30 days without a connection, hourly, by the process that runs the
reconciliation worker.

RouterOS asks with the address as `User-Name`, either plain or, from the
router's page, as `again-<address>` (by itself), `start-<address>` (a person
pressed a button) and `take-<address>` (that person wants the place of another
phone). The name must equal `Calling-Station-Id`; the password is
ignored. The listener asks the ledger's `/internal/v1/radius/rejoin` and answers
with an accept or with HTTP 401 and a `Reply-Message`:

| `Reply-Message` | Meaning |
| --- | --- |
| `PF:wait` | The last connection is not settled yet, the customer is moving to another phone, the router asked too often, the phone was let in too often, or the ledger did not answer; ask again |
| `PF:used-up` | The bundle ended and no other one is waiting |
| `PF:next` | The bundle ended and another one that works at this site waits; only `start-` begins it |
| `PF:paused` | The customer pressed Disconnect; only `start-` or an ordinary sign-in ends that |
| `PF:phones=3` | As many phones as the bundle allows are online, here three. `take-` asks for the place of the one that came online last |
| `PF:code` | The next bundle was bought after this phone joined with an earlier code, so it needs its own code or a sign-in |
| `PF:review` | The account is under review |
| `PF:none` | Unknown phone, no open account session, or no bundle for this site |
| `PasoFi is not responding` | Not from this service but from FreeRADIUS, when this service does not answer or answers with an error. Only for `again-`, `start-` and `take-`. The router's page takes it for "no answer", not for "no bundle" |
| none | The switch is off, or the names differ. The router's page takes this for "no bundle" |

`take-` is always refused, mostly with `PF:wait`; the page then signs in with
`start-`. So no router ever lists a session under that name. A ledger from before
this question would take it for `start-`: the listener answers `PF:wait` then too,
and the worker ends the unused connection. An ordinary sign-in gets the same words
as soon as the ledger names a reason.

A refusal must stay an HTTP 401: FreeRADIUS turned a 200 with `Auth-Type` Reject
into an accept. Limits per listener: 1,500 questions a minute per router from known
phones, which is room for about 180 phones that wait after a power cut, and ten
accepted questions in ten minutes per phone. Beyond either limit a known phone gets
`PF:wait` and the ledger is not asked; the log counts it as `too many`. When there were questions, the log has one
line a minute per NAS with the number of each outcome:

```text
network-radius: sign-ins by Wi-Fi address in the last minute, router <NAS id>: accepted 3, wait 2, unknown phone 5
```

`wait` many times for the same NAS can mean that one address is online twice.
`remembered` counts phones stored after an ordinary sign-in, `remembered, phones`
and `remembered, wait` those stored after a refused one.

Earlier sign-ins of a phone end only when a new one is accepted, never with a
refused question: the phone can still be online. An ordinary sign-in from a known
phone names the phone's earlier sign-ins to the ledger (`priorKeys`), so that it
can go on right after a connection by address whose Stop has arrived.

FreeRADIUS asks about up to 32 phones at the same moment (`pool` in
`infra/radius-production/rest.conf`; `pasofi-radius/lab/rest.conf` is the same
apart from the certificate paths). The listener shares its three database
connections among them; 32 and 40 questions at once took it about a second.

| Container | Runs | `INTERNAL_NETWORK_SECRET` | `PASOFI_KNOWN_PHONES` |
| --- | --- | --- | --- |
| `network` | HTTP process with the reconciliation worker | yes | not read |
| `radius-api` | RADIUS listener of the first site | yes, the same | yes |
| `radius-api-site02` | RADIUS listener of the second site, own Compose project and image variable | yes, the same | yes, from `PASOFI_RADIUS_SITE02_KNOWN_PHONES` |
| `radius`, `radius-site02` | FreeRADIUS; `default.conf` removes the raw CHAP octets | no | no |

Apply migration `010_known_phones.sql` first: the new code reads its columns in
every process. Then release `prepaid-access` and `network`, then the listeners.
Turn a switch on only when `network` runs this version. An older worker looks
for the sign-in's random user name, which the router never shows for a phone by
address, and reports a connected phone as absent.

## Disconnect and reconciliation

The optional worker starts only with `NETWORK_RECONCILER_ENABLED=true`. It asks prepaid-access for up to 200 pending grants (an older ledger gives 50), of which the ledger names the urgent ones first. For each router it then revokes the credentials of the connections that have to end, reads the router's whole list of active HotSpot sessions once, deletes their session IDs, and reads the list once more: that second answer is the evidence for all of them. So a pass costs a slow router two lists and one request per session that is ended, however many phones wait. An ordinary sign-in is found by its exact generated username. A phone that came back by address is listed under its address, so the worker compares hashes. The old and the new session of one phone look the same there; once a newer sign-in of that phone has been accepted, the worker neither deletes nor reports anything for the older one. A successful DELETE alone is never proof of absence. When the first list already shows no session, that answer is the proof, because the credential was revoked before it was asked, and it is sent before any removal starts. The same holds for a quiet connection whose credential had been revoked earlier, for example by a restart notice: a slow router is asked once. A quiet connection that is still listed is left alone. Removals stop after 150 seconds, or after one without an answer; the rest follows in the next pass. Requests use HTTPS with normal certificate validation, bounded responses, 30-second timeouts (a busy hAP lite can take 10–25 seconds for one TLS request) and no redirects.

A pass starts every ten seconds. Each router has at most one pass running, so a slow or unreachable router delays only its own site. When the ledger refuses the evidence for one grant, the worker logs that grant once and continues with the next. A private CA can be supplied per router.

`ROUTEROS_ROUTERS_FILE` points to a protected JSON array. Each entry contains `nasId`, an HTTPS `url` ending exactly in `/rest/`, `username`, `password` and optionally `caFile`. Use the dedicated restricted router account approved for this operation. Configure only inspected management endpoints reachable through the private network. No user-provided URL is accepted. Keep this file outside the repository and mount it only into the network process.

The worker submits independently observed absence plus credential-fencing evidence bound to the grant/site/NAS/generation/session. The ledger releases a reservation only when durable final accounting and fresh independent absence agree. Missing Stop, counter regression, late higher usage, unreachable routers and ambiguous responses retain the reservation or account hold. The administrator review flow requires explicit evidence and audited final counters; it cannot silently reset a customer's balance. Shutdown cancels pending router requests before the database pool closes.

## Central router fleet management

The staff application can use a single approved administrator session to inspect
and change explicitly enrolled routers through this service. The browser never
receives a router endpoint, service password or CA file. Prepaid-access verifies
the current approved staff session, MFA and administrator role on every request,
then signs a short-lived internal token. This service requires the exact
prepaid-access issuer/subject, network audience and `router-fleet:read` or
`router-fleet:write` scope, plus an `actorId` UUID and positive decimal-string
`actorVersion`. A browser cookie or caller-supplied actor body is insufficient.

`ROUTER_FLEET_ENABLED=true` enables the private fleet API; both
`ROUTER_FLEET_WRITES_ENABLED=true` and a device's `allowWrites: true` are needed
to prepare, apply or prepare a rollback. Both switches default off. They are
independent of the sales, customer network and RADIUS qualification gates, so a
registered router can be inspected while customer access remains disabled.
Reconciliation observes an earlier uncertain operation without writing to the
router and remains available when write qualification is disabled.

`ROUTEROS_FLEET_FILE` must name an absolute, regular, non-symlink JSON file,
outside the repository, not writable by group or others. Put the file in the
protected production secret directory and mount it only into network-service.
Use a **separate restricted RouterOS account** from the disconnect reconciler:
RouterOS serializes requests belonging to the same user. Each of at most 100
entries has this shape; all values below are placeholders:

```json
[
  {
    "nasId": "11111111-1111-4111-8111-111111111111",
    "url": "https://10.77.0.2/rest/",
    "username": "pasofi-fleet",
    "password": "REPLACE_IN_PROTECTED_FILE",
    "caFile": "/run/secrets/router-fleet-ca/11111111-1111-4111-8111-111111111111.pem",
    "expectedSerial": "COPY_FROM_INSPECTED_HARDWARE",
    "allowWrites": false,
    "targets": [
      {"key": "identity", "kind": "identity"},
      {"key": "customer-comment", "kind": "interface", "name": "wlan1"},
      {"key": "customer-radio", "kind": "wireless", "name": "wlan1"}
    ]
  }
]
```

Every NAS must already exist in this service's registry. Hardware serials and
canonical endpoints must be unique across entries, so two NAS aliases cannot
bypass the per-device write fence. Enrollment does not
insert, enable or reassign a NAS. Production endpoints must use HTTPS on port
443 at exactly `/rest/`, with no credentials, query or fragment in the URL.
Literal endpoints must be private IPv4 addresses; DNS answers are restricted
to private IPv4 addresses at connection time. Certificates and hostnames are
verified against the configured public CA, with no redirect following. The
explicit demo/development pair permits loopback and ephemeral ports for local
HTTPS tests. The expected hardware serial is mandatory and is checked before
configuration reads, again before every write, and during readback. A target
list contains 1–16 unique, inspected names/keys; no API can add a new target or
choose a RouterOS path, command, endpoint or method.

| Target kind | Permitted fields | RouterOS menu |
| --- | --- | --- |
| `identity` | `name` | `system/identity` |
| `interface` | `comment` | `interface` |
| `wireless` | `ssid`, `disabled` | `interface/wireless` |
| `wifi` | `configuration.ssid`, `disabled` | `interface/wifi` |
| `hotspot-profile` | `rate-limit`, `idle-timeout`, `keepalive-timeout` | `ip/hotspot/user/profile` |

Only inspected customer radios and profiles should appear in this list. An
SSID change or disabling a customer radio can interrupt those customers;
review the preview before applying. Management/uplink interfaces, security,
firewall/NAT/routing, WireGuard, VLAN/bridge topology, device users, passwords,
RADIUS secrets, scripts, imports, resets, reboots and firmware changes are not
supported. RouterOS models lacking the expected menu or explicit SSID field
fail closed for that target. An MR20 or other non-RouterOS access point requires
a separately qualified adapter.

The private contract lives under `/internal/v1/router-fleet/routers`:

| Method and suffix | Result |
| --- | --- |
| `GET /` | Registered inventory, configuration availability and write qualification; registration alone is not an online observation |
| `GET /:id` | Live verified device and allowed target values, field descriptions, per-target revisions and observation time |
| `GET /:id/changes` | Most recent 50 saved changes |
| `GET /:id/changes/:changeId` | Saved execution status |
| `POST /:id/changes` | Prepare one target with `{targetKey, expectedRevision, values, reason, requestKey}` |
| `POST /:id/changes/:changeId/apply` | Apply a prepared change, body `{}` |
| `POST /:id/changes/:changeId/reconcile` | Observe an uncertain or stale applying change after its `reconcileAfter`, body `{}` |
| `POST /:id/changes/:changeId/rollback` | Prepare a new inverse change with `{reason, requestKey}`; does not write yet |

A preview takes a fresh bounded snapshot, rejects revision drift, stores
immutable nonsecret before/after values, and expires in ten minutes. UUID
request keys bind to the normalized payload and original actor; an identical
retry returns the same plan. The original actor at the same staff security version
must apply the plan through a fresh authorized session. A status read atomically
expires an elapsed, still-prepared plan, so a lost apply response can eventually
resolve even when the request never started. Per-NAS row locks and a partial unique index prevent
another fleet write while any change is `applying` or `uncertain`. Runtime
privileges must allow SELECT/INSERT/UPDATE on `router_fleet_changes` and only
SELECT/INSERT on `router_fleet_events`. A database trigger prevents rewriting
the approved plan, actor, request binding, expiry or rollback provenance.

Before contacting the mutating endpoint, the service commits `applying` with
an attempt ID and a conservative 90-second `reconcileAfter`. It verifies the
live revision, hardware identity, qualification and current enrollment before
writing. Singleton settings use `POST .../set`; named records use `PATCH` to the
verified literal `*` record ID. Only a matching readback establishes `applied`.
A proved unchanged response is `unchanged`; conflicting observations are
`diverged`. Failures before any write are `failed`. An expired plan is `expired`.

The settlement bound relies on the qualified direct RouterOS REST contract:
commands stop at the documented 60-second timeout, including requests abandoned
by their client, and requests for the same account execute serially. A setter
must start within 20 seconds of the saved attempt, allowing five seconds for
HTTPS, sixty for RouterOS execution and a five-second margin before the
90-second observation boundary. A delayed handler fails without sending a
write. Background execution and `/execute` are never available here. Verify
these behaviors on the actual RouterOS version before qualification; the test
simulator does not establish a hardware timeout guarantee.

An HTTP timeout, dropped connection or lost readback leaves `uncertain`, even
if the first observation still resembles the before state. RouterOS can finish
a command after the client abandons its request. Repeated apply requests never
resend a started operation. After the settlement boundary, reconciliation
reads without mutating and resolves to `applied`, `unchanged` or `diverged`;
unreachable or mismatched hardware remains fenced. It also recovers an
`applying` record left by a process crash. Rollback requires the live state to
still equal the prior applied state and creates a separate, reviewable inverse
plan. There is no blind retry, automatic rollback, whole-device restore or
cross-router bulk write.

These functions use the existing private hub-to-router transport. They do not
enable router-to-router forwarding or expose WebFig/REST publicly. Current
RouterOS REST requires an account with both `api` and `rest-api` policies;
use `read` and add `write` only for qualified devices, without default full
administrator privileges. See the [official REST guide](https://manual.mikrotik.com/docs/developer-guides/rest-api/).

## Verification and deployment limits

Use the repository's strict runner with isolated database URLs: `node pasofi-backend/local-tools/verify.mjs --integration --browser`. It requires every configured integration test to run and rejects skips. Individual service tests without the explicit isolated database variables can skip integration cases; that is not a release qualification.

Coverage includes credential retry races and key rotation, scoped private routes, actual mutual-TLS RADIUS requests, counter/generation binding, and a real local HTTPS RouterOS test server exercising lookup/delete/re-query, wrong usernames, redirects and untrusted certificates. The Docker packet lab also sends actual FreeRADIUS packets. These prove software behavior, not the physical router's enforcement. The inspected first router still needs its approved HotSpot setup, trusted HTTPS management, private reachability and hardware tests for byte limits, reboot, missing accounting, simultaneous logins and disconnect before enabling production flags.

Fleet tests add a real trusted-HTTPS simulator for all five allowlisted target
kinds, exact singleton/record mutation methods, serial mismatches, hostile
record IDs, redirects, untrusted certificates, bounded responses, value
validation and protected registry files. The PostgreSQL fleet integration test
uses `PAMOFI_TEST_NETWORK_DATABASE_URL` and exercises actor/scope gates,
concurrent apply, replay, immutable plans, drift, inverse previews, lost and
late responses, process-crash fences, audit events and read-only recovery when
writes are disabled. It never sends a request to a real router. Physical
qualification must establish the actual device's TLS, service policies,
approved target names, configuration readback and delayed-command behavior
before any production write switch is enabled.

Router API contract: [official MikroTik REST API documentation](https://help.mikrotik.com/docs/spaces/ROS/pages/47579162/REST+API).

Authorization rechecks the current credential verifier, expiry/revocation and NAS registration after its ledger request returns, before emitting Access-Accept. The worker uses a 30-second wall-clock abort as well as socket inactivity limits, so a trickling REST response cannot indefinitely hold that router's reconciliation pass. NAS UUIDs are normalized before matching the database registry. A pending grant with no Accounting-Start becomes eligible for reconciliation after three minutes; this schedules independent investigation without releasing or inventing usage.

**Physical qualification must cover in-flight and cached Access-Accept replies.** Revoking a database credential rejects new authorization and the application rechecks it after a pending ledger lookup, but cannot retract a reply already sent to FreeRADIUS or cached/in flight toward the NAS. Before enabling real access, prove the router/FreeRADIUS retry and reply-cache lifetimes and verify a sufficient quiet interval or an independent router-side fence before final absence is used to release a reservation. The local fake-router tests do not establish that hardware guarantee. Keep production flags disabled until this delayed-reply scenario passes; missing evidence must retain the reservation.

### Paid session speed

Set `PASOFI_PAID_RADIUS_RATE_LIMIT` in the production RADIUS overlay to the approved upload/download rate (for example `5M/20M`) or to `router-profile` to omit the RADIUS speed attribute and use the receiving HotSpot user profile. The default paid cap is `5M/15M`. Confirm the paid profile and both sites' capacity before delegating the limit to RouterOS. The router's separate trial profile uses `1M/3M` for the anonymous welcome session.
