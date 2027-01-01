# G0 (Goromonzi, Lawfield Farm) site-02 commissioning

This is the change set that gives G0 its own guarded site link and its own
RADIUS listener, following
[Goromonzi's separate RADIUS deployment](../../infra/radius-production/README.md#goromonzis-separate-radius-deployment).
It reuses the material prepared on the VM on 3 December 2026 in
`/etc/pamofi/site02` (mode 0700, root). That material was never activated.

| | VM (Oracle) | G0 router |
|---|---|---|
| WireGuard interface | `pfi-site02`, UDP **51823** | `pasofi-service` (keeps its key and local port 51821) |
| Tunnel address | `10.77.254.4/32` | `10.77.254.5/32` (was `10.77.254.2`, K0's address) |
| Public key | `JoE78oNdyAMJv0whdOuIDHS4Y6qg2dFSRs/u8dqbVCc=` | `AMJXVTVrpj0512Eoj5A6DWNAnjySBPF3VmzODGeN/FE=` |
| RADIUS | standalone project `pasofi-radius-site02`, binds `10.77.254.4:1812/1813` only | client `site02`, source `10.77.254.5` |
| NAS | `radius_nas` `site02` `b98ffb54-bafb-41d4-8562-0f601d780a96`, Lawfield `ed57e3cd-…`, **disabled** | login `https://login.pasofi.mobile.onesa.eu/login` |

The site-02 guard batch on the VM (`guard.nft.review`, SHA-256
`9b0e5c29…bafec9`) is byte-identical to `site-link/plan.mjs` output for these
values. `site02-firewall.sh` pins that digest.

Kuwadzana keeps its own interface, guard, project and ports. Nothing here changes
`pfi-site01`, K0, or the site-01 containers.

## Files added in the repo

- `infra/site-link/site02-firewall.sh`, `pamofi-site02-guard.service`,
  `wg-quick-site02-guard.conf`, `test-site02-firewall.sh`. These are the site-01
  guard with site-02's interface, table, port and batch digest. The namespace
  test passed on the VM and left no host firewall state.
- `infra/radius-production/site02-ensure.py` with its test, plus
  `pasofi-radius-site02-ensure.service` and `.timer`. After the guarded tunnel
  is up, this starts only the two site-02 containers. Docker cannot publish on
  `10.77.254.4` before `wg-quick@pfi-site02` creates the address, so the
  daemon's own start at boot can fail. The check also fails if any RADIUS
  listener is a wildcard.

## VM change set

Run everything under `sudo flock /var/lib/onesa/portfolio-deploy.lock`.

1. **Back up first.** Take a tarball of `/etc/pamofi/site02`,
   `/usr/local/sbin/pamofi-radius-ensure`,
   `/usr/local/lib/pamofi/retain-radius-endpoint-on-boot.py`, and the
   `pamofi-radius-ensure.service.d` drop-ins. Save `iptables-save` and
   `nft list ruleset`.
2. **Guarded tunnel.** Install:
   - `/etc/pamofi/site02/guard.nft` (the reviewed batch, root 0644);
   - `/usr/local/lib/pamofi/site02-firewall.sh`;
   - `pamofi-site02-guard.service`;
   - the `wg-quick@pfi-site02` guard drop-in;
   - `/etc/wireguard/pfi-site02.conf` (the prepared config, 0600).

   Then enable and start the guard and `wg-quick@pfi-site02`. The guard adds
   only its own `pfi_site02` table and tagged `ONESA_WORKER_INPUT` accepts for
   UDP 51823 and for the router's free-time question (TCP 8110).
3. **OCI ingress.** UDP 51823 must be allowed in the VM's OCI security list or
   NSG. This couldn't be checked from the workstation. The first G0 handshake
   shows whether it is open.
4. **Site-01 listener check.** The installed `pamofi-radius-ensure` accepts only
   the site-01 pair. Apply the repo's `validate_listeners` change while keeping
   the installed image and mount pins. Then:
   - update `OWNER_SHA` in `retain-radius-endpoint-on-boot.py`, which imports
     the ensure script as a pinned module;
   - in the same retain script, let the boot recovery path accept the site-02
     pair. Its old check refused to start site 01 if *anything* listened on
     1812/1813, so a VM reboot with site 02 up would have left K0 without
     RADIUS. The new check allows only `PASOFI_RADIUS_SITE02_TUNNEL_IP` on the
     two RADIUS ports, rejects that address if it equals the site-01 bind or is
     not private, and rejects duplicate listeners. The retain script is not in
     this repo; its original is under `/var/lib/onesa-migration-20261110/`;
   - add `Environment=PASOFI_RADIUS_SITE02_TUNNEL_IP=10.77.254.4` to
     `pamofi-radius-ensure.service`
     (`infra/radius-production/85-pasofi-site02-listener.conf`);
   - run `pamofi-radius-ensure.service` and its pre-start. Both must pass
     before site 02 starts.
4a. **Transport rule after chain rebuilds.** `onesa-worker-firewall` flushes and
   rebuilds `ONESA_WORKER_INPUT` whenever Docker or its own unit starts, which
   would silently drop the site-02 UDP 51823 accept. Install
   `infra/site-link/zz-pasofi-site02-transport.conf` as a drop-in for both
   `docker.service` and `onesa-worker-firewall.service`. It runs
   `site02-firewall.sh reconcile`, which re-adds only the tagged site-02 rules
   (since January 2027 also TCP 8110 for the free time by line speed), and only while `pfi-site02` and the `pfi_site02` guard table both exist.
   If the table is missing it fails and leaves the transport closed.
5. **Site-02 project.** Set up `/etc/pamofi/site02/project`:
   - the repo `site02.compose.yaml`;
   - `start-authority.mjs`, `entrypoint.sh`, `default.conf` and `rest.conf`
     from the running site-01 release;
   - `site02.env` with:
     - image `pasofi-local/network:4fb34c21ce38b18d4805b2b7b8b185be664abe97`
       (the running site-01 authority image);
     - material `/etc/pamofi/site02/radius`, bind `10.77.254.4`;
     - networks `pamofi-production_services` and `pamofi-production_database`;
     - `QUALIFIED=true`, `CUSTOMER_NETWORK_ENABLED=false`,
       `TIME_ONLY_ENABLED=false`.

   The VM's default Docker address pools are exhausted, so the compose file
   gives the two site-02 networks fixed ranges: `10.245.246.0/28` and
   `10.245.246.16/28`.

   Run `docker compose … --profile radius-qualified up -d`. Then install the
   site-02 ensure script and enable its timer.
6. **Verify.**
   - Listeners are exactly `10.77.254.1` and `10.77.254.4` on 1812/1813.
   - The site-02 authority is healthy.
   - Site-01 ensure passes and K0 still gets RADIUS replies.
   - Nothing listens on a wildcard or public address.

**Rollback:**
1. `docker compose -p pasofi-radius-site02 down`, which keeps the material.
2. Stop and disable `pasofi-radius-site02-ensure.timer`,
   `wg-quick@pfi-site02` and `pamofi-site02-guard`.
3. Restore the ensure script, the retain script and the drop-ins from the
   backup, then `systemctl daemon-reload`.
4. Confirm site-01 ensure passes.

## G0 router change set

Back up first. Each change is reviewed with the owner before it is applied.

```routeros
/system backup save name=pfi-g0-before-site02-20261212 dont-encrypt=yes
```

**Never run `/export` on G0.** The hAP lite has about 7 MiB of free memory; a
text export hung on 3 and 12 December, left a stale `.rsc.in_progress` file and
was followed by the console freezing and the router crashing (see below). The
binary backup is the rollback; download it with WebFig **Files** and keep it
outside Git. To compare settings, read the individual menus (`print` in
WebFig or a terminal) instead of exporting.

1. **Site link.** Make all four changes together:
   - Point the `pasofi-service` peer at the VM's site-02 endpoint:
     `public-key=JoE78oNd…VCc=`, `endpoint-address=92.5.170.138`,
     `endpoint-port=51823`, `allowed-address=10.77.254.4/32`,
     `persistent-keepalive=25s`.
   - Change the interface address `10.77.254.2/32` → `10.77.254.5/32`.
   - Move the `/32` route `10.77.254.1` → `10.77.254.4`.
   - Re-point the `PamoFi site:` guard filter rules from `.1`/`.2` to
     `.4`/`.5`.

   The owner hub (`10.78.254.2`) is not touched.
2. **RADIUS.**
   - Set the existing entry to `address=10.77.254.4`,
     `src-address=10.77.254.5`, `timeout=3s`,
     `require-message-auth=yes-for-request-resp`, and the comment
     `PasoFi G0 site02 RADIUS`.
   - The owner enters the site-02 secret. They copy it straight from
     `/etc/pamofi/site02/radius/nas-site02.secret` to their own clipboard
     (`ssh … 'sudo head -c 64 …' | pbcopy`) and paste it into the entry's
     Secret field in WebFig. It is never typed, printed or seen in a session.
3. **Re-bind on link-up.** Add the same Netwatch check as K0
   ([readback](READBACK_2026-12-11.md)): host `10.77.254.4`, source
   `10.77.254.5`, `thr-avg=2000ms`, `thr-max=3000ms`.
4. **v8 pages.** Use the K0 method from 28 November:
   - copy each v7 folder to a v8 folder;
   - fix "Pasofi" → "PasoFi" in the copy only, one file per command, then
     read it back;
   - switch `pfi-g0-lan` and `pfi-pilot-https` to the v8 folders.

   v7 stays on the router for rollback.

**Rollback:**
- `/system backup load` of the saved backup, or reverse each `set`. The
  previous values are in the export.
- G0 has no live customers.

## Acceptance

1. **Transport.**
   - A fresh `pfi-site02` handshake.
   - A RADIUS request from G0 source `10.77.254.5` reaches `10.77.254.4`.
     While `site02` is disabled, Access-Reject is the expected answer.
   - Message-Authenticator is present.
   - K0 is unaffected.
2. **Bench purchase.** Needs the owner:
   - Enable the `site02` NAS and Lawfield sales.
   - Set the site-02 authority's customer gates to match site 01. For
     time-only, use the Lawfield site ID.
   - Give G0 a customer radio path on the bench: the pilot Wi-Fi is disabled
     and ether2–4 have no link.
   - Make a real phone purchase and connect, and check for Access-Accept,
     Start, interim and Stop accounting.
   - Follow [TWO_SITE_HOTSPOT_ACCEPTANCE](../../docs/TWO_SITE_HOTSPOT_ACCEPTANCE.md).
3. **Site.** Install G0 at Goromonzi with its CPE path, then repeat step 2
   there.

## Applied on 12 December 2026

### VM: live

Applied under the deploy lock. Backup:
`/home/ubuntu/pamofi/production/backups/site02-activate-20261212T131804Z`
(file tarball, `iptables-save`, `nft` ruleset, the original ensure and retain
scripts, and the listener list before the change).

- Installed ensure script SHA-256 `36e66993…7923ffb55`; retain script
  `8045859f…914c3043d`. The retain pre-start returned
  `RADIUS_PRESTART_VERIFY_PASS`.
- Listeners are exactly `10.77.254.1:1812/1813` and `10.77.254.4:1812/1813`.
- The site-01 containers were not restarted. The two site-02 containers are
  healthy, and FreeRADIUS reports it is ready.
- The guard, `wg-quick@pfi-site02` and the site-02 ensure timer are active.
  The `pamofi-site02-wireguard` accept for UDP 51823 is first in
  `ONESA_WORKER_INPUT`.
- Customer gates stay off: `CUSTOMER_NETWORK_ENABLED=false`,
  `TIME_ONLY_ENABLED=false`, and the `site02` NAS stays disabled.

### G0: applied through WebFig forms

On G0 a text `/export` hung, as it did on 3 December (a stale
`.rsc.in_progress` file is still there). Afterwards the console stopped
answering and later crashed. The binary backup
`pfi-g0-before-site02-20261212.backup` (125.2 KiB) is the rollback. Every change
below was made in the WebFig forms and read back from the router:

- The `pasofi-service` peer now points at `92.5.170.138:51823` with key
  `JoE78oNd…VCc=`, allowed `10.77.254.4/32`, keepalive 25 s.
- The interface address is `10.77.254.5/32`.
- The service route goes to `10.77.254.4/32`.
- The guard filter rules (62–65 input, 86–89 output) use `.4` ↔ `.5`. G0
  still has 92 rules.
- RADIUS is `PasoFi G0 site02 RADIUS` → `10.77.254.4`, source
  `10.77.254.5`, timeout 3 s, Message-Authenticator required. The secret is
  still the old value until the owner enters the site-02 one.
- The Netwatch check is `10.77.254.4`, source `.5`, ICMP every 30 s,
  thresholds 2 s average / 3 s max. Its up-script re-binds the RADIUS entry.
- **Not changed:** `www-ssl` stays limited to `10.77.254.1/32`, so it can't be
  reached now. WebFig would not save it because the service references a
  certificate that no longer loads (`pfi-k1-rest-https-20261107`). Re-issue a
  G0 certificate for `10.77.254.5` before any VM REST management.
- **Not done:** the v8 pages need a working console. Do them after a G0
  reboot.

The owner hub tunnel (`pasofi-owner-g0`, `10.78.254.2`) was not touched and
stayed up throughout.

### Transport and secret: done

- **OCI ingress.** Rule `3A3D67` was added to the `pasofi-onesa-https` NSG:
  ingress, stateful, `0.0.0.0/0`, UDP destination port 51823, description
  "PasoFi Goromonzi site-02 WireGuard transport only". It sits beside
  `DF3087` (51821) and `695D2E` (51822). Before the change, `tcpdump` on the
  VM saw nothing on 51823 and the host rule counter stayed at 0. To undo it,
  remove only rule `3A3D67`.
- **Tunnel.** G0 completed a `pfi-site02` handshake within a minute. The VM
  pings `10.77.254.5` from `10.77.254.4` with no loss, the host rule counts
  packets, and both `pfi-site01` peers kept handshaking.
- **RADIUS path.** The site-02 FreeRADIUS received a packet from client
  `site02` (`10.77.254.5`) and dropped it because the shared secret was wrong.
  That proves the path while G0 still had the old secret.
- **Secret.** The owner typed G0's admin password at a prompt. A script streamed
  the secret from `/etc/pamofi/site02/radius/nas-site02.secret` through G0's
  REST API into the `PasoFi G0 site02 RADIUS` entry. It first checked the
  SHA-512, that exactly one entry matched, and that the entry pointed at
  `.4` from `.5`. Read back from G0, the secret matches the VM. Neither the
  secret nor the password was displayed.

### Netwatch fix and reboot test

- **Netwatch thresholds.** WebFig stores Netwatch thresholds in milliseconds,
  so the values typed as `3.000`/`2.000` became 3 ms and 2 ms. Every ping was
  answered in about 191 ms with 0% loss, yet all 57 tests counted as failed and
  the re-bind could never fire. They were corrected to `3000.000`/`2000.000`
  ms. Netwatch went `up` at 16:18:06 (G0 time), and the log shows the up-script
  disabling the RADIUS entry, logging "PasoFi: G0 RADIUS re-bound (VM link
  up)", and enabling it again.
- **Earlier crash.** G0 had rebooted itself at about 13:45 UTC with "out of
  memory condition was detected" and "kernel failure in previous boot". This
  followed the hung `/export`, and RouterOS wrote an automatic `supout.rif`. All
  site-02 settings survived. The board is a hAP lite: 32 MiB RAM, about
  7 MiB free while idle, 5.6 MiB of flash free.
- **Owner-approved reboot at 14:19:25 UTC.** On the VM, pings to `.5` failed
  from 14:19:27 and came back at 14:20:25 with a fresh handshake. They stayed
  up for the rest of the 6-minute recording.
- **Re-bind after boot, from G0's log.** After the reboot, Netwatch went `up`
  at 16:24:22 G0 time (14:24 UTC), the up-script logged "PasoFi: G0 RADIUS
  re-bound (VM link up)", and the entry was enabled again at 16:24:32. That is
  about 5 minutes after boot, because Netwatch's default `startup-delay` is 5m.
  So after a power cut, G0 can take up to about 5 minutes to accept hotspot
  sign-ins.

### v8 pages (12 December, after the reboot)

Done in the owner's WebFig terminal session, using the K0 method from 28
November. There were 0 active hotspot sessions.

- **Before:** `pfi-g0-lan` used `pasofi-lan-expiry-v7` (29 entries,
  44,342 bytes, "Pasofi" in 4 files). `pfi-pilot-https` used
  `pasofi-radio-expiry-v7` (26 entries, 40,049 bytes, 3 files).
- **Copies:** each `/file copy` ran on its own. Every entry was then checked
  for a matching name and size: 29/29 and 26/26 with no problems.
- **Edits:** each file was edited with its own command. The source was the
  untouched v7 file, the length was unchanged, and an exact read-back
  confirmed the write.
  - LAN: `alogin.html` (2), `logout.html` (2), `login.html` (4),
    `flogin.html` (4).
  - Radio: `alogin.html` (2), `logout.html` (2), `login.html` (4).
- **Check:** the v8 folders match v7 in entry count and total bytes, with no
  "Pasofi" left. v7 is unchanged for rollback.
- **After:** `pfi-g0-lan` → `pasofi-lan-expiry-v8` and `pfi-pilot-https` →
  `pasofi-radio-expiry-v8`. Each switch first checked that the profile still
  pointed at v7. Both HTTPS hotspot servers are enabled, and there were no new
  error, critical or warning log entries. The pages served to a client still
  need to be seen on a device on G0's hotspot.

Rollback:

```
/ip hotspot profile set [find name=pfi-g0-lan] html-directory=pasofi-lan-expiry-v7
/ip hotspot profile set [find name=pfi-pilot-https] html-directory=pasofi-radio-expiry-v7
```

### Goromonzi customer network: on (12 December, 15:20 UTC)

The owner asked for Goromonzi and Lawfield sales to be turned on.

- **Sales were already on.** `sales_locations` for Lawfield Farm was enabled
  through the Admin site switch on 11 December at 09:03 UTC (audit reason:
  "Owner requested enabling sales at all locations and live verification").
  Card (`STRIPE_QUALIFIED_SITE_IDS_JSON`) and cash
  (`PAMOFI_CASH_APPROVED_SITE_IDS_JSON`) already include Lawfield. So do the
  Unlimited site lists of prepaid-access and the site-01 authority.
- **Applied under the deploy lock.** Backup:
  `/home/ubuntu/pamofi/production/backups/site02-gates-on-20261212T152019Z`
  (the env, the `radius_nas` rows, listeners, container start times and
  `ROLLBACK.txt`).
  - In `site02.env`, `PASOFI_RADIUS_SITE02_CUSTOMER_NETWORK_ENABLED=true`,
    `PASOFI_RADIUS_SITE02_TIME_ONLY_ENABLED=true` and
    `PASOFI_RADIUS_SITE02_TIME_ONLY_SITE_IDS_JSON=["ed57e3cd-01af-4715-88c3-3a0dc2c45f13"]`.
    No other line changed.
  - Only `radius-api-site02` was recreated (`--no-deps`). It is healthy, its
    environment shows the three gates, and FreeRADIUS resolves `radius-api`
    to its new transport address. The site-02 ensure check passes.
  - In `radius_nas`, `site02` (Lawfield Farm) changed from `enabled=false` to
    `true` (one row).
  - The listeners are still exactly `10.77.254.1` and `10.77.254.4` on
    1812/1813. No Kuwadzana container or site-02 FreeRADIUS was restarted.
- **Customer view.** `/api/sites` lists Kuwadzana and Lawfield Farm. For both,
  `/api/payments/methods` offers card in production mode. The 0.50 `mini`
  bundle is below the card minimum at both sites.
- **G0 still can't serve customers.** G0 is on the bench with K0 (both
  tunnels come from the same public address). The paid hotspot's radio,
  `pfi-pilot-wifi`, is disabled. The only hotspot hosts are 4 devices on the
  network plugged into G0's LAN ports. A Goromonzi customer gets internet
  only once G0 is installed there with a working radio path.
