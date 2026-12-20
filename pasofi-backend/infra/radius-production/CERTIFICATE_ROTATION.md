# RADIUS transport certificate rotation

FreeRADIUS and the network authority (`radius-api`) talk over mutual TLS
inside the VM. Each site has its own private material directory holding a
transport CA, a server certificate for the authority, a client certificate for
FreeRADIUS and the client certificate's SHA-256 fingerprint, which the
authority pins.

## Deadlines

The first two sites were prepared with 90-day certificates:

| Site | Material directory | Prepared | Certificates expire (approx.) | Ensure job stops recovering containers (30 days before) |
| --- | --- | --- | --- | --- |
| site-01 (K0 Kuwadzana) | `/home/ubuntu/pamofi/production/radius-preparation-20261103/site01` | 3 Nov 2026 | 1 Feb 2027 | 2 Jan 2027 |
| site-02 (G0 Goromonzi) | `/etc/pamofi/site02/radius` | early Dec 2026 | early Mar 2027 | early Feb 2027 |

Read the exact dates on the VM with `status` (below); the table is an estimate.
Both ensure jobs (`onesa-radius-ensure.py`, `site02-ensure.py`) run
`openssl x509 -checkend 2592000` before they look at the containers. Inside the
30-day window every ensure run fails and raises an alert, and a stopped RADIUS
container is no longer restarted automatically. Rotate before that date. At
expiry the authority rejects FreeRADIUS and every sign-in and accounting
request at that site fails.

## What the rotation does

`rotate-transport.py` keeps every file path the containers and ensure jobs
pin. It:

1. **re-certifies the CA with its existing key and subject** for 3650 days. The
   old server and client certificates still verify against the new CA file and
   the new ones verify against the old CA file, so the CA itself needs no
   restart order;
2. issues **new server and client keys and certificates** (730 days, same
   names, key usages and `radius-api` host name as `prepare.mjs`) and the new
   client fingerprint;
3. writes them to a **new private directory** and verifies them there;
4. on `install`, backs up the six live runtime files to another new private
   directory and replaces them **in place**, keeping each file's owner and mode.

Running containers keep the files they opened at start until they restart, so
nothing changes until the two `docker restart` commands below. Because the
mount sources stay the same, the ensure scripts' pinned `CERT_DIR` /
`MATERIAL_DIR` and container definitions remain valid: **no ensure pin has to
change** and no container is recreated.

If the CA signing key cannot be found (it is never mounted; site-01 keeps it in
the preparation directory as `radius_ca_key`, site-02 may keep it with the
protected recovery material), use `--new-ca`. That creates a new CA and makes
`radius_ca` a bundle of new and old CA so both containers trust both
generations during the change. A new CA key is written to the new directory
(mode 0600). `install` replaces `radius_ca_key` only where the old key sits
beside the runtime files; otherwise move it into the protected recovery
material yourself.

### Lifetimes chosen

CA 10 years, leaves 2 years (previously 90 days for both). The transport never
leaves the VM, FreeRADIUS reaches the authority only over a private Docker
network, the client certificate is additionally fingerprint-pinned, and a
compromise is answered with this same rotation at any time. Short lifetimes
here bought no security but created a hard outage risk every quarter.
`prepare.mjs` now issues the same lifetimes for new sites.

### The one unavoidable moment

The authority pins exactly one client fingerprint (network service
`radius-app.ts`). Between restarting the authority and restarting FreeRADIUS
(normally under 30 seconds) authorization and accounting requests from that
site are rejected. Connected customers stay online; RouterOS interim
accounting is cumulative, so a missed interim is replaced by the next one a
minute later. A customer trying to sign in during those seconds must retry.
Do it at a quiet hour. A later network-service change could accept a second
pinned fingerprint during rotation and remove this gap.

## Procedure (owner, on the VM, one site at a time)

Run as root from a reviewed checkout of this repository (or copy
`rotate-transport.py` from it). Keep the new and backup directories outside any
repository; the tool refuses repository paths. Never print or copy key files.

```sh
TOOL=/path/to/reviewed/pasofi-backend/infra/radius-production/rotate-transport.py
STAMP=$(date -u +%Y%m%d)

# site-01
MATERIAL=/home/ubuntu/pamofi/production/radius-preparation-20261103/site01
AUTHORITY=pamofi-production-radius-api-1
FREERADIUS=pamofi-production-radius-1
ENSURE=pamofi-radius-ensure

# site-02: use these values instead
# MATERIAL=/etc/pamofi/site02/radius
# AUTHORITY=pasofi-radius-site02-radius-api-site02-1
# FREERADIUS=pasofi-radius-site02-radius-site02-1
# ENSURE=pasofi-radius-site02-ensure
```

