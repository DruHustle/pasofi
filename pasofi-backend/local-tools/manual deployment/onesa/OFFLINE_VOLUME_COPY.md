# Copy the retained PasoFi database volume

This manual host operation serves the original Onesa installation with a PostgreSQL 17 primary. It reads the stopped `pamofi-onesa-production-database` local volume and creates `pasofi-onesa-production-database`. The two exact names in the program limit the operation to this installation. It never removes either volume or starts a database or application.

Before the maintenance window, verify a fresh encrypted physical backup with an exact isolated restore. Save its five migration-ledger results, cluster identifier, immutable PostgreSQL image ID, topology, old image and file pins, and schedules in the protected evidence directory. Rehearse forward and rollback using disposable data and the candidate application versions. Confirm a working independent administrative connection. For G0 and K0, confirm that new grants can be quiesced and that every final accounting event is acknowledged or durably held for idempotent replay. Record Stripe delivery and other retryable processing positions.

At the start of the approved window, put all write paths into maintenance. Quiesce payments, grant issuance, RADIUS/accounting and background workers. Drain final events before stopping services. Suspend deployment and restart automation, remove the stopped containers of both deployment projects without removing volumes, and shut PostgreSQL down cleanly. Retain the exact old Compose definition and all independent firewall and management controls. Hold an exclusive host maintenance window through candidate activation. Docker's attachment inventory is a point-in-time check and a host administrator or external scheduler could start a container between checks.

On the Docker host with conventional local volumes, create a root-owned 0700 journal directory outside Docker storage. Supply the immutable image ID and PostgreSQL system identifier previously captured from the running deployment. Keep the same directory for any retry.

```sh
sudo python3 'pasofi-backend/local-tools/manual deployment/onesa/copy-offline-volume.py' \
  --journal-dir "$PRIVATE_JOURNAL" --postgres-image-id "$RETAINED_IMAGE_ID" \
  --retained-cluster-id "$RETAINED_POSTGRES_SYSTEM_ID"
```

The program refuses foreign target contents, active or stopped project containers, other volume consumers, nested mounts, tablespace symlinks, external hard links and a dirty cluster. It compares all files, owners, permissions, extended attributes and in-tree hard links, then verifies the database system identifier, clean-state checkpoint and timeline. The durable journal permits verified recovery from a partial copy or an interruption immediately after publication. A mismatch requires investigation while both projects remain fenced.

After the copy, select the exact canonical volume as an **external** volume. First boot the candidate PostgreSQL service with incoming application traffic fenced. Reconcile all five databases, role ownership, backup/archive settings and application state. Release writers only after the independent deployment, radio and rollback checks pass. Preserve the old volume read-only through the retention window. After writes resume on the candidate, rollback uses the **current canonical volume** with compatible binaries, reversible catalog settings and the correct secret versions. Reopening the stale source would discard customer writes. Keep the compatible RADIUS reader until outstanding events and session classes settle.

Run the fixture suite on Linux with `python3 'pasofi-backend/local-tools/manual deployment/test_offline_volume_copy.py'`. To include a real disposable database, run as an unprivileged user and set `PASOFI_TEST_PG17_BINDIR` to a PostgreSQL 17 bin directory and optionally `PASOFI_TEST_PG17_SHAREDIR` to its matching share directory. The test copies a clean cluster, verifies a committed row, writes a second row and verifies both after reopening the current cluster. It does not exercise the host Docker engine or either physical NAS.
