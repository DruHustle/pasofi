# Pasofi web frontend

This is the independent React/Vite customer and staff web application. It has its own dependencies and build; it imports no backend source or mobile package. Node.js 22 or newer is required.

The selected canonical website is **https://pasofi.mobile.onesa.eu** on the existing Vercel project. The Oracle API is `https://api.pasofi.mobile.onesa.eu`. Keep the earlier website aliases during the [bounded hostname handoff](../../docs/CANONICAL_HOSTNAME.md); a source change does not configure DNS, TLS, server origins or a user's new host-bound session.

```sh
npm ci
npm test
npm run test:proxy
npm run build
npm run dev -- --host 127.0.0.1
```

`npm test` checks TypeScript. `npm run test:proxy` tests the Vercel proxy over real local HTTP/TLS and requires OpenSSL. Browser journeys are a separate acceptance gate, described below. A static deployment without the API gateway remains a presentation/demo surface; building the frontend does not configure payment providers, SMS, customer cookies, or a hotspot.

## Customer experience

The application reads `/api/capabilities` before offering operational tools. The server must still authorize every action. The immediate purchase path is cash paid to an authorized agent, with a private paired receipt and explicit voucher redemption. Published cash-sale bundle cards stay usable when online checkout is disabled. Online payment is secondary and remains capability-gated; external digital checkout cannot be enabled in the current runtime. Pesepay registration/activation has been removed; the dormant EcoCash contract adapter cannot settle a payment or fulfill access. Later direct provider/bank integration requires qualified merchant evidence; see [direct payment preparation](../../pasofi-backend/services/prepaid-access-service/DIRECT_PAYMENTS.md). Demo sales, provider simulations, queued allowance and verified hotspot accounting remain distinct visible states.

