**LATEST G0 LIVE READBACK AND OWNER UPDATE (19 November 2026):** G0's WAN has working upstream Internet/DNS via the current main router at `192.168.0.1`; the intended Starlink-router uplink is a later cutover after setup and testing. **G0 LAN1/`ether2` connects to CPE1 at 100 Mbps**, and the owner confirms the CPE1-CPE2 wireless bridge now has Internet. `ether4` also has an unidentified live device. Customer captive-portal admission, G2/G3 client access, forwarding isolation and RADIUS accounting remain unqualified. The enabled pilot HotSpot is on a separate bridge, not CPE1's bridge. Do not move it onto the management bridge, remove live WireGuard tunnels, or treat G0's original site-01 RADIUS label as a verified Goromonzi NAS. See the [latest G0 commissioning evidence](commissioning/K0_G0_MERCUSYS_PLAN.md) and [read-only collector](commissioning/G0_FIRST_CONTACT.rsc). The [17 November topology diagram](commissioning/ARCHITECTURE_2026-11-17.md) is historical.

# RouterOS

## Gateway commissioning topology

Use the [K0/G0 port plan](commissioning/K0_G0_MERCUSYS_PLAN.md) and its [machine-readable target](commissioning/topology.target.json) before commissioning a router. K2 is the Cambium XV2-2T0-30029C access point. The bench readback put K2 on K0 LAN4/ether5 with guest VLAN 20 tagged. Recheck that path after installation. The Tenda OS3 remains the owner-reported K3 at LAN3. K4 Technicolor TG789vac v2 and K5 Mercusys MW301R are **wireless repeaters, not K0 LAN4 devices**. Preserve any still-working Goromonzi CPE or G2→G3 Ethernet link until a replacement is independently qualified; the owner-reported CPE1-CPE2 bridge now has Internet, but downstream customer admission and enforcement remain unqualified. Check the proposed design with `node pasofi-backend/pasofi-routeros/commissioning/topology.mjs`. The result intentionally says `design-unverified` and never performs router writes.

**Kuwadzana K0 is the new hEX HotSpot gateway, not the earlier inspected hAP lite.** The existing `site-01` scripts and their recorded tunnel/certificate hashes are historical, device-specific artifacts; do **not** import them on the new K0 or reuse them to configure K1 in downstream AP mode. **Goromonzi G0** is the hAP lite gateway; **G2 and G3 are Mercusys downstream AP routers**, with a G0→CPE1 Ethernet link observed but no verified downstream CPE1→G2 client path or confirmed status of the previously reported CPE2/G3 link. These display-label changes do not reassign historical NAS IDs, secrets, accounting records, or sales locations.



For the ready-to-load preparation files and WinBox upload, checksum, dry-run,
Safe Mode and rollback steps, see [How to load the router scripts](HOW_TO_LOAD_SCRIPTS.md).
The scripts prepare the devices; physical acceptance and service activation
remain separate work.

For downstream Mercusys MR20 equipment, see [MR20 access-point commissioning](MERCUSYS_MR20.md).
The guide distinguishes native AP-mode wiring from the generic LAN fallback and
keeps captive login, RADIUS and quotas at the inspected MikroTik gateway.

The [first router inspection](site-01/INSPECTION.md) records the actual SMIPS hAP lite, RouterOS 7.18.2, existing interfaces/routing and management posture observed read-only on 2026-11-02. No Quick Set, password, uplink, LAN, wireless, firmware or customer HotSpot changes were made.

The owner prefers direct router access and has no always-on site computer. The [remote-access tools](../infra/remote-access/README.md) therefore evaluate direct WireGuard first: a reachable public IPv4 endpoint (with upstream UDP forwarding when needed) or a reachable global IPv6 endpoint can serve the owner's phone/laptop without a separate VPN server. The observed private upstream network alone does not prove CGNAT. Public uplink and IPv6 reachability remain unverified.

An outbound WireGuard tunnel to a public Linux hub with Tailscale is the fallback when direct reachability is unavailable. A local Tailscale subnet router requires an additional always-on device; Back to Home is not supported on this SMIPS unit. Both generated management plans expose only the router's dedicated `/32` and selected services through the VPN. They do not open public WebFig/WinBox, grant customer-LAN access or enable any live configuration.

