# Starlink site connection to Oracle

This prepares the **backend service connection**, separate from the owner-only
[remote-access planner](../remote-access/README.md). Production is Vercel for the
frontend, Oracle for backend services, and Starlink upstream of the MikroTik.

The MikroTik initiates WireGuard to a reachable Oracle UDP endpoint, with a
25-second keepalive. This supports an upstream NAT/CGNAT connection without
Starlink port forwarding or a static Starlink address. Customer internet traffic
continues through Starlink. Only the exact Oracle/router service `/32` addresses
are routed into the VPN; there is no default route, customer-LAN route, or
site-to-site forwarding.

Starlink documents default IPv4 CGNAT and no port-forwarding controls on its Wi-Fi
router. Bypass mode can remove the local router layer when appropriate to the
installed kit, but does not change the ISP's IPv4 policy. No bypass, paid plan,
public IP option or firmware change is needed by this outbound software design.
Actual UDP availability and reconnect behavior remain physical acceptance work.

## Prepare the first site

1. Inspect the chosen Oracle VM, existing interfaces, host firewall manager,
   Docker networks, private routes, public endpoint, and OCI security rules.
2. Inspect the MikroTik route inventory and ensure a working local recovery
   connection. Allocate a private address pair that overlaps neither inventory.
3. Generate WireGuard keys on their originating devices. The router needs one
   fresh **disabled** service interface; retain its private key there. The
   default is the existing `pamofi-service` name. For the Lawfield bootstrap's
   `pasofi-service`, set `"routerInterface": "pasofi-service"` in the public
   plan. Only these two dedicated names are accepted. The generated preflight
   refuses a router containing both names, a selected non-WireGuard interface,
   or prior peer/address/route state. Retain the Oracle private key on Oracle.
   The JSON contains public keys only.
4. Copy `public-plan.example.json`, replace all placeholders, and supply complete
   current non-default IPv4 route inventories. Record the selected router
   interface and use that same name for the later RADIUS client plan. The
   example cannot be deployed unchanged.

```sh
node pasofi-backend/infra/site-link/plan.mjs \
  /protected/public-site-plan.json /protected/new-site-review
```

The tool is offline. It writes a new mode0700 directory and mode0600 files,
refuses an existing output directory and does not contact any router/server.
The report remains **`prepared-only`**.

`port` is the selected **Oracle listener and router peer endpoint** port.
`routerListenPort` is the router interface's existing **local** listener port;
it defaults to `port` for earlier plans. When preparing a second dedicated
Oracle interface, allocate an unused Oracle port from the inspected host and
cloud configuration. The router can keep its current local listener by setting
`routerListenPort` explicitly. The generated server configuration and outer
firewall guidance use `port`; only the router's local-listener preflight uses
`routerListenPort`. The generator does not change the router listener, check
live server port availability, or open a cloud/firewall port.

| Output | Purpose |
| --- | --- |
| `router-service.rsc.review` | Fresh-interface preflight, guarded `/32` routing and outbound peer; enablement is last |
| `oracle-wireguard.conf.review` | Dedicated Oracle interface and one NAS peer; the private-key placeholder must be replaced on Oracle |
| `oracle-firewall.nft.review` | Exact service traffic guards for integration with the inspected Oracle firewall |
| `review.json` | Scope, unknown deployment inputs and physical acceptance checks |

The script does not configure HotSpot, RADIUS shared secrets, HTTPS services,
service accounts, customer SSIDs, DHCP, NAT or the existing management LAN.
Those changes must use the selected actual site configuration later. In
particular, RouterOS RADIUS must use the **router tunnel address as its source**;
it must match the protected FreeRADIUS client entry and the network NAS registry.

## Traffic permitted by the plan

