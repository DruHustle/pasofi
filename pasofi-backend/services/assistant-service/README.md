# assistant-service

Independent build: `npm ci && npm test && npm run build`. Set `DATABASE_URL` to this service’s database before `npm start`. This initial implementation is not production-ready; see `../../docs/BUILD_STATUS.md`.

Apply owned migrations as a separate release step with `DATABASE_URL=... npm run migrate`. The database user must have migration privileges. This local-demo setup does not yet separate runtime and migration roles.

Reviewed FAQ is independent of AI. The optional guest AI Help routes use the
existing Onesa consumer contract and stay unavailable until dedicated protected
credentials and both enablement/qualification flags are configured. They have no
account, payment, voucher or network authority. See
[AI Help deployment and renewal](../../infra/production/ASSISTANT_CHAT.md) for the
exact contract, limits, secret files, activation boundary and qualification gaps.
