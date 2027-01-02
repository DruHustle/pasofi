# Onesa Pasofi backup operations

These scripts record the PamoFi-specific scheduler installed on the owner's Onesa UG Backend. They require Linux, Docker, systemd, passwordless sudo, the existing `pamofi-production-postgres-1` container, and the protected production configuration under `/home/ubuntu/pamofi/production`. They do not initialize the database, create credentials, activate the backup overlay, or configure the public API.

Run them on the intended host only after verifying an actual encrypted backup and a separate restore:

```sh
bash 'pasofi-backend/local-tools/manual deployment/onesa/install-backup-timers.sh'
bash 'pasofi-backend/local-tools/manual deployment/onesa/install-restore-timer.sh'
```

The installers refuse to overwrite existing scheduler files. The weekly full backup, Monday–Saturday differential backups, and hourly repository check share a lock. The monthly drill restores from Backblaze to its own temporary Docker volume and network, checks the recorded cluster ID and all five migration ledgers, and removes its own temporary resources. It uses capped CPU and memory and does not publish a port. An independent restore on another machine remains useful for host-loss recovery.

Failures are recorded in the systemd journal; **external alert delivery is not configured by these scripts**. Backblaze retains old object versions under the currently selected bucket lifecycle, so storage and charges can grow despite pgBackRest retention. Review the bucket policy and monitor usage before changing or deleting retained versions. Keep the independently protected backup credentials, encryption key, application secrets, and internal CA recovery material available outside the host.

The automatic deployment restore uses `10.245.246.240/28`. The monthly drill uses `10.245.246.224/28`. Both check existing Docker networks and host routes before creating a temporary network. Neither overlaps the site-02 RADIUS networks `10.245.246.0/28` and `10.245.246.16/28` (`infra/radius-production/site02.compose.yaml`); the drill's former `10.245.246.0/24` did, so on the Onesa backend its overlap guard would stop every monthly run from 8 January 2027. This range keeps restores separate from the live payment egress network at `10.245.244.0/28`, which must remain untouched. Before enabling a restore on any host, assess host routes, private tunnels, resource capacity, and whether the configured paths and Docker project belong to PamoFi. Do not use it against another project's volume.

This source update does not change an already installed scheduler. Under the existing `/run/lock/pamofi-backup.lock`, retain its private before-copy, hash, ownership and mode, and review its two overlap-check lines and network-create line against the old source snippets. After confirming that the new range is available, replace only those three old CIDR occurrences atomically, preserving every other byte and the file's permissions and ownership:

```sh
# The installed drill is /usr/local/sbin/pasofi-restore-drill (older hosts:
# the ExecStart path of pamofi-restore-drill.service).
drill=/usr/local/sbin/pasofi-restore-drill
sudo grep -c '10\.245\.246\.0/24' "$drill"     # must print 3
sudo flock /run/lock/pamofi-backup.lock sh -c \
  'cp -p "$1" "/root/$(basename "$1").before-20261220" && sed -i "s#10\.245\.246\.0/24#10.245.246.224/28#g" "$1"' _ "$drill"
sudo grep -c '10\.245\.246\.224/28' "$drill"   # must print 3
sudo systemctl start pasofi-restore-drill.service   # one supervised run
systemctl show -p Result pasofi-restore-drill.service
```

GNU `sed -i` writes a temporary copy and renames it, keeping owner and mode. The drill's own guards re-check Docker networks and host routes for the new range on every run; the supervised run above proves it before 8 January 2027. Do not replace the whole installed script from this template or relax the installer's overwrite refusal. Keep the existing unit, schedule, lock, ownership labels and cleanup behavior. Hold the same verified backup lock during a deployment's backup/restore qualification so it cannot race the monthly drill.

## Site health alerts

`install-site-health.sh` adds alerts for the two hotspot sites: WireGuard
handshake age and ping for K0 and G0, both sites' RADIUS containers and ensure
timers, remote router access (owner tunnel and router control), the
[free time by line speed](../../../infra/free-time/README.md), the read-only queue checker (stuck grants, unresolved payment reviews,
NAS without router control) and a daily RADIUS certificate expiry check. It
also makes the owner tunnel guard wait for Tailscale after a restart. It
reuses the alert unit installed by `install-alerts.sh`. A site that is offline
writes its own two emails, one when it goes and one when it is back. See
[SITE_HEALTH.md](../../../infra/operations/SITE_HEALTH.md).

## Container log rotation

Docker's default `json-file` log driver keeps container logs without a size
limit. Rotation is a Docker daemon setting, not a Compose change: adding
`logging:` to the production Compose files would change every service's
recorded configuration hash and runtime definition, which `release-deploy.py`
treats as unreviewed drift (its baseline capture requires the original hash and
its plan changes only images and managed configuration binds), and the
protected `postgres`, `radius` and `radius-api` containers would have to be
recreated. Instead, on the VM (owner, in a quiet window):