| Direction | Allowed inner traffic |
| --- | --- |
| MikroTik → Oracle | RADIUS authentication/accounting UDP1812/1813; free-time question TCP 8110; established HTTPS management replies; diagnostic echo |
| Oracle → MikroTik | HTTPS management TCP443; established RADIUS replies from UDP1812/1813; established replies from TCP 8110; diagnostic echo |
| Customer/home LAN ↔ VPN | Denied in both directions before existing RouterOS accepts/FastTrack. Signed-in guests cannot use the HotSpot's own proxy either, which would ask with the router's address |
| Inner IPv6 / other ports / other peers | Denied |

The router input guard explicitly permits established RADIUS replies before its
deny rule. Without that exception an owner-only management plan would block
accounting/authentication responses. HTTPS still requires a trusted RouterOS
certificate and restricted per-device service credentials; no TCP management
port is opened on the public internet by this plan.

The free-time question is the router asking the [speed server](../free-time/README.md) how
many free minutes the line is good for. That service runs on the Oracle host itself and not in
a container, so unlike RADIUS its packets also pass the host's input policy. The guard scripts
below open exactly this one question there.

Docker port publication performs destination NAT before ordinary host input
filtering. The Oracle review file therefore checks incoming inner traffic
**before DNAT** and outgoing traffic **after SNAT**. It permits only the reviewed
address pair, RADIUS ports and HTTPS direction. Packets targeting the Oracle
tunnel's UDP 1812/1813 bind from any other host interface are explicitly dropped.
It does not flush existing rules,
replace the host's firewall manager, or override a later drop in another chain.
Its `create table` refuses a table of the same name, and nft applies the batch
transactionally. Apply only after inspecting existing rules and compatibility.
Permit the WireGuard outer UDP port in the existing host input policy and OCI
NSG/security list separately. Publish RADIUS only on the Oracle tunnel address,
never on `0.0.0.0` or the VM's public/private-VCN address.

This first-site generator expects a fresh dedicated Linux interface. For another
site, review the existing hub/address allocation and firewall policy explicitly;
do not overwrite the first interface or advertise whole customer networks.
Owner access can be layered onto the reviewed Oracle management path with its
own authenticated account/policy; no owner or tailnet grant is created here.

## Onesa site-01 host guard

The `site01-firewall.sh` guard is deliberately pinned to the inspected Onesa
host: `enp0s6`, the existing `ONESA_WORKER_INPUT` chain, UDP 51821, interface
`pfi-site01`, and the reviewed nft batch for `10.77.254.1` and `10.77.254.2`.
It refuses a modified, symlinked, non-root-owned or writable batch, an existing
site interface, an existing guard table, or a duplicate transport rule. It
adds only its own nft table and two exact tagged input rules (the WireGuard
transport, and TCP 8110 from the router's tunnel address to the server's); it
does not replace or save the shared firewall. Removal refuses while the site interface exists and
also refuses if interface inventory cannot be read. It closes its transport
rule before removing its table. A partially installed or
unexpected state requires operator inspection rather than automatic adoption.

The `pamofi-site01-guard.service` and `wg-quick-site01-guard.conf` files define
the intended dependency and ordering: the guard follows the existing persistent
firewall and precedes `wg-quick@pfi-site01`. The guard script expects the
reviewed batch at `/etc/pamofi/site01/guard.nft` and its installed script at
`/usr/local/lib/pamofi/site01-firewall.sh`. Those files and their parent
directories must be root-controlled; the WireGuard configuration and private
key must also be root-protected. Merely checking in these files does not install,
enable or start the service. Inspect the current host and cloud state again,
verify the actual site/peer and off-host key recovery, then follow a reviewed
installation and rollback procedure before activation.

`site02-firewall.sh` is the same guard for `pfi-site02`, UDP 51823, `10.77.254.4` and
`10.77.254.5`. Both scripts take one word:

