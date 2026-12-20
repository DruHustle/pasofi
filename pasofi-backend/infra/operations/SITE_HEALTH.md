# Site health alerts

`local-tools/manual deployment/onesa/install-site-health.sh` installs four
checks on the Onesa backend VM. Each is a `pasofi-site-health@<check>.service`
oneshot whose failure starts the existing alert unit (`pasofi-alert@` on new
installations, `pamofi-alert@` on hosts migrated from the old name). The alert
sender allows one message per unit per 6 hours, so a site that stays down
produces at most four messages a day, and each check alerts on its own.

| Check | Every | What fails it |
| --- | --- | --- |
| `site01` (K0 Kuwadzana) | 3 min | `pfi-site01` peer `10.77.254.2` has no handshake within 180 s; no ping reply; `pamofi-production-radius-1` not running or `pamofi-production-radius-api-1` not healthy; `pamofi-radius-ensure.timer` inactive |
| `site02` (G0 Goromonzi) | 3 min | `pfi-site02` peer `10.77.254.5`, same rules; `pasofi-radius-site02-radius-site02-1`, `pasofi-radius-site02-radius-api-site02-1`; `pasofi-radius-site02-ensure.timer` |
| `queues` | 3 min | `check.mjs --queues` reports any problem: grants `uncertain` for more than 15 min, pending/active grants without accounting for 5 min, unresolved `payment_reviews`, enabled NAS without a RouterOS reconciler entry, dead/delayed outbox, unknown payments, paid-but-unfulfilled orders, SMS/invoice failures, unavailable routers, unhealthy services, public HTTPS or signing-key drift |
| `radius-certs` | daily 06:15 UTC | a RADIUS transport certificate mounted into any of the four RADIUS containers expires within 45 days |

Site and queue checks alert only after **two consecutive** failed runs (about
six minutes), so a short Starlink drop does not page anyone; the first failure
is logged as `failure 1 of 2`. The certificate check alerts on the first run.
The `site01` peer is chosen by its allowed IP, because `pfi-site01` also holds
the retired K1 staging peer `10.77.254.3`. Only public keys, allowed IPs and
handshake times are read from WireGuard; private and preshared keys are never
requested.

Settings live in `/etc/pasofi/site-health.env` (created once from
`site-health.env.example`, then left to the owner). All thresholds are there:
handshake age, failures before alerting, grant ages, certificate warning days,
an optional host copy of `routers.json`, and the ping switch.

## Install (owner, on the VM)

Requires the alert unit from `install-alerts.sh` and Node.js 20+ on the host
for the queue check (without Node the other three are installed and the queue
timer is left disabled, with a message).

```sh
bash 'pasofi-backend/local-tools/manual deployment/onesa/install-site-health.sh'
sudo cat /etc/pasofi/site-health.env      # review the defaults
systemctl list-timers 'pasofi-site-health@*' pasofi-radius-cert-expiry.timer
```

The installer refuses to overwrite files it did not write, replaces only
changed files on a re-run, and runs each check once, printing the result.

Expected on the first run, until the matching work is done:

- `radius-certs` fails at once and sends an alert: site-01's 90-day
  certificates expire about 1 February 2027. Rotate both sites with
  [CERTIFICATE_ROTATION.md](../radius-production/CERTIFICATE_ROTATION.md).
- `queues` reports `network:nas_enabled_without_router_control:1` while G0 has
  no RouterOS reconciler entry (see
  [ROUTER_CONTROL.md](../production/ROUTER_CONTROL.md)). Fix that before
  opening G0 to the public: without it, G0 cannot fence a credential or
  confirm a customer has left, and its grants end up `uncertain`.

## Prove an alert reaches the mailbox

Once, after installing, with the owner watching `it.infrastructure@onesa.eu`:

```sh
echo PASOFI_SITE01_PEER=10.77.254.250 | sudo tee -a /etc/pasofi/site-health.env
sudo systemctl start pasofi-site-health@site01.service   # failure 1 of 2
sudo systemctl start pasofi-site-health@site01.service   # fails, alert sent
sudo sed -i '/^PASOFI_SITE01_PEER=10.77.254.250$/d' /etc/pasofi/site-health.env
sudo systemctl start pasofi-site-health@site01.service   # passes again
```

The 6-hour rate limit then suppresses a second `site01` alert in that window;
to test again sooner, remove that unit's stamp under `/var/lib/pamofi-alerts`.

## What these checks do not prove

They read state; they never restart, reconfigure or repair anything. A good
handshake and ping prove the management tunnel, not that guests can buy and
browse. The physical checklist in
`pasofi-routeros/commissioning/ACCEPTANCE.md` covers that. The router login
certificates live on the routers and are not checked here.
