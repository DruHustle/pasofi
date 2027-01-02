# PasoFi welcome connection

These small RouterOS templates use the vivid blue PasoFi theme, a local
stylesheet and inline Wi-Fi artwork. They require no Internet assets before
sign-in. Every page works without JavaScript: then the buttons do what the scripts
do by themselves. Login errors stop automatic attempts. Device identity and paid
credentials are never added to external URLs.

### What the first page does

`login.html` loads two static scripts: `login.js`, and `place.js` with the pop-up for a used-up bundle and
the two answers about places on a bundle, for which `login.js` has no room. If `login.js` does not arrive,
because the router dropped the phone's connections at that moment, the page loads itself once more after a
second (`/login?1`). If it is missing then too, the page stays and can be used without it. On a first view it asks PasoFi once whether
this phone has a bundle, and only then starts the free time. The question is an ordinary
sign-in in the background, `again-<address of the phone>` with an empty password. The
answer is the text of the refusal, which RouterOS puts into the page:

| Answer | What the customer sees |
| --- | --- |
| (waiting) | "Checking for your bundle…" |
| Accepted | The status page. The phone is online. |
| `PF:used-up` | The pop-up **Your bundle is used up**, with Buy another bundle, Redeem voucher, Start my free time (if there is some) and Close. Free time does not start by itself. |
| `PF:next` | "Your next bundle is ready." **Start my next bundle** sends `start-<address>`. |
| `PF:paused` | "Your bundle is waiting." **Connect** sends `start-<address>`. |
| `PF:wait` | "Reconnecting your bundle. This can take a minute." Asked again after 6 to 9 seconds, at most 8 times, then "Not connected yet." with **Try again**. Each phone draws its own time, so that phones which wait together do not all ask in the same second. |
| `PF:phones=3` | "Your bundle is in use on 3 phones." (with 1: "on another phone.") **Move my Wi-Fi to this phone** sends `take-<address>`. |
| `PF:code` | "Your next bundle is ready. Sign in, or enter the code of that bundle." **Open PasoFi** leads to the customer app: this phone was joined with the code of an earlier bundle. |
| `PF:review` | "Please call PasoFi." |
| `PF:none`, a `PF:` text that is not named here, or a refusal without a reason | As before: free time starts, or the page for used-up free time. |
| No answer from PasoFi ("RADIUS server is not responding" from the router, "PasoFi is not responding" from FreeRADIUS, or nothing at all for 20 seconds) | Free time starts at once. Without free minutes left: "Not connected yet." with **Try again**, because nobody can say now whether this phone has a bundle. |

The router sends this text only from PasoFi's own server. An older server refuses without
a reason, so these pages work with it, and the [known phones
settings](../known-phones/README.md) can come before or after them. With those settings a
known phone is usually online before it opens any page; this page is for the rest.

**When the router is busy.** While one sign-in of a phone is with PasoFi, RouterOS answers every
other one at once with "already authorizing, retry later": the page was loaded twice, or is open
in two windows. For a second or two after a connection by address has ended it says
"configuration error (IP … does not have to log in)". And when it has just forgotten the phone,
because the line came back, it drops the phone's open connections, or answers with a page that is
not ours. None of these is an
answer from PasoFi. So `login.js` keeps the text on the screen and asks again after 2 seconds.
`flogin.html` is the same page, so a sign-in that ended there with one of these texts asks
again too.

**Once PasoFi said `PF:wait`,** it knows the phone. Then a silent moment on a weak line, or a
refusal without PasoFi's own words, counts as "wait" as well, and the customer is never told to
wait for tomorrow. After 8 repeats together the page says "Not connected yet."

**Taking a place.** `take-<address>` asks PasoFi to end the phone that came online last. It is
always refused, mostly with `PF:wait`, so no connection ever has that name. The page then goes on
with `start-<address>` until the other phone is offline. If somebody else was quicker, it shows the
number again. Free time stays one tap away under **Other ways to connect**.

**While PasoFi cannot be reached,** the page waits about nine seconds for its one question: the
router asks PasoFi three times, three seconds apart. This cannot be shorter. The router
refuses the free time of a phone ("already authorizing") as long as its question is open.
The wait is also what brings a bundle back when the line returns just then: the router's second
or third try is answered, and the phone is online with its bundle. Before the page opens, the
router can hold the phone for about ten seconds, because it asks for the phone by itself as well.

