# Onesa sign-in lab

Onesa has one Auth0 tenant, and it is production. Sign-in journeys therefore
cannot be tried against a separate development tenant without creating real
accounts. This folder gives them three safer homes.

| Tool | What it does | Touches production? |
| --- | --- | --- |
| `run.mjs` | Runs every customer and staff sign-in journey in a real browser through the real identity service, configured as production is, against a local fake of the managed Onesa issuer and its Management API (`fake-onesa.mjs`). | No. Everything is local and thrown away. |
| `live-smoke.mjs` | Checks that the production entry points are up and point to the right places: availability, Onesa configuration, the start of customer and staff sign-in (PKCE, callback, audience), registration and the callback page. | Reads only. The two start checks leave a short-lived sign-in flow record that expires unused. Nobody is signed in. |
| `test-accounts.mjs` | Lists possible test accounts for independent review (disposable-mail domains and test-only patterns, never Onesa domains). | Read-only. No deletion option. |

## Local journeys

```sh
node pasofi-backend/local-tools/onesa-signin-lab/run.mjs
```

The run starts and later removes:

- a PostgreSQL container for the identity database, or uses `PAMOFI_TEST_IDENTITY_DATABASE_URL` when `PAMOFI_TEST_CONFIRM_ISOLATED=1` is set;
- a certificate authority trusted only by this run;
- the fake issuer, which also answers as the tenant's Management API at `lab-tenant.auth0.com` (the certificate names it, and `lab-dns.mjs`, preloaded into the identity service, resolves only that name to loopback);
- the identity service in managed mode, set up as production: PasoFi's own customer login (`PASOFI_ONESA_CUSTOMER_CLIENT_ID`, `PASOFI_ONESA_CUSTOMER_CONNECTION=pasofi-customers`), session renewal with 30-day customer sessions, direct sign-up and in-app account deletion (`PASOFI_ONESA_MANAGEMENT_ORIGIN`);
- the web app on Vite over HTTPS.

It then runs `pasofi-frontend/web/tests/onesa-signin.lab.ts` with `playwright.onesa-lab.config.ts`, passing the issuer, the identity database URL and the identity service's `pg` module so journeys can inspect and age a session. Bundles, vouchers and usage are answered by the journeys themselves, for the account that the identity service has open. The normal web test run does not include it.

Customer accounts are dummy addresses (`qa+<random>@lab.pasofi.test`) with generated passwords, held only in the fake's memory. The journeys covered:

- Sign up from the router page's button without confirming the email → signed in at once, back on My WiFi. My WiFi, Home and Account remind the customer; the bundle list, checkout, agent purchase, voucher and usage screens never do. A redeemed voucher's bundle is there in a second browser after signing in to the same account. No recovery key is offered yet.
- "Send a new email" in the reminder → confirm from the newest email → the reminder is gone and the account menu shows the email, without a new sign-in. The recovery key is offered from the next renewal.
- Day 8 without confirming → the session ends at its next renewal and the sign-in is refused with "Verify your email first" and the resend button → after confirming, the same account opens with its bundle.
- A password reset → the first sign-in with the new password ends the other browser's session, the old recovery key and the session opened with it. The new sign-in goes on renewing and may make a new key.
- "Didn't get the email?" on the verify screen sends a new verification email for an unverified account that is more than seven days old (the same answer, and no email, for an unknown address; the button pauses after a send) → verify from the newest email → sign in.
- Signing up with a registered email says "This email is already registered. Sign in instead."
- A wrong password says "Wrong email or password."
- A sign-in refused for an unverified email (day 8) leaves a provider session, yet the next Sign in still shows the password form (`prompt=login`); a control request without it shows the session would otherwise be reused silently.
- Sign out, then Sign in asks again and opens the same PasoFi account.
- An expired access token is renewed with a rotated refresh token; the session stays signed in and ends about 30 days after sign-in.
- A guest keeps this browser's purchases by signing in or signing up with a login that has no PasoFi account yet, also before the new email is confirmed.
- A guest with nothing left opens the account that already exists without a question. A guest with a bundle is asked first: **Back to my purchase** opens the bundle and changes nothing; **Sign in anyway** opens the existing account and leaves the guest behind.
- A guest whose page could not check its session (`leaveGuest: false`) is still tied to the sign-in by the service: the purchases are kept, or asked about when the login already has an account.
- A visitor without a session who redeems a voucher in another tab while the login page is open gets **Please sign in again**. No sign-in is used and no account is made; the browser is still the new guest, and the next sign-in keeps the bundle or asks about it.
- Account → **Delete account…** signs out everywhere, deletes the login through the Management API, and the same email can sign up again.
- A bound administrator and a bound agent reach PasoFi Staff through the shared sign-in; an agent with no PasoFi staff record gets no staff access.
- An agent signs in once, taps **Turn on** for the device check, and comes back the next day: still signed in, without a sign-in page. A shift then opens with one look at the phone, and the same request is sent again. Signing out deletes the key and the provider credential. Chromium's virtual authenticator stands in for the phone; the identity service checks the real signature (`staff-device.mjs`, alone with `run.mjs --staff-device`).
- A staff email at the customer Sign in is refused on the login page ("Wrong email or password.", as the real tenant does); the footer's Staff entry then leads to PasoFi Staff, where the administrator signs in.
- If the customer login ever returned a staff account (the post-login refusal, or a staff token for the customer client), the callback opens PasoFi Staff with no customer account or session created. The fake arms this once through `POST <issuer>lab/staff-on-customer-login` with `{"persona":"agent","mode":"deny"|"token"}`.

Add `--open` to keep everything running and try it by hand. Customer Sign in and Sign up show an email-and-password page; verification mail is at `<issuer>lab/mailbox?to=<email>`. `POST <issuer>lab/account` changes an account: `{"email":"…","ageDays":8}` moves its sign-up into the past, and `{"email":"…","password":"…"}` does what the link in a password reset email does. Staff sign-in shows the test personas, so no password is needed.

What the fake mirrors from the tenant, and must change with it:

- the customer client's rules: only the `pasofi-customers` connection, `acr_values` containing `urn:onesa:authentication:pasofi-customer`, PKCE without a secret, passwords of at least 10 characters;
- the post-login rule, for every sign-in and refresh: an email not verified within seven days of the sign-up (`PASOFI_CUSTOMER_CONFIRM_DAYS`) is refused with `access_denied` and `PasoFi email verification is required.`; any other account on the customer client is refused with `Onesa access is unavailable for this application.`;
- the claims the tenant's Action adds under `https://onesa.eu/claims/`: `user_id`, `products`, `roles`, `mfa_time` for staff, and for customers `realm: pasofi-customer` with `user_id` derived from the provider user (`pasofiCustomerId`), `email_confirmed: false` while the email is unverified and `password_time` once the password has been changed;
- refresh-token rotation (a password reset leaves earlier refresh tokens valid), `/userinfo`, and the Management API user read and delete, users-by-email and `jobs/verification-email`.

Requirements: Docker (unless you give a database URL), OpenSSL, Node 22+, and `npm ci` in `services/identity-service` and `pasofi-frontend/web`.

## Production checks

```sh
node pasofi-backend/local-tools/onesa-signin-lab/live-smoke.mjs
```

```sh
node pasofi-backend/local-tools/onesa-signin-lab/test-accounts.mjs
```

`test-accounts.mjs` needs an authorized Auth0 CLI session on the intended tenant. Treat its output as private and as a shortlist only: real customers can use disposable addresses or similar names. Verify each exact account ID against a retained test creation record before requesting separately approved cleanup. The tool never deletes accounts, and rejects all command-line options before contacting Auth0.

Offline safety regression tests (no tenant contact):

```sh
node --test pasofi-backend/local-tools/onesa-signin-lab/test-accounts.test.mjs
```
