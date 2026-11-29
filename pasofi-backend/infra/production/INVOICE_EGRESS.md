# Direct Resend invoice egress

This is the reviewed source candidate for the Oracle notification service. It
does not create a network, install a host rule/unit, start a container, obtain a
credential or send email. Keep `invoiceEmail` false until the real sender,
credential, restricted route and operator-owned delivery are qualified.

| Boundary | Fixed value |
| --- | --- |
| Docker network | `pamofi-production_invoice_egress` |
| IPv4 subnet / gateway | `10.245.245.0/28` / `10.245.245.1` |
| Linux bridge | `pf-invoice0` |
| Network ownership label | `eu.onesa.pasofi.invoice-egress=v1` |
| Provider | `api.resend.com`, TCP 443, current public IPv4 A records only |
| Customer/account policy | Existing fixed HTTPS adapter, certificate/hostname verification, durable outbox and no ambiguous-send retry |

The recorded 29 November baseline resolved `104.20.29.242` and `172.66.165.132`.
The helper resolves fresh addresses instead of hardcoding that observation. These
are shared Cloudflare addresses: an IP firewall is **not a domain-exclusive
boundary**. The application still fixes the URL to `https://api.resend.com` and
validates TLS. This change does not allow general Cloudflare ranges, redirects,
other ports, customer-controlled URLs, plain HTTP or TLS interception.

## Review before applying

Use the existing authenticated host-management path. Retain the complete private
before-state and source digest. `invoice-egress.py inspect` is read-only: it
checks all Docker subnets, IPv4 addresses/routes in every routing table, Tailscale
status/advertised routes and the exact existing network if present. Default
routes are not a subnet collision. Any more-specific overlapping route on a
different interface, bridge collision, unexpected ownership/rule or missing
inspection tool blocks the candidate. The helper prints no topology, customer
identity, container environment, credentials or raw command output.

Required existing tools are Python 3, Docker, `ip`, Tailscale, `getent`, and the
matching `iptables-save`/`iptables-restore` and IPv6 tools. It uses no `ipset` and
installs no packages. Confirm the Docker host uses the observed iptables
`DOCKER-USER` contract; the native Docker nftables backend is not interchangeable.
The host may have Kubernetes or other shared forwarding policy before its
`DOCKER-USER` delegation. The helper inserts its own incoming-bridge-only check
first in `FORWARD`, so those policies cannot bypass the invoice restriction.
It does not reorder, replace or remove any of the existing forwarding rules.
Host tests must establish actual restore/parser support and packet behavior.
Offline Python tests are not that proof.

The separate `check-invoice-egress-netns.py` fixture exercises the actual host
xtables parser, canonical readback, invalid-transaction atomicity and owned-only
cleanup. Run it with `sudo unshare --net -- python3` from its reviewed source
directory. It refuses the PID-1/host network namespace before any firewall call,
uses only its new namespace, and makes no network/provider request. It is not a
packet-delivery test; the live route probe below is still separate.

Only notification may use this external network, apart from one explicitly
owned ephemeral qualification container. Preserve notification's existing
internal services/database attachments, all other products, all current overlay
files, secrets, volumes, gateway ingress and MQTT/factory rules. No application
or host is attached by the helper. The application already drops all Linux
capabilities and uses no-new-privileges; preserve those constraints.

## Firewall behavior

The helper uses a bounded xtables lock and `iptables-restore --noflush`, with a
parser test before each transaction. It flushes only its named owned chains,
never `DOCKER-USER`, `FORWARD`, `INPUT`, `PREROUTING` or an existing application
chain. It removes/reinserts only exact tagged jumps and compares all unrelated
rules and chain policies after each transaction. Unexpected use of an owned name
or comment fails closed for normal refresh, rather than adopting an unknown rule.
Exact owned hooks must be first in `FORWARD`, `DOCKER-USER` and `INPUT` on
readback. A missing or displaced hook keeps or reinstalls the bridge-scoped raw
deny; the helper never reports that state as qualified. A permitted destination
returns from the owned chain and still traverses the existing host policy.

`guard --apply` first proves that an existing named bridge belongs to the exact
labelled Docker network. An unowned bridge or unavailable Docker inventory is
never modified. It then installs deterministic IPv4 raw-table drops scoped to
that incoming bridge. Raw PREROUTING precedes Docker's forwarding decisions. It
also blocks IPv6 forwarding/host access from the bridge. The guard needs no
provider DNS or credentials and never grants traffic. There are no source-only
hooks that could drop an overlapping unrelated network. An absent bridge may be
reserved only for the exact reviewed initial creation below.

`refresh --apply` verifies the live network/overlap contract and resolves between
one and eight unique global unicast IPv4 addresses. It atomically replaces the
owned IPv4 forwarding chain: only TCP 443 to those addresses may return to the
remaining existing Docker policies; all other traffic from this subnet/bridge
is rejected; the chain also drops spoofed sources outside the fixed subnet.
All hooks match the owned incoming bridge. The host-input drop and IPv6 drop
remain. There is no blanket
established-connection allowance to another destination. After exact readback,
it removes only the temporary raw-table guard jumps. A failed inventory, DNS or
firewall/readback check attempts to reinstall the deterministic deny, reports a
fixed failure and exits nonzero. A deny-install failure is separately reported
and requires the operator to stop/disconnect notification; it is never reported
as safe success.

