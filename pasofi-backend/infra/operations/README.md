# Operations, release and rollback

These tools operate only on a deliberately configured Pasofi environment. No host, scheduler, alert destination or production deployment is selected by checking them in. Keep the [production role/secret instructions](../production/README.md), [independent backup procedure](../backup-production/README.md) and actual site acceptance record with the release record.

For the ordered cash-only opening sequence and current pending physical evidence, use [CASH_HOTSPOT_LAUNCH.md](../../docs/CASH_HOTSPOT_LAUNCH.md). It separates the protected RADIUS authority/ensure timer from the Mac application upgrade, requires real HTTPS session reconciliation and cash-to-reconnect tests, and documents location pause → network issuance pause → accounting/absence drain before transport shutdown.

## Read-only checks

Run the diagnostic on the deployment host with the production stack's non-secret environment and protected secret-file paths already configured:

```sh
node pasofi-backend/infra/operations/check.mjs --queues --with-backups
```

It requires Docker Compose and Node, uses the declared production project, and checks:

- All nine expected services exist exactly once and run; the database, five APIs and web container are healthy.
- Only the gateway publishes TCP ports for HTTP/HTTPS. A published database or private API is an error.
- The public HTTPS gateway has a trusted certificate, returns liveness, rejects anonymous customer-session reads without creating a session, and refuses internal paths. Redirects are not followed. It uses `https://${PAMOFI_PUBLIC_HOST}`, or an explicit `PAMOFI_MONITOR_ORIGIN` HTTPS origin for a qualified alternate port.
- For managed Onesa Identity, compare the signing keys mounted in the running identity service with the issuer's live public JWKS. A changed key or key set raises `onesa:signing_key_drift`. The check reports counts and never prints keys.
- With `--queues`, fixed aggregate queries execute as each owning service's runtime database role, inside a read-only transaction with a three-second statement timeout. They report dead/delayed outbox items, payment review/dead verification jobs, unresolved `payment_reviews` (duplicate charge, consumed reversal, provider reference conflict), account holds, stale grants, ambiguous/failed/delayed SMS, unavailable/unconfirmed router observations, and enabled NAS rows that have no RouterOS reconciler entry. No customer identifiers, vouchers, phone numbers, credentials or provider payloads are returned.
- Grant thresholds are options. `--uncertain-grant-minutes=N` (default 15) reports `grants_uncertain_stale` for grants that have been `uncertain` longer than N minutes, measured from the disconnect request or the Stop that made them uncertain. A phone that is just leaving is therefore no alarm, also when a family comes and goes. `--stale-accounting-minutes=N` (default 5) reports `grants_accounting_stale` for pending/active grants without accounting for N minutes; RouterOS sends interim accounting every 60 seconds and the reconciler starts its own review after 3 minutes, so 5 minutes is a stuck grant rather than normal delay. `grants_contradictory` reports at once every connection whose counters contradict each other while the customer has no hold: with several phones per bundle only that one phone waits for a review, and the others stay online. `grants_uncertain` (every uncertain grant, fresh or not), `nas_enabled`, `router_control_entries` and `router_reconciler_enabled` are reported as context only and never fail the check.
- `nas_enabled_without_router_control` compares enabled `radius_nas` rows with the NAS IDs the running network service can actually reconcile: its mounted `ROUTEROS_ROUTERS_FILE`, and none at all while `NETWORK_RECONCILER_ENABLED` is not `true`. Pass `--router-control-file=/absolute/routers.json` to compare against a host copy instead; only the `nasId` values are read, never URLs, accounts or passwords. Without a reconciler entry, a site can sell and start sessions but cannot fence a credential or confirm a customer has left, so its grants end up uncertain.
- With `--with-backups`, pgBackRest's repository status and most recent successfully completed backup are checked. The default maximum age is 30 hours for a daily differential schedule; set an explicitly reviewed `PAMOFI_BACKUP_MAX_AGE_HOURS` between 1 and 168 if the operating schedule differs. Missing, failed, stale and future-dated evidence fails closed.

The JSON result is suitable for a host job runner. A nonzero exit means an operator should investigate. The tool never restarts a service, changes balances, retries a payment, resends a message, replays outbox records, sends a notification or modifies router access. Missing optional flags are reported as `not_checked`, not a successful qualification of that subsystem. A known unresolved review remains visible on later runs until the owning workflow resolves it. When `PAMOFI_OPERATIONS_COMPOSE_FILE` is set, the checker runs Docker Compose from that file's directory, so an installed copy of `check.mjs` (for example from the [site-health timer](SITE_HEALTH.md)) does not need the source checkout beside it.