1. **Inspect.** `sudo python3 "$TOOL" status "$MATERIAL"` prints subjects,
   expiry dates and whether the chain, keys and pin agree. Exit status 1 means
   expiry within 45 days or a mismatch.
2. **Prepare** (changes nothing live):
   `sudo python3 "$TOOL" prepare "$MATERIAL" "/root/pasofi-radius-rotation-$STAMP-site01"`
   Add `--ca-key=/protected/path/radius_ca_key` if the key is elsewhere, or
   `--new-ca` if it is lost. Read the printed summary: both overlap checks true
   (or only `currentLeavesTrustedByNewCa` with `--new-ca`), 3650/730 days.
3. **Pause the ensure job** so it does not act mid-change:
   `sudo systemctl stop "$ENSURE.timer"`
4. **Install with backup:**
   `sudo python3 "$TOOL" install "/root/pasofi-radius-rotation-$STAMP-site01" "$MATERIAL" "/root/pasofi-radius-backup-$STAMP-site01"`
5. **Restart exactly the two containers, authority first:**

   ```sh
   sudo docker restart "$AUTHORITY"
   until [ "$(sudo docker inspect -f '{{.State.Health.Status}}' "$AUTHORITY")" = healthy ]; do sleep 2; done
   sudo docker restart "$FREERADIUS"
   ```

6. **Verify.**
   - `sudo python3 "$TOOL" status "$MATERIAL"` exits 0.
   - `sudo systemctl start "$ENSURE.service"` and
     `systemctl show -p Result "$ENSURE.service"` shows `success`; then
     `sudo systemctl start "$ENSURE.timer"`.
   - `sudo docker logs --since 5m "$FREERADIUS" 2>&1 | tail -20` shows no TLS
     or `rlm_rest` failures, and within two minutes active sessions report
     accounting again (`pasofi-site-health@queues` stays green; its
     `grants_accounting_stale` counter is 0).
   - If a guest is online, the owner confirms a sign-in at the site.
7. **Record** the new expiry dates (from `status`) and the new client
   fingerprint (from `rotation.json`; a fingerprint is not secret) in the
   private deployment record. Keep the backup directory until the next
   rotation, then delete it with the prepared directory.
8. **Release baseline.** Restarting a protected container changes its runtime
   record. Capture a fresh baseline (`release-deploy.py --capture-baseline`,
   see `local-tools/manual deployment/RELEASE_DEPLOY.md`) before the next
   release.

### Rollback

If the restarted pair does not come back healthy or FreeRADIUS logs TLS
failures:

```sh
sudo python3 "$TOOL" rollback "/root/pasofi-radius-backup-$STAMP-site01" "$MATERIAL"
sudo docker restart "$AUTHORITY"   # wait until healthy, as above
sudo docker restart "$FREERADIUS"
sudo systemctl start "$ENSURE.timer"
```

`rollback` verifies the backup's checksums first and restores owner and mode.
The old certificates remain valid only until their original expiry, so a
rollback buys time to investigate; it is not a lasting state.

## Monitoring

`pasofi-site-health@radius-certs` (installed by
`local-tools/manual deployment/onesa/install-site-health.sh`) runs daily. It
reads the certificate files actually mounted into the four RADIUS containers
and fails, raising the usual PasoFi alert, when any is within 45 days of
expiry: 15 days before the ensure jobs start refusing. On first installation it
fires immediately for both sites, which is correct until they are rotated.

The router login certificates (`pfi-login-k0` until 21 Feb 2027, G0's until
22-23 Feb 2027) are separate and live on the routers; see
`pasofi-routeros/commissioning/ACCEPTANCE.md`. `infra/hotspot-certificate/check.sh`
checks only the host's copy, not the certificate installed on a router.

## Tests

```sh
python3 -B pasofi-backend/infra/radius-production/rotate-transport.test.py
```

The tests create throwaway material with the same OpenSSL commands as
`prepare.mjs`, then prove re-certification keeps the key and subject, old and
new leaves overlap, wrong CA keys and repository targets are refused,
in-place install keeps unrelated files, owner and mode, rollback restores the
original bytes, and the `--new-ca` bundle trusts both generations.
