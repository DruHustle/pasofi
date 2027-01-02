# Later physical hotspot acceptance

Use [the ordered cash hotspot launch runbook](CASH_HOTSPOT_LAUNCH.md) first. It connects the Mac application upgrade, separately protected RADIUS authority/ensure timer, private HTTPS reconciler, actual router/portal preparation and cash receipt/redemption to this physical acceptance. Every site's live evidence remains pending until observed; the prepared software is not a launch record.

Run only with the owner's authorization and a qualified private router/RADIUS transport. Identify the MikroTik hEX gateway at Kuwadzana (K0) and the MikroTik hAP lite gateway at Goromonzi (G0). For each gateway, verify the hardware identity, RouterOS version, actual guest interface and downstream AP path, Starlink uplink, certificate and trusted management path. K1 is a downstream access point at Kuwadzana. Record baselines and a recovery method before changes.

1. At each site, establish the intended Wi-Fi and captive welcome; verify unauthenticated users cannot reach unapproved destinations.
2. With a genuine controlled test account and voucher, verify redemption queues the correct allowance and validity begins only at the first confirmed connection. Repeat with the same account at the other site.
3. Attempt simultaneous connections at both sites and confirm the one-active-connection rule; verify device handoff and deliberate disconnect.
   For each session, observe final Stop, credential fencing, independent RouterOS absence and the ledger's closed state before reconnecting. A Stop alone retains the reservation. Show remaining allowance on same-site reconnect and then on the same account at the other site.
4. Compare measured upload and download totals with authoritative accounting at both routers. Verify exhaustion, validity and start-by expiry without granting extra access.
5. Interrupt the Starlink uplink, router and private tunnel independently; verify disconnect, conservative handling of uncertain accounting, and safe reconnection without duplicating allowances.
6. Attempt unauthorized NAS, invalid/expired/consumed voucher and unsupported authentication paths; verify rejection and absence of unintended access.
7. Record timestamps, device/site IDs, evidence and any exceptions without recording passwords, voucher codes or customer recovery credentials. Repeat on actual iOS and Android devices before qualifying native cookie behaviour.

### Coming back online, at both sites

After the [new router pages](../pasofi-routeros/portal/welcome/README.md) and the [known phones settings](../pasofi-routeros/portal/known-phones/README.md) are installed at a site, and [that site's switch on the server](../pasofi-routeros/portal/known-phones/README.md#the-switch-on-the-server) is `on`, after [some days of `learn`](../pasofi-routeros/portal/known-phones/README.md#the-order-at-a-site). One Android phone (a Xiaomi if possible) and one iPhone, mobile data off, a small bundle each. Write down what happened at each site; one site does not stand for the other.

| # | What to do | What passes |
| --- | --- | --- |
| 1 | Redeem a voucher on the website and connect | The PasoFi page with the usage stays open. Where a phone closes the sign-in window by itself, `login.pasofi.mobile.onesa.eu` in its browser shows data left and the end date. |
| 2 | Walk away for five minutes with the screen off, and come back | Online again without any page. |
| 3 | Pull the router's plug for a minute (owner there) | When the line is back, online again within about two minutes, without a page. |
| 4 | Tap Disconnect, leave the Wi-Fi and join again | Not online by itself. The page says the bundle is waiting, and Connect works. |
| 5 | Use a small bundle up with the PasoFi page open | The pop-up **Your bundle is used up** appears. |
| 6 | The same with every window closed, then open the sign-in page | The same pop-up comes before the free time. Free time starts only after a tap. |
| 7 | Buy a second bundle before the first has ended, and use the first up | The page offers the next bundle, and one tap starts it. |
| 8 | Sign out on the website, on every phone that is signed in with this bundle. Another time: use a bundle for one phone on a second phone | The first phone no longer comes back, by itself or with a tap. |
| 9 | Join with a phone that was never there | Its free time starts after about four to five seconds, without an error page. |
| 10 | Where the [free time follows the line](../pasofi-routeros/portal/free-time/README.md): start it while the router's limit is 2 minutes, and another phone while it is 10 | Each countdown starts at that number, and the connection ends with it. |
| 11 | Bring a phone that is known at the other site | The first connection here needs the usual sign-in. After that, this site knows it. With a bundle for one phone the other site no longer does; with one for more phones both do. |
| 12 | On a phone that came back online by itself, open PasoFi's website and connect the bundle again there, also with **Move my Wi-Fi to this phone** | A PasoFi page opens, and the phone is online. RouterOS's own page ("Internet hotspot - Log in") does not appear. |

### Several phones on one bundle, at both sites

After [`PASOFI_PHONES_PER_BUNDLE`](SEVERAL_PHONES_PER_BUNDLE.md) is `on`. Three phones, one test customer, a bundle for two phones
and one for three. Write down the time of each step.

| # | What to do | What passes |
| --- | --- | --- |
| 1 | Connect two phones with the bundle for two | Both are online, and each page says that two phones may use it. |
| 2 | Connect the third phone | The router's page says that the bundle is in use on two phones, and offers to move it. |
| 3 | Tap **Move my Wi-Fi to this phone** there | The third phone is online. The phone that came online last before it is offline within about half a minute. |
| 4 | Download on both phones, then compare | The data used is the sum of both phones, and both pages show the same rest. |
| 5 | Take the other phones offline from one phone | That phone stays online. The others go offline and do not come back by themselves; **Connect** brings them back. |
| 6 | Pull the router's plug for a minute while three phones are online | All three are online again without a page, within about five minutes. |
| 7 | Use the bundle up while three phones are online | All of them go offline within about 75 seconds, because each router reports once a minute, and nothing is waiting under Network reviews. |
| 8 | One phone at the other site | It takes one of the places. One phone too many is refused there as well. |
| 9 | Repeat step 2 with a bundle for one phone | As before: the page says that the bundle is in use on another phone. |

Measure the intended simultaneous customer load and memory/uptime on the actual routers before assigning a capacity limit. Inspect and deliberately replace any old isolated pilot forwarding policy through a reviewed site-specific plan; never remove all pilot drops simply to obtain internet access.

An isolated lab, a sales-site record or a redeemed voucher is not evidence of physical connectivity. Keep network access and native cookie capabilities disabled until their separate acceptance is complete.

### Bench-only voucher issuance

For a physical bench run, an authorized prepaid database operator can issue one
site-bound test voucher per gateway after migration 048 and its runtime grants
are deployed. Use the established protected operator environment for the prepaid
database and voucher delivery keyring. The normal runtime role has read access
only to the bench issuance register. The command requires an enabled physical
site UUID, a stable issue UUID for this voucher and a new private file path.

```sh
node dist/issue-bench-voucher.js "$SITE_ID" "$ISSUE_ID" "$PRIVATE_OUTPUT_PATH"
```

Record the site and issue IDs in the private commissioning record. If delivery
is interrupted, rerun with the same IDs and a new output path. The code can be
redeemed once within two hours and grants 8 MiB for up to ten minutes from first
activation. Issuance records the database login and time. The voucher creates
no cash sale, stock debit, commission or invoice. Use a customer test session
with no existing usable allowance, verify that the trial has expired, then
check external traffic and matching NAS accounting. Keep the code out of logs.
Retail payment, receipts, stock movement and cross-site use of a commercial
allowance require separate acceptance.
