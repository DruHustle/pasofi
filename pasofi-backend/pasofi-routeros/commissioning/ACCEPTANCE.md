# Cash HotSpot acceptance record

**Status: pending live evidence.** Keep this record with the selected
`private-baseline.json`, `commissioning-plan.json` and `review.json`. Input validation, generator tests
and a completed row without evidence do not qualify the service. Retain the
full sequence and its timestamps; do not record passwords, customer recovery
credentials, complete vouchers, RADIUS secrets or private keys.

## Identification and topology

| Record | Actual value or evidence reference |
| --- | --- |
| Date, operator and release SHA | Pending |
| Hardware serial | Use private baseline; re-read from hardware |
| Model, RouterOS, packages, memory and uptime | Pending current read; compare with private baseline |
| Intended sales-site UUID and distinct NAS UUID | Use reviewed plan; verify corresponding real database records |
| Guest bridge, ports/SSID or VLAN and gateway | Use reviewed plan; verify actual membership |
| AP/CPE hardware, mode and physical port mapping | Pending; do not identify another device by a shared management address |
| Guest gateway owner across the CPE link | Pending; no double HotSpot or hidden downstream NAT |
| Recovery path and private rollback record | Pending; preserve baseline management, WAN and independent access |
| HotSpot HTTPS origin and certificate | Use reviewed plan; record actual validity and chain/hostname evidence |
| Service tunnel source and destination | Use reviewed plan; record observed source-preserved RADIUS packets |
| Private REST endpoint and public trust | Use reviewed plan; record TLS and actual hardware identity evidence |

## Ordered gates

Use **pending**, **pass** or **fail** with an evidence reference. A required
failure prevents public launch. Do not treat a browser success banner or an
application receipt as evidence for another gate.

| Gate | Required observation | Result / evidence |
| --- | --- | --- |
| Package availability | On SMIPS 7.20+: installed enabled `hotspot` at the exact RouterOS version, not merely available or scheduled; successful install log and HotSpot menu available | Pending |
| Physical permission | After any required physical confirmation: inspected mode retained, `flagged=no`, `hotspot=yes`; same serial and packages | Pending |
| Recovery | Baseline management, WAN default route, DNS/Internet and CPE paths work after reboot; obtain a real customer DHCP lease later | Pending |
| Customer separation | Intended guest members only; management/CPE/recovery path retained; two phones have distinct IP/MAC host identities | Pending |
| IPv4/IPv6 and AP policy | Unauthenticated Internet blocked except exact approved destinations; guest-to-management and guest-to-guest isolation; no IPv6 or secondary NAT bypass | Pending |
| Guest access bypass | Complete private guest-security transcript and preflight; owner-reviewed unknowns/exemptions; actual VPN, arbitrary TCP/UDP/QUIC, DNS and IPv6 denial before admission and after expiry/revocation using [the security matrix](GUEST_ACCESS_SECURITY.md). A configuration candidate alone cannot pass this gate. | Pending |
| Private service | Fresh WireGuard handshake, exact `/32` source preservation, RADIUS request/reply traffic; no customer/private-service forwarding | Pending |
| Server enrollment | Correct existing runtime/database and site mapping; one intended enabled NAS for site selection during controlled testing; independent per-NAS secret; existing authority preserved | Pending |
| Trusted customer HTTPS | Exact registered `/login`, correct certificate chain/hostname/time/private key, real iOS and Android captive flow; credentials submitted only to that origin | Pending |
| Free welcome and expiry | If enabled: actual router-enforced time/rate/reset policy; no repeated free grant bypass; customer application still reachable after expiry | Pending |
| Authentication failures | Wrong, expired, revoked and wrong-NAS credentials rejected; unsupported CHAP/EAP/MSCHAP and plaintext login do not admit a customer | Pending |
| Cash sale and redemption | Controlled real cash sale through approved MFA agent, exact site/bundle/currency/stock/open shift, idempotent receipt and explicit customer redemption | Pending |
| Paid admission and Start | Mobile data off; intended NAS/exact HTTPS login; actual Internet traffic; authenticated accounting Start activates the intended allowance only once | Pending |
| Interim and quota | One-minute interim accounting with measured upload-only and download-only traffic, correct directions and cumulative totals; small quota actually cuts access | Pending |
| Disconnect and closure | Revoke/fence credential, query matching active ID, remove it, independently requery absent; final Stop and ledger closure, then same-site reconnect with remaining allowance | Pending |
| Cross-site account rule | After independent closure, same account at another qualified site retains allowance; the bundle's number of phones at once holds for both sites together, one more is refused, and a bundle for one phone never runs twice; no extra grants | Pending |
| Outage and capacity | Independently interrupt uplink, private tunnel and router power; conservative uncertain holds and safe reconnect; actual intended client load without OOM/reboot | Pending |
| Public launch | Owner records acceptance for this site and enables only its required gates; unresolved sites remain pending | Pending |

## Controlled cash transaction

