# Onesa PasoFi backup operations

The installer targets the PasoFi scheduler on the owner’s Onesa UG Backend. It requires Linux, Docker, systemd, passwordless sudo and a protected production configuration. Use the actual Compose project and PostgreSQL volume observed on the host. Container names can vary between installations.

Run them on the intended host only after verifying an actual encrypted backup and a separate restore:

```sh
bash 'pasofi-backend/local-tools/manual deployment/onesa/install-backup-timers.sh'
bash 'pasofi-backend/local-tools/manual deployment/onesa/install-restore-timer.sh'
```

The installers refuse to overwrite existing scheduler files. The weekly full backup, Monday–Saturday differential backups, and hourly repository check share a lock. The monthly drill restores from Backblaze to its own temporary Docker volume and network, checks the recorded cluster ID and all five migration ledgers, and removes its own temporary resources. It uses capped CPU and memory and does not publish a port. An independent restore on another machine remains useful for host-loss recovery.

Failures are recorded in the systemd journal; **external alert delivery is not configured by these scripts**. Backblaze retains old object versions under the currently selected bucket lifecycle, so storage and charges can grow despite pgBackRest retention. Review the bucket policy and monitor usage before changing or deleting retained versions. Keep the independently protected backup credentials, encryption key, application secrets, and internal CA recovery material available outside the host.

The monthly drill and automatic deployment restore use the designated private subnet `10.245.246.0/24`; both refuse overlaps with existing Docker networks and host routes. This range keeps restores separate from the live payment egress network at `10.245.244.0/28`, which must remain untouched. Before enabling a restore on any host, assess host routes, private tunnels, resource capacity, and whether the configured paths and Docker project belong to PasoFi. Do not use it against another project's volume.

Before renaming installed units, capture their enabled state, drop-ins, calendar schedules and common lock. Keep the approved schedule when installing canonical replacement units. Stop the old timers, wait for their running services to finish and hold their lock through the switchover. Only enable the replacement timers after the retained backup and isolated restore checks pass. To roll back, first stop the replacements and wait for their services, then re-enable the saved schedules. Retain the protected backup repository, stanza, encryption key and exact volume binding until the replacement backup chain has passed a restore.

## HTTPS and operational alerts

The current customer website is `https://pasofi.mobile.onesa.eu` and its gateway is `https://api.pasofi.mobile.onesa.eu`. Confirm the installed `pasofi-public` certificate lineage and scheduler before moving the service. The public gateway uses the static private address `10.245.242.10` and publishes TCP 443 only. Oracle's PasoFi-specific security group permits TCP 80 for certificate validation and TCP 443 for the authenticated gateway. The host firewall accepts port 443 only for that gateway address; TCP 80 is opened temporarily by the certificate scripts during validation. These scripts do not attach the Oracle security group or alter unrelated Onesa firewall rules.

`issue-certificate.sh` records the historical initial, root-run, one-time certificate issuance procedure. `issue-api-certificate.sh` manages the DNS-only Oracle API lineage, which also covers the hosted captive portal at `hotspot.pasofi.mobile.onesa.eu`; the main customer website remains on Vercel. It refuses existing certificate files and requires both DNS records and the Oracle security group to be configured first. `install-https-operations.sh` installs the PasoFi firewall rule and daily renewal timer, refusing to overwrite existing units. Renewal validates both certificate hostnames and the key match, reads the running gateway's recorded Compose provenance, and recreates only that gateway when the certificate changes. It stops if the live Compose files or environment have drifted. The operator must separately verify public DNS, certificate trust, authenticated-proxy denial, and a staging renewal before go-live. The certificate, ACME account key, and app secrets belong in an encrypted independent recovery copy; never include the one-time administrator password.

`install-alerts.sh` records the Onesa-specific health and notification setup. It uses an official pinned OCI CLI container with the instance identity, a dedicated PasoFi notification topic and a narrowly scoped Oracle policy that permits this instance to publish only within the PasoFi alerts compartment. It adds PasoFi-only systemd failure hooks and a recurring HTTPS/container/disk/certificate check, with per-unit notification rate limiting. The configured email subscription was confirmed and a test message reached the operator; verify delivery again if notification settings change. A separate Oracle Monitoring absence alarm reports when the shared host stops emitting compute metrics. The exact topic and IAM policy must be reviewed before using these scripts on any other account or host.

The owner-selected destination for infrastructure failures, capacity/usage warnings
and recovery notifications is `it-infrastructure@onesa.eu`. The `pasofi-operations` Oracle
Notifications email subscription must be ACTIVE before mail delivery is considered
configured; an accepted publish is not proof of mailbox delivery. The alert helper
can identify failed units from either generation during the cutover. Every new
operational job, including one-time backup verification, needs an explicit
`OnFailure=pasofi-alert@%n.service` hook. Keep provider spending limits unchanged
when changing notification routing. Customer receipts and recovery messages keep
their intended customer/staff recipients.