| Word | When | What it does |
| --- | --- | --- |
| `start` | By the guard service, before the tunnel comes up | Table and both input rules. Refuses while the interface or the table exists. |
| `stop` | By the guard service, after the tunnel is down | Removes them. Refuses while the interface exists. |
| `reconcile` | By `zz-pasofi-site01-speed-question.conf` and `zz-pasofi-site02-transport.conf`, after Docker or `onesa-worker-firewall` has started | That start empties the shared chain. Puts this site's two input rules back, nothing else. |
| `update` | By hand, while the tunnel is in use | Replaces the running table by a newer reviewed batch. |

## Update a running guard

`start` and `stop` cannot be used while a tunnel is up, and stopping a tunnel would cut
RADIUS. `update` replaces the table **in one step**: nft removes the old table and creates
the new one in a single transaction. No packet meets a moment without the guard, known
connections go on, and if anything in the batch is wrong the old table stays. RADIUS and
HTTPS management are not interrupted; `test-site-guards-live.sh` proves that with an open
connection. Run this on the server from the reviewed checkout, **site 01 first, then 02**:

```sh
cd pasofi-backend/infra/site-link
site=01                                        # the second time: site=02
work=$HOME/guard-$site-$(date +%Y%m%d-%H%M); mkdir -m 700 "$work"

# 1. Keep what runs now.
sudo nft list table inet pfi_site$site > "$work/table-before.nft"
sudo cp /etc/pamofi/site$site/guard.nft "$work/guard-before.nft"
sudo cp /usr/local/lib/pamofi/site$site-firewall.sh "$work/firewall-before.sh"
sudo iptables -S ONESA_WORKER_INPUT > "$work/input-before.txt"

# 2. What will change? Nothing is changed by this.
node guard-batch.mjs $site > "$work/guard.nft"
sudo unshare --net sh -c "nft -f '$work/guard.nft' && nft list table inet pfi_site$site" |
  diff "$work/table-before.nft" -
```

The comparison shows exactly the new lines. For the free-time question these are three lines
with `>`, all with `8110`. **Stop if there is anything else**, above all a line with `<`: then
somebody changed the running table, and the update would undo that.

```sh
# 3. Nothing else may be pinned to the old files. This must name only the site's own script.
sudo grep -rlF -e "$(sha256sum < "$work/guard-before.nft" | cut -c1-64)" \
  -e "$(sha256sum < "$work/firewall-before.sh" | cut -c1-64)" /etc /usr/local

# 4. Put it live. Site 01: first read "The keeper of site 01" below.
sudo install -o root -g root -m 0644 "$work/guard.nft" /etc/pamofi/site$site/guard.nft
sudo install -o root -g root -m 0755 site$site-firewall.sh /usr/local/lib/pamofi/site$site-firewall.sh
sudo /usr/local/lib/pamofi/site$site-firewall.sh update

# 5. Keep the rules after Docker restarts.
hook=$(ls zz-pasofi-site$site-*.conf)
for unit in docker.service onesa-worker-firewall.service; do
  sudo install -D -o root -g root -m 0644 "$hook" "/etc/systemd/system/$unit.d/$hook"
done
sudo systemctl daemon-reload                    # restarts nothing

# 6. Check: two rules of this site, and tunnel, ping and RADIUS as before.
sudo iptables -S ONESA_WORKER_INPUT | grep "pamofi-site$site-"
sudo systemctl start pasofi-site-health@site$site.service
sudo journalctl -u pasofi-site-health@site$site.service -n 2 --no-pager -o cat
```

It is live when `update` ends with `PamoFi site-01 guard updated in one step.` and the health
check says `PasoFi site01 checks passed.`

**The keeper of site 01.** The server has `/etc/pamofi/site01-transport/site01-transport.py`, which puts the
WireGuard rule of this site back after Docker has started. It owns a file `zz-pasofi-site01-transport.conf` of its own
beside each of the two services: never overwrite it. That is why the file here has another name. The keeper also pins
checksums: of `guard.nft`, `site01-firewall.sh` and the running table in itself, and of itself in the `state.json`
beside it. So step 3 names these two files at site 01. Change the guard, the keeper's three values and the one in
`state.json` together, hold its lock `/run/lock/pasofi-site01-transport.lock` meanwhile, and then run the keeper with
`reconcile`. If one value is left out, the keeper refuses from then on, and after the next start of Docker the tunnel of
this site stays shut. Nothing else reports that.