1. Verify the approved agent's MFA session and assigned actual sales location.
   Check the immutable bundle version, currency, available stock and open cash
   shift. Leave the payment configuration as it is: card checkout is live
   separately and a cash test must not change it.
2. The customer requests a private cash reference. The agent verifies the
   displayed amount and receives the actual cash before confirming the sale.
3. Verify exactly one sale, stock decrement, voucher allocation and invoice.
   Retry the same request to confirm idempotency. Privately inspect the receipt
   and PDF; public customer lookup must not expose another customer's receipt.
4. The customer explicitly redeems the receipt. Verify an owned queued allowance
   with the intended volume, validity and start-by conditions. A sale itself
   must not silently create an active network session.
5. With mobile data off, obtain the temporary credential for the intended site
   and exact registered HotSpot URL. Record redacted Access-Request attributes,
   Access-Accept/session limits, real traffic, Start and subsequent Interims.
   Keep the issued password out of this record.
6. Verify validity begins through the authenticated Start/ledger transition
   under the existing conservative timestamp contract. UI refreshes are not
   additional accounting samples.

## Accounting and disconnect evidence

Record session ID, NAS/site IDs, redacted customer reference, timestamps,
upload/download deltas, accounting counters and ledger states. Compare upload
and download separately; check the 64-bit counter path using a qualified test
that does not assume a small-volume sample exercised wrap handling.

For each closure, prove **Stop → independently absent → closed → reconnect**.
Stop alone does not free the reservation. The reconciler must use the correct
restricted private REST account, remove only matching returned session IDs and
perform a new query that observes absence. Record any uncertain accounting hold
and the actual recovery action; do not force-release it to make a test pass.

Test exhausted volume, elapsed validity, unstarted allowance past start-by,
deliberate disconnect, delayed/replayed accounting and reauthentication. Show
that a failed/wrong NAS login cannot spend, duplicate or unlock the allowance.

## Policy and fault evidence

Inspect ordered rules and test actual traffic, including FastTrack interaction,
guest access to the MikroTik/CPE/MR20 management interfaces, wireless peer
isolation that may never reach the gateway, private service address/other-site
denial, and unauthenticated destinations. Test the intended IPv6 policy on a
real client; RouterOS HotSpot enforcement depends on IPv4.

For free welcome, measure actual time/rate and repeat-use behavior separately
from paid entitlement. A MAC-based trial is not a per-person quota. Verify the
dedicated customer app after trial expiry and after paid quota expiry; do not
open a broad shared CDN or unrestricted Internet to make the portal load.

Complete the [guest security preflight and physical matrix](GUEST_ACCESS_SECURITY.md)
on every actual customer path. Include a previously established VPN and
long-lived connection at quota/time expiry, authority outage, reboot and a
second device changing its presented IP/MAC. Preserve the existing trial or
staff exemption while reviewing it; a repeatable anonymous trial, a MAC-only
bypass binding or sign-in by Wi-Fi address (known phones) must remain an explicit exception and cannot establish strict
paid-only admission. No absolute inability-to-bypass guarantee follows from
this record.

Interrupt each dependency separately, restore it and reconcile. Record router
free memory, uptime and error/reboot observations at the planned simultaneous
customer load. Do not infer a customer capacity from RAM size or a successful
single-phone test.

## On-site installation checklist (K0 Kuwadzana, G0 Goromonzi)

Do this when each router is installed at its site, before announcing the
site. **Owner** steps need the owner's router password, hands on hardware,
phones or money. **Tool** steps are read-only commands that need no router
credentials. Record each result in this file's ordered gates with timestamps;
keep transcripts, backups and readbacks outside Git.

