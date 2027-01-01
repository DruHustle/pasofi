# Dedicated HTTPS entry for captive customers

The Vercel app uses shared CDN IPs. Allowing those entire IPs before hotspot
authentication can also allow unrelated hosted sites. The optional gateway
portal serves the same frontend on the gateway's dedicated public HTTPS IP,
including after a welcome trial expires. It does not enable general Internet
access, change the trial allowance, or qualify a paid connection.

Build web with `VITE_PASOFI_HOTSPOT_PORTAL=1 npm run build`. The output contains a
build marker and uses same-origin `/portal-api/` requests. Mount this immutable
build with `hotspot-portal.compose.yaml` after the existing Vercel overlay; set
`PASOFI_HOTSPOT_WEB_DIR` to its absolute path. Startup refuses missing assets,
a missing marker, or an invalid activation flag. Ordinary Vercel builds and
the default gateway remain unchanged when the overlay is absent.

Use `hotspot.pasofi.mobile.onesa.eu` for the hosted captive PasoFi page and point it at the gateway's dedicated public IP. Use `login.pasofi.mobile.onesa.eu` only for the RouterOS local login; K0's HotSpot DNS must answer that name with its guest interface address. Set `PASOFI_HOTSPOT_PUBLIC_HOST=hotspot.pasofi.mobile.onesa.eu`
and `PASOFI_HOTSPOT_PUBLIC_ORIGIN=https://hotspot.pasofi.mobile.onesa.eu`. Add that
exact HTTPS origin to `PASOFI_PUBLIC_ORIGIN_ALIASES` for identity and prepaid.
Retain the existing canonical origin and aliases. The mounted public
certificate must cover both the canonical Oracle API hostname and the hosted
portal hostname. Nginx now renders both hostnames on its HTTP and HTTPS virtual host
and redirects HTTP to HTTPS on the requested qualified hostname. Validate the served certificate
chain and dedicated-IP ownership before enabling the overlay.
Run `preflight-vercel.mjs` with `PASOFI_HOTSPOT_PORTAL=true`,
`PASOFI_HOTSPOT_PUBLIC_ORIGIN=https://hotspot.pasofi.mobile.onesa.eu`,
`PASOFI_HOTSPOT_PUBLIC_HOST=hotspot.pasofi.mobile.onesa.eu`, and the same assets,
origins and secrets environment before starting Compose. It rejects a missing
origin alias, mismatched certificate or ordinary non-portal build. This does
not verify DNS ownership or replace the live TLS and browser acceptance tests.
This browser origin has its own host-only cookies; it does not inherit a
customer's Vercel session. Normal recovery and explicit account handoff apply.

Managed customer sign-in on the dedicated portal is optional. Pair the portal
overlay with the managed Onesa identity overlay. Register the exact
`https://hotspot.pasofi.mobile.onesa.eu/onesa-callback.html` callback on the
existing PasoFi confidential application and set
`PASOFI_ONESA_HOTSPOT_REDIRECT_URI` to that URL only after qualifying it. Keep the
existing canonical callback and approved PasoFi API audience. The captive build
exposes the callback page and script at exact routes and completes login through
`/portal-api/onesa/complete`. The browser resumes the same Connect, bundles or
voucher screen on the dedicated origin. Staff and native callbacks retain
their original bindings.

The Sign up action requires the Account service to register the fixed
`pasofi-hotspot` customer entry and return to the dedicated portal. Verify the
signup email, original browser return and subsequent product session before
enabling the dedicated callback. From an expired trial, independently test the
browser can reach the exact approved Account and Auth0 origins and their
required assets. Keep unrelated Internet, private addresses and management
ports outside this access. A successful callback alone does not establish the
pre-login network path.

The public portal entry strips caller-supplied proxy identity and uses nginx's
original socket address, even when a forged header was parsed by the shared
real-IP module. The existing private web route allowlist, application roles,
CSRF checks, request limits and secure cookies continue to apply. `/api/` still
requires Vercel's private credential. No credentials are placed in the portal
build, router HTML, URLs or diagnostic output. Unknown, private and secret paths
return 404; this is not an arbitrary forwarding proxy.