**Back**, also in one step and without cutting anything. Do both sites separately, in the same
terminal or with `site` and `work` set again:

```sh
{ echo "delete table inet pfi_site$site"; cat "$work/table-before.nft"; } | sudo nft -f -
sudo iptables -S ONESA_WORKER_INPUT | grep "pamofi-site$site-speed-question" | sed 's/^-A/-D/' |
  while read -r rule; do sudo iptables $rule; done
sudo install -o root -g root -m 0644 "$work/guard-before.nft" /etc/pamofi/site$site/guard.nft
sudo install -o root -g root -m 0755 "$work/firewall-before.sh" /usr/local/lib/pamofi/site$site-firewall.sh
```

At site 01 the keeper's files go back with them. `zz-pasofi-site01-speed-question.conf` does nothing with the old
script, and may stay or be removed. The router's side is undone at the router
([free time](../../pasofi-routeros/portal/free-time/README.md#undo)).

## Qualification

```sh
node --test pasofi-backend/infra/site-link/plan.test.mjs
sh pasofi-backend/infra/site-link/check-nft.sh
sudo bash pasofi-backend/infra/site-link/test-site01-firewall.sh
sudo bash pasofi-backend/infra/site-link/test-site02-firewall.sh
sudo bash pasofi-backend/infra/site-link/test-site-guards-live.sh
```

The second command requires Linux `nft`, `unshare`, and root or passwordless sudo
for an **owned disposable network namespace**. It performs kernel-backed syntax
validation there and never modifies the host firewall. Unit tests cover the
outbound endpoint, reply allowances, rule ordering, IPv6/forward denial, private
files, no overwrite and invalid/injected/overlapping input rejection.

For RouterOS 7.25, copy the reviewed script to a `.rsc` file without an
`.auto.rsc` suffix. After transferring that exact review file to the router,
check its syntax without applying configuration using
`import file-name=<review-file>.rsc verbose=yes dry-run`. Here `dry-run` is
a standalone flag, not `dry-run=yes`. A dry run checks syntax; it does not
establish a handshake, verify live firewall behavior or replace the
preflight and recovery checks.

Physical qualification is intentionally later: RouterOS import dry-run; fresh
handshake; actual RADIUS source/reply traffic; certificate-verified HTTPS;
accounting and quota enforcement; forbidden-port/LAN/other-site denial; Starlink
outage/reconnection; router reboot and local recovery. Neither unit tests nor
Linux syntax validation execute RouterOS or establish a live tunnel.
Use the [production RADIUS authentication contract](../radius-production/README.md#hotspot-authentication-contract)
for HTTPS login/PAP qualification and actual upload/download accounting checks.

The host guard tests also create disposable network namespaces. They check the
actual digest-pinned batches, rejection of altered files and existing
interfaces, duplicate-start refusal, refusal to remove a live interface's guard,
rules restored after the shared chain was rebuilt, and preservation of an
existing drop rule. `test-site-guards-live.sh` sends real packets through both
sites' guards: the router's question on TCP 8110 and RADIUS pass; another port,
another address in the tunnel, the public side and the server itself do not. It
updates the guard and goes back while an HTTPS connection to the router stays
open. None of them modifies the host firewall.

References: [Starlink IP policy](https://starlink.com/support/article/1192f3ef-2a17-31d9-261a-a59d215629f4),
[Starlink VPN support](https://starlink.com/support/article/e5dc0b86-09b4-084b-918b-3fa181e5fb5d),
[MikroTik WireGuard](https://help.mikrotik.com/docs/spaces/ROS/pages/69664792/WireGuard),
[nftables hook priorities](https://wiki.nftables.org/wiki-nftables/index.php/Netfilter_hooks).