The disposable production lab supplies an absolute `PAMOFI_OPERATIONS_COMPOSE_FILE` containing its rendered complete configuration and an explicit `PAMOFI_OPERATIONS_PROJECT` to scope the check to its own containers. These overrides can also inspect an operator-reviewed alternative release configuration. When providing a complete file with `--with-backups`, that file must already include the qualified backup overlay. The tool does not merge an unrelated live project into the lab.

Run a health/queue check every minute and a backup check hourly using the organization's existing scheduler, with explicit alert routing to the responsible operator. First verify that a deliberate test failure reaches that operator. Do not call a checked-in script an active monitor until a real scheduled run and alert receipt have been recorded. A host-local checker cannot detect a completely unavailable host: add a separate external HTTPS check and independently monitor the backup repository. This source change sends no messages and creates no schedules.

The read-only backup check verifies completion age, not continuous WAL delivery. Separately schedule `backup.sh check`, inspect `pg_stat_archiver` failures and accumulated WAL/disk space, and periodically perform the isolated off-host restore. That command may force a WAL switch and is deliberately not hidden inside this read-only diagnostic. A reachable repository and a recent backup do not establish the recovery time or retained encryption-key custody.

## Rename the incumbent health timer

New installations use `pasofi-health.service`, `pasofi-health.timer` and `pasofi-alert@.service`. The installer attaches failure alerts to the installed backup, restore-drill and certificate units, including legacy names. Existing deployments that use the migration below retain `pamofi-alert@.service` as their alert destination. Alert titles and messages display `PasoFi`.

An authorized Oracle operator can migrate an existing `pamofi-health.timer` from the exact reviewed checkout. Retain the incumbent service, timer and alert sender in protected recovery storage before applying the switch. Start with the preflight, then apply only after it accepts the installed fragments.

```sh
sudo -n python3 pasofi-backend/infra/operations/migrate-health-alert-name.py
sudo -n python3 pasofi-backend/infra/operations/migrate-health-alert-name.py --apply
sudo -n systemctl show -p ActiveState -p UnitFileState pamofi-health.timer pasofi-health.timer
sudo -n systemctl show -p Result -p ExecMainStatus pasofi-health.service
```

The migration runs the existing checker before switching the schedule. It preserves cadence, the checker path, the alert destination, and the health alert's de-duplication entry. It carries the two reviewed description-only `80-onesa-product-label.conf` overrides into the canonical unit descriptions. Verify the canonical timer is active and enabled, the incumbent timer is inactive and disabled, and the next canonical check succeeds. The existing backup, certificate and RADIUS units retain their schedules and alert bindings. If activation fails, the helper restores the incumbent timer. If it cannot verify that the new timer stopped, inspect the live timer states before restoring either schedule.

## Selected Vercel/Oracle and site deployment

For the split-host deployment, keep `PAMOFI_MONITOR_ORIGIN` as the Oracle HTTPS gateway and set `PAMOFI_MONITOR_FRONTEND_ORIGIN` to the exact Vercel production origin. The checker then proves that Oracle denies unauthenticated direct API access while the frontend's anonymous `/api/session` read returns 401 without creating a cookie. Both sides must return the expected JSON boundary responses; a static HTML/SPA fallback is a failure. These read-only probes send no proxy credential and never create an account. The default single-host checks remain available when no separate frontend origin is configured.

After the private production RADIUS profile has been qualified and activated, set `PAMOFI_OPERATIONS_RADIUS_BIND` to the exact private IPv4 WireGuard address on Oracle. The checker then requires the `radius` process and healthy `radius-api` service, and accepts only UDP 1812/1813 bound to that exact address with matching target/published ports. Wildcard, public, wrong-address or extra listeners remain errors; the mTLS `radius-api` must never publish a host port. Without this explicit setting, published RADIUS ports are rejected. This check verifies declared Docker bindings, not the actual host/cloud firewall or a physical NAS.

Use `PAMOFI_OPERATIONS_COMPOSE_FILE` with an absolute rendered configuration path and `PAMOFI_OPERATIONS_PROJECT` when inspecting the stack assembled from deployment overlays. On the Oracle host, whose services were recreated over time from several recorded overlays, set `PAMOFI_OPERATIONS_CONTAINER_PROJECT=pamofi-production` instead: the checker then lists the containers carrying that Compose project label with `docker inspect` and runs its fixed read-only programs with `docker exec` in the one running container of each service. It never renders or changes a Compose model, and it cannot be combined with the Compose file/project variables. Keep credentials in protected secret files. The checker does not activate profiles, change firewall rules or infer a deployment from the selected hosting providers.

## Respond to a failed check