| # | Step | Who | How and what passes |
| --- | --- | --- | --- |
| 1 | Binary backup before and after | Owner | `/system backup save name=pfi-<k0\|g0>-onsite-<yyyymmdd> dont-encrypt=yes`, download it with WebFig **Files**. **Never run `/export` on G0**: it hangs and crashes the hAP lite. |
| 2 | Guest-security read-only collector | Owner runs, Tool assesses | Generate the bundle with `prepare.mjs`; the owner runs `collect-guest-security.rsc` on the router and saves the full transcript privately. Then `node pasofi-backend/pasofi-routeros/commissioning/guest-security.mjs PRIVATE_BASELINE SITE_PLAN TRANSCRIPT [PRELOGIN_POLICY]`. Must show: FastTrack does not carry unauthenticated guest traffic, IPv6 dropped on every guest bridge, client isolation on the guest radio/bridge, walled garden limited to the exact approved hosts. Exit 0 = configuration candidate, 2 = review required, 1 = unsafe. On G0 run it right after a reboot with nothing else open, one session only, and stop if free memory falls under 3 MiB (`/system resource print`). |
| 3 | G0 customer path off the management bridge | Owner wires, Tool checks | G0's guest Wi-Fi/VLAN must be its own bridge, not the management bridge that carries CPE1. `node pasofi-backend/pasofi-routeros/commissioning/field-wiring-gate.mjs G0 PRIVATE_BASELINE.json PRIVATE_PLAN.json` refuses G0 until that rewiring is verified and the gate is updated from the live evidence. K0 uses the same command with `K0`. |
| 4 | Tunnels | Tool | On the VM `sudo wg show pfi-site01 latest-handshakes` (K0 `10.77.254.2`) and `pfi-site02` (G0 `10.77.254.5`) are under 3 minutes old; `pasofi-site-health@site01`/`@site02` pass. |
| 5 | RADIUS client | Owner reads | `/radius monitor 0` after a test login shows accepts and no timeouts; the entry is not stuck on `binding: address not available` (K0 hit this after the 4 December power cut; Netwatch now re-binds it). |
| 6 | Reboot recovery | Owner powers, Tool checks | Power-cycle the router. Within about 2 minutes the handshake is fresh (step 4), Netwatch has re-bound RADIUS, and the captive portal loads on a phone. With [known phones](../portal/known-phones/README.md) installed, a phone with a running bundle is online again without a page within about two minutes after the line is back. |
| 7 | Guest phones, mobile data off | Owner | One iOS and one Android phone: the captive page opens by itself; the free time gives 10 minutes per device per 24 hours, or 2 to 10 where it [follows the line](../portal/free-time/README.md), at 1 Mbps up / 3 Mbps down; while the router's limit is 2 minutes, the page counts down from 2:00 and the connection ends then; the portal and sign-in work; **card checkout including 3-D Secure completes inside the free time** (the walled garden is empty, so payment happens during it). Try it with 2 minutes as well, before `free-time-on.rsc` stays on. |
| 8 | Real purchase per site | Owner pays, Tool verifies | Buy the smallest bundle at that site and connect. Verify Start → Interim (every 60 s) → disconnect → Stop → reconciler confirms absent → grant closed, then reconnect with the remaining allowance. `check.mjs --queues` stays clean (no `grants_accounting_stale`, `grants_uncertain_stale` or `payment_reviews_unresolved`). G0 cannot pass the absent/closed step until it has a router-control entry (`infra/production/ROUTER_CONTROL.md`). |
| 9 | Quota and time cut-off | Owner | A small data bundle stops at its quota (`Mikrotik-Total-Limit`); a time bundle stops at `Session-Timeout`; neither reconnects without a new entitlement. With the browser window closed, the next visit to the router's page shows **Your bundle is used up** before any free time starts. |
| 10 | Negative tests before login and after expiry | Owner | From a guest phone or laptop: no Internet; nothing on `192.168.88.0/24`; no WebFig (TCP 80/443 on the router) or WinBox (TCP 8291); no other guest client reachable; no IPv6 address or IPv6 traffic. |
| 11 | Failure drills | Owner acts, Tool observes | Starlink off for 5 minutes: the site-health alert email arrives after about 6 minutes, sessions recover afterwards and no grant stays `uncertain` beyond 15 minutes. Tunnel down (owner disables the router's WireGuard peer briefly): same. Router power cycle: step 6. |
| 12 | G0 load and client cap | Owner | Cap associations on G0's radio (`/interface wireless set wlan1 max-station-count=15`, at most 20; the radio may restart briefly, so do it with no customers on) and connect as many phones as available while watching `/system resource print` free memory. Stop and lower the cap if free memory drops under 3 MiB or the router reboots. Record the measured count. |
| 13 | Router login certificates | Owner | K0 `pfi-login-k0` expires 21 February 2027 and G0's login certificate 22 February 2027. Renew with `infra/hotspot-certificate/router-login-sign.sh` and import the new chain on each router by hand before then. `infra/hotspot-certificate/check.sh` checks only the VM's copies, not what a router serves: confirm on each router with `/certificate print detail` and by opening the login page. |
| 14 | Alerts reach the owner | Tool, Owner reads mail | `install-site-health.sh` installed; the forced test in `infra/operations/SITE_HEALTH.md` produced an email at it.infrastructure@onesa.eu. |

## Enablement and pause order

The authoritative order and individual feature gates are documented in
`pasofi-backend/docs/CASH_HOTSPOT_LAUNCH.md`. Router configuration, NAS enablement,
RADIUS authority qualification, private disconnect control, customer credential
issuance, commerce and site sales are separate controls. Central fleet
administration does not activate the reconciler or any sales gate.

If the controlled test fails after a session starts, pause new sales/credential
issuance first. Keep the necessary NAS/accounting/reconciler path available
until existing sessions are fenced and settled. Disabling the NAS first can
prevent the final authenticated accounting needed for closure.

| Release decision | Entry |
| --- | --- |
| Accepted site and tested customer path | Pending |
| Evidence record and exceptions | Pending |
| Measured client capacity | Pending |
| Owner decision and timestamp | Pending |
| Recovery/pause action tested | Pending |

Completion of this record qualifies only the observed site and paths. It does
not establish that another uninspected router, second site or unrelated deployment is
ready.
