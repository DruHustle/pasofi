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
   only its own `pfi_site02` table and one tagged `ONESA_WORKER_INPUT` accept
   for UDP 51823.
3. **OCI ingress.** UDP 51823 must be allowed in the VM's OCI security list or
   NSG. This couldn't be checked from the workstation. The first G0 handshake
   shows whether it is open.
4. **Site-01 listener check.** The installed `pamofi-radius-ensure` accepts only
   the site-01 pair. Apply the repo's `validate_listeners` change while keeping
   the installed image and mount pins. Then:
   - update `OWNER_SHA` in `retain-radius-endpoint-on-boot.py`, which imports
     the ensure script as a pinned module;
   - add `Environment=PASOFI_RADIUS_SITE02_TUNNEL_IP=10.77.254.4` to
     `pamofi-radius-ensure.service`;
   - run `pamofi-radius-ensure.service` and its pre-start. Both must pass
     before site 02 starts.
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
/export file=pfi-g0-before-site02-20261212
```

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
   - The owner uploads `pfi-radius-site02.secret` (copied from
     `/etc/pamofi/site02/radius/nas-site02.secret`) to G0's Files. This file is
     never typed or printed in a session.
   - A script reads the file and checks its SHA-512 hash
     (`router-plan.mjs` pattern). It then sets the existing entry to:
     `address=10.77.254.4`, `src-address=10.77.254.5`, `timeout=3s`,
     `require-message-auth=yes-for-request-resp`, the site-02 secret, and the
     comment `PasoFi G0 site02 RADIUS`.
   - The uploaded file is then removed.
3. **Re-bind on link-up.** Add the same Netwatch check as K0
   ([readback](READBACK_2026-12-11.md)): host `10.77.254.4`, source
   `10.77.254.5`, `thr-avg=2000ms`, `thr-max=3000ms`.
4. **v8 pages.** Use the K0 method from 28 November:
   - copy each v7 folder to a v8 folder;
   - fix "Pasofi" → "PasoFi" in the copy only, one file per command, then
     read it back;
   - switch `pfi-g0-lan` and `pfi-pilot-hotspot` to the v8 folders.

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
