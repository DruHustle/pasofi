# PasoFi and the Onesa sites without a bundle: router part

A phone without a bundle can reach only the PasoFi gateway (`92.5.170.138`,
TCP 443). These scripts lead 23 Onesa names to that gateway, which answers them
with its own certificates and fetches each page from its real site. See
[Onesa sites without a bundle](../../../infra/production/HOTSPOT_PORTAL.md#onesa-sites-without-a-bundle).
Every other site stays blocked. The entries work beside the two
[sign-in names](../sign-in-access/README.md) and change nothing about them.

| Step | Script | Names | Certificate |
|---|---|---|---|
| 1 | `onesa-access-add.rsc` | `pasofi.mobile.onesa.eu`: website, installed app, staff page | `onesa-app` |
| 2 | `onesa-access-add-others.rsc` | The 22 other names below | `onesa-others` |

Step 2 covers `onesa.eu`, `www.onesa.eu`, `portal.onesa.eu`, `account.onesa.eu`,
`docs.onesa.eu`, `mobile.onesa.eu`, `farmer.onesa.eu`, `factory.onesa.eu`,
`drone.onesa.eu`, `robot.onesa.eu`, `logistics.onesa.eu`, `platform.onesa.eu` and
`security.onesa.eu`, and the addresses their apps use: `mobile-api.onesa.eu`,
`farmer-api.onesa.eu`, `factory-api.onesa.eu`, `drone-api.onesa.eu`,
`robot-api.onesa.eu`, `logistics-api.onesa.eu`, `platform-api.onesa.eu`,
`portal-api.onesa.eu` and `security-api.onesa.eu`. `security.onesa.eu` is private today:
it sends visitors to `vercel.com` to sign in, which stays blocked without a bundle.

The list is kept in `infra/production/vercel-config.mjs`. Never add a wildcard, a
pattern, a staging name or an internal page such as `portainer.onesa.eu`. A name
belongs here only after the gateway answers it with a certificate of its own.

The scripts change only `/ip dns static`. They add no firewall or walled garden
rule, write no files and do not restart anything. The entries stay after a
restart and a power cut.

## Install

These are owner steps, on one router at a time: K0 first, then G0. Finish step 1
on both routers and check it with phones before step 2.

1. **Gateway and certificate first.** The gateway must run with
   `PASOFI_HOTSPOT_ONESA_SITES=true` and answer the names of the step. The router
   cannot check this: its device mode refuses `/tool fetch`. Check it in this folder on
   a computer in another network, with the script file of the step:

   ```sh
   for name in $(grep '^:local names' onesa-access-add.rsc | grep -oE '[a-z.-]+[.]eu') example.com; do
     curl -sS -o /dev/null -w "$name %{http_code}\n" --connect-to "::hotspot.pasofi.mobile.onesa.eu:443" "https://$name/"
   done
   ```

   Every name must print a number and no certificate error; most `-api` names print
   404. Only `example.com` must fail with a certificate error. If the gateway does not
   answer a name, that name shows a certificate error to **everyone** at the site, also
   to customers with a bundle.
2. Upload the script of the step in WebFig › Files. On G0 upload only this file,
   and never combine it with a page install.
3. In the terminal, for step 1:

   ```
   /import file-name=onesa-access-add.rsc verbose=no
   ```

   It ends with `Done: 1 of 1 names lead to the PasoFi gateway`. For step 2:

   ```
   /import file-name=onesa-access-add-others.rsc verbose=no
   ```

   It ends with `Done: 22 of 22 names lead to the PasoFi gateway`.

Running a script again changes nothing. It stops before any change, with a message
that starts with `Nothing changed`, if the walled garden entry for the gateway is
missing, if the router has no internet, if `hotspot.pasofi.mobile.onesa.eu` leads
elsewhere, or if another DNS entry exists for one of the names. A message that
starts with `Undone` means that a name still has another answer, usually because an
entry with a pattern covers it or an entry was disabled by hand. The script has then
removed the entries of this step again. Review the DNS entries and run it once more.

Choose a quiet time. For up to five minutes, phones and the router can still hold
older answers, and a browser that mixes an old and a new one shows a certificate
warning for these names. `/ip dns cache flush`, right after the import, ends that
sooner on the router's side. It changes no setting.

## Check

```
/ip dns static print where comment~"without a bundle"
:put [:resolve pasofi.mobile.onesa.eu]
```

Expect one entry after step 1, 23 after step 2, and `92.5.170.138`. Wait five
minutes. Then use an iPhone and an Android phone without a bundle, with mobile data
off and the free time over:

1. Open `https://pasofi.mobile.onesa.eu`. The page opens without a warning, and
   the bundles have prices.
2. Open the installed PasoFi app. Bundles and account load. On a staff phone, sign
   in and open the staff page.
3. After step 2, open `https://onesa.eu`, `https://docs.onesa.eu` and
   `https://farmer.onesa.eu`.
4. Open `https://example.com`. It must stay blocked.
5. With a bundle, open `https://pasofi.mobile.onesa.eu`, `https://onesa.eu` and
   any other website. All must work as before.

## Undo

Remove the router entries **before** the gateway switch goes off or its
certificates go away. Upload `onesa-access-remove.rsc`, then:

```
/import file-name=onesa-access-remove.rsc verbose=no
```

It removes the entries of both steps and leaves the sign-in entries. To undo only
step 2, no file is needed:

```
/ip dns static remove [find where comment="PasoFi: Onesa sites without a bundle"]
```

Wait five minutes, because phones keep the answers that long. Then the gateway can
be changed. Customers with a bundle reach the real sites again.

## What depends on the gateway from then on

The entries apply to every device that uses the router's DNS, **also with a
bundle**. While they exist:

- If the gateway, its server or one of the two certificates fails, the names of
  that step fail for everyone at the site, although the real sites still work. Other
  websites are not affected. The quickest remedy is the undo above.
- Every release and rollback of the gateway must keep
  `PASOFI_HOTSPOT_ONESA_SITES=true` and both certificates.
- All traffic to these sites runs through the server, also downloads and chat
  answers. The sites see the server's address instead of the customer's, and all
  phones of one site share the gateway's limits for one address.
- `http://` without the `s` does not open for customers with a bundle, because the
  server accepts only port 443 from the internet. Browsers normally use `https://`
  for these names. Without a bundle, the router's PasoFi page opens instead.
- The router asks the internet again for every IPv6 and HTTPS record question about
  these names, because it does not remember the answer "none". That is one round
  trip (about 0.3 s with a delay of 0.25 s to the DNS server). Names on Vercel
  already behave like that today; for names on Cloudflare it is new. The address
  itself comes from the router's memory in a few milliseconds.
- At the site, `onesa.eu` has no mail (MX), text or name server records. No PasoFi
  router and no phone needs them. A mail server at the site would.

A phone that uses its own encrypted DNS or iCloud Private Relay does not see the
entries. Without a bundle these sites stay blocked on it; with a bundle it reaches
the real sites directly.

## Why the entries are aliases, not addresses

The Cloudflare names publish an HTTPS record (type 65) with a key that lets a browser
hide the site's name behind `cloudflare-ech.com`. If a phone gets that record together
with the gateway's address, the gateway cannot tell which site is meant and the page
fails. Answers of RouterOS 7.25.1 for `onesa.eu`:

| Entry on the router | IPv4 (A) | IPv6 (AAAA) | HTTPS record (type 65) |
|---|---|---|---|
| None | Real address | Real address | Real record with the key |
| Address entry | Gateway | **Real address** | **Real record with the key** |
| Alias to `hotspot.pasofi.mobile.onesa.eu` | Gateway | None | None |

An alias (`CNAME`) covers every kind of question, so no second entry is needed. This
holds for all 23 names, for the two sign-in names and for `hotspot.pasofi.mobile.onesa.eu`
itself, which publishes neither an IPv6 address nor an HTTPS record. Never publish one
there, and never replace the aliases with address entries, without repeating the tests.

An alias covers exactly one name. `auth.onesa.eu`, `hotspot`, `login`, `wifi` and
`api.pasofi.mobile.onesa.eu` keep their own answers, although `onesa.eu`,
`mobile.onesa.eu` and `pasofi.mobile.onesa.eu` are aliases.

## Tested

On 29 December 2026 on a virtual router with RouterOS 7.25.1, K0's device mode and
DNS entries and G0's kind of firewall rules:

- Both steps, each one twice, with the sign-in entries present; undo, undo twice.
  Neither pair of scripts touches the entries of the other. Only static DNS changed.
- All refusals named above, an entry with a pattern, and a run that had stopped half way.
- All 23 names and the two sign-in names, asked for IPv4, IPv6 and the two HTTPS
  record types, over UDP, UDP with buffers of 1,232 and 4,096 bytes, and TCP: always the
  gateway, or "none".
- The entries after a restart and after a power cut.
- Chromium, which uses the HTTPS record, opened the names with aliases. With plain address
  entries, `onesa.eu` failed with `ERR_ECH_FALLBACK_CERTIFICATE_INVALID`.
- A phone without a bundle, with this gateway's own configuration and test certificates:
  the real site answered for all 23 names. `example.com` and `portainer.onesa.eu` stayed
  blocked, and a connection for one of our sites that asked for another site got 421.
- A phone with a bundle, with a stand-in for the gateway: three of the names and
  `example.com` opened.

Not yet on K0 or G0, not with a real phone, and not `/api/` of the PasoFi site, which
needs the PasoFi services behind the gateway.
`node --test onesa-access.test.mjs` checks the scripts themselves.
