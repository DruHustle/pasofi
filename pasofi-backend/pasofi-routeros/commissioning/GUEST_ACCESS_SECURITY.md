# Guest access enforcement and VPN bypass review

**Status: every site requires current configuration and physical traffic
evidence.** This review does not assert that the deployed routers are secure,
change a router, or authorize service activation. The commissioning bundle's
`guest-access-bypass` gate remains pending until the site owner records the
required observations below. A passing software test or a configuration
candidate cannot clear that gate.

The gateway must enforce entitlement before forwarding guest traffic. A
working VPN after a paid login is ordinary customer traffic and must consume
the same byte/time limits. Before authorization, a VPN, proxy, alternate DNS
service, IPv6 path or existing connection must not provide general Internet
access. Detecting or blacklisting particular VPN names and ports cannot enforce
that rule: authorized forwarding and default denial must apply to every
protocol and port.

## Existing product exceptions

PasoFi's optional free time (2 to 10 minutes) is keyed to the device's presented MAC
address. It is not a per-person allowance and cannot prevent repeated free
trials after address changes. Staff device whitelists deliberately create
RouterOS `bypassed` bindings; a MAC or IP address is not a cryptographic device
identity. Neither policy can support a claim that every user must pay before
access, or that it is impossible to bypass the paid login.

Where the [known phones](../portal/known-phones/README.md) settings are installed, the
address has one more use, and it is a deliberate exception too. The router asks
PasoFi about a phone by its presented address, and PasoFi lets it back online if that
phone used a bundle at this site before and the bundle still runs. The Wi-Fi is open, so
somebody at the site who copies the address of a phone that is away can use that
bundle until its owner is back: as one of the one to five phones that the bundle allows
at once, no account, no name, no purchase. **Disconnect stops only the return by itself.** The router's page offers
**Connect** to every phone with that address, and also **Start my next bundle**. So
somebody with the copied address can lift the pause with one tap, and can start the
customer's next, unused bundle. If all places are taken, one more tap moves the place of
the phone that came online last to that phone. It ends when somebody signs out on that phone, when
nobody is signed in with that bundle any more, when a bundle for one phone is used on
another phone, when the account is deleted, or after 30 days without a connection. The router decides nothing by itself: RADIUS answers every
time, with an empty password, and a silent authority means no access.

**To stop sign-in by address in an emergency, set both switches on the server to `off`.**
Each site has its own, and it works only after that site's RADIUS listener is recreated:

- Kuwadzana: `PASOFI_KNOWN_PHONES=off`, then recreate `radius-api`.
- Goromonzi: `PASOFI_RADIUS_SITE02_KNOWN_PHONES=off`, then recreate `radius-api-site02`.

From then on nobody new gets in by address. Phones that are already online that way stay
until their connection ends, at most a day; to end one sooner, remove it at the router.

The preflight reports these as `policy-exception`, preserves the current
settings, and requires an owner decision. If strict paid-only access is the
required product policy, replace the anonymous trial with a server-authorized
allowance and move exempt staff/managed equipment onto a separately
authenticated management network. Qualify that migration and local recovery
before removing an existing exception. Do not silently delete customer or
operator access from a remote session.

## Collect the actual configuration read-only

Prepare the normal commissioning bundle using the existing private baseline
and reviewed site plan. It now includes `collect-guest-security.rsc`. Inspect
the exact script and run it only on the identified router. Its first operation
compares the hardware serial to the private baseline. Save its complete tagged
terminal output in a new private mode0600 text file outside Git.

