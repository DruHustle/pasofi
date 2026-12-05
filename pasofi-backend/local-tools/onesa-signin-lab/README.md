# Onesa sign-in lab

Onesa has one Auth0 tenant, and it is production. Sign-in journeys therefore
cannot be tried against a separate development tenant without creating real
accounts. This folder gives them three safer homes.

| Tool | What it does | Touches production? |
| --- | --- | --- |
| `run.mjs` | Runs real browser sign-in, sign-out and staff entry through the real identity service, against a local fake of the managed Onesa issuer (`fake-onesa.mjs`). | No. Everything is local and thrown away. |
| `live-smoke.mjs` | Checks that the production entry points are up and point to the right places: availability, Onesa configuration, the start of customer and staff sign-in (PKCE, callback, audience), registration and the callback page. | Reads only. The two start checks leave a short-lived sign-in flow record that expires unused. Nobody is signed in. |
| `test-accounts.mjs` | Lists possible test accounts for independent review (disposable-mail domains and test-only patterns, never Onesa domains). | Read-only. No deletion option. |

## Local journeys

```sh
node pasofi-backend/local-tools/onesa-signin-lab/run.mjs
```

The run starts and later removes:

- a PostgreSQL container for the identity database, or uses `PAMOFI_TEST_IDENTITY_DATABASE_URL` when `PAMOFI_TEST_CONFIRM_ISOLATED=1` is set;
- a certificate authority trusted only by this run;
- the fake issuer;
- the identity service in managed mode;
- the web app on Vite over HTTPS.

It then runs `pasofi-frontend/web/tests/onesa-signin.lab.ts` with `playwright.onesa-lab.config.ts`. The normal web test run does not include it.

The journeys covered:

- A first-time customer signs in to Account and signs out.
- A returning customer reaches the same PasoFi account each time.
- A guest keeps this browser's purchases by signing in.
- An Onesa account without PasoFi access is refused.
- Cancelling at Onesa leaves the visitor signed out.
- A bound administrator and a bound agent reach PasoFi Staff.
- An agent with no PasoFi staff record gets no staff access.

Add `--open` to keep everything running and sign in by hand. The fake issuer's page lists the test personas, so no password is needed.

The fake issues the same `https://onesa.eu/claims/` claims (`user_id`, `products`, `roles`, `mfa_time`) as the tenant's Action. If that Action changes, update `fake-onesa.mjs` in the same change.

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
