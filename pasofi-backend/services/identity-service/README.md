# identity-service

Independent build: `npm ci && npm test && npm run build`. Set `DATABASE_URL` to this service’s database before `npm start`. See `../../docs/BUILD_STATUS.md` for the distinction between verified source behavior and deployment qualification.

`DATABASE_POOL_MAX` sets the size of the service's database pool. Unset or empty means 10; any other value must be an integer from 1 to 50, or the service refuses to start. The production default fits the runtime role's `CONNECTION LIMIT 12` (`infra/production/roles.sql`) and the database's `max_connections=80`; raise it only together with those limits.

Apply owned migrations as a separate release step with `DATABASE_URL=... npm run migrate`. The database user must have migration privileges. The local demo uses a single owned login; the [production configuration](../../infra/production/README.md) separates a non-login owner, explicit migration login and restricted runtime login.

`POST /v1/session` creates a customer session after validating `PUBLIC_ORIGIN`; `GET /v1/session` resolves the opaque cookie. New sessions require a 32-byte cryptographically random, unpadded base64url `Idempotency-Key`. A retry without the cookie returns the original cookie and identity for 24 hours; expired or revoked sessions cannot be resurrected. The retry key is a short-lived credential: protect it, never log it, and clear it after the cookie is confirmed. The database stores only hashes of the retry key and session token.

Rate limits are per client, because a hotspot site (or several sites behind one Starlink CGNAT address) shares one public IP. Session routes count each session cookie, `POST /v1/session` counts the existing session cookie or else the `Idempotency-Key` (20 a minute), recovery counts the account reference (8 a minute), handoff redemption counts the handoff code (10 a minute), native sign-in counts the submitted token and verification email counts the address (10 per 10 minutes). Staff routes count the staff session or sign-in flow cookie. Keys are HMACs under a per-process secret, never the raw value. Requests without a key share one budget per client address at the same limit. A per-address ceiling (600 a minute; 300 for guest-session creation and handoff redemption, 120 for recovery, 60 per 10 minutes for verification email) bounds one address cycling through many keys, and counts only requests that passed their own limit. Rejected requests return 429 with `Retry-After`.