**While "Not connected yet." stands there** and PasoFi has not answered, the page goes on asking every 15
seconds, without changing its text. So the phone is back soon after PasoFi is, and not only when
the router next forgets its waiting phones (at once and four more times in the first five minutes after the
line is back). The page also notices a phone that came online without it: then the router answers "Connected" at once and
leaves the connection as it is. Only PasoFi's own words change the page, and none do after a tap on **Other
ways to connect**. It always asks with `again-`, which starts no new bundle, ends no pause and takes no
other phone's place. If every place was taken meanwhile, the page says so and offers the move, and then it
asks no more. A move that takes longer than the 8 repeats ends here too: the page goes on asking quietly, and
nobody else is moved.

**Other ways to connect** opens the rest of the page under these words as its heading. "Wait for tomorrow or buy
a bundle" would be wrong there: whoever sees this button has a bundle, or nobody knows yet.

**A voucher redeemed in another window.** Its bundle has never connected, so neither the router nor PasoFi
can tell that it belongs to this phone, and the page has to say "Wait for tomorrow or buy a bundle". The same
sentence therefore goes on with "Voucher already redeemed? Enter its code again." That brings the bundle
into this window, and nobody pays twice.

**A sign-in from PasoFi's website or an app that is refused** ends on this page. If its refusal is
one of PasoFi's own words, the page shows that answer at once and asks nothing first: the
person has just pressed Connect. After `PF:wait` it goes on with `start-<address>`.

Nothing else is sent by itself after a refused sign-in, and not within 15 seconds after an
accepted one, so the page cannot run in circles when a connection does not hold. Disconnect
on `logout.html` ends these 15 seconds: the customer ended that connection, so the page asks at
once and says that the bundle is waiting. One exception: `alogin.html` ended a running connection for a sign-in from the website, and that
sign-in was then refused. The page asks once with `start-<address>`, so that the phone does
not stay offline.

**Sent here by the website.** PasoFi's website sometimes does not know at which hotspot a phone is,
for example after a voucher was opened with the camera. It then opens `/status#connect`. On that
mark `status.js` (free time is running) and `login.js` (no connection) follow the link **I
already have a bundle**, which names this hotspot, before they ask or start anything. A
phone that is online with a bundle just sees its status page.

`login.html` names no number of free minutes as a promise, because RouterOS offers none
there and the [free time can follow the line](../free-time/README.md): "Free time depends on
how busy the network is: 2 to 10 minutes per device every 24 hours." The status page
counts down exactly.