| Signal | First response |
| --- | --- |
| API/database not ready | Inspect bounded sanitized service logs and resource use; preserve all databases and queued work. Liveness alone does not permit new commerce. |
| Unexpected published port | Restrict the unintended listener through the reviewed deployment configuration; keep local recovery access. Verify from outside the host. |
| Critical: verified live payment without a matching entitlement | Reconcile the original charge and its order. Use the private `paid_unfulfilled` count to confirm the incident is resolved. |
| Payment unknown/review | Reconcile by the existing provider reference and order terms. Do not initiate another charge to clear the alert. |
| SMS unknown or delayed | Poll a known provider ID. Unknown submission is not permission to resend; an authorized reasoned resend is a separate audited action. |
| Unresolved payment review | Open the order in the administrator payment review and decide it there. Do not refund, re-charge or edit the ledger by hand to clear the alert. |
| Enabled NAS without router control | Either add that NAS to the reviewed `routers.json` with its pinned CA and restricted reconciler account (see [ROUTER_CONTROL.md](../production/ROUTER_CONTROL.md)) or pause new customer credentials at that site until it has one. |
| Grant hold, stale accounting, stale uncertain grant or unreachable router | Retain the reservation. Restore private management reachability, fence the credential, obtain final accounting and independent absence, then use the versioned administrator review when required. |
| Outbox dead/delayed | Verify recipient service TLS/authentication and inbox status. Preserve event identity and use the authorized replay procedure; never fabricate a replacement event. |
| Backup/WAL failure | Preserve existing recovery copies, check capacity and independent credentials, restore archiving and prove recovery. Do not remove WAL manually to free space. |

Observe host/container memory, CPU, disk and connection usage under the measured workload. The hAP lite has limited RAM; its acceptable customer count is a hardware test result, not a hard-coded promise. Logs must omit secrets and raw provider/router responses. Retain audited operator decisions with access controls and the deployment's agreed retention policy.

## Release procedure

1. Select the exact reviewed source commit and independently built image digests. Record the CI run, migration list/checksums, gateway configuration, feature flags, key versions and applicable provider/router/mobile acceptance evidence. Do not rebuild an unrecorded mutable `latest` image during release.
2. Check the current state, active/uncertain grants, pending payments/SMS and outbox. Record unresolved work. Confirm fresh independent backup/WAL evidence and a tested restore procedure before applying migrations. Keep all required previous encryption-key versions.
3. Review the schema change for compatibility with the previous application version. Prefer additive changes followed by a later cleanup release. Existing applied migration files are immutable. Establish a maintenance window for incompatible migrations or database restarts and let bounded in-flight operations settle.
4. Validate Compose, preserve the explicitly named external database volume, and apply each service's migrations with its migration identity. The reviewed grant manifest must succeed before new runtime images start. No runtime container receives the migration or bootstrap password.
5. Start the selected images, wait for readiness, then run the HTTPS/queue check. Check same-origin sessions, staff MFA, scoped agent stock and a deliberately chosen acceptance transaction in the appropriate environment. Production payment or SMS acceptance requires the configured merchant/operator procedure and its authorized cost; do not silently substitute a live charge for a mock test.
6. Enable only capabilities with completed acceptance evidence. Verify the public exposure boundary, private TLS, real router accounting/termination, active monitoring and backup schedule. Record the release and operator decision. Keep recovery access available.

## Rollback and disaster recovery

For an ordinary location pause, use the approved-admin versioned **Sales locations** action to stop new sales while preserving paid receipts/retries/history. Pause new customer credentials separately and retain RADIUS, the enabled NAS and the HTTPS reconciler until sessions have final accounting and independent absence. Disabling a NAS first also rejects its accounting. Before intentionally stopping/replacing the protected first-site RADIUS containers, stop their existing ensure timer and requalify its pinned definitions before restoring its schedule. Follow [the complete pause/drain sequence](../../docs/CASH_HOTSPOT_LAUNCH.md#9-pause-drain-and-roll-back-safely).

If the schema remains backward-compatible, return each failed application image to the recorded previous digest and restore its compatible configuration/key ring. Re-run readiness and targeted acceptance. Do not run a second writer/authorizer beside the first, erase migration history, or blindly execute reverse SQL against balances or audit records.

If an incompatible migration or data corruption requires database recovery, stop and fence the old authority before opening the restored one. Follow the independent backup restore procedure on a new isolated volume/host. A database rewind can lose legitimate charges and accounting that happened after the recovery point: reconcile provider references and final router usage before serving customers. Treat pre-restore live grants as uncertain, revoke temporary credentials, disconnect physical sessions and preserve ambiguous SMS outcomes. Never deploy an old application binary against a schema it cannot read safely.

Prove rollback and restore in an isolated environment before relying on them operationally. Record the actual recovery point, data reconciliation and restoration duration; source tests do not supply a production RPO/RTO guarantee.

References: [Docker Compose JSON status](https://docs.docker.com/reference/cli/docker/compose/ps/) and [pgBackRest monitoring](https://pgbackrest.org/user-guide.html#monitoring).
