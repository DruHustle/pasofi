# iPhone Wi-Fi flows

An iPhone on PasoFi Wi-Fi uses two separate browsers. Each has its own cookies:

- **The Wi-Fi sign-in window** (Apple's captive sheet). It opens when the phone joins and shows the router's pages.
- **Safari.**

## Why a bundle can end up "missing"

Seen at G0 on 21 Dec 2026:

1. During the free minutes, iOS treats the network as online, so every PasoFi link in the sign-in window ("View bundles", "Redeem a voucher") opens in **Safari**.
2. The customer buys or redeems there. Their guest session cookie is saved in Safari.
3. After the welcome ends, the router's button (then **Reconnect my bundle**, now **Sign in or sign up**) opens inside the sign-in window. That window has never seen the Safari cookie, so My WiFi shows "Sign in".

Before this change the only way back took eight steps. You closed the window, chose Use Without Internet, opened Safari and went to Usage. Then you tapped Connect to a hotspot, picked the location, tapped Connect to Wi-Fi and tapped Connect now.

## What PasoFi does now

**The router's links name the hotspot.** For a site whose `nasId` is configured, `build-install.mjs` adds the hotspot id to every link from the router into the app. That covers bundles, voucher and reconnect:

- `/connect#bundles?nas=<id>`
- `/connect#voucher?nas=<id>`
- `/connect#wifi?reconnect=1&via=<router host>&nas=<id>`

The id travels in the fragment, so it never reaches a server. When the app opens one of these links, `hotspot-hint.ts` does the following:

- It reads the id once and removes it from the address bar.
- It keeps `{nas, at}` in that browser's `localStorage` for 48 hours.
- When the router confirms a connection, it updates the hint from the server's session record.

**The id is only a hint, never trusted on its own:**

- It is used only if it names a hotspot in the current `/api/network/sites` list.
- It is shown by name before use, except in the one case below.
- It cannot authorize anything. The network service checks every credential request, and the router's RADIUS sign-in binds the credential to the real hotspot.
- It holds no customer, device address, session or credential.
- Session secrets stay out of URLs and `localStorage`; see `session.ts`.

**After a voucher is redeemed the phone connects without another tap**, on iPhone and Android:

- The website signs in at a named hotspot by itself within 15 minutes of a router link opened in the same browser (`pasofi.hotspotLinked.v1`, shared by its tabs). The 48-hour hint never starts it.
- Without such a link, for example after scanning a printed voucher with the phone's camera, the page says **Not connected yet** and shows one large **Connect now** button. On the hotspot's own website that button leads through the router's page (`/status#connect`), which knows the hotspot; the main website asks where the phone is.
- `router-reachability.ts` first asks the router for a small file under `login.pasofi.mobile.onesa.eu`. Away from a hotspot that name leads to the public server, whose certificate does not cover it, and leaving the page would show a security warning. If the router is not reached, the page stays and says what to do. A router that is only slow is still tried.
- That request needs the name in `connect-src` in `web/vercel.json`, `web/nginx.conf` and `gateway/vercel.conf.template`.
- The app reads the hotspot's id from the router's own public `/status` page (`PasoFiHotspot.nearby`), so it needs no link and no earlier visit.
- An attempt goes on for 150 seconds. It waits while an earlier connection is still open, which takes a little over two minutes after a power cut, and asks again after a lost answer. **Connect now** stays available after it.

**In Safari:**

- **My WiFi** preselects the hotspot, with the note "Chosen from the PasoFi Wi-Fi this phone joined."
- **Connect to Wi-Fi** there prepares the credential and submits the router form in one tap, and Cancel stays available.
- Without a hint, the customer chooses the hotspot first.
- The router form carries `dst`, the address of Usage on the same website. Router pages that know it lead there once the phone is online; they accept only the hotspot's own website and show their status page otherwise.
- My WiFi opens from **Connect to Wi-Fi** on Home, and by itself after a bundle is bought or redeemed. Usage shows only the data and time left; it has no connection controls.

**In the iPhone Wi-Fi window, signed out on My WiFi:** a card reads "Bought or redeemed in Safari? Reconnect there." It gives three steps and a **Copy link for Safari** button. The copied link is the reconnect link with the router host and hotspot id only. In Safari it signs the phone in automatically, using Safari's own cookie. If the clipboard is blocked, the link is shown for manual copying. Members can still sign in inside the window, as before.

**In a window that has never had a bundle,** the first line on My WiFi reads "Had a bundle on this phone? Enter your voucher code to get it back." The website sends the code with `reopen: true`. When a guest without an account redeemed it earlier, that guest is opened in this window and the empty one ends. The page then reads the session again before anything else and drops what belonged to the empty guest. The installed app cannot do this; its bundles stay in the app. With a bundle for several phones the next phone joins the same way, and the phones that already use the bundle stay online ([several phones per bundle](../pasofi-backend/docs/SEVERAL_PHONES_PER_BUNDLE.md)).

## The customer flow

**Bought or redeemed in Safari, and the welcome time has ended:**

1. In the Wi-Fi window, tap **Sign in or sign up**, then **Copy link for Safari**.
2. Tap **Cancel**, then **Use Without Internet**.
3. In Safari, touch and hold the address bar, then tap **Paste and Go**. PasoFi connects the phone.

iOS remembers **Use Without Internet**: it switches off **Auto-Login** for PasoFi, so the Wi-Fi window no longer opens by itself on later visits. Joining still works. The customer opens PasoFi in Safari, or taps **Open Portal Page** in Settings › Wi-Fi › PasoFi, where they can also switch Auto-Login back on. Seen on a real iPhone at Kuwadzana on 22 December 2026.

Or, with the PasoFi page still open in Safari: on **Home**, tap **Connect to Wi-Fi**, then **Connect to Wi-Fi** again on My WiFi.

**Customers with an account** can sign in inside the Wi-Fi window and reconnect there. After the free time this needs the prepared [sign-in access](../pasofi-backend/pasofi-routeros/portal/sign-in-access/README.md); without it, the page says that sign-in needs internet.

## Options not chosen

- **A handoff code from Safari into the Wi-Fi window.** It takes more steps, because the customer must leave the window and come back. iOS may close the window when you leave it. It would also give a 30-day session to a window that throws away its cookies. Safari already holds the bundle and can sign the phone in itself.
- **Detecting the site from the request's address.** Customer traffic leaves each site through Starlink's CGNAT. Those addresses are shared with other subscribers and change, so they cannot identify a PasoFi site.

## Still to check on a real iPhone

- **Router release.** The bundle and voucher links carry the hotspot id only after the next router page release from `build-install.mjs`. Until then, only Reconnect links carry it, and Safari learns the site from them or from a confirmed connection.
- **The Wi-Fi window itself.** Check that **Copy link for Safari** reaches the clipboard. Check that Cancel → Use Without Internet keeps the phone on PasoFi, and that Paste and Go then reconnects.
- **Connecting in Safari during welcome time.** RouterOS ignores a bundle sign-in while the welcome is running. The router pages now end the welcome and sign in once more (see [Connecting a bundle during welcome time](../pasofi-backend/pasofi-routeros/portal/welcome/README.md#connecting-a-bundle-during-welcome-time)). Proven on a virtual router; check it once on a real iPhone after the next router page install.
- **Connecting after a voucher.** Redeem one in Safari and one in the app at each site, and once with iCloud Private Relay on. The router was replaced by a stand-in in every check so far.
- **The mobile app.** The app is not a captive window and no router page links into it, so it has no Safari step. It remembers the hotspot of its last confirmed connection and signs in on its own sheet. Check **Connect to Wi-Fi** and **Move my Wi-Fi to this phone** on a real iPhone at each site, and with a bundle for several phones **Connect this phone** on the second one.