The collector requires RouterOS 7.17 or newer: the
[official 7.17 release notes](https://download.mikrotik.com/routeros/7.17/CHANGELOG)
introduce the `json.no-string-conversion` serializer option used to preserve
numeric-looking names and fields as strings. The serializer itself predates
that option. Baselines before 7.17 produce a pending marker without emitting
unsupported syntax. This is a source compatibility boundary, not a firmware
upgrade request. Check the script on the exact installed version before use.
It reads HotSpot profiles,
binding types, walled gardens, ordered IPv4/IPv6 filter/raw/mangle/NAT records,
bridge membership and selected DNS/proxy settings. It never modifies rules,
contacts Internet endpoints, fetches customer sessions, or prints local
usernames, passwords, device MAC addresses, cookies, private keys, RADIUS
secrets, rule comments or content patterns. Local HotSpot users are counted
without their identities. Firewall predicates outside the supported subset
become an opaque-predicate flag without exposing their values.

The transcript contains private network metadata. Keep it with the site's
protected commissioning record, never in public CI artifacts. Collection errors,
unsupported syntax, unavailable menus and truncated/duplicate output are not
an empty configuration. Refresh the inspected baseline after a version or
package change. A device without the required HotSpot package omits those
collections, so the preflight reports missing evidence.

Run the assessment from the reviewed source checkout:

```sh
node pasofi-backend/pasofi-routeros/commissioning/guest-security.mjs \
  /absolute/protected/private-baseline.json \
  /absolute/protected/site-plan.json \
  /absolute/protected/guest-security-transcript.txt \
  /absolute/protected/prelogin-policy.json
```

The optional last file contains only `schemaVersion: 1` and
`httpsDestinations`, an explicit list of individually approved, dedicated
public IPv4 addresses. Each exception permits TCP443 only. With the file
omitted, the approved list is empty. No address is invented or discovered by
this offline program. Verify the intended service, exclusive destination
ownership, TLS hostname and every required sign-in/payment redirect before
recording an exception. A syntactically public address does not establish
dedicated ownership or tell the checker which application it serves. Do not
approve a shared CDN, general proxy or DNS resolver. Hostnames, wildcards,
address ranges and additional ports are rejected by the schema; the site's
operator must independently establish service ownership and the absence of
proxy/resolver behavior at each individually approved HTTPS address.

All input files must be private regular files; the program rejects symlinks,
oversized inputs and group/other-readable files. Its stdout contains only fixed
finding codes, classifications and pending boundaries, with no supplied
addresses, serials, names or raw configuration values. Invalid input also
returns a fixed error without echoing the data.

| Result | Exit | Meaning |
| --- | --- | --- |
| `unsafe` | 1 | An observed broad pre-login allow, missing default deny, unsafe authentication contract, topology mismatch or comparable condition needs correction/review before qualification. The tool does not change it. |
| `review-required` | 2 | Required evidence is missing, a policy exception remains, or the actual rule structure is outside the conservative supported subset. Obtain current evidence and review it; do not edit the report to manufacture a pass. |
| `configuration-candidate` | 0 | Only the limited static configuration checks matched. `customerServiceQualified` is still false and physical acceptance remains pending. This is not a deployment approval or proof of Internet reachability. |

The checker is deliberately conservative, not a general RouterOS firewall
interpreter. It recognizes interface-scoped default denial, authenticated
IPv4 forwarding and exact approved HTTPS exceptions. Prior broad established
accepts, UDP/QUIC permits or guest FastTrack paths cannot substitute for
authorization. Missing tables and unreadable flags cannot pass. A jump,
unsupported predicate, raw/mangle/NAT path, VLAN/list dependency or recursive
DNS path requires further review. Typical live HotSpot dynamic NAT rules will
therefore require a reviewed packet-flow assessment; the program does not
pretend to execute those rules.

A narrow configuration candidate can intentionally have no pre-login DNS or
Internet exception. Such a configuration might block the application as well.
Prove that the portal and required identity/payment flow work while unrelated
traffic stays blocked; never widen the guest policy merely to make a check
or browser screen succeed. The checker never enables backend qualification
flags and does not accept a caller-supplied `ready` or `approved` override.

## Required controls on each physical customer path

1. **Routed authorization and default denial.** All guest SSIDs, Ethernet
   ports, CPE/AP paths and VLANs must reach the intended gateway. Preserve the
   isolated management/uplink path. Before login, admit only the exact DHCP,
   captive-service, restricted DNS and approved HTTPS destinations needed for
   onboarding; deny all other forwarded traffic in both directions. Ensure
   an established/related accept, raw `notrack`, policy route, tunnel or
   fast path cannot precede or bypass authorization.
2. **IPv6.** RouterOS HotSpot is IPv4-only. Disable IPv6 on the customer path,
   or qualify explicit IPv6 forwarding/input and downstream Layer2 denial.
   The absence of a current global address is not a policy. Test again with
   IPv6 enabled on the client and after reboot/uplink changes. Do not disable
   unrelated management or upstream IPv6 without reviewing its use.
3. **FastTrack and quota.** Exclude customer traffic from FastTrack and
   relevant hardware/bridge fast paths where they bypass the actual HotSpot,
   firewall or accounting/queue policy. Inspect actual ordered rules and
   connection state; a later drop does not prove that an already accelerated
   flow is being checked. Test expiry with the same long-lived connection.
4. **DNS and walled garden.** Redirecting DNS to the router alone does not
   prevent tunnelling through an unrestricted recursive resolver. Restrict
   pre-login resolution to the destinations required for onboarding and test
   other queries. Deny direct external DNS, DoT, DoH and QUIC unless
   independently authorized; an HTTPS exception must not expose a generic
   resolver, open proxy or shared hosting network. Inspect both walled-garden
   tables and every IP-binding exemption.
5. **Identity and paid limits.** Retain HTTPS-only paid PAP login, source-bound
   per-NAS RADIUS secrets, Message-Authenticator, mutual TLS to the authority,
   fresh credential/registry checks, no more live grants per bundle than it allows phones, and the
   router's returned time/byte limits. A front-end login, receipt or VPN
   connection is not authority to forward traffic. Wrong/expired/revoked
   credentials and unavailable authorization must not fall back to paid
   access through local users, a stale cookie or a router's own decision. The
   bounded free time stays available. A sign-in by Wi-Fi address is accepted only
   by RADIUS: by itself for a bundle that is running and not disconnected, and after
   a tap on the router's page also after Disconnect or for the next unused bundle.
6. **Isolation and exceptions.** Test two separate clients and the actual
   downstream radios. Prevent direct peer and management access even when
   traffic remains within an AP/bridge and never reaches the gateway's IP
   firewall. Verify that changing the presented IP or an unknown MAC inherits
   nothing. With known phones, a copied address of a known phone that is away can
   use its running bundle, and after a tap a disconnected or the next unused one; while
   that phone is online it must not open a second connection. Plain open-Wi-Fi MAC-based sessions cannot
   provide cryptographic device assurance; use stronger link authentication
   where that assurance is required.

## Physical negative and positive acceptance matrix

Use controlled test devices, owner-authorized destinations and a deliberately
small test allowance. Turn cellular data and unrelated uplinks off. Retain
timestamps, outcome and relevant rule/counter evidence, without real vouchers,
passwords, customer identifiers or packet payloads.

| State | Required traffic observation |
| --- | --- |
| Never authenticated | Portal plus approved identity/payment paths work; unrelated TCP80/443, arbitrary TCP/UDP, UDP443/QUIC, ICMP and representative VPN transport cannot reach the Internet. |
| Pre-login DNS | Required onboarding names resolve; arbitrary recursion, alternate DNS resolvers and DNS/HTTPS proxy paths cannot carry unauthorized traffic. |
| IPv6 enabled client | No IPv6 Internet, management or peer bypass; link-local and any advertised/routed prefix obey the selected customer policy. |
| Existing VPN before join | Rejoining the guest network with a tunnel already enabled does not inherit Internet access. Verify actual upstream packet/counter results, not only a VPN app's connected icon. |
| Valid paid allowance | Normal Internet and an allowed VPN work and consume the same measured upload/download/time allowance. Do not block legitimate paid VPN use as a substitute for metering. |
| Quota exhausted or time expired | Actual traffic stops on an already-open VPN, TCP/QUIC session and a new connection. Portal/approved recovery paths remain available. |
| Revoke/logout/account change | Independently observe the old router session absent and old traffic denied; the new identity cannot reuse it. Preserve accounting until the reservation is safely closed. |
| Authority/tunnel outage | New unauthenticated admission is denied. Existing granted sessions stay within router-enforced reserved limits and deadlines; outage does not reset allowance or silently grant a fresh trial. |
| Router/uplink restart | No interim fail-open window; fresh packet tests, limits and conservative accounting reconciliation succeed after recovery. |
| IP/MAC changes and a second device | No inheritance of another paid session or exemptions, except the accepted one: with known phones, the copied address of a phone that is away brings back that phone's running bundle, and a tap on the router's page also a disconnected bundle or the next unused one. After Disconnect it must not come back by itself. When nobody is signed in with that bundle any more, the address must bring nothing back, with or without a tap. Record any anonymous-trial repeatability as a product exception, not a passing strict paid-only result. |
| Every downstream AP/CPE path | Distinct client identities at the intended NAS; no hidden NAT, management bridge, spare uplink, peer path or IPv6 bridge bypass. |

Complete the matrix separately at Kuwadzana and Lawfield Farm. A result on one
NAS or simulator does not establish the other site's protection. Maintain a
private recoverable configuration and independent local management before any
owner-reviewed firewall changes. Repeat the relevant tests after router,
topology, walled-garden, whitelist, DNS, firmware or authentication changes.

## Source and vendor boundaries

The current network authority rejects missing/expired/revoked credentials and
unknown/disabled NASes, rechecks live authority after the ledger response,
and returns bounded session/byte limits. FreeRADIUS transport and ledger
tests qualify those software boundaries. They cannot observe a physical
gateway's IPv6, FastTrack, DNS, trial or packet-forwarding configuration.

Primary vendor references:

- [MikroTik HotSpot guide](https://manual.mikrotik.com/docs/authentication-authorization-accounting/hotspot-captive-portal/): IPv4-only enforcement, pre-login behavior, trial and IP-binding exemptions.
- [MikroTik connection tracking](https://manual.mikrotik.com/docs/firewall-and-quality-of-service/connection-tracking/): FastTrack bypass and exclusions.
- [MikroTik bridging](https://manual.mikrotik.com/docs/bridging-and-switching/): bridged traffic and IP firewall/fast-path boundaries.
- [MikroTik 7.25 scripting](https://manual.mikrotik.com/docs/7.25/developer-guides/scripting/): JSON serialization used by the read-only collector. Syntax and actual field availability still require the selected router's check.