The software now supports registered sites, private two-minute credentials, mutual-TLS RADIUS authorization/accounting and a certificate-verified RouterOS disconnect/absence adapter. Those capabilities remain gated until a site-specific HotSpot and private-management configuration are approved and tested on the real router. See the [network service contract](../services/network-service/README.md), [FreeRADIUS lab](../pasofi-radius/README.md) and inspection acceptance list. Existing home management and uplink behavior must remain recoverable throughout activation.

Do not paste a generic router setup or apply public demo credentials to the live unit. Generate the customer network only after selecting the physical guest interface/SSID, private management path, addressing, trusted certificates, registered NAS identity and exact firewall ordering from the inspected state. Verify FastTrack/IPv6 behavior, rate/byte enforcement, no more phones at once than the bundle allows across all sites, reboot, delayed accounting and physical disconnection before removing a software qualification gate.

## HotSpot authentication contract

Pasofi's current RADIUS authority accepts `User-Name`, `User-Password` (PAP) and `Acct-Session-Id`. The production FreeRADIUS client also requires `Message-Authenticator`, a source-matched NAS `/32` and that NAS's independent shared secret. RADIUS travels inside the private encrypted site tunnel; FreeRADIUS then uses mutually authenticated TLS to reach the authority. CHAP, EAP and MSCHAP are unsupported and must fail closed.

Prepare a **trusted HTTPS-only paid customer login** for the later hardware test: the selected HotSpot profile must include `https` in `login-by`, its matching `ssl-certificate`, `use-radius=yes` and the exact registered HTTPS `/login` address. Keep customer credentials in the HTTPS POST body. The web and mobile clients either open that registered page for manual entry or, when separately allowed, POST the same username/password fields directly. They do not calculate a CHAP response. RouterOS's default `http-chap,cookie` profile does not match this contract; plaintext `http-pap` is not an acceptable substitute. Cookie login stays off. Sign-in by Wi-Fi address (`mac`) is allowed only as set by the [known phones scripts](portal/known-phones/README.md): RADIUS decides every time, with an empty password and a running bundle behind it. The router never lets a phone in by itself.

The owner's optional free time (2 to 10 minutes, once per device per 24 hours) is a separate, bounded RouterOS trial.
Its length can [follow the line](portal/free-time/README.md): about one minute for each Mbit/s the line can give at that moment, from 2 to 10.
Follow the [welcome policy and acceptance steps](portal/welcome/README.md) when
adding `trial` to the selected profile. Keep its own time/rate limits and
isolation, and do not create a paid entitlement or treat trial success as paid
RADIUS acceptance. The web-page installer alone does not activate that policy.

During physical acceptance, verify that the real Access-Request contains `User-Password`, `Acct-Session-Id` and a valid `Message-Authenticator`, while retaining only redacted evidence. Check that unsupported authentication and authority outages refuse access. Verify separate known upload-only and download-only transfers, their 64-bit accounting, and total quota enforcement before advertising live usage as physically qualified. Keep all network qualification flags closed until these checks pass. This documentation prepares the contract and changes no router configuration.

## Phones that change their Wi-Fi address

iOS (Private Wi-Fi Address, rotating since iOS 18) and Android (randomized MAC)
can present a new MAC address to the same SSID. RouterOS then sees a new
device, while the customer's bundle is still signed in under the old address.
The bundle belongs to the customer account, not to the phone. A first connection
always uses a fresh two-minute RADIUS credential. After that, PasoFi remembers the
phone's address at this site in scrambled form, and uses it for one thing only: to bring
that phone back online while the bundle runs, or after a tap on the router's page also
after Disconnect and with the next unused bundle ([known phones](portal/known-phones/README.md)).
The address never opens an account and never buys anything. One live connection per
customer stays enforced (`session_pending_or_active`).

A phone that keeps its address therefore needs no page after a dropout. A phone that
comes with a **new** address is a new phone to PasoFi, and the rest of this section
applies to it.