Successful periodic refresh leaves the existing narrow policy in effect while
DNS/inventory are read; it does not interrupt each active send by first dropping
all traffic. A failed refresh with confirmed deny readback blocks subsequent
egress until a later fully verified refresh succeeds. The refresh service's
`ExecStopPost` runs the same owned-bridge guard after a timeout, signal, nonzero
exit or unknown outcome; only an explicit successful exit with code zero leaves
the allowance in place. Its 300-second stop budget exceeds the guard's eleven
20-second command bounds. This covers normal service-manager failure cleanup,
not a guarantee against a killed manager, unavailable kernel or host failure.
Any unconfirmed deny requires the operator to stop/disconnect notification.
No stale-address fallback or allow-all rule is used.
The Docker embedded DNS path remains Docker's existing host-side resolver; no
new container-to-Internet DNS allowance is added. This is not a claim that DNS
traffic is a domain-isolation boundary.

## Notification-only installation order

There is **no global Docker service drop-in**, daemon restart or host-wide
firewall replacement. The direct invoice Compose overlay sets notification's
restart policy to `no`, so Docker cannot start it ahead of its own guard after a
reboot. The operator's notification-owned startup must run these two commands
successfully before starting that exact existing service/container:

```sh
/usr/local/sbin/pasofi-invoice-egress guard --apply
/usr/local/sbin/pasofi-invoice-egress refresh --apply
```

The adjacent [guarded notification lifecycle](NOTIFICATION_STARTUP.md) now
provides the source unit/helper for this sequence. It verifies the complete
private Compose provenance and exact stopped container before recording a
durable attempt, running guard/refresh and starting that one ID. Install its
notification-owned refresh-ordering drop-in as part of the same lifecycle, so a
timer refresh cannot release a cleanup deny after startup failure. Do not
substitute `docker compose up` for the whole project, a daemon dependency
modification, or an arbitrary container name. The reviewed source still requires
private manifest preparation, deliberate host installation and actual lifecycle
qualification before enabling autostart. Failure blocks only notification's
start, not other products.

1. Keep the email worker/channel unqualified. Render the complete current
   Compose configuration privately and verify notification's `restart: no`.
   Retain its image/config hash and current network set. Stop only notification
   before changing its attachments; do not disconnect a live worker mid-send.
2. Install the reviewed helper root-owned, mode 0755, at
   `/usr/local/sbin/pasofi-invoice-egress`. Do not overwrite an unrecognized
   existing file. Run `inspect`, save its sanitized receipt and apply `guard`.
3. Only after overlap inspection and the deny readback, create the exact empty
   external network if absent:

   ```sh
   docker network create --driver bridge --ipv6=false \
     --subnet 10.245.245.0/28 --gateway 10.245.245.1 \
     --opt com.docker.network.bridge.name=pf-invoice0 \
     --opt com.docker.network.bridge.enable_icc=false \
     --opt com.docker.network.bridge.enable_ip_masquerade=true \
     --label eu.onesa.pasofi.invoice-egress=v1 \
     pamofi-production_invoice_egress
   ```

4. Run `refresh`; independently inspect that owned hooks precede other rules,
   unowned rule order/policies match the retained baseline, and the exact bridge
   has no IPv6. Use the permitted ephemeral route probe below before mounting any
   credential or enabling email. A failed check leaves the worker stopped.
5. Install the adjacent refresh service/timer root-owned and the reviewed
   notification-owned startup. The timer needs Docker already active
   (`Requisite`, not `Requires`); it does not start or restart the daemon. Enable
   the timer without a daemon restart, then prove its next actual run and the
   notification startup guard ordering. Do not claim reboot persistence from
   source inspection alone; preserve a future controlled reboot check separately.
6. Once the owner has completed Resend account verification and the dedicated
   key/sender qualification, mount the existing protected key file and start only
   the reviewed notification service through its guarded lifecycle. Keep the
   complete existing overlays and flags. Actual synthetic operator-owned email
   receipt/provider retrieval is separate from network reachability. No message
   to another person is authorized by this runbook.

## Bounded live route qualification

Root/operator owns this separate action. Use one existing, reviewed ephemeral
image, no provider credentials, no Docker socket mount and no extra capabilities.
Attach it only to this network. Retain only status/count/hash evidence:

- The exact `https://api.resend.com` connection establishes valid TLS and reaches
  an unauthenticated provider response; a 401 is connectivity, not mail delivery.
- An unrelated HTTPS destination, provider HTTP/80, another public TCP port,
  host gateway/private addresses and an IPv6 attempt are denied. Inspect counters
  in the owned chains to distinguish intended rejection from DNS/application
  failure. Do not probe private/internal services beyond the exact authorized
  canary/host address.
- Simulate a failed resolver only through a disposable fixture or reviewed
  operator mechanism; prove the deny remains and no old allowance is accepted.
  Do not change the host resolver or add a public fallback DNS server for a test.
- Remove only the probe container. No notification key/email is needed for this
  route check. Reconcile network attachments and baseline rules afterward.

## Rollback

First disable the channel, stop only its worker, and remove only this network
attachment through the complete reviewed Compose configuration. Stop/disable the
notification-owned startup and refresh timer. Keep the service/database network,
PDF download history, durable queue and provider receipts intact.

Only after the network has zero endpoints, run `remove --apply`. It checks that
condition and removes only exact owned rules/chains; it never removes a network,
stops a container, changes a systemd unit or flushes a shared chain. Then remove
the empty labelled network and the owned installed files using the retained
manifest. Do not restore a whole historical firewall snapshot over newer rules.
Retain a failed provider/ambiguous-delivery outcome; rollback is not permission
to resend it.

## Primary references

- [Docker's DOCKER-USER ordering and existing policies](https://docs.docker.com/engine/network/firewall-iptables/).
- [iptables-restore options](https://git.netfilter.org/iptables/tree/iptables/iptables-restore.8.in): noflush preserves other table contents; only owned chains are explicitly flushed.
- [systemd service startup ordering](https://www.freedesktop.org/software/systemd/man/latest/systemd.service.html).
- [Direct email setup and provider qualification](../../docs/PAID_INVOICES.md).
