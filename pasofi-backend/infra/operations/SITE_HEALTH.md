# Site health alerts

`local-tools/manual deployment/onesa/install-site-health.sh` installs six
checks on the Onesa backend VM. Each is a `pasofi-site-health@<check>.service`
oneshot whose failure starts the existing alert unit (`pasofi-alert@` on new
installations, `pamofi-alert@` on hosts migrated from the old name). The alert
sender allows one message per unit per 6 hours, and each check alerts on its
own. A site that is offline has its own emails instead, see
[below](#a-site-is-offline).

| Check | Every | What fails it |
| --- | --- | --- |
| `site01` (K0 Kuwadzana) | 3 min | `pfi-site01` peer `10.77.254.2` has no handshake within 180 s (offline); a live tunnel without ping reply; `pamofi-production-radius-1` not running or `pamofi-production-radius-api-1` not healthy; `pamofi-radius-ensure.timer` inactive |
| `site02` (G0 Goromonzi) | 3 min | `pfi-site02` peer `10.77.254.5`, same rules; `pasofi-radius-site02-radius-site02-1`, `pasofi-radius-site02-radius-api-site02-1`; `pasofi-radius-site02-ensure.timer` |
| `router-access` | 3 min | Remote router access stopped: `pasofi-owner-hub-guard`, `wg-quick@pfi-owner-hub` or either controller-egress service inactive; `pfi-owner-hub` down; the K0 or G0 controller firewall rules missing; or a site is online but its owner tunnel (K0 `10.78.254.4`, K1 `10.78.254.5`, G0 `10.78.254.2`) has no handshake within 180 s |
| `free-time` | 3 min | The [free time by line speed](../free-time/README.md): `pasofi-free-time.service` inactive, or a site that is online was last measured more than 45 min ago (`journalctl` lines with `"counts": true`) |
| `queues` | 3 min | `check.mjs --queues` reports any problem: grants `uncertain` for more than 15 min, pending/active grants without accounting for 5 min, unresolved `payment_reviews`, enabled NAS without a RouterOS reconciler entry, dead/delayed outbox, unknown payments, paid-but-unfulfilled orders, SMS/invoice failures, unavailable routers, unhealthy services, public HTTPS or signing-key drift |
| `radius-certs` | daily 06:15 UTC | a RADIUS transport certificate mounted into any of the four RADIUS containers expires within 45 days |

## A site is offline

When `site01` or `site02` has no contact in two consecutive runs, the site gets
its own emails (`site-outage-mail.py`) in place of the general alert:

| Email | When |
| --- | --- |
| `PasoFi: Kuwadzana is offline` | at the second failed run, with the time of the last contact |
| `PasoFi: Kuwadzana is still offline` | once a day while it lasts |
| `PasoFi: Kuwadzana is back online` | when the line has held for 15 minutes, with the length of the outage and its likely cause |

- **One outage, two emails.** A site that drops again within those 15 minutes is
  still in the same outage, so a line that goes up and down does not fill the
  mailbox. From the third outage within 24 hours on, the line must hold for two
  hours. No email about the return therefore always means "not back for good".
- **The cause** comes from the router's last start: started during the outage
  points to a power cut, kept running points to the internet connection. It is
  one `system/resource` request per return, sent when the site has been back for
  those 15 minutes, by the network container that already holds the router's
  account. It is never repeated: the Goromonzi router has 32 MB of memory. If
  there is no clear answer, the email names no cause. A router that restarts
  for another reason during an outage looks like a power cut too.
- **Both sites at the same moment** point to the server's own connection, or to a
  failure in the whole area. The emails then say that the other site lost contact
  too, and blame a site only if its router restarted.
- **If an email cannot be sent**, the run fails, the general alert is used and
  the next run tries again. If Oracle gives no answer within a minute, the email
  may be out, so the next try waits half an hour. The memory is written before
  each request and each email; if that fails, for example on a full disk, neither
  is sent and the run fails.
- While a site is offline the check ends with exit code 3, which the unit accepts
  (`SuccessExitStatus=3`), so `systemctl --failed` does not list it. The journal
  says `PasoFi Kuwadzana is offline since ...`.
- Problems on the server (RADIUS containers, ensure timer, tunnel interface) and
  a router that is connected but does not answer ping keep the general alert.

What it remembers is in `/var/lib/pasofi-site-health/site01.outage.json` and
`site02.outage.json`. Names, router ids and the 15 minutes are settings in
`/etc/pasofi/site-health.env`; the defaults need no change there.

## The other checks

`router-access` is installed only on a host that has the owner tunnel guard. It
skips a site that is offline, because `site01`/`site02` already report that.
Until K0 is online, its silent owner tunnels therefore raise no second alert.

`free-time` is installed only on a host that has `pasofi-free-time.service`; after
installing that, run this installer again. It says nothing about a site whose router
has never asked, and nothing while a site is offline: when the tunnel is back, the
router gets the full 45 minutes again. The last moment when a site was in order is
kept in `/var/lib/pasofi-site-health/free-time.K0` and `free-time.G0`. After
`free-time-off.rsc` at a router the silence is on purpose: leave that site out with
`PASOFI_FREE_TIME_SITES=G0` (or `K0`, or nothing after the `=`) in
`/etc/pasofi/site-health.env`, and take the line out when it asks again. That does
not cover the service itself: before stopping it on purpose, stop
`pasofi-site-health@free-time.timer` too ([how](../free-time/README.md#back)). Customers
are not affected by this alert; new guests get the last number of free minutes.

Site, router-access, free-time and queue checks alert only after **two consecutive** failed runs (about
six minutes), so a short Starlink drop does not page anyone; the first failure
is logged as `failure 1 of 2`, a site without contact as `run 1 of 2 before an
email`. Only a run that says `checks passed` has reached the site. The certificate check alerts on the first run.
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
for the queue check (without Node the other checks are installed and the queue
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

## Back to the version before

Check out the earlier revision and run its installer; it replaces the check and
the unit and does not use `site-outage-mail.py`. Remove the two memory files, so
that an outage open at that moment is not finished by a later installation:

```sh
sudo rm -f /var/lib/pasofi-site-health/site01.outage.json /var/lib/pasofi-site-health/site02.outage.json
```

## Remote access after automatic updates

Ubuntu's automatic updates restart `tailscaled` when a shared library changes,
and that restarts the owner tunnel guard with it. The guard checks once that
Tailscale is `Running`, but systemd counts `tailscaled` as started slightly
earlier. On 24 December 2026 (06:16 UTC) the guard lost that race, so the owner
tunnel and both controller-egress services stayed down until started by hand.

The installer adds `30-wait-for-tailscale.conf` to the guard: it waits up to
five minutes for `tailscale wait` before the unchanged checks run. It does not
restart the guard. If `router-access` still alerts, read why, then start the
units in this order (nothing else needs to change):

```sh
journalctl -u pasofi-owner-hub-guard -u wg-quick@pfi-owner-hub -n 40 --no-pager
sudo systemctl start wg-quick@pfi-owner-hub.service
sudo systemctl start onesa-pasofi-k0-controller-egress.service
sudo systemctl start onesa-pasofi-g0-controller-egress.service
```

Customers keep their service while this is down: the site tunnels and RADIUS
do not use it. Router administration and PasoFi's control of the routers do.

## Prove an alert reaches the mailbox

Once, after installing, with the owner watching `it.infrastructure@onesa.eu`.
First a site's own emails: a limit of one second makes Kuwadzana look offline,
and the second email follows 15 minutes after the limit is back to normal.

```sh
sudo cp -p /etc/pasofi/site-health.env /root/site-health.env.before-test
echo PASOFI_HANDSHAKE_MAX_AGE_SECONDS=1 | sudo tee -a /etc/pasofi/site-health.env
sudo systemctl start pasofi-site-health@site01.service   # run 1 of 2
sudo systemctl start pasofi-site-health@site01.service   # "Kuwadzana is offline"
sudo cp -p /root/site-health.env.before-test /etc/pasofi/site-health.env
```

That limit also applies to `site02` and `router-access` if their timers run
meanwhile, so do it in one go. Then the general alert:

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