| Area | Behavior |
| --- | --- |
| Bundles and help | Published catalogue with loading, empty, unavailable and retry states. Reviewed FAQ search runs locally; typed questions are not sent to a model or support service. Candidate catalogues retain the explicit demo journey. |
| Voucher redemption | A customer enters a private voucher in a POST body. The server atomically redeems it into that customer's queue. Retrying the same code cannot create a second bundle. |
| Private agent receipts | The customer's browser creates a short-lived pairing code, then polls that owned pairing while visible and waiting. The agent confirms the exact cash amount before issuing. The receipt appears automatically with agent-attested cash evidence and one explicit redemption action. Only the paired account can retrieve its receipt/voucher; neither appears in the URL. A code that is not sold yet is found again for five minutes after its tab was closed (`pasofi.openCashCode` in local storage holds the request, never the code), so **Buy** on the same bundle shows that code and not a second one. |
| Online checkout | Enabled methods, exact price and provider limits are loaded from the API. An unfinished checkout restores its original details after a lost response or reload. Hosted checkout links must use HTTPS. Only authoritative fulfillment status is presented as a verified purchase; reversal and accounting review have separate messages. An expired unused quote can be closed only by the server under the same order lock as payment initiation, with no attempts, charges or entitlement; only that verified durable fence releases the saved purchase for a fresh quote. While a card payment that was sent is being confirmed, the page offers neither to pay again nor to cancel, also after a reload; the service refuses a second payment in any case. If the service refuses to cancel a checkout because its payment has started, the page follows that payment by itself. Once the payment has arrived, the success comes into view and the phone connects by itself, as after a cash sale or a voucher. |
| Account | A guest or signed-out customer sees **Sign up or sign in** and **Forgot password?**; the button opens sign-in on a browser where an account has been used (`pasofi.accountKnown` in local storage) and sign-up on any other, and each page links to the other; a member sees **Sign out** and account deletion. A new account always gets what a guest bought in this browser, so there is no separate choice for it; a login that already has an account is asked about first. See [Guests who sign in](#guests-who-sign-in). The hotspot build also shows signed-out visitors its links to vouchers, help, terms and privacy here. |
| Bundle that is waiting | When PasoFi opens, and when it comes back to the foreground, a customer or guest who has been here before is asked about once (`src/paid-waiting.ts`): if a paid bundle is waiting and none is running, Home, Bundles and the buying pages start with **Your bundle is ready** and **Connect to Wi-Fi**. There is no polling, and nothing is asked about a visitor who has neither account nor purchase. From that button to the connection no page says that there is no bundle left, also while a check gets no answer or while another cash code is still unsold. |
| Reminder after buying | Once a guest has bought or redeemed something, one reminder sits under the connection card on **Connect to Wi-Fi**, with **Sign up** (or **Sign in** when the service offers no direct sign-up). It does not appear at all while sign-in is unavailable. |
| Browser handoff | A two-minute one-use code moves a signed-in account to another browser. It stays in component memory, uses a clean `/handoff` page and a separately pasted code with explicit consent, and verifies the resulting customer cookie before accepting the account. |
| Live remaining data | Whole-account remaining/used GB, an accessible usage meter, activated allowance and queued allowance. Totals cover all valid bundles, including exhausted ones, regardless of history pagination. Updates run every five seconds while visible and online; router report receipt time and balance-check time are distinct. |
| Network status | Sign-in credentials remain in memory and expire. Preparing credentials never means connected. Connectivity consumes the same consistent snapshot as the balance and requires the service's recent verified hotspot accounting state; there is no duplicate connection poll. If the line drops as the customer taps **Connect to Wi-Fi**, that one attempt goes on by itself once the line is back; if it cannot, the button is there at once. When the router's page does not answer for eight seconds, as on mobile data, the way there is given up (`src/page-leaving.ts`): Safari refuses every other request until then. A disconnect request remains pending until the service reports the final result. |
| Sign out | The server must revoke the current session successfully. Then account views, purchase retry state and tab-local operation drafts are cleared. Signing out of the account does not imply an active hotspot session has ended. |

A guest session belongs to one browser until the customer signs in or signs up. Guests have no Sign out, because leaving that session would lose their purchases. The website never asks customers to give passwords, voucher codes or authenticator secrets to an agent or support worker. In Account, a guest or signed-out visitor sees only Sign up or sign in, and Forgot password; the profile, links, Sign out, recovery key and account deletion are for a signed-in customer. The recovery key (`src/RecoveryKey.tsx`) is shown once and never reaches a URL, storage or log. Help leads to `#recover` (`src/UseRecoveryKey.tsx`), which opens the account with the reference and the key. It asks first when this browser still holds something bought without an account. `/api/recovery/status` says which of these an account can be offered.

### Guests who sign in

Every sign-in and sign-up tells the identity service what to do with the guest session in this browser:

| The page sends | When | What the service does |
| --- | --- | --- |
| `claimGuest: true` | It knows about a guest. | Ties the sign-in to that guest. |
| `leaveGuest: false` | It found no guest, or could not check. A sign-in resumed after registration sends this too. | Looks at the session cookie itself, and ties the sign-in to a guest it finds. |
| `leaveGuest: true` | The customer chose **Sign in anyway**. | Leaves the guest behind. |

A request with neither field comes from an older website and is never tied to a guest. The full rules are in the [identity service README](../../pasofi-backend/services/identity-service/README.md).

Somebody without a session can still buy in another tab while the sign-in page is open. The service then answers `409 guest_session_changed` before it uses the sign-in, and the return page shows **Please sign in again**. The guest and the new bundle stay, and the next sign-in knows about them.

A login without a PasoFi account takes over the guest's customer ID and purchases. Two existing accounts are never merged, so a login that already has one needs a decision:

1. Before leaving, `src/guest-purchases.ts` checks whether the guest still holds something. Any doubt counts as yes. A read that fails for a moment is tried again after 0.6 and 1.5 seconds; if the whole check has no answer within eight seconds, that also counts as yes.

   | Read | Counts as something left |
   | --- | --- |
   | `/api/usage` | Remaining data, or a running or waiting unlimited bundle. The service decides this with its own clock, not the phone's. |
   | `/api/customer/invoices?limit=100` | An invoice with a `pairingId`: a voucher paid in cash that is not redeemed yet. |
   | `/api/orders` and each unpaid order's status | An EcoCash payment by phone that waits for its code or for staff (`awaiting_code`, `to_check`, `not_found`), however old. Any other payment attempt that has not failed or been reversed, unless it is still `pending` more than an hour after it was started, by the service's clock. |
   | This browser's storage | A cash code requested in the last ten minutes, in any tab (one `pasofi.cashCode.<request>` note for each request). Cancelling the code removes this note once the service has accepted the cancellation, and a code the service refuses (any 4xx) leaves the note as it was. |
   | This browser's storage | A request that buys, pays for or redeems something and has no answer yet, in any tab (one `pasofi.buying.<request>` note for each request, for at most 15 seconds). |

2. If nothing is left, the page stores the sign-in's `state` under `pasofi-onesa-open-existing` in `localStorage`. The return page, `public/onesa-callback.js`, uses that note once, for that sign-in only: it sends `openExisting: true` to `/api/onesa/complete`, and the existing account opens. While the check runs, a `checking:` marker holds the note's place, and the note is written only if that marker is still there. `src/purchase-notes.ts` removes both before and after every request that can buy, pay for or redeem something, so a purchase in any tab, during the check or after it, brings the question back. The card form talks to Stripe alone, so `src/StripeCheckout.tsx` reports a payment itself.
3. Otherwise the service answers `409 guest_transfer_requires_review`. The return page shows **You already have a PasoFi account** with **Back to my purchase** first, which opens **Connect to Wi-Fi**, and **Sign in anyway** second. The second starts a sign-in with `leaveGuest: true`, which leaves the guest's purchases behind.

On the hotspot, a phone that is not online yet cannot reach the sign-in page. A guest is told to connect first and then sign in there, because the purchase is saved in that window. Somebody without purchases is told how to sign in with mobile data instead. After signing up from the reminder, the customer returns to **Connect to Wi-Fi** (`/#wifi`), ready to connect, whichever screen it was on. While connections are paused, they return to Usage (`/#usage`). A sign-in from any other screen returns to that screen, on the hotspot too, with the bundle that was chosen last. A sign-in that is still being prepared when the customer opens another screen is given up, so the sign-in page never opens over something else.

### Codes for paying an agent

The bundle on the screen decides what the code is for. A code from before stays open while the customer looks at another bundle. **Get a code for the agent** first cancels it and then asks for a new one, so one tab never has two open codes. Only the newest request decides what is on the screen: a slow answer for an earlier code is ignored. If the agent has already been paid for the earlier code, that bundle is added and no new code is made. From the tap on, the answer of a regular check that is still under way no longer counts. If the earlier code has run out, the same tap gets a new one. If the cancellation fails, the earlier code stays and the customer can try again. The website and the app follow the same rule.

### Live usage semantics

`/api/usage` returns one owner-bound ledger snapshot. Remaining data already reflects recorded upload/download usage. Reservations are not shown to customers, can survive a bundle expiry/reversal under review, and are never subtracted a second time. Queued data is included in the total and also shown separately; validity starts only on successful hotspot activation. The UI does not invent a monetary wallet balance.

Polling pauses in hidden, offline or inactive views. Focus/online and successful redemption/payment trigger a fresh check. Errors use bounded backoff and Retry-After where available; a stale/offline label accompanies retained last-good values. Malformed responses cannot zero the balance. The label **Usage last counted** describes service receipt time, not the original router measurement; the usual accounting interval is shown beside it. No per-poll page spinner or repeated screen-reader balance announcement is used.

Customer identity, request generations and aborts fence late responses. A 401 or owner mismatch clears private state and stops polling. Bounded visible entitlement IDs keep cards current without refetching all history, and monotonic counters prevent delayed history reads from replacing newer accounting. The network panel uses this same snapshot and refuses late credential responses after verification becomes stale.

## Staff workspaces

Staff use password authentication plus a time-based authenticator. New applications remain pending after MFA setup. A verified MFA response must match the subsequent session's account and version; a blocked cookie or a different surviving staff cookie cannot silently select another account. Supported tabs receive account-change broadcasts and clear stale private views. Mutations also check the current account and permission version immediately before sending.

| Role | Available workspace |
| --- | --- |
| Pending staff | Authenticator setup, current approval status and sign out. No sales or administration controls. |
| Agent | Assigned sites, inventory, exact cash amount/currency confirmation, private paired receipt or separately configured SMS delivery, and sales/delivery history. Immutable evidence identifies the confirming agent/time; it is never labeled payment-provider verification. A pending sale restores its exact original request and key, including a legacy body without cash evidence; retries never require a second cash payment. Only explicitly serialized, rolled-back domain rejections unlock corrections; gateway errors and unknown outcomes keep the same key. |
| Support | Sales and delivery evidence within assigned sites. No voucher reveal, sale, inventory allocation, account approval or resend control. |
| Administrator | Versioned staff decisions with reasons, site assignment, session revocation, site creation, approved-agent inventory allocation, immutable bundle versions and publication, sales/delivery review, staff audit history and unresolved network accounting reviews. |

SMS submission is not delivery. The UI uses the provider-confirmed delivery result and exposes charges only when reported. Agent/admin resend requests require a reason and explicit acknowledgement that a new provider charge may apply. Unknown or unresolved attempts cannot be automatically resent. Support can review evidence but cannot request a resend.

Network accounting review requires fresh independent router absence, credential fencing, a recorded evidence reference, and exact final cumulative upload/download counters. The UI refuses counters below observed usage or above the existing reservation; the backend performs authoritative checks. It offers no estimate or balance write-off shortcut.

## Local API boundary

The browser calls same-origin `/api/` routes with cookies. Session credentials stay in HttpOnly cookies. The Vite development proxy, Nginx configuration and Vercel function explicitly allow public customer, staff and administration paths; they do not expose service-internal routes. Unknown `/api/` paths return JSON 404 instead of frontend HTML. Public query strings, request bodies, Origin and the required session cookies reach the owning service.

The Vite proxy supports server-only variables:

| Variable | Default |
| --- | --- |
| `PAMOFI_IDENTITY_URL` | `http://localhost:18081` |
| `PAMOFI_PREPAID_URL` | `http://localhost:18082` |
| `PAMOFI_ASSISTANT_URL` | `http://localhost:18085` |

The backend `PUBLIC_ORIGIN` must exactly match the browser origin, including the port. These variables are not browser configuration and do not create Vercel production routing.

```sh
PAMOFI_IDENTITY_URL=http://localhost:28181 npm run dev -- --host 127.0.0.1 --port 5178 --strictPort
```

The Nginx image uses the private Docker service names. Build `dist` before building the image. A production deployment also needs the private backend network, TLS gateway, correct origin, secrets and provider/router qualification; see the backend production infrastructure documentation. The runtime image is pinned to `nginx:1.30.6-alpine3.24`.

## Vercel frontend with an Oracle backend

Set the Vercel project's **Root Directory** to `pasofi-frontend/web`, select the **Vite** framework and a supported Node.js version of at least 22, and deploy this directory with its `vercel.json`. The checked-in settings use `npm ci`, `npm run build` and output directory `dist`. Vercel separately builds the root `api/gateway.mjs` Node function and traces its server-only import from `server/oracle-proxy.mjs`. Uploading only `dist` omits that function. This uses Vercel's documented [root `api/` function layout](https://vercel.com/docs/functions/runtimes/node-js#create-a-nodejs-function-in-api) and [`.mjs` entry point rules](https://vercel.com/docs/functions/runtimes/node-js/advanced-node-configuration) alongside the [Vite static build](https://vercel.com/docs/frameworks/frontend/vite).

`vercel.json` rewrites `/api/:path*` to that function. The browser continues to call its own frontend origin; the function contacts the configured Oracle HTTPS gateway. The function checks the original or rewritten route against the same explicit public route/method allowlist. Its reserved `__pamofi_path` query value cannot select an arbitrary URL, internal endpoint or unsupported method; duplicated or conflicting values are rejected.

When the production Vercel gateway has both native customer flags enabled, its web
build requires both native association inputs. Set `PASOFI_ASSOCIATED_IOS_APP_ID`
to the verified Apple team prefix followed by `.onesa.pasofi`. Set
`PASOFI_ONESA_ANDROID_APP_LINK_CERT_SHA256` to the approved SHA-256 fingerprints
for the new Play app signing certificate, separated by commas. Supply both
as build process variables on each verified host. Keep Vercel system environment
variables available at build time so the build can identify the production target.
After deployment, verify the canonical host serves both `/.well-known/apple-app-site-association`
and `/.well-known/assetlinks.json` directly before qualifying an installed app.

Until cutover, existing builds that specify the old iOS identifier and
`PASOFI_ANDROID_APP_LINK_CERT_SHA256` retain associations for `com.onesa.pasofi`
only. Remove that Android variable and switch both inputs together after
verification. A build with both Android variables or a mismatched Apple identifier
fails. The storefront serves the native sign-in callback. The hotspot serves
only the receipt-print path for Apple and never adds web credentials.

Configure these **server-side Vercel environment variables** in the appropriate project environment before redeploying:

| Variable | Required value |
| --- | --- |
| `PAMOFI_PUBLIC_ORIGIN` | The exact browser origin, such as `https://app.example.com`. Use lowercase DNS, HTTPS, no trailing slash, path, port, query or credentials. The browser Host and every mutation's Origin must match. |
| `PAMOFI_ORACLE_API_ORIGIN` | The distinct exact Oracle gateway origin, such as `https://api.example.com`, with a publicly trusted TLS certificate. The same strict origin format applies. The function never reads an upstream target from a request. |
| `PAMOFI_VERCEL_PROXY_TOKEN` | A fresh 32-byte random secret encoded as exactly 64 lowercase hexadecimal characters. Store the same value as Oracle's `vercel_proxy_token` secret. Generate and transfer it through the deployment secret workflow; do not commit or print it in deployment logs. |
| `NODEJS_HELPERS` | `0`. Also fixed as a nonsecret function runtime setting in `vercel.json`. This disables Vercel's request/response helpers so the proxy can read the bounded raw Node request stream and preserve exact request bytes. |

Vercel's [advanced Node configuration](https://vercel.com/docs/functions/runtimes/node-js/advanced-node-configuration#disabling-helpers-for-nodejs) documents `NODEJS_HELPERS=0`; the [function environment property](https://vercel.com/docs/project-configuration/vercel-json#env) passes this checked-in flag at invocation. Keep the matching project environment setting as well. Vercel supplies its `VERCEL=1` system variable; do not turn an arbitrary public Node server into a trusted ingress by setting it yourself. A missing/invalid configuration, missing platform client address or mismatched host produces a private JSON error before an Oracle request is sent.

These variables must never use a `VITE_` prefix. They are not browser API URLs or client secrets. The example environment file deliberately leaves the deployment origins and token empty. Ordinary previews must have no production token or Oracle origin. A functional preview requires its own explicitly configured stable frontend origin and separate staging backend/token; random preview aliases fail the host/origin checks. Backend capabilities remain authoritative, so proxy setup does not enable payments, SMS or physical hotspot access.

Configure Oracle with the [Vercel/Oracle production overlay](../../pasofi-backend/infra/production/VERCEL_ORACLE.md). The backend's `PUBLIC_ORIGIN` is the Vercel browser origin while Oracle's public TLS host remains its own host. The Oracle gateway authenticates `X-PamoFi-Proxy-Token` before admitting public API traffic and removes the proxy credentials before forwarding to private services. Keep the API off the direct unauthenticated gateway configuration. Rotate the token on both sides in a coordinated deployment; a mismatch fails closed.

The proxy derives a single canonical IPv4/IPv6 address exclusively from Vercel's [platform `x-vercel-forwarded-for` header](https://vercel.com/docs/headers/request-headers#x-vercel-forwarded-for), sends it as `X-PamoFi-Client-IP`, and replaces all inbound trust headers. It never trusts browser-supplied `X-Forwarded-For`, `X-Real-IP`, authorization or internal service headers. IPv4-mapped IPv6 becomes dotted IPv4 so the Oracle gateway uses the same identity representation. Adding another proxy in front of Vercel or changing Vercel's Trusted Proxy settings requires a new client-identity qualification; the tested topology is browser directly to Vercel.

The handler preserves status, public query strings, JSON bytes, Origin, idempotency keys, and separate `Set-Cookie` headers including expiry/clearing. Only the three production Pasofi cookies pass through. Each returned session cookie must remain host-only `Secure; HttpOnly; SameSite=Lax; Path=/`; no cross-origin CORS or cookie-domain relaxation is introduced. Every proxy response and error carries `no-store` for browsers and CDNs. Requests are limited to 32 KiB, upstream responses to 1 MiB, and the complete operation to eight seconds within a ten-second Vercel function limit. TLS validation remains enabled; redirects are not followed and mutations are never retried by the proxy. A timeout may leave an operation's result unknown, so existing client workflows retain their original idempotency key for an explicit retry.

### Vercel qualification

The optional [native customer connection](../../NATIVE_CUSTOMER_CONNECTION.md)
uses this same public frontend origin with a private native cookie transport.
It requires both server-only `PAMOFI_NATIVE_CUSTOMER_ENABLED=true` and
`PAMOFI_NATIVE_CUSTOMER_QUALIFIED=true`; both default false. The public native
protocol marker narrows access to customer routes and the customer session cookie.
It never grants staff authority, changes CORS/CSRF policy, or exposes the Oracle
proxy credential. Only marked capability responses advertise this configured
qualification, and signed-device acceptance is still required.

`npm run test:proxy` starts isolated loopback HTTP/TLS listeners and verifies routing, empty-body session idempotency, cookie issuance/clearing, origin/host enforcement, spoofed and duplicate headers, client IP normalization, byte limits, deadline cancellation, TLS trust and hostname failures, redirect refusal, and private errors. It also exercises both original and rewritten URL forms. The Oracle overlay lab then runs this actual handler against the full TLS gateway and services.

Before accepting a real deployment, verify the function is present in Vercel's build output, then run the documented production smoke checks on the configured frontend host: anonymous cookie creation/read, staff authentication, a nonfinancial usage read, logout clearing, and rejection of direct Oracle requests without the shared secret. Confirm an API-unconfigured preview returns private JSON errors and never reaches production. Those checks require actual deployment configuration; local proxy/stack tests do not claim that a Vercel project, Oracle host, DNS or TLS certificate has been provisioned.

### Router sign-in

The default sign-in flow links to the registered HTTPS hotspot page and lets the customer copy short-lived credentials manually. Credentials are never put in a link, URL fragment, browser storage, or query parameter.

The qualified router page must use HTTPS credential login and produce the RADIUS `User-Password` (PAP) contract that Pasofi implements, with RADIUS carried inside the private encrypted site tunnel. The optional form below sends the same username/password fields over HTTPS; it does not perform CHAP. RouterOS's default `http-chap,cookie` profile is therefore not a supported setup. Prepare the trusted-certificate `login-by=https` profile and verify its actual request attributes before enabling customer sign-in; plaintext `http-pap`, CHAP, EAP and MSCHAP are outside the supported flow. See the [RouterOS preparation contract](../../pasofi-backend/pasofi-routeros/README.md#hotspot-authentication-contract).

The web build allows form POST to the registered PasoFi router HTTPS origins by default. To override the list, provide an exact JSON array of qualified HTTPS origins, for example:

```sh
VITE_PAMOFI_ROUTER_FORM_ORIGINS='["https://hotspot.example.invalid"]' npm run build
```

The returned login URL must match the selected registered site's URL, and its origin must match the array before a form appears. The deployment's CSP `form-action` must separately permit the same exact origin. The checked-in Nginx and Vercel CSPs permit `'self'`, `https://login.pasofi.mobile.onesa.eu`, and `https://wifi.pasofi.mobile.onesa.eu`. Both router origins are UI defaults. A single registered site is displayed without asking the customer to select it again, and the main connection action posts the temporary credentials over HTTPS. Manual copying remains inside a collapsed fallback. Keep router passwords and service secrets outside this public allowlist.

## Verification

The full acceptance command, from the repository root, is:

```sh
node pasofi-backend/local-tools/verify.mjs --integration --browser
```

Follow [the isolated database setup](../../pasofi-backend/docs/TESTING.md) first. The runner owns temporary API/Vite processes, applies migrations and passes matching origins. Set `PAMOFI_CHROME_PATH` when using an installed compatible Chromium executable.

The complete web suite includes real demo purchase and sign-out journeys, mocked response-loss and permission failures, and a real three-browser commerce journey: administrator MFA, new staff application and MFA, approval, site allocation, agent cash attestation, private customer receipt, voucher redemption into a queued allowance, and an automatically observed cumulative usage update from an isolated service-owned accounting fixture. Disposable staff identities use unique `@staff.pamofi.test` addresses; no mailbox or live email is involved. The commerce test requires `PAMOFI_TEST_CONFIRM_ISOLATED=1`, the isolated identity/prepaid URLs and the same `STAFF_MFA_ENCRYPTION_KEY` as the API. It invokes service-owned guarded fixture CLIs in separate processes, never imports backend source, and removes only its uniquely named fixtures. It fails rather than silently skipping when the isolated configuration is missing.

For focused UI fault checks against an existing local Vite server:

```sh
PAMOFI_BASE_URL=http://localhost:5178 PAMOFI_CHROME_PATH=/path/to/chrome npm run test:browser -- tests/resilience.spec.ts tests/workspaces.spec.ts tests/usage.spec.ts
```

The completed local strict run on 2 November 2026 passed all 43 web cases and 8 mobile cases, within 168 integration/browser tests across the seven projects, with zero skipped or pending cases. See [the review record](../../pasofi-backend/docs/REVIEW_2026-11-02.md) for separate historical CI/native evidence and the pull request/Actions for subsequent exact-source results.

Reports and screenshots live in Playwright's ignored `test-results` directory. Do not run real journey tests against production or shared data. Passing synthetic acceptance does not establish live provider delivery, physical RouterOS operation, native phone cookie behavior, production backup recovery, or deployment readiness.

## Mobile app downloads

The website footer shows iOS and Android availability independently. Leave each
public build variable empty until its destination has been verified from a
signed-out browser. Set `VITE_ONESA_PASOFI_IOS_DOWNLOAD_URL` to this app's App Store listing
or public TestFlight invitation. Set `VITE_ONESA_PASOFI_ANDROID_DOWNLOAD_URL` to the Google
Play details URL `https://play.google.com/store/apps/details?id=onesa.pasofi`.
The old download settings are ignored. Verify every new listing, invite and APK
against `onesa.pasofi` before enabling it. Rebuild the website after changing either
value. Internal builds, simulator artifacts and debug APKs are not public releases.

For a direct Android install, publish the signed `pasofi-<version>.apk` under `https://pasofi.mobile.onesa.eu/downloads/`, under `https://hotspot.pasofi.mobile.onesa.eu/downloads/`, or as a versioned GitHub Release asset in `DruHustle/pasofi`. Use the hotspot address for the hotspot build: a phone at a PasoFi hotspot reaches it before it is online. On that build a store link says “Works once you’re online”. Verify its public bytes and owner certificate as described in [mobile distribution](../mobile/DISTRIBUTION.md), then set `VITE_ONESA_PASOFI_ANDROID_DOWNLOAD_URL` and `VITE_ONESA_PASOFI_ANDROID_APK_SHA256` and rebuild. Android asks the user to approve installation after downloading the file.