```sh
sudo cp -p /etc/docker/daemon.json /root/daemon.json.before-log-rotation 2>/dev/null || true
sudo cat /etc/docker/daemon.json 2>/dev/null   # merge, do not replace, existing keys
# add: "log-driver": "json-file", "log-opts": {"max-size": "10m", "max-file": "5"}
sudo python3 -m json.tool /etc/docker/daemon.json >/dev/null && sudo systemctl restart docker
```

`live-restore` (if set) lets containers keep running through the daemon
restart; without it every container on this shared host restarts, including
the other Onesa products, so pick a quiet hour. The new limit applies only to
containers created afterwards; existing containers keep their unlimited logs
until each is next recreated by a release. Recapture the release baseline
after the restart (`RELEASE_DEPLOY.md`). Check the effect with
`docker inspect -f '{{.HostConfig.LogConfig}}' <new container>`.

## HTTPS and operational alerts

The following domain and provisioned-name references describe the original installation retained by these scripts. The current customer website is `https://pasofi.mobile.onesa.eu`; its current gateway origin is `https://api.pasofi.mobile.onesa.eu` on the `pasofi-public` certificate lineage (the earlier `https://api.pasofi.onesa.eu` was retired on 2026-11-23). Confirm the installed lineage and scheduler before applying these historical installers; a product-name correction does not migrate certificates, DNS, firewall rules or existing unit names.

The original deployment used a Vercel frontend at `https://pamofi.onesa.eu` and an API at `https://api.pamofi.onesa.eu`, with the API DNS-only record pointing to Onesa UG Backend. The public gateway uses the static private address `10.245.242.10` and publishes TCP 443 only. Oracle's PamoFi-specific security group permits TCP 80 for certificate validation and TCP 443 for the authenticated gateway. The host firewall accepts port 443 only for that gateway address; TCP 80 is opened temporarily by the certificate scripts during validation. These scripts do not attach the Oracle security group or alter unrelated Onesa firewall rules.

`issue-certificate.sh` records the historical initial, root-run, one-time certificate issuance procedure. `issue-api-certificate.sh` manages the DNS-only Oracle API lineage, which also covers the hosted captive portal at `hotspot.pasofi.mobile.onesa.eu`; the main customer website remains on Vercel. It refuses existing certificate files and requires both DNS records and the Oracle security group to be configured first. `install-https-operations.sh` installs the PasoFi firewall rule and daily renewal timer, refusing to overwrite existing units. Renewal validates both certificate hostnames and the key match, reads the running gateway's recorded Compose provenance, and recreates only that gateway when the certificate changes. It stops if the live Compose files or environment have drifted. The operator must separately verify public DNS, certificate trust, authenticated-proxy denial, and a staging renewal before go-live. The certificate, ACME account key, and app secrets belong in an encrypted independent recovery copy; never include the one-time administrator password.

`install-alerts.sh` records the Onesa-specific health and notification setup. It uses an official pinned OCI CLI container with the instance identity, a dedicated PamoFi notification topic and a narrowly scoped Oracle policy that permits this instance to publish only within the PamoFi alerts compartment. It adds PamoFi-only systemd failure hooks and a recurring HTTPS/container/disk/certificate check (`service-health-check.sh`), with per-unit notification rate limiting. A failing check is repeated for up to a minute first, so a release that briefly replaces containers does not alert and does not mute a real failure for the next six hours. The configured email subscription was confirmed and a test message reached the operator; verify delivery again if notification settings change. A separate Oracle Monitoring absence alarm reports when the shared host stops emitting compute metrics. The exact topic and IAM policy must be reviewed before using these scripts on any other account or host.

The owner-selected destination for infrastructure failures, capacity/usage warnings
and recovery notifications is `it.infrastructure@onesa.eu` (dot, not hyphen).
The earlier recorded destination was `it-infrastructure@onesa.eu`; the new
address is the required target, not a claim that the live cutover has completed.

For the notification cutover, inspect the installed VM health, backup, recovery
and host-absence alarm routes and identify each actual Oracle Notifications topic.
Use the enrolled OCI CLI container and instance principal for its existing
permitted operations; do not broaden the production instance policy merely to
administer subscriptions. If its existing permissions do not allow subscription
administration, use the authorized Oracle account instead. Create the new EMAIL
subscription for each applicable topic only if it does not already exist. Confirm
it through the target mailbox and verify ACTIVE subscription state and actual
receipt of a clearly labeled synthetic alert. Keep any existing subscription
until replacement delivery is verified on every applicable topic, then remove
only the superseded infrastructure email endpoint. Do not remove unrelated
subscriptions or modify alarm thresholds, backup schedules, customer email,
credentials or spending controls. Record the topic names, subscription states,
mailbox delivery timestamps and final route readback without secrets.
An accepted publish is not proof of mailbox delivery. The alert helper
accepts both retained `pamofi-` and current `pasofi-` unit names. Every new
operational job, including one-time backup verification, needs an explicit
`OnFailure=pamofi-alert@%n.service` hook. Keep provider spending limits unchanged
when changing notification routing. Customer receipts and recovery messages keep
their intended customer/staff recipients.
