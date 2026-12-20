# assistant-service

Independent build: `npm ci && npm test && npm run build`. Set `DATABASE_URL` to this service’s database before `npm start`. This initial implementation is not production-ready; see `../../docs/BUILD_STATUS.md`.

`DATABASE_POOL_MAX` sets the size of the service's database pool. Unset or empty means 3; any other value must be an integer from 1 to 50, or the service refuses to start. The production default fits the runtime role's `CONNECTION LIMIT 12` (`infra/production/roles.sql`) and the database's `max_connections=80`; raise it only together with those limits.

Apply owned migrations as a separate release step with `DATABASE_URL=... npm run migrate`. The database user must have migration privileges. This local-demo setup does not yet separate runtime and migration roles.

Reviewed FAQ is independent of AI. The optional guest AI Help routes use the
existing Onesa consumer contract and stay unavailable until dedicated protected
credentials and both enablement/qualification flags are configured. They have no
account, payment, voucher or network authority. See
[AI Help deployment and renewal](../../infra/production/ASSISTANT_CHAT.md) for the
exact contract, limits, secret files, activation boundary and qualification gaps.