`GET /v1/session` returns `{customerId,guest,email?,unconfirmedEmail?}` with `Cache-Control: no-store`.
The optional email is display metadata for the signed-in customer. Legacy sessions
reuse their verified introspection email. Managed sessions use the current verified
access token to request OIDC UserInfo on the configured issuer origin; UserInfo must
match the token's provider subject and explicitly verify the email. Discovery and
profile requests each retain the five-second OIDC timeout and reject redirects.
Missing, invalid or unavailable profile information omits email without changing
session authorization. The service rechecks the active session, owner and original
issuer/stable UUID binding after the lookup. Guests never receive email, and internal
session resolution and handoff authorization do not request or return it. Clients
must support older responses without email. This addition needs an identity-service
deployment but no migration, new secret or provider configuration change; email
never selects, links or merges an account.
`unconfirmedEmail` takes the place of `email` while a customer of PasoFi's own login
has not confirmed the address; see [Confirming the email later](#confirming-the-email-later).

Configure a distinct, secret, persistent `SESSION_CREATION_SECRET` of at least 32 bytes for each environment; do not reuse the demo value. The server derives the cookie using HMAC so it can reissue it without retaining plaintext. Changing that secret while requests are in flight makes their retries unavailable; already issued cookies continue to work. Coordinate rotation after the 24-hour retry period or implement a versioned key ring before production. Set `APP_ENV=demo` only locally. Production requires an HTTPS origin and rejects the demo secret.

`DELETE /v1/session` requires the configured `Origin`, revokes only the current device's session, and clears its cookie after the database update succeeds. The response is idempotent `204` and is not cached. Other sessions remain valid, and so does a saved recovery key; a retained creation retry secret cannot revive the revoked session. A guest has no login to come back with, so the website and app offer Sign out to signed-in customers only: ending a guest session leaves its purchases out of reach. Clients must clear temporary retry credentials only after logout is confirmed and keep their state intact when the API is unavailable.

A guest whose window is gone comes back with the voucher it redeemed. `POST /internal/v1/guest-sessions` is the only way: prepaid-access checks the code and passes on the browser's cookie, and this service opens the guest for 30 days and ends the browser's own guest session. It never opens an account (`member_target`), never replaces a signed-in customer (`member_session`) and opens one guest at most twenty times within 24 hours (`too_many`), because phones throw their window away at every dropout. For a bundle that several phones may use at once prepaid-access adds `phones` (1 to 5), and the limit is that many times twenty. `customer_sessions.opened_by_voucher` marks these sessions. The empty guest's rows stay, as after a sign-out. `GET /internal/v1/customers/:id/standing` answers `{open}`: whether anybody is still signed in as this customer. Apply migration 020 before deploying this service; the service from before it also works with the column.

With `?window=` the answer also says what became of one window of this customer: the one a phone was joined with. The value is 64 hex characters, HMAC-SHA256 over the stored hash of the session token. Both services derive the key from `INTERNAL_IDENTITY_SECRET` (HKDF-SHA256, no salt, info `pasofi-windows`), so nothing is stored for it and it opens nothing. A phone that comes back by its Wi-Fi address may use only what its window may see:

| `window` | Meaning |
| --- | --- |
| `open` | The window is open, its time was simply over, or it was a guest's own window |
| `signed-out` | Somebody signed this window out, or a password reset or a refused renewal ended it: the phone does not come back by itself |
| `ended`, with `endedAt` | A voucher code had opened it, and it was ended because the guest paid or redeemed a new voucher: the phone goes on with what was bought before that time |
| missing | No window of this customer that is open or ended less than 31 days ago, or no valid value |

A voucher code opens what codes paid for, and may be known to others. So before a guest pays or redeems a new voucher, prepaid-access asks `POST /internal/v1/guest-sessions/end-others` with that browser's cookie. It ends every other session of that guest with the mark and answers `{ended}`, the number. The asking session, sessions without the mark and signed-in customers (always `{ended: 0}`) stay as they are. A cookie that is no live guest session gets `401 not_authenticated`, and then no payment may start and no voucher is redeemed. Opening, ending and redeeming a handoff code wait for each other, one guest at a time: of two marked windows that pay or redeem at once one goes on and the other gets 401. A marked session gets no recovery key either (`409 opened_by_voucher`), because a key opens more than the code does, and the next browser after a handoff keeps the mark.

The canonical web client may send `X-PasoFi-End-Session: onesa` on customer or staff session deletion. A freshly revoked managed session can then return `200 { endSessionUrl }` after the database update and cookie clear. The browser visits the exact Onesa Auth0 logout endpoint and returns to the configured public home. Commission the exact public home URL with a trailing slash in the managed application's Auth0 Allowed Logout URLs and verify sign-out in a real browser. Requests without the preference, native clients, origin aliases and product-local sessions use the ordinary `204` response.

### Recovery keys

A customer who is signed in with PasoFi's own login can create a recovery key in Account. The account reference and the key together open that account in another browser or app when the email or password cannot be used any more. The key is shown once; only its SHA-256 hash is stored.

- `POST /v1/recovery/setup` creates the key and `POST /v1/recovery/rotate` replaces it. For an account with a login, both need a session that was opened with the email and password. A guest's window that was opened with a voucher code can do neither (`409 opened_by_voucher`). Replacing the key also changes the account reference. For an account with a login it ends every session that was opened with a key, including one that is being opened at that moment; sessions opened with a guest's key from an older app stay open.
- `POST /v1/recovery` opens the account for 30 days. That session is the account and not a guest, but it carries no provider token, so it has no email address. It is not extended by visits. It cannot create or replace a key or make a sign-in code (`409 onesa_sign_in_required`), and it cannot delete the account (`401 not_authenticated`). Whoever has only the key can use the account but cannot take it over.
- `GET /v1/recovery/status` tells a signed-in account in `recoveryKey` whether the key can be managed now (`available`) or only after signing in (`sign-in-required`). The field is missing where the account cannot have a key.
- Closing the account ends its key and every session.
- A password reset ends the key and every session opened with it, because the key may be older than the person who now owns the login. The customer makes a new one in Account; the key card and Help say so. If a login is blocked or deleted by hand at the provider, end its key as well: give the account's `customer_recovery` row a new random `key_hash`, then revoke its `customer_sessions` rows with `recovered`.

Accounts made with the shared Onesa login never have a recovery key (`409 onesa_sign_in_required`), and nor does an account opened by one. A key that a guest made in an older app works while there is no login. It never opens the account that guest signs up for: `customer_recovery.member` marks the keys that signed-in customers made. The website and app show nothing about recovery keys to a guest in Account.

## Staff authentication and approval

Production staff enter through Company Portal. Administrators need current global-admin and PasoFi admin grants plus MFA. A site operator needs a verified owner-provisioned issuer/subject binding to their existing staff ID, an approved agent or support role, and MFA at Portal. The staff decision API can approve a bound site operator before their first Portal staff session. It uses the bound issuer and subject, never the email address. The runtime database role can read bindings and cannot create or alter them.

### Isolated demo credentials

Staff accounts and cookies are independent of customer accounts. A customer session never grants a staff role. `POST /v1/staff/register` accepts only `{email,password,displayName}` and always returns the same `202 {status:"pending",next:"login"}` for a valid new or duplicate address. It never changes an existing account. Email is a normalized login name; it is **not an email-ownership verification**. An administrator must verify the applicant and their site assignments through the organization's approval process before approving them.

Passwords are 15–128 characters and use salted asynchronous Node `scrypt` with `N=32768,r=8,p=3`, one active hash per process and at most four waiting operations. This is the [OWASP 32 MiB scrypt profile](https://cheatsheetseries.owasp.org/cheatsheets/Password_Storage_Cheat_Sheet.html#scrypt). Unknown accounts use the same hash operation. Five failed password attempts lock that account for 15 minutes; the counter is in PostgreSQL and survives process replacement. Route rate limits add a per-process IP limit. A public deployment should also configure its trusted edge request limit. Proxy trust is off by default. `PAMOFI_TRUST_PROXY_CIDRS` accepts only explicit IP CIDRs with nonzero prefixes, never wildcards, hostnames or universal ranges. The public gateway must overwrite incoming `X-Forwarded-For`; configure only the actual private proxy network. Requests from untrusted peers cannot choose their rate-limit key by forging that header.

`POST /v1/staff/login {email,password}` creates a five-minute, single-use HttpOnly challenge cookie and returns `{staffId,next:"mfa_setup"|"mfa_verify",expiresIn:300}`. This cookie cannot access staff data or privileged APIs. `POST /v1/staff/mfa/setup {}` returns `{staffId,secret,uri,expiresIn}` only for a password-authenticated, unenrolled challenge. Pin the returned staff ID to the login response, so a second tab cannot silently substitute another enrollment. Display the key locally or render a QR code locally; never send it to an external QR service or persist it in browser storage. A retry of setup within that challenge returns the same seed. `POST /v1/staff/mfa/confirm {code}` finishes enrollment. An enrolled user instead calls `POST /v1/staff/mfa/verify {code}`. Match that response and the subsequent `GET /v1/staff/session` to the original staff ID before claiming success; a blocked cookie must not make a previous account look like the newly authenticated one.

TOTP uses the maintained, pinned [OTPAuth](https://github.com/hectorm/otpauth) library and the [RFC 6238](https://www.rfc-editor.org/rfc/rfc6238) 30-second period, six digits and SHA-1 HMAC for authenticator compatibility. Validation permits one adjacent time step in either direction. The accepted counter is stored under a user row lock: concurrent submissions and a later challenge cannot reuse a successfully accepted time step. Each challenge permits five failed codes. Ten failed codes across challenges lock the account for 15 minutes. Keep server time synchronized. A user who just enrolled or signed in may need to wait for the authenticator's next code before signing in again.

MFA seeds are encrypted with AES-256-GCM, a random nonce and authenticated staff-ID binding. Set a separate `STAFF_MFA_ENCRYPTION_KEY` containing **64 hexadecimal characters from 32 random bytes**. The service has no default key and staff endpoints fail closed when it is missing or malformed. Uniform-byte fixture keys are accepted only in explicit demo/development mode. Store the real key separately from database backups and exercise restoration with it. Changing this key without a planned re-encryption of existing seeds makes those accounts unable to authenticate; the current envelope is versioned, but automatic key rotation and a self-service lost-authenticator reset are not implemented. Retain more than one approved administrator and manage authenticator loss through an explicitly reviewed recovery procedure; there is no public MFA bypass.

Successful MFA issues an opaque eight-hour session. Production cookies are `__Host-pamofi_staff_session` and `__Host-pamofi_staff_challenge`, with `Secure`, `HttpOnly`, `SameSite=Lax`, path `/` and no Domain. Demo names start with `pamofi_demo_`. `GET /v1/staff/session` returns `{staffId,email,displayName,status,role,siteIds,version,mfaEnrolled,createdAt,mfaVerified:true}`. A pending applicant can read this status and sign out, but cannot perform staff operations. `DELETE /v1/staff/session` revokes the current session and pending challenge, clears their cookies only after storage succeeds, and leaves other staff and customer sessions intact.

Only an approved administrator with a completed MFA session can read `GET /v1/staff/users`, `GET /v1/staff/audit`, or make role decisions. Both lists return at most 50 records, with `nextCursor` to pass as `?after=UUID`. A decision is `POST /v1/staff/users/:id/decision` with `{expectedVersion,status,role?,siteIds?,reason}`. `status` is `approved`, `rejected`, or `disabled`; a trimmed reason of 5–500 characters is required. Approval requires prior MFA enrollment, a role and explicit site IDs. Administrators have role `admin` and `siteIds:[]`, meaning unrestricted administrative scope. Roles `agent` and `support` require 1–100 distinct approved site UUIDs. The UI must select actual sites from the network authority. Identity does not reach into another service's database to manufacture a cross-service foreign key. Rejection/disable preserve the historical role scope and do not accept a new one.

Decisions serialize, compare `expectedVersion`, increment the version, invalidate **all** target sessions and in-flight MFA challenges, and append an audit event in the same transaction. Stale decisions return `409 staff_changed`. Self-decisions are rejected, and the final approved administrator is protected. `POST /v1/staff/users/:id/revoke-sessions {expectedVersion,reason}` provides an audited administrative all-session revocation without changing the role. Audit rows record actor, target, before/after scope, versions, reason and time; a database trigger rejects updates and deletes. No password, session token or MFA seed is returned in these records.

The private prepaid service resolves a forwarded staff cookie through `GET /internal/v1/staff/session`. It needs an HS256 service JWT with issuer/subject `prepaid-access`, audience `identity`, scope `staff:resolve`, `iat` and `exp`, and maximum age 30 seconds. The response is `{staffId,role,siteIds,version,mfaVerified:true}` only for an approved current session. Pending accounts return `403`; expired/revoked sessions return `401`. `GET /internal/v1/staff/users/:id` instead requires `staff:read` and returns `{staffId,status,role,siteIds,version}` for authoritative allocation checks. Keep both routes behind the private service network/TLS gateway. Browser-supplied role, actor or customer IDs never choose the authenticated identity.

All staff mutations require exact `Origin: PUBLIC_ORIGIN`, every auth response is `Cache-Control: no-store`, and customer and staff cookies remain same-origin. Native/mobile clients must use a same-origin HTTPS gateway and verify cookie establishment. There is no permissive cross-origin credential fallback or token-in-local-storage mode.

## Legacy local-data bootstrap

No migration seeds a staff password, role or MFA bypass. After applying migrations, build the service and run `node dist/bootstrap-staff.js` as a deliberate operator action with a migration-owner database connection. It accepts `--email`, `--display-name`, `--password-file`, and `--reason`; no plaintext password argument is accepted. The password file must be a regular file owned by the operator, mode `0600` or `0400`, containing one 15–128-character password line. Do not commit this file. Supply these explicit acknowledgments in addition to the usual application environment and encryption key:

```text
STAFF_BOOTSTRAP_CONFIRM=first-admin
STAFF_BOOTSTRAP_ENVIRONMENT=<exact APP_ENV: demo, staging, or production>
STAFF_BOOTSTRAP_DATABASE=<exact database name from DATABASE_URL>
```

Demo additionally requires `APP_ENV=demo`, `NODE_ENV=development`, a loopback PostgreSQL URL and `STAFF_BOOTSTRAP_ISOLATED=1`. Staging/production require `NODE_ENV=production`, a canonical HTTPS `PUBLIC_ORIGIN`, and a non-demo encryption key. A bootstrap invocation is:

```bash
node dist/bootstrap-staff.js \
  --email first.operator@example.org \
  --display-name 'First operator' \
  --password-file /run/secrets/first_staff_password \
  --reason 'Approved first administrator under the operator change record'
```

The command takes a database advisory lock, verifies that bootstrap has never completed and that no administrator already exists, and atomically records the first account, immutable audit event and permanent bootstrap guard. It emits only the staff ID and next step. In the isolated demo that administrator must still log in and enroll MFA before receiving a staff session. Production browser sessions require current Company Portal grants and MFA. Re-running the command fails even if the initial administrator is later disabled. The flags cannot replace an administrator or reset an authenticator. Securely remove the one-use password file after the operator has stored their credential and verified MFA.

## Captive to system-browser handoff

`POST /v1/handoff {}` with the current customer cookie returns `{handoffCode,expiresIn,continueUrl}`. The URL is the clean `${PUBLIC_ORIGIN}/handoff`; it never contains a credential. The customer copies the 43-character code and pastes it into that page in their system browser. Keep the code in memory and require an explicit confirmation before `POST /v1/handoff/redeem {handoffCode}`. A successful response sets a fresh customer cookie for the same account. The client must confirm the returned customer ID with `GET /v1/session` before claiming success, because a browser may block cookies.

Only a hash of the code is stored. Creating another code invalidates the previous unused code from that source session. Redemption atomically consumes the code, checks its two-minute expiry and the original session's validity, and creates the new session. A concurrent retry loses with `401 invalid_handoff`. Revoking the source session invalidates an unused code. A target browser with an existing authenticated customer gets `409 session_already_exists` without consuming the code; the service never silently replaces that account. Handoff leaves the original session and recovery settings intact.

## Verification

Set `PAMOFI_TEST_DATABASE_URL` to this service's isolated migrated database before `npm test` to run integration tests. Without it, database cases are explicitly skipped. The repository's strict `../../local-tools/verify.mjs --integration --browser` gate rejects all skipped integration cases. Identity tests cover bootstrap races, MFA RFC vectors, authenticated encryption, challenge/counter replay, persistent attempt limits, Origin checks, role approvals, concurrent stale decisions, audit immutability, session revocation, handoff races/expiry/account replacement and customer recovery behavior.

### Lost staff authenticator

An approved MFA-authenticated administrator can initiate `POST /v1/staff/users/:id/recover-mfa` for **another** staff member after verifying identity through an independently approved process. The request requires the current `expectedVersion`, a 5–500 character audit reason and the configured Origin. It atomically clears the old authenticator, revokes sessions and challenges, removes role and site access, increments the account version and appends an `mfa_recovery` audit event. The person must sign in with their existing password, enroll a new authenticator and be approved again. Self-recovery is rejected. A second independently authenticated administrator is therefore needed to recover an administrator; if no other administrator is available, recovery is blocked pending a separately reviewed owner-operated process. Never reset an MFA seed by directly changing database records or disclose a password, recovery key or authenticator code in the audit reason. Password reset is separate and remains unavailable until a qualified delivery channel is configured; see [staff recovery operations](../../docs/STAFF_RECOVERY.md).

### Onesa platform administrators

Register the confidential `pasofi` client at the Onesa Portal with the exact redirect URI `https://pasofi.mobile.onesa.eu/onesa-callback.html`. Add the browser origin to the identity service's allowed public origins. Set `PASOFI_ONESA_CLIENT_ID` and mount the matching client secret using the production `infra/production/onesa-staff.compose.yaml` overlay. The identity container must reach the configured HTTPS issuer. Apply identity migrations and runtime grants before enabling the overlay.

From the PasoFi staff workspace choose **Sign in with Onesa**. The Portal requires recent MFA. PasoFi verifies the signed ID token and checks the live client-bound Portal session on every staff operation. The session must identify a verified global administrator with the PasoFi admin grant. The Portal subject identifies the actor in existing audit records. Local staff registration, MFA and site grants remain independent, including when both accounts share an email.


### Onesa customer accounts

Approved Portal customers use `POST /v1/onesa/start` and `/v1/onesa/complete`,
with the same registered `/onesa-callback.html` as staff. The separate customer
flow cookie, one-use state, nonce and PKCE bind each callback to its browser.
`GET /v1/onesa/availability` exposes the configured public origin and `handoff: true` only when Portal customer sign-in is configured. The web
client offers Sign in with Onesa and restores a server-allowlisted destination.

Migration 011 adds immutable `(issuer, subject)` customer mapping, expiring flow
state and encrypted provider credentials. Federated cookies live only in
`customer_onesa_sessions`, so a pre-feature runtime rollback cannot reinterpret
them as anonymous customer sessions. Repeat login reuses one local customer;
accounts are never merged, by email or otherwise. A guest's purchases join a login
that has no PasoFi account yet; see
[What signing in does with a guest's purchases](#what-signing-in-does-with-a-guests-purchases).
Apply the updated least-privilege runtime grant manifest with the schema migration.
Sessions opened with a recovery key are in `customer_sessions`. A release from before
them that knows `customer_onesa_identities` answers such a session with `401`, so rolling
back asks for the normal sign-in and never treats the customer as a guest.

The customer grant is `onesa_product_roles.pasofi=customer`; global administrators
retain their separately checked MFA/admin path. Every protected customer-session
resolution introspects the Portal token and fences a concurrent local sign-out.
Missing configuration, expired/revoked grants or an unavailable Portal fail closed.
Guest recovery/handoff cannot create an authenticated Portal customer session.
Signed-in customers reset a forgotten password on the sign-in page. For an account made
with the shared Onesa login, a recovery setup request returns `409 onesa_sign_in_required`,
and status identifies `authentication: onesa`. For PasoFi's own login, see
[Recovery keys](#recovery-keys).

Migration 012 isolates Portal handoff codes in `customer_onesa_handoffs`. The native
client opens only its compiled PasoFi origin in the system browser. After signing
in, the user creates an explicit transfer code and confirms it in the native app.
Creation and redemption both require live Portal verification. Codes expire within
two minutes and no later than their source session; logout or observed revocation
invalidates outstanding transfers. Redemption creates an independently encrypted
Portal session with the same identity and bounded expiry, never a guest session.
A provider outage returns 503 without consuming a valid code. Transfer refuses an
already signed-in target. Credentials remain outside URLs and the JavaScript bridge.
The private native cookie transport verifies the resulting account before success.
Physical-device and signed-distribution acceptance remain separate release gates.

### Managed Onesa Identity staff access

Production PasoFi staff authenticate through Onesa Identity at `https://auth.onesa.eu/` using the registered confidential PasoFi OIDC client, Code + PKCE, and recent MFA. Onesa Identity issues a signed PasoFi role; PasoFi checks the token against its pinned signing keys and independently enforces the matching approved staff binding for site operators. Company Portal is not a PasoFi authentication provider or fallback. Keep `PASOFI_ONESA_RECORD_ISSUER` set to the legacy Portal issuer while existing customer associations and staff bindings still use that issuer; reconcile those records before changing it. Enable the production overlay only after the confidential PasoFi client, exact `https://pasofi.mobile.onesa.eu/onesa-callback.html` redirect, approved PasoFi roles, client secret, and verified JWKS are present. Production rejects local staff registration, password sign-in and recovery. The local credential fixtures run only in the isolated development demo.

Apply migration 013 and the identity runtime grants before rollout. For an existing operator, the identity database owner verifies the original issuer, stable Onesa subject and existing staff ID against the operator assignment before binding them. Removing a binding invalidates its sessions. Changing the local record version requires a fresh sign-in.

With migration 015 and `PASOFI_ONESA_STAFF_ONBOARDING=true`, a verified first staff sign-in creates a pending local application for an approved Onesa PasoFi agent, support member or administrator. An existing PasoFi administrator reviews the applicant with recent MFA, selects the matching role and assigns sites for agents and support. The applicant signs in again after approval. PasoFi creates new bindings by stable Onesa subject and preserves any existing staff record with the same email.

### Managed Onesa Identity pilot

On the pilot PasoFi service set `PASOFI_ONESA_MODE=managed`, `PASOFI_ONESA_ISSUER=https://auth.onesa.eu/`, the registered confidential client ID and secret, and `PASOFI_ONESA_AUDIENCE=https://api.pasofi.mobile.onesa.eu`. Keep the exact registered customer/staff callback and allowed PasoFi origin. Pin the verified public RSA signing keys in `PASOFI_ONESA_PUBLIC_JWKS`. Stage current and next keys before provider rotation and remove retired keys after the last valid token expires. Discover authorization, token and ID-token signing endpoints using the issuer. Keep access tokens at or below 300 seconds.

Set `PASOFI_ONESA_RECORD_ISSUER` to the original Portal issuer written into this environment's customer associations and staff bindings. Export and reconcile those records before rollout. The provider-signed stable Onesa user UUID selects the existing PasoFi customer ID in that namespace. The provider subject must match the signed ID token at exchange. Repeated logins and simultaneous cutover workers reuse the same association. A guest account is reached only through its own guest session. Staff need a matching local approved, owner-bound staff record, the same PasoFi role at Identity, and provider MFA within five minutes. Reconcile staff bindings and site assignments before switching. Do not promote an old global administrator to product administrator without a supported PasoFi approval and binding.

Apply migration 014 and the reviewed runtime grants before deploying renewal. Enable `PASOFI_ONESA_SESSION_RENEWAL=true` after the PasoFi API permits offline access, the confidential web client and enabled native clients allow rotating refresh tokens, and the Onesa policy Action rechecks the PasoFi role during refresh. The service caps each access token's authorization at five minutes and a renewed customer session at eight hours. `PASOFI_ONESA_CUSTOMER_SESSION_DAYS` (whole days, at most 30) lets customers stay signed in longer; the older `PASOFI_ONESA_SESSION_DAYS` does the same where the first is not set. Both concern customers only and need a refresh token at every sign-in and rotating refresh tokens. A handoff shares the same encrypted, serialized renewal grant within the original expiry. The length of a staff sign-in is described in the next section. The provider's refresh-token lifetimes apply to customers and staff.

Direct iOS and Android public clients use distinct registered client IDs and exact registered callbacks. The native session endpoint checks the signed platform client (`azp`), API audience and stable Onesa ID before storing its tokens. The application keeps the opaque member cookie long enough to recognize an expired member and ask for sign-in before checkout. Register the exact web and hotspot return origins in the confidential client's Allowed Logout URLs.

### Staff stay signed in

With renewal on, staff stay signed in while they use PasoFi: every renewal moves the end to 90 days ahead (`staffIdle` in `src/onesa-staff.ts`). The end is kept in `onesa_session_renewals`; the row in `staff_onesa_sessions` lies ten years ahead, because the runtime role may not change it. The cookie lasts 400 days and is sent again by `GET /v1/staff/session` when that request renewed the sign-in, so the server alone decides the end. Without renewal nothing changes: a staff sign-in ends with its five-minute token.

What ends a staff sign-in:

- Signing out, or signing in again in the same browser. Both also delete the stored provider credential. Neither waits for a renewal under way: a credential that one still holds opens nothing without its session, and a later staff sign-in deletes it after a day.
- A block, another role, a removed binding or **Sign out on all devices** in PasoFi: refused at the next request.
- A block at Onesa: refused at the next renewal, at most about five minutes later. While Onesa answers `access_denied`, staff get `503 onesa_unavailable` and no data. The sign-in ends when Onesa refuses again half an hour or more after its first refusal (`refused_since`); a good renewal in between clears that. The half hour is there because Onesa answers everybody the same way while it restarts, and the time alone ends nothing: somebody whose one request fell into a restart is still signed in the next morning. `invalid_grant` ends the sign-in at once.
- A password change at Onesa, once its sign-in rule sends the claim `password_time` for staff.

#### Confirming with the device

Protected steps still need a proof that is at most five minutes old. Renewal does not count as one. The proof is password and code, or the lock of the device (Face ID, fingerprint, screen lock) through WebAuthn (`src/staff-passkey.ts`, migration 019). The host and origin come from `PASOFI_ONESA_REDIRECT_URI`; there is nothing to configure. Without managed mode and renewal both routes answer 404.

- `POST /v1/staff/passkey/options` with `{"setUp":true}` starts the set-up. It is allowed only within five minutes of password and code and while the sign-in has no key, so nobody holding a signed-in phone can add their own finger. `GET /v1/staff/session` says so with `offerPasskey: true`. With `{}` it asks for a proof.
- `POST /v1/staff/passkey` checks the answer. Each question works once, for two minutes, for one purpose and for the sign-in that asked. A wrong answer is `400 passkey_not_accepted`, never 401.
- `POST /v1/staff/passkey` with `{"remove":true}` turns the check off and forgets the last proof as well, so only password and code can set up the next key. The website sends it when the device did not confirm and the person goes on with password and code: the key may be gone from the device.
- The key belongs to one sign-in and disappears with it. Only signing in again as the same person in the same browser, which takes password and code, hands it on, unless the password was changed since the earlier sign-in. There is no list of devices to look after. Only the public key and its ID are stored; faces and fingerprints stay on the device.

Release the website before this service. The new website shows the earlier way with password and code while the service does not know the check, but the earlier website has no answer to `staff_code_required`.

Access requests (`/v1/staff/administration`) are decided by Onesa, which accepts only its own recent code. A decision more than five minutes after the sign-in therefore gets `428 staff_code_required`, and the device check does not help. Reading the list needs no proof here; while Onesa itself still asks for a recent code to read it, that also answers `428 staff_code_required`.

#### Operating it

- **Lost phone:** an administrator chooses **Sign out on all devices** for that person (`POST /v1/staff/users/{id}/revoke-sessions`). It works at the phone's next request.
- **Everybody out at once:** `UPDATE onesa_session_renewals SET expires_at = now() WHERE staff_mfa_at IS NOT NULL;`
- **Going back to an earlier image:** the columns of migration 019 may stay. In the same step run `UPDATE onesa_session_renewals SET expires_at = LEAST(expires_at, now() + interval '8 hours') WHERE staff_mfa_at IS NOT NULL;`, because the earlier code does not end long sign-ins earlier.
- **Changing `STAFF_MFA_ENCRYPTION_KEY`:** stored sign-ins become unreadable and answer 503. Delete the staff sessions in the same step.

### PasoFi customer login

Customers sign in with an email and password that belong to PasoFi alone, like separate passwords for separate products that share one email address. The login is its own Auth0 database connection, enabled only on a dedicated public PasoFi application (Code + PKCE, no secret) that the web, hotspot and both apps use. Staff and administrators keep the shared Onesa sign-in with MFA; a PasoFi-login token can never act as staff.

| Variable | Value |
| --- | --- |
| `PASOFI_ONESA_CUSTOMER_CLIENT_ID` | The public PasoFi application's client ID. Must differ from `PASOFI_ONESA_CLIENT_ID`. |
| `PASOFI_ONESA_CUSTOMER_CONNECTION` | The customer database connection name, sent as `connection` on every customer sign-in. Set both or neither. |
| `PASOFI_ONESA_MANAGEMENT_ORIGIN` | The tenant's canonical `https://<tenant>.auth0.com` origin (never the custom sign-in domain). Enables in-app account deletion and the verification-email re-send through a client-credentials grant of the confidential client limited to `read:users update:users delete:users` (`update:users` is what `jobs/verification-email` needs). |

Onesa's post-login Action issues a PasoFi-login token with `realm: pasofi-customer`, the single `customer` role and a user ID derived from the provider user, without calling Onesa Identity. The service verifies that derivation and stores these accounts under the issuer namespace `<issuer>#pasofi-customer`, so they can never collide with accounts made with the shared Onesa login. Those earlier accounts keep their sessions unchanged and close where they were made.

Apply migration 016 before enabling deletion. `POST /v1/onesa/close-account` first confirms the provider user belongs to the customer connection, then closes the local account in one transaction and deletes the provider user. Purchase records keep their account reference. An interrupted provider deletion is retried every 15 minutes and on start, and the closed login cannot open an account until it completes.

`POST /v1/onesa/verification-email` lets a customer who never received the confirmation email ask for another from the sign-in return page. It always answers 202 for a well-formed address, so it reveals nothing about who has signed up; in the background it sends an email only to exactly one unverified PasoFi-login user with that address whose login was not closed, at most once every ten minutes per address. If the provider could not take the request, the next one may try again at once. Emails to an address the email provider has suppressed after a bounce are still dropped there.

### Confirming the email later

A phone without data can reach the sign-in page but not the mailbox, so Onesa's post-login Action lets a PasoFi-login customer sign in unconfirmed during the first seven days after the account was made (see `docs/product-sign-in.md` in `onesa-identity`). Its tokens then carry `email_confirmed: false`. The account works as usual; only the address counts for nothing yet:

- `GET /v1/session` gives the address as `unconfirmedEmail`, never as `email`, so that the page can remind the customer and offer `POST /v1/onesa/verification-email`. It is read from the provider each time. After confirming, the next read returns `email` instead, without a new sign-in.
- No account is found, joined or merged by address, confirmed or not. Invoices go only to an address the customer types for that purchase; the account's address is never used for them.
- A recovery key cannot be made or replaced (`409 email_confirmation_required`), and `GET /v1/recovery/status` leaves out `recoveryKey`, so clients offer none. A key would outlast the seven days. It becomes available at the next token renewal after confirming, at most five minutes later.
- Deleting the account works, because it follows the provider user and not the address.

On day 8 the provider refuses the renewal: the session ends with `401 onesa_sign_in_required`, and the next sign-in shows the return page's "Verify your email first" with the resend button. After confirming, the same login opens the same account.

If somebody signed up with another person's address, the owner of the address takes the account over with a password reset. The provider goes on renewing earlier sign-ins, and by then they may look confirmed: the owner can have opened the confirmation link before resetting. So the reset ends everything from before it, for every account of PasoFi's own login:

- The first sign-in with the new password ends all sign-ins that began before `password_time`, together with every session handed over from them. When their renewals are deleted ten minutes later, the sessions get that time as `revoked_at`. Without it, each ends at its own next renewal, at most five minutes later if in use.
- Both also end the recovery key, unless it was made since that first new sign-in, and the sessions opened with it. The `customer_recovery` row stays with a random `key_hash`. A key requested from an earlier sign-in at that very moment is refused (`401 not_authenticated`) or ends too.

For any customer this means: after resetting the password on one device, sign in again on the others and make a new recovery key.

Deploy this service before the Action. An earlier version ignores both claims and would give an unconfirmed customer a recovery key.

### What signing in does with a guest's purchases

A current guest session is one that has not expired or ended and whose customer has no login yet. `POST /v1/onesa/start` reads it from the session cookie and combines it with what the page sends. A sign-in that is tied to the guest asks the provider for a fresh password (`max_age=0`), with or without `signup: true`.

| Sent to `start` | With a current guest session | Without one | A guest session appears before `complete` |
| --- | --- | --- | --- |
| `claimGuest: true` | Tied to the guest | `409 guest_session_changed`; nothing starts | Already tied to one |
| `leaveGuest: false` | Tied to the guest | Ordinary sign-in | `409 guest_session_changed` |
| `leaveGuest: true` | Ordinary sign-in; the guest is left as it is | Ordinary sign-in | Ordinary sign-in |
| neither, or only `claimGuest: false` | Ordinary sign-in; the guest is left as it is | Ordinary sign-in | Ordinary sign-in |

- **`claimGuest: true`** says that the page knows about a guest, so a session that ended in the meantime is reported instead of ignored.
- **`leaveGuest: false`** comes from a page that found no guest or could not check. The cookie decides, so such a page never drops what a guest bought.
- **`leaveGuest: true`** is sent only after the customer has agreed to leave the purchases behind. With a current guest session it wins over `claimGuest: true`.
- **Neither field** comes from a website from before `leaveGuest`. It has no way to agree, so it keeps the rule it was built for.

The `409` in the last column protects a purchase made in another tab while the sign-in page was open. The service answers before it exchanges the code, sets no session and leaves the guest alone. That sign-in cannot be finished any more; the customer signs in once more, and the new sign-in knows about the guest. An expired or ended guest session, or a signed-in customer's session, never causes it.

What a sign-in that is tied to a guest does on `POST /v1/onesa/complete`:

- **The login has no PasoFi account yet:** the guest becomes that account. The original customer ID keeps its purchases, and its guest sessions end.
- **The login already has a PasoFi account:** two accounts are never merged. The answer is `409 guest_transfer_requires_review`, and both stay as they were. The customer can go back to their purchase or choose **Sign in anyway**, which starts again with `leaveGuest: true`.
- **Same, with `openExisting: true` on `complete`:** the service opens the existing account and leaves the guest session and its purchases untouched. The website sends this only when its guest has nothing left to use. It has no effect on a login without an account, and never reopens a deleted one (`403 account_closed`).

After `leaveGuest: true`, a login with an account opens that account, and a login without one gets a new, separate account. The guest's records do not change, but the browser's guest cookie is replaced by the new session, so the customer can no longer reach those purchases.

`POST /v1/onesa/native-session` applies the same claim rules, but only when the app sends `claimGuest: true`; it has no `leaveGuest` or `openExisting`. Without `claimGuest`, a request that presents a current session is refused with `409 session_already_exists`, so a guest is never dropped by accident. When the guest has nothing left to use, or the customer chose **Sign in anyway**, the app ends its guest session with `DELETE /v1/session` and repeats the request without `claimGuest`.

Apply migration 017 before deploying this service. It adds `customer_onesa_flows.keeps_guest`, which is false unless a sign-in promised to keep a guest, so sign-ins that are already open finish as before. The runtime grants stay the same, and the service from before the migration also works with the column, so an application rollback leaves it in place.

Release this service before the website that sends `leaveGuest` and `openExisting`: an older service answers unknown fields with `400`. The older website keeps working with this service. Its **Open my PasoFi account** sends neither field and opens the account. To go back to an older service after that, roll back the website first, because the newer website sends `leaveGuest` with almost every sign-in.
