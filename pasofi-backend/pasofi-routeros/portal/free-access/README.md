# Onesa access without a purchased bundle

`onesa-hosts.json` is a review inventory of exact names. It is **not an applied
RouterOS configuration**, a complete dependency list, or a record of physical
acceptance. No tool consumes it to enable traffic. Both K0 and G0 need their own
inspected configuration and guest-device result before deployment.

## What a phone reaches after the free minutes

| Destination | State on 29 December 2026 |
| --- | --- |
| The router's own pages and the PasoFi portal `hotspot.pasofi.mobile.onesa.eu` | Reachable at both sites: the walled garden lets guests open TCP 443 to the gateway address. |
| Sign-in and sign-up on the PasoFi portal | Installed at both sites since 28 December 2026: the gateway hands two names on, and [two small scripts](../sign-in-access/README.md) lead those names to it. |
| The PasoFi website `pasofi.mobile.onesa.eu`, the installed app and the staff page | Prepared, not installed: the gateway answers the name itself with its own certificate, and [step 1 of the Onesa access](../onesa-access/README.md) leads it there. Blocked until then. |
| The other Onesa sites and the addresses their apps use, 22 names | Prepared, not installed: the same way, [step 2](../onesa-access/README.md). Blocked until then. |
| The Android app as a file | Prepared, not published: the portal can serve it. See [app downloads](#app-downloads-are-a-separate-policy-decision). |
| Card payment, the app stores and every other website | Blocked. |

None of these sites is opened by its own address, because Vercel and Cloudflare share
those addresses with unrelated sites. The gateway fetches each page only from the real
site of the same name, so no entry leads to another website.

General Internet access must still end at expiry. Keep the
existing trial policy (2 to 10 minutes per device every 24 hours), trial rate limits, customer isolation,
trusted HTTPS, RADIUS quotas and accounting separate from this allowance.

## Existing browser path

The [local welcome pages](../welcome/README.md) use local assets and link to
bundles and voucher redemption even after trial expiry. A customer can use the
browser without installing the app. The [dedicated HTTPS portal](../../../infra/production/HOTSPOT_PORTAL.md)
serves the customer app and `/portal-api` on the existing dedicated gateway,
avoiding an unrestricted shared-CDN IP allowance. Cash sale without prior customer
pairing, voucher redemption and actual hotspot admission remain separate
application/operational steps; this inventory does not change their rules.

The installed mobile client uses its compiled canonical customer origin,
`pasofi.mobile.onesa.eu`. Until step 1 of the [Onesa access](../onesa-access/README.md)
is installed, the app cannot sign in or load anything without a bundle, and its
customers use the portal first. After that it works before a purchase too.

## Inventory boundaries

- The company product page publicly links eight of the `publicWebsiteHosts`.
  The canonical Smart Factory and Smart Logistics repositories document the two
  additional website origins. The others come from the reviewed list in
  `infra/production/vercel-config.mjs`. These sources identify the websites; they do not
  establish destination availability or all of their dependencies.
- Customer registration/identity and the dedicated portal are separately listed
  because the existing PasoFi flow uses them. The sign-in and sign-up pages load
  only from `auth.onesa.eu` and `cdn.auth0.com`, and their tab icon from `onesa.eu`
  (observed 27 December 2026). Observe a changed flow again before proposing additional exact hosts.
- The two historical website aliases need their canonical redirects tested.
  Router-local names must match the site's actual DNS and trusted certificate;
  they must not be treated as public management access.
- `notClientAllowances` records an existing server upstream rather than a new
  anonymous API destination. Existing application authorization stays enforced on
  every approved website, including its private/account pages.
- Analytics, arbitrary external links and broad Vercel/Cloudflare address ranges
  are not automatically required. The owner's requested access to PasoFi and the
  Onesa websites is a list of 23 exact names (`sitesWithoutBundle`), never an
  `*.onesa.eu` policy: that would also open internal and staging pages. Do not
  substitute shared-provider/vendor wildcards, unreviewed names, or entire CDN
  address ranges for an unidentified dependency.
- The public pages of these sites work without any other host; only the sign-in of
  `account.onesa.eu` also needs `cdn.auth0.com` (observed 29 December 2026 without
  signing in). `security.onesa.eu` is private and sends visitors to `vercel.com`.
  Visitor statistics, map tiles, card payment and links to other websites stay
  blocked without a bundle.

## Site validation before a plan is generated

1. Collect a fresh authenticated read-only baseline using the approved management
   connection. Bind model/version/identity and private serial to K0 or G0. Record
   the actual guest interface, single HotSpot/profile, current directory, login
   name/certificate, trial settings, exact walled-garden rules/counters, guest
   forwarding/IPv6/FastTrack controls, and working management recovery path.
   Keep private topology, customer identifiers and raw configuration out of Git.
2. Verify the dedicated portal's DNS, dedicated IP ownership, trusted TLS and
   deployed portal build marker. Qualify assets and same-origin API from an
   expired guest, not only from the Oracle host or public Internet.
3. Prepare a private site-specific diff containing only reviewed endpoint rules
   for that HotSpot. Preserve unrelated rules and the old portal directory.
   Include exact before-state checks, a tagged rollback and bounded counters.
   A changed baseline, an unrecognized rule or missing recovery path blocks the
   import; do not reset the router or move a management bridge.
4. Current MikroTik guidance documents HTTPS matching by hostname only. Adding
   `path` or `method` does not constrain HTTPS traffic. IP-walled-garden
   `dst-host` creates dynamic address rules, so an exact hostname in that menu
   does not isolate unrelated tenants on a shared address. On K0 and G0
   host-name rules do not work at all: RouterOS marks them "not allowed by
   device-mode", and the device mode stays as it is. Only an exact address of
   our own can be allowed, which is why other names go through the gateway.
5. Review the prepared exact diff under the existing physical-router deployment
   process. The inventory itself authorizes no router import, paid service,
   certificate bypass or network isolation change.

## Required customer-device evidence

Test the independently verified K1-through-K0 guest path and G0's actual customer
path, with cellular data off. Record model/OS and sanitized source/configuration
hashes; do not retain credentials or customer MAC addresses in public artifacts.

| Stage | Required observation |
| --- | --- |
| Before first trial | Trusted local portal opens and selected approved Onesa pages/assets load without paid access. |
| During welcome | Router-reported remaining time decreases; existing trial rate limits remain; no paid entitlement is created by the trial. |
| After the free minutes | Ordinary Internet is denied; local login and dedicated portal/catalogue/voucher screens still load. Repeat trial remains subject to the existing cooldown. |
| Customer account | After the [sign-in access](../sign-in-access/README.md) is installed, registration/sign-in/recovery works with the free time over, retaining normal identity/session controls. No synthetic account result stands in for the real browser path. |
| Cash recovery | In a separately authorized supervised sale, the customer without an installed app can receive and redeem the issued voucher through the available portal. Purchase, redemption and actual network admission are recorded separately. |
| Isolation | Unrelated sites, private/management addresses and ports, and any IPv6 bypass remain denied. Check the exact rule counters, not only a successful portal page. |
| Onesa sites | After each step of the [Onesa access](../onesa-access/README.md), its names open without a certificate warning on an iPhone and an Android phone without a bundle, and unchanged with one. `example.com` stays blocked. |
| Native app | With a bundle, an already installed supported build reaches its compiled customer origin; without one it does so only after step 1 of the Onesa access. App-store installation is a separate result below. |

## App downloads are a separate policy decision

An Onesa-only website inventory cannot establish Apple/Google installation.
Their documented store, account and download endpoints serve many publishers;
an HTTPS host rule does not distinguish an Onesa package path from another app.
Do not automatically allow vendor wildcards, Google ASN ranges, Apple's `/8`, or
shared CDN IPs. Do not use TLS interception or distribute an App Store IPA as an
ordinary website download.

Before adding store connectivity, capture the necessary endpoint names on an
eligible test phone and review the resulting scope and bandwidth implications.
Verify an actual authorized install after expiry while unrelated traffic remains
denied. An internal tester's successful install is not public store publication.
For Android, the gateway can serve our own signed APK at
`https://hotspot.pasofi.mobile.onesa.eu/downloads/pasofi-<version>.apk`, inside the
existing allowance (see [App download after the free time](../../../infra/production/HOTSPOT_PORTAL.md#app-download-after-the-free-time)).
Publish one only after a separate review of its signing identity, update
compatibility and digest. This inventory publishes no APK. The iPhone app comes
only from Apple and cannot be downloaded without a bundle.

## Sources

- Owner product directory: <https://onesa.eu/en/products> (read 29 November 2026).
- Smart Factory canonical release runbook: <https://github.com/DruHustle/smart-factory/blob/main/docs/consolidated-release.md> (read 29 November 2026).
- Smart Logistics canonical website: <https://github.com/DruHustle/smart-logistics/blob/main/docs/SMART_LOGISTICS_RENAME.md> (read 29 November 2026).
- MikroTik current HotSpot guide: <https://manual.mikrotik.com/docs/authentication-authorization-accounting/hotspot-captive-portal/>.
- MikroTik customization: <https://manual.mikrotik.com/docs/authentication-authorization-accounting/hotspot-captive-portal/hotspot-customisation/>.
- Apple network requirements: <https://support.apple.com/en-us/101555>.
- Google Android Enterprise network requirements: <https://support.google.com/work/android/answer/10513641?hl=en> (supporting service evidence, not an exhaustive guarantee for every consumer device).
- Apple in-house distribution limits: <https://support.apple.com/en-gb/guide/deployment/depce7cefc4d/1/web>.

The version shown by current MikroTik documentation is not evidence of the
firmware on either physical router. The last checked-in G0 observations do not
qualify customer admission, isolation or accounting; retain that distinction.
