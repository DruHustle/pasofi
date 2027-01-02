# Known phones: back online without a page

A phone with a running bundle comes back online by itself after a dropout, a power cut or
a closed browser window. The router asks PasoFi about each phone by its Wi-Fi address as
soon as the phone appears. PasoFi answers yes only for a phone that used its bundle at this
site before, and says why if not (see [the first page](../welcome/README.md#what-the-first-page-does)).
The router itself knows nothing: without an answer, or with its site's switch on the server
off, every phone is treated as today.

`known-phones-on.rsc` changes three settings:

| Setting | Before | After |
|---|---|---|
| Sign-in methods of the guest HotSpot profile | `login-by=https,trial` | `login-by=mac,https,trial`, `mac-auth-mode=mac-as-username`, empty `mac-auth-password` |
| `on-logout` of the user profiles `default` and the one for free time | empty | One second after a session ends, the router forgets that phone. So it asks again about a phone that is still there. Not after Disconnect, and not when a bundle sign-in ends the free time: that sign-in is already on its way. |
| Up-script of the Netwatch entry that re-binds RADIUS | Re-binds RADIUS | The same, and then five times in five minutes (at once and after 45, 120, 210 and 300 seconds) the router forgets the phones that are waiting. They joined while the line was away, when nobody could answer. Five times, because after a long cut a slow router needs more than two minutes to end the old connections of a bundle that several phones use. |

Phones that are online are never touched. The scripts write no files, open nothing in the
firewall or the walled garden and restart nothing. Never add `http-pap` or `cookie` to the
methods: the first would serve the sign-in page without HTTPS, the second would let a
router decide by itself.

**What this means for security.** The Wi-Fi has no password, and a Wi-Fi address can be
copied. Somebody at the site who copies the address of a phone that is away can use that
phone's bundle until its owner is back. Such a phone counts as one of the one to five phones
that the bundle allows at once, like the phone whose address it is. The address opens no
account, shows no name and buys nothing. Disconnect stops only the return by itself: on the
router's page, whoever holds the address can still tap **Connect**, **Start my next
bundle** if the customer has an unused one, or **Move my Wi-Fi to this phone** if all places are
taken. It ends when somebody signs out on that phone, when nobody is signed in with that bundle
any more, when another customer's bundle is used on that phone, when the account is deleted, or
after 30 days without a connection. A bundle for one phone knows only the latest phone, a bundle
for more the latest ten at each site. A switch on the server turns it off without touching a
router.

## The switch on the server

Each site has its own. A change works only after that site's RADIUS listener is recreated; a
restart keeps the old value.

| Site | Setting | Then recreate |
|---|---|---|
| Kuwadzana (K0) | `PASOFI_KNOWN_PHONES` | `radius-api` |
| Goromonzi (G0) | `PASOFI_RADIUS_SITE02_KNOWN_PHONES` | `radius-api-site02` |

**Change it only in a quiet hour.** The listener is away for a few seconds while it is
recreated. Nobody who is online is cut off, but a correct sign-in in that moment is refused; the
second try works. A phone that drops out in that very second does not come back by itself,
because the router asks only once about it. It is online again when its sign-in page is opened. If
the page was open in that second, it may say "Not connected yet.", and connects within half a minute.

**In an emergency set both to `off`.** From then on nobody new gets in by address. Phones that
are already online that way stay until their connection ends, at most a day. If [several phones per
bundle](../../../docs/SEVERAL_PHONES_PER_BUNDLE.md#the-switch) are `on`, switch those off next:
otherwise nobody can move a full bundle to another phone.

## The order at a site

This is a part of [the one order of the release](../../../local-tools/manual%20deployment/RELEASE_DEPLOY.md#one-order-for-the-release-of-january-2027),
which also says when the other site and several phones per bundle follow. At one site:

1. The server and the website of the release. FreeRADIUS (`radius`, and `radius-site02` for the
   second site) reads its rules only when it starts. Recreate it too, if the release left it running:
   the older rules cannot pass on a question by address.
2. `learn`, **for some days**. PasoFi remembers a phone only at an ordinary sign-in while
   the switch is `learn` or `on`. A customer who signed in before that is unknown at the first
   dropout and gets the page with the free time. A few days cover most running bundles.
3. The router settings below and the new pages.
4. `on`, after the same days of `learn`, in a quiet hour.

Customers who are still unknown then lose nothing: **I have a bundle** on the first page, or the code of
their voucher, brings the bundle back. When the free minutes are used up, the same button is called
**Sign in or sign up**. After that one sign-in the phone is known.

Do steps 3 and 4 in a quiet hour and tell the agents beforehand:

- If an English page "Internet hotspot" appears, go back and sign in again
  ([why](#good-to-know)). The settings make the router forget its waiting phones, so this can
  happen in the first five minutes after the import.
- If something is refused, try once more after a few seconds.

## Before you start

1. The server and the website of this release are live, and [this site's
   switch](#the-switch-on-the-server) has been on `learn` [for some days](#the-order-at-a-site). With an older server nothing breaks: every question is refused.
2. The [new pages](../welcome/README.md) are in their new folder on this router. They are
   switched on **after** these settings.
3. `/radius print` shows `timeout=3s` for the PasoFi entry. PasoFi holds a refusal back for
   a second, so a shorter time would lose the reason. The script checks this.

One router at a time: K0 first, G0 after at least two quiet days.

## Install on K0

The owner is signed in to WebFig. Import nothing on K1: its phones are K0's guests.

1. **Save the settings (K0 only).** In the terminal:

   ```
   /system backup save name=pfi-k0-before-known-phones dont-encrypt=yes
   ```

   Download the file under Files.
2. Upload `known-phones-on.rsc` under Files.
3. In the terminal, say which router this is, and run the script:

   ```
   :global pasofiRouter "K0"
   /import file-name=known-phones-on.rsc verbose=no
   ```

   It prints the old values (`Before: …`) and ends with
   `Done: K0 asks PasoFi about phones by their address`. Keep what it printed.
4. Switch to the new page folder, as described in the
   [page release](../welcome/README.md#release-installers-that-find-the-live-folder).
5. Wait at least one minute before anything can cut the power. RouterOS needs that time to
   store the change.
6. **Set [the switch](#the-switch-on-the-server) for K0 to `on`** and recreate `radius-api`. With
   `learn` every question is still refused, so the check would fail.
7. Do the [check](#check) below.

**If an earlier version of this script is installed,** run this one the same way. It replaces
its own lines in the Netwatch text, which forgot the waiting phones only three times, and leaves
the rest as it is. `Before: Netwatch up-script:` shows the old lines.

If the message starts with `Nothing changed`, it names the one thing that is not as
expected, and nothing was written. If it starts with `Not finished`, run
`known-phones-off.rsc`.

## Install on G0

The hAP lite has 32 MB. **Never on G0:** `/system backup save`, `/export`, or several steps
at once. Before each step open System › Resources and wait for a CPU load under 20% and at
least 7.5 MB of free memory.

1. Write down the old values. In the terminal, one command at a time:

   ```
   :put [/ip hotspot profile get [find where dns-name="login.pasofi.mobile.onesa.eu"] login-by]
   :put [/tool netwatch get [find where comment~"re-bind G0 RADIUS"] up-script]
   ```

2. Upload `known-phones-on.rsc` under Files: this one file and nothing else.
3. In the terminal:

   ```
   :global pasofiRouter "G0"
   /import file-name=known-phones-on.rsc verbose=no
   ```

   It ends with `Done: G0 asks PasoFi about phones by their address`.
4. Switch to the new page folder. Wait a minute.
5. **Set [the switch](#the-switch-on-the-server) for G0 to `on`** and recreate `radius-api-site02`.
6. Do the check, and look at the free memory again after ten minutes and after a busy hour.

## Check

The site's switch is `on`. Take one Android phone and one iPhone, mobile data off:

1. **Online by itself.** Connect with a small bundle. Turn Wi-Fi off for three minutes, and
   on again. The phone is online without any page. `/ip hotspot active print` shows it with
   its address as the user name.
2. **Disconnect stays disconnected.** Tap Disconnect on the router's page, then join again.
   The page says "Your bundle is waiting." Tap Connect.
3. **Used up.** Use a small bundle up. Open the first page again. "Your bundle is used up"
   appears, and free time does not start by itself.
4. **A new phone** sees the first page and gets its free time, about two seconds later than
   before.
5. **Power cut** (K0, with the owner there): pull the plug for a minute. When the line is
   back, the phone is online again within about two minutes, without a page. With a bundle for
   several phones that were all online, it can take up to five.

On a computer, `/log print where topics~"hotspot"` shows who signed in by `mac`. Keep such a
log private: it contains addresses of phones.

## Good to know

**RouterOS's plain login page ("Internet hotspot - Log in").** When the router forgets a
phone, it also drops a sign-in of that phone that is waiting for PasoFi's answer just then.
PasoFi's first page asks again by itself. A customer who signs in on the website in that very
second sees RouterOS's own page instead: go back and tap Connect once more. There are two
such moments:

- five times in the first five minutes after the line was away or these settings were installed, and
- in the first second after the server ended a connection, for example with **Move my Wi-Fi to
  this phone** on the phone that is online itself. On the virtual router a sign-in up to 0.8
  seconds after that end met the page 4 times out of 4, and from 1 second on never. The website
  normally needs longer, because PasoFi has to close the old connection first.

**A website sign-in on a phone that is already online by its address.** The page ends that
connection and signs in again. For up to 1.5 seconds after it RouterOS refuses every sign-in
of that phone with "configuration error (IP … does not have to log in)" and does not even ask
PasoFi. So `logout.html` waits three seconds there. If the second sign-in is refused all the
same, the first page asks once for the phone's own bundle, and the phone does not stay offline.

**A phone that comes back in the very moment in which the router forgets it.** One second after a
connection ended, the router forgets the phone. If its question to PasoFi is on the way just then,
the answer is thrown away (router log: "login failed: host is removed"), and the router does not ask
again by itself. The phone is online as soon as its sign-in page opens, which phones do by themselves.

**Connections from before these settings.** They do not run the new `on-logout`. If PasoFi ends such a
connection, the phone needs its sign-in page once. After a real loss of Wi-Fi it comes back by itself.
This is over within a day, because no connection lasts longer.

## Undo

The quickest way needs no router: set [the switch on the server](#the-switch-on-the-server)
to `off`, for each site that is to stop. If several phones per bundle are on, [switch those
off too](../../../local-tools/manual%20deployment/RELEASE_DEPLOY.md#way-back). To take a router's settings back as well, upload
`known-phones-off.rsc`, then:

```
:global pasofiRouter "K0"
/import file-name=known-phones-off.rsc verbose=no
```

On G0 say `:global pasofiRouter "G0"`. The script sets `login-by=https,trial`, empties the
two `on-logout` texts and cuts exactly its own lines from the Netwatch text. Nobody is cut
off. The new pages can stay: without these settings they still ask once, and work with an
older server too. To bring the old pages back, switch to the old folder.

Connections that were opened by address end by themselves within a day. Before an **older
server version** goes live, all of them must be closed: that version looks for a user name
it does not know.

## Tested

On 1 January 2027 on a virtual router with RouterOS 7.25.1, K0's names and a stand-in for
the RADIUS server, with phones that are made up too:

- Both scripts, each twice; the undo brings every setting back exactly. All refusals:
  no router named, the other router named, another `on-logout` script in the way, a RADIUS
  time under 3 seconds, no Netwatch entry. None of them changed anything.
- A known phone was online without a page 2.0 seconds after its first web request, and its
  request got its answer. After three seconds without radio it was still online.
- Disconnect, then join again: the page said that the bundle waits, and Connect worked.
- Data used up, and time over: the router sent its final report first, asked again after
  that, and was refused. A phone whose session the server ended and accepted again was
  back after 1.6 seconds without a page.
- A website sign-in during the free time, also while the server needed 1.5 seconds to
  answer. An earlier form of the `on-logout` script, which also forgot the phone after a
  "user request", broke exactly this sign-in: the customer saw RouterOS's own page.
- A power cut with a line that comes back 57 seconds after the router: the phone was online
  62 seconds after the line was back, without a page. When the server kept saying "wait" for longer,
  the third removal did it, two minutes after the line was back.
- The same scripts with G0's names, and K0's name said at G0: refused, nothing changed.
- The older pages with these settings: a known phone is online, a new phone gets its free time.
- This version over the older one, twice, the undo twice, and this version on a router without
  it: the same text each time, with the lines of the re-bind as they were. After a loss of the
  line a waiting phone was forgotten at 4, 50, 125, 215 and 304 seconds, and a line that went
  twice more in that time did no harm.
- `take-<address>` and the answers `PF:phones=3`, `PF:wait`, `PF:code` and
  `PF:ends=…;phones=3`: each reached the page exactly as the server had sent it.
- Time until the free time of a new phone starts, five runs each:

  | Pages | Settings | From joining to free time |
  |---|---|---|
  | Old | Old | 2.3 to 2.7 s |
  | New | Old | 4.4 to 4.8 s |
  | New | Known phones | 4.4 to 4.8 s |

  In Chromium, which also has to draw the page, 3.0 to 3.7 and 5.2 to 5.9 seconds. Two seconds of
  this are RouterOS, which holds every refusal back. When PasoFi holds its refusal back for a
  second at the same time, nothing is added (one run of three took 6.0 s). A new phone whose
  first page is loaded twice needs about two seconds more.

Not yet on K0 or G0, not with a real phone, and not together with the real server.
`node --test known-phones.test.mjs` checks the scripts themselves.