- **Correction, the same day: G0's paid Wi-Fi is already on.** `wlan1`
  itself broadcasts the open SSID "PasoFi" (profile `pfi-pilot-open`) into
  `pfi-pilot-br`. `/interface wireless monitor wlan1` reports `running-ap` on
  2412 MHz with 0 clients. A legacy AP shows the R flag only once a client has
  registered, so `running=no` here meant no clients, not radio off. The
  disabled `pfi-pilot-wifi` is a duplicate virtual AP with the same SSID on the
  same radio. It was left disabled, and no router change was made.
  - The paid path is ready for a phone: gateway `10.77.10.1/24`, DHCP
    `pfi-pilot-dhcp` enabled, and hotspot profile `pfi-pilot-https` (dns-name
    `login.pasofi.mobile.onesa.eu`, `login-by=https,trial`, `use-radius=yes`,
    interim 1m). The certificate is valid until 2027-02-23. The walled garden
    has 7 host entries and 8 IP entries.
  - A phone on G0 gets a `10.77.10.x` address. That tells it apart from K0's
    "PasoFi" on the same bench.

Rollback: follow `ROLLBACK.txt` in the backup folder. It restores the env,
recreates only `radius-api-site02`, and sets `site02` back to
`enabled=false`.

### PC bench test on G0 (12 December, 16:17–16:39 UTC)