How the old connection ends when the address has changed:

| Path | Typical time | What happens |
| --- | --- | --- |
| **Move my Wi-Fi to this phone** (web and app) | under 30 s | The customer taps it on the phone that is offline. It uses the existing disconnect request. The network reconciler (10 s tick) fences the old credential, removes the router session and reports absence. The ledger closes the grant only when final usage, fresh absence and credential fencing agree. The web portal then requests fresh credentials and posts the router login once; the installed app shows **Connect now**. |
| RouterOS keepalive | about 2–3 min | The user profile's `keepalive-timeout` (RouterOS default `2m`) removes the old host once it stops answering. RouterOS sends Accounting-Stop and the reconciler closes the grant. |
| No accounting | 3 min + one tick | A grant with no accounting for 3 minutes is reconciled the same way, which covers a lost Stop. |

The welcome page's **Sign in or sign up** link opens
`/connect#wifi?reconnect=1&via=<router sign-in host>&nas=<hotspot id>` on the
customer portal. The status page's session-ended dialog (paid sessions end at
least daily, at the 24-hour Session-Timeout cap) and the logout page lead with
the same link as **Reconnect my bundle**. Set `nasId` in each site's welcome configuration so the link
names that hotspot; both sites share one sign-in host, so without it a customer
with several hotspots in their list must choose one. The fragment carries no
device address, IP or credential and never reaches a server. With a signed-in or guest session, usable allowance and no blocking
connection, the portal requests credentials and posts the router login once.
A loop guard allows one automatic attempt per browser tab every two minutes; a
refused login falls back to the visible **Connect to Wi-Fi** button. If an older
connection still holds the bundle, the portal offers **Move my Wi-Fi to this
phone** and never disconnects automatically.

The service lists one running connection per customer and does not say which
phone it is on. The website and the app therefore say **Connected** only for a
connection that began with sign-in details prepared in that browser or app. They
say **Your bundle is in use on another phone** when it was already running as a
voucher code opened the guest there, or when the router had sent the phone to
sign in and the connection went on without it. In every other case, such as a
phone that came back by itself, they say **Your bundle is in use**, and that
there is nothing to do if the phone is online
(`pasofi-frontend/web/src/this-phone.ts`, and the same file in the app).

The phone's captive sign-in window can drop its cookies when it closes. Buying
and redeeming start without a warning; once a guest there has a bundle, the
portal shows **Keep your bundle if this window closes.** with **Sign up** under
the balance. That needs internet, or the
[sign-in access](portal/sign-in-access/README.md) after the free time, installed at both
sites since 28 December 2026. The welcome trial still uses
`T-$(mac)`; a rotated address can receive its free minutes again, which is
the accepted cost of an anonymous welcome. RouterOS keeps that welcome session
for the phone. **I already have a bundle** on the welcome status page opens the
customer portal and leaves the welcome running; the router pages end it when the
bundle [connects](portal/welcome/README.md#connecting-a-bundle-during-welcome-time). Cookie login stays disabled, and
sign-in by address is only a question to PasoFi, as above; 802.1X/Passpoint is out of scope.

**Proposed profile settings (not applied).** Read back each paid HotSpot user
profile and set `keepalive-timeout=2m` explicitly rather than relying on the
default; do not set `idle-timeout` (it would end quiet phones and force more
sign-ins) and do not enable `mac-cookie`: it would let the router decide by itself,
without asking PasoFi. Shortening keepalive to `1m` would free
a rotated phone's bundle sooner but risks ending sessions of phones that sleep
their radio; test it on site before choosing. These are owner router operations
in Safe Mode with a recorded readback.

MikroTik documents the default CHAP profile, HTTPS login and certificate settings in [HotSpot — Captive portal](https://help.mikrotik.com/docs/spaces/ROS/pages/56459266/HotSpot%2B-%2BCaptive%2Bportal), and distinguishes PAP `User-Password` from CHAP attributes in its [RADIUS reference](https://help.mikrotik.com/docs/spaces/ROS/pages/328097/RADIUS).
