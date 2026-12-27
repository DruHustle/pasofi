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

The router answers three names with this gateway's address. The gateway reads
only the name at the start of each connection on port 443 and hands these three
on, still encrypted, to the real host of the same name:

| Name | Needed for |
|---|---|
| `auth.onesa.eu` | The sign-in and sign-up pages |
| `cdn.auth0.com` | Their stylesheet and script |
| `onesa.eu` | Their logo |

The browser still checks the real host's own certificate, and the gateway cannot
read or change anything. Every other name, or none, gets the ordinary PasoFi
pages. The names are written in `gateway/vercel-entrypoint.sh`, not in a setting.
Never add a wildcard or `cloudflare-ech.com`, which would open every site behind
Cloudflare. onesa.eu publishes a key with which browsers hide that name behind
`cloudflare-ech.com`; the gateway cannot pass such a connection on, and then all of
`https://onesa.eu` fails, not only the logo. The router entries prevent this for
phones that use the router's DNS, because they answer that question with "none". A
browser with its own encrypted DNS does not see the router's entries at all, so
none of the three names reaches this gateway from it.

**`pasofi.mobile.onesa.eu` is left out on purpose.** Vercel serves it, and Vercel
answers for every site it hosts on a connection opened for one of them. Checked on
27 December 2026: a connection for `pasofi.mobile.onesa.eu` that asked for
`nextjs.org` got that site. Passing the name on would give everyone at a hotspot
free internet. After the free time, customers therefore sign up and sign in on the
PasoFi page of the hotspot, which does everything through this gateway. The PasoFi
website and the installed app work again once the phone is online. The three hosts
in the table refuse a request for another site; the last test checks this against
the real hosts. Repeat it when one of them moves to another provider. To let the
app sign in as well, this gateway would have to answer that name itself, with its
own certificate and only for the app's own requests.

Everything else stays as it was: client addresses, request limits, certificates,
HTTP/2, the port 80 redirect and the health check. One public address can hold
200 passed connections, because a whole site shares one address; all addresses
together can hold 400. A passed connection closes after 60 idle seconds. The memory
and socket limits in `hotspot-portal.compose.yaml` belong to these numbers: with the
earlier 96 MB, 200 phones that stopped reading ended the whole gateway; with these,
450 use about 200 of 512 MB. The send buffer also decides how fast one phone can
download: measured at 220 ms delay, 512 KB gives about 11 Mbit/s and 128 KB only 4.
Change them together and run `signin-passthrough.test.mjs` again. If DNS fails, only the three
names stop working. If one of them ever resolves to this gateway, the connection
ends instead of looping. Visited names and customer addresses are not logged.

Keep these effects in mind:

- The answer from the router applies to every customer at the site, also with a
  bundle. Their traffic to the three hosts then runs through this server, and
  those hosts see this server's address for all sites together. Step 1 below
  prepares the sign-in service for that.
- The pass-through is not limited to the sites, because their addresses are not
  fixed. Watch the sign-in service's limits for this address.
- The gateway certificate must not cover any of the three names. Otherwise a
  browser may send their requests to PasoFi over an open connection.
  `preflight-vercel.mjs` refuses such a certificate.
- The three names share one address at the sites, so none of their own certificates
  may cover another of them either. Do not issue a `*.onesa.eu` certificate for
  onesa.eu while the pass-through is on.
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

3. From another network, check each name through the gateway. All three must
   answer without a certificate error, and `example.com` must fail with one:

   ```sh
   for name in auth.onesa.eu cdn.auth0.com onesa.eu example.com; do
     curl -sS -o /dev/null -w "$name %{http_code}\n" --connect-to "::hotspot.pasofi.mobile.onesa.eu:443" "https://$name/"
   done
   ```

4. Only then add the three names to the routers, one router at a time, with the
   script in [sign-in-access](../../pasofi-routeros/portal/sign-in-access/README.md).
   Its entries are aliases of `hotspot.pasofi.mobile.onesa.eu`. Never enter plain
   addresses by hand: the router would then still pass on onesa.eu's key for hiding
   its name, and `https://onesa.eu` would fail for everyone at the site. On the first
   router, confirm that the key does not come through; the answer must hold no data:

   ```sh
   dig @<router address on the PasoFi Wi-Fi> onesa.eu TYPE65
   ```

   If it still does, leave `onesa.eu` out here and on the routers. Only the logo
   needs it. The existing rule for TCP 443 to the gateway is enough; add no other
   walled garden or firewall rule.
5. Test sign-up and sign-in with an Android phone and an iPhone, with mobile data off
   and the free time over. Confirm that unrelated sites stay blocked.

**Switch off**, in the opposite order: first remove the three DNS entries from
every router and wait until phones have dropped the old answer, then set
`PASOFI_HOTSPOT_SIGNIN_PASSTHROUGH=false` and recreate `gateway`. In the wrong
order, the three names show certificate errors at every site.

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
with generated secrets and local stand-ins for the three hosts. Run that file on
its own with `node --test signin-passthrough.test.mjs`: it then also opens one
connection to each real host to check its certificate. `PASOFI_TEST_OFFLINE=1`
leaves that last check out. None of this proves that a router is set up correctly.