The owner asked for the bench test to be run from the Mac. For the test, the
Mac's internet moved to a cable, which left its Wi-Fi free.

- **Two networks with one name.** Both routers broadcast an open "PasoFi".
  macOS always roamed to K0's stronger 5 GHz network: 36 forced joins to G0's
  channel 1 did not hold. A customer at Goromonzi sees only G0, so this only
  affects the shared bench.
- **Temporary test network.** First, a binary backup was saved:
  `pfi-g0-before-test-ssid-20261212.backup`. Then `pfi-pilot-wifi` was renamed
  `PasoFi-G0-Test` and enabled, at 18:17:51 router time. It is the disabled
  virtual AP on `wlan1`, and it is already a port of `pfi-pilot-br` with
  `pfi-pilot-open`. At about 18:37 it was set back to `ssid="PasoFi"
  disabled=yes`.
  - An auto-undo scheduler was refused: `failure: not allowed by
    device-mode`.
  - Each enable or disable restarts the radio for a few seconds. `wlan1`'s
    automatic channel moved from 1 to 3, and later back to 1.
- **Results.** The Mac had `10.77.10.10`, with gateway and DNS `10.77.10.1`.
  - **DNS and certificate.** G0's DNS answers `login.pasofi.mobile.onesa.eu`
    with `10.77.10.1`. The certificate is the Let's Encrypt one for that
    name, valid until 22 February 2027, and it verifies.
  - **Pages.** The login page is labelled Goromonzi. It offers the free
    5 minutes and the connection-code form. It started the welcome trial on
    its own, as designed: user `T-<mac>`, profile `pasofi-welcome`, 1M/3M.
    The status page counts down the welcome time that remains. Both pages
    read "PasoFi", and neither contains "Pasofi".
  - **Refused sign-in.** A made-up code (`qa-invalid-g0-20261212`) was
    refused within 2 seconds with "We couldn't connect you. Try again or
    ask a PasoFi agent for help."
    - G0 logged `login failed: invalid username or password`.
    - `/radius monitor` counted 1 reject, with a 1.2 s round trip.
    - A reply from site 02 proves the transport and the shared secret end
      to end. With a wrong secret, the request is dropped and shows as a
      timeout.
  - **Welcome sessions send no RADIUS traffic.** A 67-second session that
    crossed an interim interval left the counters unchanged. A capture on the
    VM of G0's 1812/1813 traffic saw 0 packets.
  - **G0's 11 earlier RADIUS timeouts are explained.** They were accounting
    messages sent before 15:20 UTC, while `site02` was still disabled in
    `radius_nas`.
    - The authority answers an unregistered NAS with `rejected`.
      FreeRADIUS then sends no reply, and G0 counts a timeout.
    - The site-02 FreeRADIUS log has 4 such rest errors, from 14:23 to
      14:53 UTC, and none since.