After server qualification, permit only TCP 443 to that gateway's dedicated IP
in the hotspot's IP walled garden and the guest forwarding policy. Retain all
private-network and IPv6 blocks and trial expiry. Change the welcome page's
app link to the qualified gateway HTTPS `/connect` URL. Test from an expired,
unauthenticated client: app, bundles and account flow work; unrelated Internet,
private addresses and management ports remain blocked. The router policy
activation and real-device acceptance are separate deployment steps.

Card payment (`js.stripe.com`) is not in the walled garden, so it does not open
before login or after the welcome time ends. Without the pass-through below,
sign-in (`auth.onesa.eu`) does not open either. The portal checks both before it
leaves the page and tells the customer what to do instead. The sign-in check
needs `https://auth.onesa.eu` in the gateway's `connect-src`. Never add either
host to the IP walled garden: their addresses are shared with unrelated sites,
which would open before login too.

## Sign-in after the free time

`PASOFI_HOTSPOT_SIGNIN_PASSTHROUGH=true` lets customers create an account and
sign in when their free time is over. It is off by default, needs the hotspot
portal, and any other value stops the gateway from starting.

The router answers two names with this gateway's address. The gateway reads
only the name at the start of each connection on port 443 and hands these two
on, still encrypted, to the real host of the same name:

| Name | Needed for |
|---|---|
| `auth.onesa.eu` | The sign-in and sign-up pages |
| `cdn.auth0.com` | Their stylesheet and script |

The browser still checks the real host's own certificate, and the gateway cannot
read or change anything. This gateway answers every other name, or none, itself.
The names are written in `gateway/vercel-entrypoint.sh`, not in a setting.
Never add a wildcard or `cloudflare-ech.com`, which would open every site behind
Cloudflare. A browser with its own encrypted DNS does not see the router's entries
at all, so neither name reaches this gateway from it.

