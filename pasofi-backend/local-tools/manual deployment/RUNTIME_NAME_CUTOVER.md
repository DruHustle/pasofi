# PasoFi runtime name cutover

For an existing Oracle installation, treat the volume, Compose project, installed
unit schedules, backup repository, pgBackRest stanza, database catalog and
cluster system identifier as independent bindings. Read them from the running
services and protected installation records. Keep private recordings off Git.

1. Record the current Compose files and their order, environment-file order,
   immutable image IDs, mount sources and targets, network routes, worker gates,
   installed timer calendars/drop-ins, and certificate and secret paths. Compare
   the live cluster identifier to an independently retained record. Preserve the
   current Compose model, units and role-specific URL files as a rollback set.
2. Run the deployment backup and restore checks against the incumbent. Require a
   fresh encrypted backup and a detached restore of that exact label and all five
   migration ledgers. Rehearse the catalog and service changes against this
   isolated data before scheduling the live switchover.
3. Stage each original private dotenv file in its recorded order. For a single
   self-contained installation file, prepare the replacement without printing
   its values. Supply the actual observed values in the shell variables below.
   For a multi-file installation, review the combined Compose model privately.
   Preserve override order and ensure the final override file supplies the
   installation bindings.

   ```sh
   python3 'pasofi-backend/local-tools/manual deployment/prepare-runtime-env.py' \
     "$existing_env" "$staged_env" --project "$new_project" \
     --cutover-from-project "$incumbent_project" --volume "$observed_volume" \
     --cluster-id "$retained_id" --role-prefix "$current_roles" --stanza "$current_stanza"
   ```

   Omit the project cutover option if the project label will stay unchanged.
   Inspect unknown or multiline environment expressions manually. Keep all
   existing credentials and the actual external volume. Run
   `preflight-production-volume.sh` with that volume, the independently retained
   ID and `PASOFI_INSTALL_MODE=upgrade`. Retain the protected backup bucket,
   repository prefix and encryption key. Configure `PASOFI_BACKUP_STANZA`
   explicitly until replacement-chain recovery has been proven.
4. Stage images from the exact selected commit. Copy reviewed configuration,
   secret file ownership/modes and unit drop-ins to their new host paths.
   Render the candidate Compose configuration privately. Compare every
   published port, network, gate, secret mount, read-only bind, role-specific
   URL, image digest and the external physical volume with the incumbent.
   Recreate only explicitly reviewed resources. A baseline from the old mount
   and environment layout cannot authorize this first cutover.
5. In the approved window, stop new traffic, drain workers, suspend recovery
   timers, wait for their running jobs and hold the shared backup lock. Keep
   the original units and container definitions available. Stop the old
   application and its single PostgreSQL writer before starting a replacement
   on that volume. Keep the existing roles for the first cutover if necessary.
   To migrate the catalog, keep application writers disconnected and use the
   maintenance procedure in `infra/production/rename-catalog.sql`. Update
   the role prefix, bootstrap identity and all five runtime and migration
   URL files together. Recheck the OIDs, cluster ID, migration ledgers and
   role privileges. Pin the backup stanza independently of the catalog.
6. Start the staged stack. Capture a fresh deployment baseline. Verify health,
   authenticated sign-in and existing session access, paid-access gates, exact
   router bindings, and successful backup and detached restore from the same
   installation. Before enabling the canonical RADIUS recovery timer, provide
   the protected two-service qualification record described in
   `infra/radius-production/README.md`. Preserve the existing monthly backup
   cadence and external alerts. Confirm exactly one writer, worker set, RADIUS
   listener and timer family, then reopen traffic.

## Rollback

Stop the new services and timers first. Restore any migrated catalog names with
the rollback direction in the same SQL procedure, or keep the migrated catalog
and use a compatible release with its canonical URL files. Restore the saved
Compose bindings, exact prior schedules, data volume and independently recorded
cluster ID. Use a release that can read any credentials or encrypted values
written during the cutover. Once new-format values have been written, do not
redeploy an old reader against them. A physical restore reverts data to the
backup point; any later writes need separate reconciliation. Retain the old
backup chain and protected keys for their recovery period.
