# Certificates for the Onesa sites on the hotspot gateway

A phone on PasoFi Wi-Fi without a bundle reaches the PasoFi website, the app and the
Onesa sites through our own gateway. The gateway shows our own certificates for these
names. This folder issues, renews, installs and checks them.

| Group | Names | Certbot name | Files in `secrets/onesa-sites/` |
|---|---|---|---|
| `app` | `pasofi.mobile.onesa.eu` | `onesa-app` | `app.crt`, `app.key` |
| `others` | the 22 other names | `onesa-others` | `others.crt`, `others.key` |

The names are in `names.sh`. A test keeps them equal to `vercel-config.mjs`. Never add a
wildcard, `auth.onesa.eu` or `cdn.auth0.com`.

## How it works

Public DNS leads these names to Vercel or Cloudflare. The certificate authority
(Let's Encrypt) therefore cannot check them on this server over port 80. It checks a DNS
value at `_acme-challenge.<name>` instead. That record is a fixed alias into the small zone
`acme.onesa.eu`, and this server answers for that zone itself. No password or token for the
company's DNS is needed or kept here.

`issue.sh` runs Certbot in the image that the PasoFi certificate already uses. When Certbot
asks for values, the script starts `acme-dns.py`, opens port 53 in the host firewall, and
waits until two public resolvers show every value. Only then does the authority look. If the
values stay invisible, the run stops before the authority is asked, so nothing counts against
its limits. The port is closed again after every run, also if systemd had to kill it. After
killing a run by hand with `kill -9`, use `sudo pasofi-onesa-sites-cert cleanup`.

A new certificate is installed only if it is for exactly the names of its group, has at
least 21 days left, matches its key and leads to a public root. The gateway is recreated once
if something changed, from the files it was started with, under the server lock
`/var/lib/onesa/portfolio-deploy.lock` and the PasoFi release lock. A group that fails keeps
its old files and does not stop the other group. The PasoFi certificate and its timer are
never touched.

## 1. DNS: 23 aliases

Add these in the DNS of `onesa.eu`, all **DNS only** (never proxied). They stay for good and
change nothing for visitors.

| Name | Type | Target |
|---|---|---|
| `_acme-challenge.pasofi.mobile.onesa.eu` | CNAME | `pasofi-mobile.acme.onesa.eu` |
| `_acme-challenge.onesa.eu` | CNAME | `apex.acme.onesa.eu` |
| `_acme-challenge.www.onesa.eu` | CNAME | `www.acme.onesa.eu` |
| `_acme-challenge.portal.onesa.eu` | CNAME | `portal.acme.onesa.eu` |
| `_acme-challenge.account.onesa.eu` | CNAME | `account.acme.onesa.eu` |
| `_acme-challenge.docs.onesa.eu` | CNAME | `docs.acme.onesa.eu` |
| `_acme-challenge.mobile.onesa.eu` | CNAME | `mobile.acme.onesa.eu` |
| `_acme-challenge.farmer.onesa.eu` | CNAME | `farmer.acme.onesa.eu` |
| `_acme-challenge.factory.onesa.eu` | CNAME | `factory.acme.onesa.eu` |
| `_acme-challenge.drone.onesa.eu` | CNAME | `drone.acme.onesa.eu` |
| `_acme-challenge.robot.onesa.eu` | CNAME | `robot.acme.onesa.eu` |
| `_acme-challenge.logistics.onesa.eu` | CNAME | `logistics.acme.onesa.eu` |
| `_acme-challenge.platform.onesa.eu` | CNAME | `platform.acme.onesa.eu` |
| `_acme-challenge.security.onesa.eu` | CNAME | `security.acme.onesa.eu` |
| `_acme-challenge.mobile-api.onesa.eu` | CNAME | `mobile-api.acme.onesa.eu` |
| `_acme-challenge.farmer-api.onesa.eu` | CNAME | `farmer-api.acme.onesa.eu` |
| `_acme-challenge.factory-api.onesa.eu` | CNAME | `factory-api.acme.onesa.eu` |
| `_acme-challenge.drone-api.onesa.eu` | CNAME | `drone-api.acme.onesa.eu` |
| `_acme-challenge.robot-api.onesa.eu` | CNAME | `robot-api.acme.onesa.eu` |
| `_acme-challenge.logistics-api.onesa.eu` | CNAME | `logistics-api.acme.onesa.eu` |
| `_acme-challenge.platform-api.onesa.eu` | CNAME | `platform-api.acme.onesa.eu` |
| `_acme-challenge.portal-api.onesa.eu` | CNAME | `portal-api.acme.onesa.eu` |
| `_acme-challenge.security-api.onesa.eu` | CNAME | `security-api.acme.onesa.eu` |

`_acme-challenge.onesa.eu` is special, because Cloudflare uses the same place for its own
certificate of `onesa.eu`. Cloudflare says that it
[answers with both values](https://developers.cloudflare.com/ssl/faq/). It does not say what
happens while our server does not answer, which is most of the time. The daily check
therefore also watches the public certificate of `onesa.eu`. If it reports fewer than 14 days,
remove this one alias until Cloudflare has renewed, and add it again before our next renewal.

## 2. Install

From a reviewed checkout on the server. It switches nothing on.

```sh
bash pasofi-backend/infra/onesa-sites-certificate/install.sh
```

## 3. First certificates

If port 53 is not open in the cloud firewall yet, add the values by hand. **Do not add the NS
record of step 4 before this: it would hide the values.** Start outside 03:00 to 05:00 UTC,
which belongs to the renewal of the PasoFi certificate.

```sh
sudo pasofi-onesa-sites-cert --manual app
sudo pasofi-onesa-sites-cert --manual others
```

Each prints the TXT records to add, such as `pasofi-mobile.acme.onesa.eu`, and also writes them
to `/run/pasofi-onesa-sites/<group>/records.txt`. Add them within an hour. The script notices
them and goes on by itself. Delete the TXT records afterwards. They are not secret.

Do not run these inside `flock /var/lib/onesa/portfolio-deploy.lock`: the script takes that
lock itself.

If steps 1 and 4 are done already, leave out `--manual`; then nobody has to add anything.

## 4. Automatic renewal

1. In the cloud firewall (Oracle security group of this server) allow **UDP 53 and TCP 53**
   from everywhere to this server. The host firewall stays closed except during a run.
2. In the DNS of `onesa.eu` add one record: `acme.onesa.eu`, type **NS**, target
   `api.pasofi.mobile.onesa.eu`.
3. Rehearse against the test server of Let's Encrypt. This changes no certificate:

   ```sh
   sudo pasofi-onesa-sites-cert --dry-run app
   sudo pasofi-onesa-sites-cert --dry-run others
   ```

4. Switch the daily renewal on:

   ```sh
   sudo systemctl enable --now pasofi-onesa-sites-cert.timer
   ```

It runs at about 05:10 UTC, after the PasoFi certificate, and covers every group that has been
issued before. It renews from 30 days before the end, or earlier if the authority asks for it.

## 5. After the gateway is switched on

The gateway needs `PASOFI_HOTSPOT_ONESA_SITES=true` and
`PASOFI_ONESA_SITES_TLS_DIR=/home/ubuntu/pamofi/production/secrets/onesa-sites`. Then check
every name through the gateway, before any router leads phones there:

```sh
sudo pasofi-onesa-sites-check
sudo systemctl enable --now pasofi-onesa-sites-check.timer
```

It opens each name at `hotspot.pasofi.mobile.onesa.eu:443`, as a phone does. It expects our
certificate with 21 days left, an answer of the site, and status 421 for any other site. It
runs daily at about 06:30 UTC.

A failed renewal or check sends the usual PasoFi alert, at most one in six hours for each. Read
the reason with `journalctl -u pasofi-onesa-sites-cert` or `-u pasofi-onesa-sites-check`.

## Undo

First the router entries, then wait at least five minutes, then the gateway switch. After that:

```sh
sudo systemctl disable --now pasofi-onesa-sites-cert.timer pasofi-onesa-sites-check.timer
sudo pasofi-onesa-sites-cert cleanup
sudo rm /etc/systemd/system/pasofi-onesa-sites-{cert,check}.{service,timer} /usr/local/sbin/pasofi-onesa-sites-{cert,check}
sudo rm -r /usr/local/lib/pasofi-onesa-sites
sudo systemctl daemon-reload
```

Remove the NS record, the 23 aliases and the two cloud firewall rules. The certificates may
simply run out. Keep the files as long as the gateway switch is on.

## When something is wrong

| Message | Meaning |
|---|---|
| `has no alias` | The CNAME of step 1 is missing for that name. |
| `leads to ..., which does not answer with the value` | The NS record is missing or port 53 is closed in the cloud firewall. |
| `Port 53 cannot be answered` | Another program uses port 53 on this address. |
| `differs from the running gateway` | A release is half done. Finish it; the next run installs the files. |
| `the gateway left this group out` | The gateway refused the files. Its log names the group. |
| `Another run is active` | Wait, or see `/run/pasofi-onesa-sites/`. |

Let's Encrypt shortens its certificates to 64 days in February 2027 and to 45 days in 2028.
The 30 and 21 days above still fit: renewal then comes about every five, later every two weeks.

## Tests

```sh
python3 -m unittest discover -s pasofi-backend/infra/production -p 'test_acme_dns.py'
python3 -m unittest discover -s pasofi-backend/infra/onesa-sites-certificate -p 'test_*.py'
python3 pasofi-backend/infra/onesa-sites-certificate/lab-issue.py
```

The first two need no network. They use stand-ins for Docker, Certbot, the firewall and the
DNS. The last one needs Docker. It issues both certificates in a closed network with the real
Certbot, the real firewall rules, a real DNS server and Pebble, the test authority of Let's
Encrypt. The Certbot image is the official one with the same id as on the server. Not covered
by any of them: the cloud firewall, the real zone, Compose with the real gateway, and systemd.
