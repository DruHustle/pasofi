# Sign-in after the free time: router part

After the free minutes a phone can reach only the PasoFi gateway
(`92.5.170.138`, TCP 443). `sign-in-access-add.rsc` lets it create an account and
sign in as well. The router then leads three names to that gateway:

| Name | Needed for |
|---|---|
| `auth.onesa.eu` | The sign-in and sign-up pages |
| `cdn.auth0.com` | Their stylesheet and script |
| `onesa.eu` | Their logo |

The gateway hands these three on, still encrypted, to the real hosts. See
[Sign-in after the free time](../../../infra/production/HOTSPOT_PORTAL.md#sign-in-after-the-free-time).
`pasofi.mobile.onesa.eu`, which the installed app needs, is left out on purpose: it
would open every site that Vercel hosts. The app works again once the phone is online.
The scripts change only `/ip dns static`. They add no firewall or walled garden
rule, write no files and do not restart anything. The entries stay after a restart.

## Install

This is an owner step, on one router at a time (K0, then G0).

1. **Gateway first.** Switch the pass-through on and run the check with the three
   names in `HOTSPOT_PORTAL.md`. Without it, the three names show certificate
   errors to everyone at the site, also to customers with a bundle. From then on
   the pass-through must stay on through every gateway release and rollback, for as
   long as the entries exist.
2. Upload `sign-in-access-add.rsc` in WebFig › Files. On G0, do not combine this
   with a page install.
3. In the terminal:

   ```
   /import file-name=sign-in-access-add.rsc verbose=no
   ```

   It ends with `Done: 3 names lead to the PasoFi gateway`. Running it again
   changes nothing. A message that starts with `Nothing changed` names what to
   review first: the walled garden entry for the gateway, the address of
   `hotspot.pasofi.mobile.onesa.eu`, or an existing DNS entry for one of the names.

## Check

```
/ip dns static print where comment="PasoFi: sign-in after the free time"
:put [:resolve auth.onesa.eu]
```

Expect three entries and `92.5.170.138`. On the first router, also ask it for the
HTTPS record of `onesa.eu` from a computer on the PasoFi Wi-Fi: `dig @<router>
onesa.eu TYPE65` must return no data (see [below](#why-the-entries-are-aliases-not-addresses)).
Wait five minutes, so that phones drop older answers. Then use a phone with mobile
data off whose free time is over:

1. On the PasoFi page tap **Sign in or sign up**, then **Sign up**. The form opens
   without a warning.
2. Open `https://example.com`. It must stay blocked.
3. Sign in with a bundle and open any website. It must work as before.

## Undo

Upload `sign-in-access-remove.rsc`, then:

```
/import file-name=sign-in-access-remove.rsc
```

It removes only the three entries. Wait five minutes before switching the gateway
pass-through off, because phones keep the answers that long.

## Why the entries are aliases, not addresses

With a plain address entry, RouterOS answers only the question for an IPv4
address itself. It passes the questions for IPv6 and for the HTTPS record (type
65) on to the internet, and the phone gets the real host's records as well:

- For `onesa.eu` that record holds an encryption key for `cloudflare-ech.com`.
  A browser that receives it in time hides the real name, the gateway cannot
  pass the connection on, and all of `https://onesa.eu` fails with a certificate
  error, also for customers with a bundle.
- For the other names it holds the alias to the real, blocked address. iPhones
  ask for this record on every visit and could follow it.

An alias (`CNAME`) to `hotspot.pasofi.mobile.onesa.eu` covers every question. The
router answers IPv4 with the gateway address and the other two with "none". Do
not replace the aliases with address entries, and never publish an IPv6 address
or HTTPS record for `hotspot.pasofi.mobile.onesa.eu` without repeating the tests.

## Limits

- The entries apply to every device that uses the router's DNS, also with a
  bundle. Its traffic to these three hosts then runs through the gateway.
- A phone that uses its own encrypted DNS or iCloud Private Relay does not see
  them. The PasoFi page explains how to turn Private Relay off.
- If the gateway moves to another address, the aliases follow, but the walled
  garden entry and the address in the script need the new one.

## Tested

On 27 December 2026 on a virtual router with RouterOS 7.25.1, with K0's and G0's
kinds of rules, before login, during and after the free time and with a bundle. That
run had a fourth name, `pasofi.mobile.onesa.eu`, which was taken out afterwards.
Not yet on K0 or G0, and not with a real phone.
`node --test sign-in-access.test.mjs` checks the scripts themselves.