- **Logo fix.** The welcome `login.html` and `logout.html` wrote the logo as
  `Paso<b>fi</b>`, so it showed a lowercase "fi". `status.html` and every
  other page use `Paso<b>Fi</b>`.
  - Fixed in the repo, with a test.
  - Fixed on the live pages with the same in-place swap. The file lengths
    are unchanged.
    - G0: `login.html` and `logout.html` in `pasofi-radio-expiry-v8/` and
      `pasofi-lan-expiry-v8/`.
    - K0: `login.html` and `logout.html` in
      `flash/pasofi-guest20-expiry-v8/`, plus `login.html`, `logout.html`
      and `flogin.html` in `flash/pasofi-lan-expiry-v8/`.
  - Each page was read back: no lowercase logo and no "Pasofi". To undo,
    swap it back.
- **Working on G0.** G0 has about 8 MB of free memory. A loop that read every
  page file crashed the WebFig console twice, so work one file per command.
  The router itself did not reboot: uptime was 2h20m at the end.
- **End state.**
  - G0: `pfi-pilot-wifi` is named `PasoFi` and disabled, and `wlan1`
    "PasoFi" is on. The profile is on `pasofi-radio-expiry-v8`, RADIUS is
    enabled, and there are no schedulers and no active sessions.
  - The Mac's Wi-Fi, network order and cable settings are restored.