When no trial is offered, this device has used its free time, so `login.html`
says "You have used up your free minutes for today. Wait for tomorrow or buy
a bundle to continue." and leads with **Sign in or sign up**. After a refused sign-in the second sentence is
left out: the refusal says nothing about the bundle, for example while a service is being replaced. The button
opens the customer portal at `/connect#wifi?reconnect=1&via=<HotSpot host>`,
where a new customer can create an account and a customer with a bundle is
reconnected after signing in. Both need the gateway to pass the sign-in page
through after the free time; until then the portal says that sign-in needs
internet. A bundle bought on the same phone without an account is reconnected by
this button without signing in. The logout page keeps **Reconnect my bundle**. The
generator substitutes the selected HotSpot hostname and customer-app origin. See
[phones that change their Wi-Fi address](../../README.md#phones-that-change-their-wi-fi-address).
With a configured `nasId`, every link into the app also names the hotspot
(`#bundles?nas=…`, `#voucher?nas=…`, `…&nas=…` on sign-in and Reconnect). An iPhone opens
these links in Safari during welcome time, and Safari then preselects this
hotspot. See [iPhone Wi-Fi flows](../../../../docs/IPHONE_WIFI.md).

`status.html` displays the remaining free time reported by RouterOS. Its
countdown is `status.js`, served from the same portal folder; the
page passes it the time left in the expiry dialog's `data-left` attribute, which
keeps every page under the 4,000-byte RouterOS write limit. In the last minute
of free time the page says so once. For a bundle the page shows the data left in
PasoFi's own units (1 GB = 1,000,000,000 bytes, like the website), the end date and the
time connected. The end date comes from the server's accept text
(`PF:ends=2027-01-07T16:40:00Z`). For a bundle that several phones may use at once the number
follows (`PF:ends=2027-01-07T16:40:00Z;phones=3`). Then the router knows only what this phone has
used, so instead of the data left the page shows the link **See in PasoFi** to the usage page.
Without an end date, for example in a connection from before
the release, the row stays hidden. So any browser on the phone finds the numbers again at
`login.pasofi.mobile.onesa.eu`, without signing in.

When a connection with a bundle expires, the open
status page shows an expiry dialog with bundle and voucher links. A backgrounded
status page shows it on return.

At the end of the **free time** a bundle may take over by itself: PasoFi could not be reached when
the phone joined, so it got free time, or a voucher was redeemed in another window. So
`status.js` first says "You have used up your free minutes for today. Checking for your
bundle…", which is true for everybody, and its buttons stay there to buy or redeem. From two seconds after the
end it asks the router's `/api` every two seconds. The first answer decides: online leads to the
status page of the bundle, not online leads to the first page.

- The status page does not say why the phone is not online, because the router does not know.
  There may be no bundle, or it is paused, or the next one waits for a tap, or the last connection is
  still closing, which can take up to four minutes after its end was lost. [The first
  page](#what-the-first-page-does) asks PasoFi and has the words for each of these. A customer
  without a bundle reads "Wait for tomorrow or buy a bundle to continue." there about 4 to 5
  seconds after the end.
- It moves on only after an answer, and after the first page has loaded in the background. The router holds the
  requests of a phone it has just forgotten until PasoFi has answered, or for about ten seconds if PasoFi
  is away, and can drop some of them. A browser that opens a page then shows its own error.
- Not from zero: for up to a second the router can still say "online" because of the
  free time. Only a request after that second makes it ask PasoFi about the phone. Therefore
  the page also wakes the bundle of a phone that asks for nothing else.
- Without any answer 20 seconds after the end the phone has most likely left the Wi-Fi, as iPhones do after
  the free time. Then the dialog opens: "PasoFi does not answer. Join the Wi-Fi again." The page goes on
  asking every ten seconds and still moves on with the first answer.

Browsers without modal support still show the
expiry message and actions on the page. The login and logout pages offer the same links. An unauthenticated
HTTP probe, status request or logout request goes to that site's fixed HTTPS
login. RouterOS enforces the trial duration and rate limits.

**When a bundle ends.** Only PasoFi knows whether a bundle is used up or only the
connection ended (every connection ends after a day). So the first page asks, as above,
and shows the pop-up before any free minutes could hide the end. The status page asks the
router's `/api` when the customer comes back to it, and leads to the first page 35 seconds
after a countdown ends.

For an older server, which gives no reason, the note from before is kept: a paid status
page leaves a note (`paid`) in the browser, and the first page uses it once to open PasoFi's own
connect page, which says that the bundle is used up or connects again. Any answer from PasoFi
takes the note away. Without an answer it is not followed, because PasoFi's website is then
out of reach too, and it stays for the next question. There is no note in a fresh sign-in window or after a refused sign-in.
Disconnect takes the note away on `logout.html`, because that customer chose to stop. The
website cannot reach the note: after its own Disconnect, the first Reconnect link within an
hour waits for a tap, in the same browser and on the same address only.

**The page after a sign-in.** PasoFi's website may ask to be shown after it signed a phone in:
it sends its own address as `dst`, and the customer lands on **Your usage** instead of the
router's status page. `alogin.html` follows such a wish only to the configured customer-app
origin. Everything else, also a wish for another site, leads to `/status`. The
installed apps send no `dst`, so nothing changes for them. Ending the free time first loses
`dst` at the router, so the window keeps it in `sessionStorage` for that one step.

### Connecting a bundle during welcome time

RouterOS ignores a sign-in from a device that is already online. It keeps the
running session and serves `alogin.html` with an empty `login-by`, even for a
wrong password. Without more, a customer who bought during their free time and
tapped **Connect now** stayed on free time and was cut off when it ended.

The website and the apps therefore send the sign-in details twice: as `username`
and `password`, and as `var` and `session-id`, the only two request fields
RouterOS passes to these pages. When `alogin.html` sees an empty `login-by` and a
`var`, it posts them to `/logout`. `logout.html` then posts them to `/login` as
the real sign-in, without the copies, so it cannot loop. RouterOS escapes both
values, both pages are `no-store`, and each step has a button for a browser
without JavaScript. An ordinary visit, first sign-in or log out is unchanged.
After a connection by address (`login-by` is `mac`) `logout.html` waits three seconds first,
because RouterOS refuses every sign-in of that phone for up to 1.5 seconds.

**I already have a bundle** on the status page opens the customer portal and
leaves the free time running, so that signing in never waits for the router.

Release the website before these pages. Either half alone behaves as before,
except that **I already have a bundle** needs both.

Checked on 1 January 2027 in Chromium and WebKit against a virtual RouterOS 7.25.1 with a
stand-in for PasoFi's RADIUS server: every answer in the first table, the limit of eight
questions, a silent server (free time after 10 seconds), an older server with the note,
a refused website sign-in, the page wished for with and without free time, wishes for
five other addresses, no `dst` like the apps, and free time without JavaScript. Also the older
pages with the known phones settings. And, with these settings: a page loaded twice, two
windows at once, a server that falls silent or refuses without a reason after `PF:wait`, a
website sign-in while the page asks and just after the phone came back by its address, the
same one refused, and `/status#connect` with free time, without a connection and with a
bundle. Real phones and the real server still need a check
on site.

The same day in Chromium and WebKit, with PasoFi's real services and FreeRADIUS behind the virtual
router, the end of the free time: without a bundle (the first page's answer 4 to 6 seconds after the
end), with a paused and with a next bundle, with a bundle from a second window, and with a bundle whose
last connection was still closing, when PasoFi came back 20 seconds before the end or 60 seconds after it.
In the last case the page said "Not connected yet.", and all four phones were online without a tap 45 to 54
seconds after PasoFi was back. Before the page asked by itself, this took up to 160 seconds. Also a first
page while the ledger or the RADIUS listener was away: no tap needed when they were back. In Chromium
a silent server for a phone with the note: free time 9.9 seconds after the page opened, "Not
connected yet." without free minutes, and the bundle when PasoFi answered again meanwhile.

Later that day, for bundles on several phones: taking a place from the notice to the status page, a
notice after a refused sign-in, `PF:code`, and the status page with the long and the short answer, in
Chromium and WebKit 320 pixels wide against made-up answers. The virtual router served
`place.js` and passed every new word on as it came.

Checked on 2 January 2027 with everything behind it: the same virtual router, FreeRADIUS with the
production rules, and all services. With `PASOFI_PHONES_PER_BUNDLE=off`: the end of the free time with and
without a bundle, PasoFi away during a dropout and back later, a paused bundle, a next bundle, a refused
sign-in, a power cut. With `on`, and bundles for two and three phones: a third phone that reads "in use on 2
phones" and takes a place in 12 seconds, the phone that lost its place, PasoFi away in the middle of that, free
time instead, a phone with the code of an older bundle, and a dropout and a power cut with nine phones, which
all came back by themselves. Once the router dropped `login.js` while a phone joined; since then the page
loads itself once more.

Checked on 25 December 2026 on a virtual RouterOS 7.25.1 (CHR, arm64) with
local HotSpot users, in WebKit and Chromium: free time to bundle in about two
seconds, a repeat sign-in, a sign-in after logging out, a wrong password, and each
half without the other. RADIUS sign-in and real phones still need a check on site.

### iPhone customers

Two iPhone behaviours, seen in the 20 December 2026 tests at K0 and G0, need
customer copy rather than a router fix:

- **iCloud Private Relay.** With Private Relay on, Safari resolves names through
  Apple, so the router-only `login.pasofi.mobile.onesa.eu` reaches the VM and
  its `hotspot.pasofi` certificate, and the app's **Connect now** step fails.
  The per-network switch is Settings › Wi-Fi › ⓘ › **Limit IP Address
  Tracking** (called iCloud Private Relay on older iOS); turning it off fixes
  this for PasoFi only.
  - **K0** answers `mask.icloud.com` and `mask-h2.icloud.com` with NXDOMAIN
    (Apple's documented signal, since 20 Dec), so its iPhones ask once. The
    customer must tap **Use Without Private Relay**; the highlighted **Use
    Other Network** leaves PasoFi.
  - **G0 does not block these names, and must not.** On 21 Dec the block made
    G0's hAP lite (32 MB, about 7 MB free) run out of memory and restart twice,
    each time right after an iPhone joined: with Private Relay off, every
    pre-login app HTTPS connection goes to the hotspot's TLS handler
    (`hs-unauth` 443 → 64875). G0 iPhones get no prompt, so the copy leads with
    the switch and keeps the prompt wording for K0.
- **After welcome time ends without a purchase,** iOS stops sending traffic over
  PasoFi (Safari: "not connected to the internet") and does not show the login
  sheet again on a known network, so no PasoFi page can load. Forget This
  Network and join again brings the sheet back. Customers therefore need the
  steps *before* the time ends.

The welcome status page shows the switch, the prompt and the rejoin steps during
welcome time and warns in the last minute; the expiry dialog (welcome and paid) and the logout page carry a
one-line version; the login page has a **Using an iPhone?** section. The web
app's Help has the same two answers built in, so they show when its API is
unreachable, and the Connect guide and Connect step name the switch.

**Warning before expiry.** `api.json` sends RFC 8908 `seconds-remaining`.
RFC 8908 lets a client suggest the portal near the limit, and Apple says iOS
processes the API, but Apple documents no warning or notification for it, and
none was seen in the 20 Dec iPhone tests (nor did the sheet return at expiry).
So the warning lives in the page: `status.js` changes the message at one
minute left while the status page is open. Note that `api.json` reports
`session-timeout-secs` while the page counts `session-time-left-secs`; the
physical check below confirms that `seconds-remaining` decreases.

The installer writes the RouterOS `api.json` template. With a valid HotSpot DNS
name and certificate, RouterOS advertises its HTTPS `/api` endpoint through DHCP.
It reports the active session's remaining time and directs a captive client to
the local login. The phone controls its system captive-portal window. If that
window closes, reopen **Sign in to network** or open the site's local HTTPS
`/login` from a normal browser.

The policy is 2 to 10 minutes per device every 24 hours, with 1 Mbps upload and 3 Mbps
download. It starts at 10 minutes; the [free-time scripts](../free-time/README.md) can let it follow
the line. Verify each K0/G0 profile uses `trial-uptime-limit=10m` (or a whole number of minutes from `2m` to `10m` while those scripts run) and `trial-uptime-reset=1d`, and that its trial user profile has `session-timeout=10m`, before publishing this copy. A shorter session timeout ends the welcome early whatever the daily limit says. RouterOS trial eligibility is based on
MAC address, not a verified person; it is a small welcome allowance, not paid
entitlement or a stable hardware identifier. The hotspot sees the address the device presents to the access point. iOS may rotate this address on an open network. Keep the welcome trial anonymous, use the presented address for the 24-hour cooldown, and retain the separate trial rate limit. It must not create a cash sale
or paid ledger entry. Paid RADIUS accounting needs its own commissioning.

To reproduce the existing trial on G0 and K0, copy [trial-policy.rsc](trial-policy.rsc)
and set `profileName` to the inspected HotSpot profile. G0 and K0 own their trial
profiles. K1 forwards the guest VLAN to K0. Review any shared trial user profiles,
run the import dry run, and apply in Safe Mode. Compare the previous settings and
the readback before saving. The script requires an existing trial-enabled hotspot
and its dedicated trial user profile.

Generate a private installer with:

```sh
node build-install.mjs EXISTING_DIRECTORY NEW_DIRECTORY HTTPS_PROFILE OUTPUT.rsc
node --test welcome.test.mjs
```

This writes two scripts. Import `OUTPUT-copy.rsc` first: it copies the existing
folder's files one at a time. Then import `OUTPUT.rsc`, which checks the copy,
writes the pages and switches the profile.

### Release installers that find the live folder

For a dated update of an installed site, generate a release instead:

```sh
node build-install.mjs --release 20261221 OUTPUT_DIRECTORY /protected/site-welcome.json
```

The site configuration is required and must name this router's `siteLabel` and
`nasId`: the routers share a login name, so a script cannot tell that it was
built for the other site.

Each script finds the one HotSpot profile whose DNS name is the site's HotSpot
host and reads its live folder. The new folder is the live folder's base name
plus `-pasofi-20261221` (a second release on one day adds a letter, such as
`20261221b`). Nothing changes if the profile is ambiguous, has an HTML override
or already serves that release. The output directory gets pieces of at most 6 KB,
`pasofi-pages-RELEASE-partN-of-M.rsc`, and a folder `single-pages` with the same pages as
files, for G0:

| Piece | What it does |
| --- | --- |
| Part 1 (`-copy`) | Copies the live folder's files one at a time, with two seconds after each (about a minute for 28 files) and up to four tries. It never overwrites, so running it again copies only what is missing. |
| Part 2 (`-check`) | Reads only: every file must be present at its full size. It names the first one that is not. |
| Middle parts | Each writes its pages and reads them back. |
| Last part (`-switch`) | Checks every page and copied file again, prints the one-line undo and switches the profile. |

Import them in order with `/import file-name=... verbose=no`, one per command:

1. Import part 1 and wait for the prompt. Type nothing in that time.
2. Import part 2. Go on only when it says every file is copied. If it names a
   missing file, or part 1 stopped early, wait a minute and import part 1 again.
3. Import each remaining part after the prompt returns.

#### G0's hAP lite (32 MB): do not import the page parts

On 25 December 2026 these imports used up G0's memory and restarted it three
times: once in part 4 of an older set, once in part 2 (which then asked the
router once per file) and once in part 5, right after it had been calm. The old
pages stayed live each time. The check now asks once per folder (0.18 instead of
1.5 seconds for 215 files on a virtual router), but the parts that write pages
are still too heavy there. The switch below then worked without a restart, with
at least 8 MB free throughout.

Before each step, open System > Resources and wait until the CPU load stays
under 20% with at least 7.5 MB free.

1. Import parts 1 and 2 only, as above. In Files, compare the sizes in the new
   folder with the live one.
2. For each page this release changes, open the copy in the **new** folder under
   Files and change its Name, for example to `.../alogin-before.html`. RouterOS
   refuses a name that is already taken.
3. Upload the new page from `single-pages` in Files, one at a time, and wait until it is
   listed at its full size. Then open it and change its Name to `NEW-FOLDER/alogin.html`.
   An upload straight into a folder is refused (403).
4. Compare the two folders again: only the changed pages may differ, and each has the size
   of its file on the computer.
5. Switch with one command, `/ip hotspot profile set PROFILE html-directory=NEW-FOLDER`,
   and read it back. The same command with the old folder is the undo.

For the release with `login.js` (January 2027), steps 2 and 3 are needed for
`pasofi.css`, `status.js`, `login.html`, `flogin.html`, `status.html`, `alogin.html` and
`logout.html`.
`login.js` and `place.js` are new: there is no old copy to rename, so upload them and give them
their names in the new folder. **Do not switch without `login.js`:** the first page would then start the free
time no more by itself. Without `place.js` the first page still works, but nobody can take a place on a
bundle for several phones. The other files only name the stylesheet with its new mark, and can stay.

These pages must be live at **both** sites before the server's switch `PASOFI_PHONES_PER_BUNDLE` is turned
`on`: an older status page does not understand the longer end date and would hide it.

Then switch in the order of the [known phones steps](../known-phones/README.md#install-on-g0).

Never rename or replace a page in the folder that is **live**: until the new one has
its name, phones that open the PasoFi page get "404 Not Found". Always work in the
new folder and switch as in step 5.

**Never run `/file copy` on a whole portal folder.** On RouterOS 7.25.1 it
crashes the file service: the command returns at once, the last file is missing
and within half a minute the log shows "service malfunction" with an automatic
`supout.rif`. The router recovers by itself. K0 (hEX) did this on 28 November,
22 December and twice on 25 December 2026, the last time with nothing else in
the script. The release notes for 7.25.2 and 7.25.3 list no fix.

A virtual router (7.25.1, arm64) that holds K0's file names and sizes shows the
same fault and loses a file on every folder copy. Copying file by file did not
cause it there. Use one to try any change to these scripts before it goes near a
site. Part 1 has not run on K0 or G0 in this form yet, so look for a new
`critical` line in the log after it.

A busy router can also answer "no such item" for a file it has just listed. That
is harmless, and part 1 tries again. If another part stops with it, import that
part again. After a power cut, copied files can be short: part 2 names them one
at a time. Remove the named file and import part 1 again.

The files are new mode-0600 files; existing files are not overwritten.

`place.js`, `login.js` and `status.js` are served without the lines that hold only a comment. That
keeps them under 4,000 bytes, and phones load less. Put what `login.js` has no room for into `place.js`.
`login.html` is as full: it leaves out the tags that HTML does not need (`</head><body>` and two
`</p>`), and with the longest place name it has 4 bytes to spare.
If only `place.js` does not load, the first page still works: a used-up bundle then shows the page itself
instead of the pop-up, and nothing starts by itself.

Browsers keep a router's styles and scripts for a year. Each page therefore names them with
a mark of their contents (`/login.js?v=1a2b3c4d`), which the router ignores and the generator
renews with every change.

A release changes only page files and the profile's `html-directory`: no DNS,
firewall, certificate or service settings (the tests enforce this). Keep router
settings such as the Private Relay DNS block out of page releases, and never add
that block to G0.

### Select the site and verified portal origins

The command above preserves the existing defaults: `Kuwadzana`,
`https://login.pasofi.mobile.onesa.eu` for the router-local HTTPS HotSpot login,
`https://hotspot.pasofi.mobile.onesa.eu` for the hosted captive PasoFi page, and
`https://pasofi.mobile.onesa.eu` for the main PasoFi website. Those defaults are historical
template values, not evidence that either site is ready or that the public app
is reachable before authentication.

For another site or the [dedicated captive customer app](../../../infra/production/HOTSPOT_PORTAL.md),
copy `site-config.example.json` to a local configuration file and replace its
placeholders with the inspected values. Only these four fields are accepted:

| Field | Required value |
| --- | --- |
| `siteLabel` | Required for `--release`. The actual display name, such as `Lawfield Farm`; 1–80 printable characters. HTML and RouterOS template characters are escaped. |
| `hotspotOrigin` | The verified HTTPS DNS origin served by that router's trusted HotSpot certificate. Its hostname must match the existing HotSpot profile. |
| `appOrigin` | The separately qualified HTTPS customer-app origin. For post-welcome access, use the dedicated gateway portal and its reviewed exact-IP policy. |
| `nasId` | Required for `--release`, optional otherwise: this router's NAS UUID in PasoFi network access (lower case). The **Sign in or sign up** and **Reconnect my bundle** links then name this hotspot, so the customer app picks it even when sites share one sign-in host. Omit it to leave the choice to the customer. |

Use canonical lower-case DNS origins, with an optional final `/`. Credentials,
explicit ports, path prefixes, queries, fragments, IP literals and matching
HotSpot/app origins are refused. The generator appends the existing `/login`,
`/status`, `/logout` and `/connect` paths itself. It does not verify DNS ownership,
TLS service reachability or installed certificates. No secrets belong in this
configuration file.

```sh
node build-install.mjs EXISTING_DIRECTORY NEW_DIRECTORY HTTPS_PROFILE OUTPUT.rsc \
  /protected/site-welcome.json
```

The generated pages consistently use the selected site, HotSpot origin and
customer-app origin, including trial POSTs, the expiry redirect, voucher links
and successful-login/logout pages. The installer checks the selected HotSpot
profile's actual DNS name before writing files. Source and destination router
directories must be distinct and non-overlapping, without path traversal. The
local output is a new mode-0600 file; an existing file is not overwritten.

The installer needs a finished copy of the complete current portal folder, checks
it file by file, and verifies each write before switching the supplied profile's
HTML directory. Read back the exact
guest HotSpot profile and active directory on each router. The installer
requires a target that no HotSpot profile uses and an empty HTML override. Preserve the source folder
and restore the profile's original `html-directory` to roll back. Run the import
dry run and use Safe Mode on the router. Retain the site's trial limits,
guest isolation, walled garden and sales controls.

Run the physical check on K1 through K0 and on the confirmed guest path through
G0 with mobile data off. Check `/api` for `captive: false` and decreasing
`seconds-remaining` during the first trial, then `captive: true` at expiry.
Check the visible expiry prompt with the status page open and the local login
with the phone's captive window closed. Open **View bundles** and **Redeem a
voucher**, verify that the dedicated portal and its same-origin API remain
reachable through the scoped walled garden, and confirm ordinary Internet
access stops. Verify repeat-login denial, rate limits and private-network
isolation independently on both sites.