**No other name may ever be handed on like this.** Vercel serves many of the Onesa sites,
and Vercel answers for every site it hosts on a connection opened for one of them.
Checked on 27 December 2026: a connection for `pasofi.mobile.onesa.eu` that asked for
`nextjs.org` got that site. Handing the name on would give everyone at a hotspot free
internet. Browsers can also hide the names that Cloudflare serves behind
`cloudflare-ech.com`, and such a connection cannot be handed on. The two hosts in the
table refuse a request for another site; the last test checks this against the real
hosts. Repeat it when one of them moves to another provider. The gateway answers the
Onesa sites itself instead: see [Onesa sites without a bundle](#onesa-sites-without-a-bundle).

Everything else stays as it was: client addresses, request limits, certificates,
HTTP/2, the port 80 redirect and the health check. One public address can hold
200 passed connections, because a whole site shares one address; all addresses
together can hold 400. A passed connection closes after 60 idle seconds. The memory
and socket limits in `hotspot-portal.compose.yaml` belong to these numbers: with the
earlier 96 MB, 200 phones that stopped reading ended the whole gateway; with these,
450 use up to 240 MB. The send buffer also decides how fast one phone can
download: measured at 220 ms delay, 512 KB gives about 11 Mbit/s and 128 KB only 4.
Change them together and run `signin-passthrough.test.mjs` again. If DNS fails, only the two
names stop working. If one of them ever resolves to this gateway, the connection
ends instead of looping. Visited names and customer addresses are not logged.

Keep these effects in mind:

- The answer from the router applies to every customer at the site, also with a
  bundle. Their traffic to the two hosts then runs through this server, and
  those hosts see this server's address for all sites together. Step 1 below
  prepares the sign-in service for that.
- The pass-through is not limited to the sites, because their addresses are not
  fixed. Watch the sign-in service's limits for this address.
- The gateway certificate must not cover either of the two names. Otherwise a
  browser may send their requests to PasoFi over an open connection.
  `preflight-vercel.mjs` refuses such a certificate.
- Both names share this gateway's address at the sites, so neither host's own
  certificate may cover the other name or this portal either.
- As long as the router entries exist, every release and rollback of this gateway
  must keep `PASOFI_HOTSPOT_SIGNIN_PASSTHROUGH=true` and its memory and socket limits.
- An iPhone whose free time ends without a purchase can stop sending anything over
  PasoFi until the customer forgets the network and joins again. Such a phone does
  not reach the sign-in page either.

**Switch on**, in this order:

1. Prepare the sign-in service (Auth0 › Security › Attack Protection › Suspicious
   IP Throttling). It counts failed sign-ins and new accounts for each address, and
   all sites now arrive from this server's address. Write down the current values,
   then raise both so that the busiest day of all sites together fits with room to
   spare. Start with 1,000 failed sign-ins and 500 new accounts a day and adjust
   them to the sites. Keep Brute-force Protection on: it blocks repeated wrong
   passwords for one account from one address. Do not add this server's address to
   an allowlist, because it does not stand for one trusted customer.
2. Confirm that the running gateway uses the nginx version named in
   `compose.yaml`; much older versions refuse the new configuration. Run
   `preflight-vercel.mjs` with `PASOFI_HOTSPOT_SIGNIN_PASSTHROUGH=true`, set the same
   value for Compose and recreate only `gateway`. This interrupts open
   connections for a few seconds. The running container must show the new limits:

   ```sh
   docker inspect --format '{{.HostConfig.Memory}} {{.HostConfig.Sysctls}}' <gateway container>
   ```

3. From another network, check each name through the gateway. Both must
   answer without a certificate error, and `example.com` must fail with one:

   ```sh
   for name in auth.onesa.eu cdn.auth0.com example.com; do
     curl -sS -o /dev/null -w "$name %{http_code}\n" --connect-to "::hotspot.pasofi.mobile.onesa.eu:443" "https://$name/"
   done
   ```

4. Only then add the two names to the routers, one router at a time, with the
   script in [sign-in-access](../../pasofi-routeros/portal/sign-in-access/README.md).
   Its entries are aliases of `hotspot.pasofi.mobile.onesa.eu`. Never enter plain
   addresses by hand: the router would then still pass on the real hosts' other
   records, and an iPhone could follow them to the blocked address. The existing
   rule for TCP 443 to the gateway is enough; add no other walled garden or
   firewall rule.
5. Test sign-up and sign-in with an Android phone and an iPhone, with mobile data off
   and the free time over. Confirm that unrelated sites stay blocked.

**Switch off**, in the opposite order: first remove the two DNS entries from
every router and wait until phones have dropped the old answer, then set
`PASOFI_HOTSPOT_SIGNIN_PASSTHROUGH=false` and recreate `gateway`. In the wrong
order, both names show certificate errors at every site.

## Onesa sites without a bundle

`PASOFI_HOTSPOT_ONESA_SITES=true` lets a phone without a bundle use PasoFi (website,
installed app and staff page) and the other Onesa sites. Every other site stays blocked.
It is off by default, needs the hotspot portal, and any other value stops the gateway
from starting. Switched off, the rendered configuration is exactly the one from before.

The router answers these names with this gateway's address, and the gateway opens the
connection itself with its own certificate. It then fetches the page from the real site:

| Group | Names | Fetched from |
|---|---|---|
| `app` | `pasofi.mobile.onesa.eu` | Pages from Vercel, `/api/` from the private `web` service |
| `others` | `mobile`, `farmer`, `factory`, `drone`, `robot`, `logistics`, `platform` and `security.onesa.eu` | Vercel |
| `others` | `onesa.eu`, `www`, `portal`, `account` and `docs.onesa.eu`, and `mobile-api`, `farmer-api`, `factory-api`, `drone-api`, `robot-api`, `logistics-api`, `platform-api`, `portal-api` and `security-api.onesa.eu` | Cloudflare |

**This is not free internet.** The site that is fetched, its Host and its TLS name are
written out for each name and never come from the request. A request that asks for
another site gets 421, a redirect to another site is left to the phone, and its router
blocks it. The names are written in `gateway/vercel-entrypoint.sh` and in
`vercel-config.mjs`; a test keeps both equal. Never add a wildcard, a staging name or an
internal page such as `portainer` or `it-infrastructure`. Before adding a name, check that
its site fetches nothing for visitors, for example through an open image service:

```sh
curl -sS -o /dev/null -w '%{http_code} %{content_type}\n' 'https://<name>/_next/image?url=https%3A%2F%2Fexample.com%2Fa.png&w=64&q=75'
curl -sS -o /dev/null -w '%{http_code} %{content_type}\n' 'https://<name>/_vercel/image?url=https%3A%2F%2Fexample.com%2Fa.png&w=64&q=75'
```

Neither may return a picture. Checked for all website names on 29 December 2026.

**PasoFi's own API** does not go through Vercel on this way. Vercel would report this
server's address for everyone, and all sites would then share the limits meant for one
customer. The gateway therefore keeps the rules of the Vercel relay itself:

- Only the site's own pages and the app may change anything. The app always names its
  origin. The two printing protocols name none, and the service checks them itself.
- The services see the customer's original address; a caller cannot nominate one.
- The gateway completes one word of `/api/capabilities` for the installed app, which
  otherwise refuses to work. `preflight-vercel.mjs` checks that the service still answers
  with exactly the text that is replaced.
- Every answer is private and never stored.

`PAMOFI_NATIVE_CUSTOMER_ENABLED` in the Vercel project does not reach this way. The switch
here is the off switch for it.

**Certificates.** `PASOFI_ONESA_SITES_TLS_DIR` is the absolute path of a private folder
(mode 0700) with `app.crt` and `app.key`, for `pasofi.mobile.onesa.eu` alone, and
`others.crt` and `others.key` for the 22 other names. Neither may contain a wildcard, a
name of the other group or one of the two sign-in names: a browser may reuse a connection
for every name its certificate covers. If the files of a group are missing, damaged or do
not match, the gateway leaves out that group and starts without it. Its log then
contains `Onesa sites group`. The hotspot page, the API, payments and sign-in never
depend on these files. nginx reads them only at the start, so recreate `gateway` after a
renewal.

An expired or missing certificate shows an error on every phone at the sites, also with a
bundle, for as long as the router entries exist. Watch the expiry dates and that log line.

**What still does not work without a bundle:** card payment, because Stripe and the
customer's bank use addresses that cannot be listed; the app stores; map pictures;
and pages that lead to other companies. `security.onesa.eu` asks for a Vercel sign-in and
opens only with internet access. Cash codes, vouchers, account pages and usage work.

**Limits.** One public address can hold 240 requests for PasoFi pages at once, enough for
30 phones that open a page at the same moment, and all addresses together 360. The other
sites have 160 and 240 of their own, so they cannot take
the places of PasoFi. A further request gets 429. PasoFi's API has no such limit here; the
services keep theirs. One phone has at most 8 requests open at once and asks for the rest
of a page afterwards. Uploads to the other sites may have 25 MB, to PasoFi 32 KB. An answer
may pause for 60 seconds, for example in a chat. Uploads and answers flow through and are
not stored. WebSocket is not passed on. The numbers belong to the memory and socket limits in `hotspot-portal.compose.yaml`.
Measured with every limit of this gateway reached at once (600 waiting requests here, 400
passed sign-in connections and 60 app downloads): up to 530 of 1024 MB. Change them together and
run `onesa-sites.test.mjs` again.

Keep these effects in mind:

- The answer from the router applies to every customer at the site, also with a bundle.
  Their visits to these names then run through this server, and the sites see this
  server's address for everyone.
- If Vercel or Cloudflare fails or slows this address down, only the pages of these names
  fail. The hotspot page and PasoFi's API keep working. The gateway finds the sites again
  by itself within about half a minute.
- If one of these names ever resolves to this gateway, the request ends with 508 instead of
  looping. A private machine in between has no trusted certificate and receives nothing.
- A browser with its own encrypted DNS does not see the router's entries, so these names
  stay blocked for it without a bundle.
- Visited names and customer addresses are not logged. For the same reason the log shows a
  failure of one site only if its name cannot be found; use the check below.
- As long as the router entries exist, every release and rollback of this gateway must keep
  the switch, the two templates and the certificate folder.

**Switch on**, in this order:

1. Issue both certificates and set up their renewal, as described in
   [onesa-sites-certificate](../onesa-sites-certificate/README.md).
2. Run `preflight-vercel.mjs` with `PASOFI_HOTSPOT_ONESA_SITES=true` and
   `PASOFI_ONESA_SITES_TLS_DIR`, set the same values for Compose and recreate only
   `gateway`. Leave `PASOFI_HOTSPOT_SIGNIN_PASSTHROUGH=true` as it is. The log must not
   contain `Onesa sites group`. If the server's own Compose files do not take the gateway from
   `hotspot-portal.compose.yaml`, first add its three read-only mounts there: the two
   `onesa-*.conf.template` files and the certificate folder. Without the two templates and
   with the switch on, the whole gateway does not start.
3. From another network, check every name through the gateway. Each must answer without a
   certificate error, and no line may show 000, 421, 502 or 504. The API names may answer
   404 or 401 on this address:

   ```sh
   node --input-type=module -e "import { onesaAppSite, onesaOtherSites } from './pasofi-backend/infra/production/vercel-config.mjs'; console.log([onesaAppSite, ...onesaOtherSites].join('\n'))" |
   while read -r name; do
     curl -sS -o /dev/null -w "$name %{http_code}\n" --connect-to "::hotspot.pasofi.mobile.onesa.eu:443" "https://$name/"
   done
   ```

   Then check the API as a browser and as the app, and that another site is refused.
   Expected: `"mobileCookies":false`, then `"mobileCookies":true,"nativeCustomerApiVersion":1`,
   then 421:

   ```sh
   gateway() { curl -sS --connect-to ::hotspot.pasofi.mobile.onesa.eu:443 "$@"; }
   gateway https://pasofi.mobile.onesa.eu/api/capabilities
   gateway -H 'X-PasoFi-Native-Customer: 1' -H 'Origin: https://pasofi.mobile.onesa.eu' https://pasofi.mobile.onesa.eu/api/capabilities
   gateway -o /dev/null -w '%{http_code}\n' -H 'Host: example.com' https://farmer.onesa.eu/
   ```

   On the server, `sudo pasofi-onesa-sites-check` checks all names as well. Once it passes,
   switch on its daily run: `sudo systemctl enable --now pasofi-onesa-sites-check.timer`.

4. Only then add the names to the routers with the
   [router scripts](../../pasofi-routeros/portal/onesa-access/README.md), one router at a
   time and PasoFi first. The entries are aliases of `hotspot.pasofi.mobile.onesa.eu`, like
   those for sign-in. Wait five minutes, then test an iPhone and an Android phone without a
   bundle and with mobile data off: website, installed app and staff page. Confirm that
   unrelated sites stay blocked. Then add the other names.

**Switch off**, in the opposite order: first remove the entries of these names from every
router and wait at least five minutes, then set `PASOFI_HOTSPOT_ONESA_SITES=false` and
recreate `gateway`. In the wrong order, all these names show certificate errors at every
site. The sign-in entries and their switch stay as they are.

## App download after the free time

Set `PASOFI_APP_DOWNLOADS_DIR` to the absolute path of a folder that holds only
`pasofi-<version>.apk` files, for example `pasofi-1.4.0.apk`, readable by everyone.
The gateway mounts it read-only and serves each file at
`https://hotspot.pasofi.mobile.onesa.eu/downloads/pasofi-<version>.apk`. This works
without the sign-in pass-through. Keep the folder outside the release directories
so that a later release does not remove it.

Phones keep a downloaded file for a year. Never replace a published file; add a
new version instead, copying it under another name outside the folder first and
then moving it in. Use only the signed release build. Without the folder, and for
every other path under `/downloads/`, the answer is 404. Recreate `gateway` after
setting or removing the folder; new files in it need no restart. The iPhone app
can come only from Apple. One public address can download the app 20 times at once,
all addresses together 60 times; a further phone is asked to try again later (429).

## Qualification

`run-vercel-lab.mjs` first qualifies the original split deployment, then builds
and enables the portal against the same isolated real services. Its additional
checks cover trusted TLS and assets, API privacy, CSRF, idempotent creation,
host-only secure cookies, staff isolation, forged-header rate limits and logout.
The lab uses a new owned database volume and generated credentials, never
production data. It is not evidence of physical hotspot commissioning.

The lab repeats the portal checks with the sign-in pass-through switched on. It
then runs `signin-passthrough.test.mjs`, which starts the real gateway container
with generated secrets and local stand-ins for the two hosts. Run that file on
its own with `node --test signin-passthrough.test.mjs`: it then also opens one
connection to each real host to check its certificate. `PASOFI_TEST_OFFLINE=1`
leaves that last check out. `onesa-sites.test.mjs` does the same for the Onesa sites: fixed
names, attempts to reach another site, the direct API, certificates, loops, uploads and
memory. Its last test makes one request to each of three real sites. None of this proves
that a router is set up correctly.