### Re-test on the real "PasoFi" name (12 December, 17:53–17:56 UTC)

No router changes. The owner powered off K0, K1 and K2, so a scan showed
only G0's "PasoFi" (2.4 GHz). The Mac joined it as a customer would.

- The Mac got `10.77.10.11`, with router and DNS `10.77.10.1`. The login
  name resolved to `10.77.10.1` and the certificate verified.
- macOS opened the login page itself, and the five-minute welcome started.
  The status, logout and login pages show Goromonzi and `Paso<b>Fi</b>`.
  After sign-out, web traffic was redirected to `/login` again.
- A made-up code was refused in 2.6 s ("We couldn't connect you. Try again
  or ask a PasoFi agent for help."), and the Mac stayed blocked. The VM's
  nft DNAT counter for `10.77.254.4` udp 1812 went from 1 to 2. Udp 1813
  stayed at 8, and FreeRADIUS logged no errors.
- The Mac is back on its home Wi-Fi, with Wi-Fi first and the cable on its
  fixed address. It no longer has "PasoFi" saved, so it can't auto-join a
  hotspot.

### Still open

1. **Real purchase (owner).** Only a paid sign-in remains to be proved.
   - On the bench, power off K0, K1 and K2 first, as in the re-test above,
     so the phone can only join G0. Check that the phone has a `10.77.10.x`
     address. On site, G0 is the only "PasoFi" in range.
   - Buy a bundle and connect.
   - To verify:
     - G0's `/radius monitor 0 once` shows `accepts` up by 1.
     - The VM's nft DNAT counter for `10.77.254.4` udp 1813 rises: Start,
       then an interim every minute, then Stop.
     - The session's grant in prepaid-access `access_grants` is updated.
   - The site-02 FreeRADIUS log records only errors, so silence there is
     normal.
2. **Install G0 at Goromonzi** with its CPE path, then repeat step 1 there.

With the owner's OK on 12 December, Netwatch `startup-delay` was set to `30s`
on G0 and K0 (it had been unset, so the 5m default applied). After a power
cut, the re-bind now happens about a minute after boot instead of after five.
Each router has exactly one Netwatch entry. Each set was read back as
`00:00:30`, and each router immediately logged a fresh "RADIUS re-bound" with
the RADIUS entry enabled again: G0 at 17:06:02 and K0 at 17:06:30, router
time. Neither router had any active hotspot sessions. To undo:
`/tool netwatch unset [find comment~"re-bind G0 RADIUS"] startup-delay`
(on K0, use `re-bind K0 RADIUS`).

The leftover `pasofi-g0-site02-before.rsc.in_progress` (36 KiB, from the
3 December export that hung) was removed with the owner's OK on 12 December.
No `.in_progress` files remain.
