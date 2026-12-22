# Optional private RouterOS reconciler

For customer service commissioning, follow the [cash hotspot launch runbook](../../docs/CASH_HOTSPOT_LAUNCH.md). This overlay is optional in the source stack, but the managed paid-session workflow needs its qualified reconciler to prove Stop → independent absence → closed → reconnect. The separate central Routers administration workspace does not establish that this worker is active.

`router-control.compose.yaml` wires the existing network service's RouterOS reconciler into the production stack. The base and RADIUS overlay still leave `NETWORK_RECONCILER_ENABLED=false`. This optional file supplies the missing credential/CA mounts and activation input; it creates no router account, certificate, tunnel or new authentication mechanism.

## PasoFi controller scope

For the current deployment, the only routers eligible for this controller are **K0** (Kuwadzana captive-portal/RADIUS gateway) and **G0** (Goromonzi captive-portal/RADIUS gateway). **K1 is an access point only and must not be enrolled, assigned a controller account, or included in `routers.json`.** The production registry must contain exactly one independently qualified row for K0 and one for G0. Router identity labels in old `K1`/`site-01` files are not authoritative. Current addresses (readback 11–12 December 2026): on the VM's `pfi-site01` link `10.77.254.2` is K0's RADIUS tunnel (`pfi-k0-radius`; `10.77.254.3` is a leftover K1 staging peer); G0 is `10.77.254.5` on the separate `pfi-site02` link, whose VM end is `10.77.254.4`; K0's owner-hub tunnel address, used for REST, is `10.78.254.4`.

Status as recorded on 22 December 2026 (read the live state before acting on it):

- **K0 has a controller entry.** Production runs the reconciler (`PAMOFI_ROUTER_CONTROL_QUALIFIED=true`; live card checkout, on since 4 December 2026, stays disabled without it). The K0 row uses `https://login.pasofi.mobile.onesa.eu/rest/`; this overlay's `extra_hosts` maps that name to K0's owner-hub tunnel address `10.78.254.4` inside the network container only, so TLS validates against K0's router certificate `pfi-login-k0` (valid until 21 February 2027; renewing it on the router also renews the REST identity). K0's paid HotSpot is `pfi-guest20` on guest VLAN20 with RADIUS; `pfi-k0` on the bridge is trial-only and does not use RADIUS.
- **G0 has a controller entry** at `https://10.77.254.5/rest/` since 20 December 2026. If it is ever missing, G0 sessions can start but the reconciler cannot revoke them or confirm a customer has left; those grants end up `uncertain`, and `check.mjs --queues` reports `network:nas_enabled_without_router_control`. Before each network release, check that this count is 0 and that `routers.json` holds both rows. These steps set the entry up:
  1. Issue a new REST HTTPS certificate on G0 for its tunnel address `10.77.254.5` (IP SAN) and select it on `www-ssl`. The current `www-ssl` service still references `pfi-k1-rest-https-20261107`, which no longer loads, so WebFig refuses to save the service.
  2. Limit `www-ssl` to the VM's site-02 address `10.77.254.4/32` (it is still limited to the old `10.77.254.1/32`). The site-02 guard rules on G0 (input 62–65, output 86–89) already carry Oracle HTTPS management on TCP 443 between `.4` and `.5`.
  3. Create a restricted RouterOS account for the reconciler on G0 (owner types the password), allowed only from `10.77.254.4`, with only the HotSpot read/remove rights the reconciler needs. Do not enable or reuse the disabled legacy `pfi-k1-reconciler` account.
  4. On the VM, add the G0 row to `routers.json`: `nasId` = the `site02` NAS UUID, `url` = `https://10.77.254.5/rest/`, the new account, and `caFile` = `/run/pamofi/routeros-ca/<site02 NAS UUID>.pem`; add that public certificate file under `ca/`. Keep `routers.json` mode `0444` and replace it atomically (same path). Run `preflight-router-control.mjs`, then `docker restart pamofi-production-network-1`: the reconciler reads the file only at start, and a restart keeps the reviewed container definition. Confirm the queue check no longer reports `nas_enabled_without_router_control`, and recapture the release baseline afterwards.
  5. Prove the cycle on G0 with a real session: disconnect → credential revoked → session removed → independent re-query shows it absent → grant closed → reconnect.

### Hotspots without a router-control entry are not offered

While the reconciler runs, the network service offers customers only the enabled NASes that have a row in `routers.json`. An enabled NAS without one is left out of the customer hotspot list and refused a new credential with `nas_control_unavailable`. Without this, a customer's first session there would stay `uncertain` and block every later connection at both sites. Retries of a credential already issued, session status and disconnect requests keep working, and nothing changes while the reconciler is off. The service reads `routers.json` only at start, so G0 appears for customers after step 4's restart, not before. Deploying this release before the G0 row exists therefore closes G0 to new connections.

Grants already left `uncertain` at G0 need no data repair: once the G0 row works, the reconciler fences each credential, confirms the session is absent and closes the grant. A grant with an accounting anomaly or an account hold still needs an operator.

Do not disable certificate checks or point public DNS at a private tunnel. The customer-facing captive portal name is `hotspot.pasofi.mobile.onesa.eu` on the Oracle gateway; the router login name is `login.pasofi.mobile.onesa.eu`.

On a new deployment, keep `PAMOFI_ROUTER_CONTROL_QUALIFIED=false` and the reconciler off until K0 and G0 have separately verified NAS identities, restricted per-device accounts, private HTTPS endpoints reachable from the network container's actual post-NAT source, trusted certificates, and tested disconnect/re-query paths. This controller gate is a customer-session safety dependency; it does not authorize sales or payments.

## Prepared material

Prepare a new operator-owned `0700` directory outside the checkout and set `PAMOFI_ROUTER_CONTROL_DIR` to its absolute path. Keep these files there:

| Path | Mode | Content |
| --- | --- | --- |
| `routers.json` | `0444` | Private array using the existing `nasId`, `url`, `username`, `password` and `caFile` runtime fields |
| `ca/` | `0755` or `0555` | Directory containing only the referenced public certificates |
| `ca/<nas-uuid>.pem` | `0444` | One current public trust certificate for that device |

The private parent protects host access. Compose mounts the JSON **individually**, only into the network service, so its non-root UID can read it. The separate read-only directory mount contains public certificates only. Never place a CA signing key or router private key there.

Use `router-control.example.json` as a field reference; its placeholders deliberately fail validation. Supply credentials privately on Oracle using an existing restricted per-device RouterOS service account. Each `nasId` must be the exact lowercase UUID in the owned NAS registry. Each `caFile` must be `/run/pamofi/routeros-ca/<nas-uuid>.pem`. The overlay's `extra_hosts` entry for K0 is intentionally private to the network service container; the K0 row in `routers.json` must use `https://login.pasofi.mobile.onesa.eu/rest/` so TLS identity validation agrees with K0's router certificate (`pfi-login-k0`). G0 needs no mapping: its row uses the tunnel IP literal `https://10.77.254.5/rest/` and a certificate with that IP SAN. If K0's reviewed owner-tunnel address changes, update both the mapping and router allowlist in the same reviewed change. Do not copy this mapping to public DNS or other services.

The URL must be the exact `https://<reviewed-router-host>/rest/` on TCP443. An IP literal must be the selected RFC1918 IPv4 tunnel address; a DNS hostname must resolve to exactly one reviewed RFC1918 IPv4 address. At runtime, each RouterOS request resolves the host, rejects public, IPv6, mixed or multiple answers, and pins the validated address for that HTTPS request to prevent a second DNS lookup from rebinding the credential-bearing connection. The served certificate must match the URL's hostname or IP SAN. The offline preflight checks material, not DNS resolution, the live certificate or account privileges.

```bash
export PAMOFI_ROUTER_CONTROL_DIR=/absolute/protected/router-control
export PAMOFI_ROUTER_CONTROL_QUALIFIED=false
node pasofi-backend/infra/production/preflight-router-control.mjs
```

The output remains `prepared-only` and prints no credential values. It checks the exact existing runtime schema, unique NAS identifiers and RouterOS endpoint URLs, HTTPS scope, private parent, readable individual files, absence of private keys/unreferenced files in the CA mount, and current public certificates. Source/example files contain no deployment credentials.

## Explicit deployment input

Include this overlay after the selected production/Vercel/RADIUS files on every relevant Compose command:

```bash
docker compose \
  -f pasofi-backend/infra/production/compose.yaml \
  -f pasofi-backend/infra/production/router-control.compose.yaml \
  config --quiet
```

The required `PAMOFI_ROUTER_CONTROL_QUALIFIED` input maps directly to the existing `NETWORK_RECONCILER_ENABLED` switch. Keep it `false` while preparing. Only the exact value `true` enables the existing worker; use it during an explicitly reviewed controlled activation after the selected device, credentials, certificates, tunnel and recovery path are ready. This source change does not perform that activation.

The overlay preserves the private service/database networks and adds the agreed `router_control` bridge with explicit IPv4 NAT/masquerading. That provides an outbound path through the host's reviewed WireGuard route. [The site-link firewall](../site-link/README.md) must still restrict post-SNAT traffic to the selected Oracle/router tunnel addresses and TCP443. No network service port or router management port is published. When combining with [RADIUS](../radius-production/README.md), both files declare the same bridge options.

The existing service uses verified TLS and its existing HTTP Basic credential contract for `/rest/ip/hotspot/active`. It queries only the selected credential's sessions, deletes only returned session identifiers, and independently re-queries before treating termination as observed. Missing authority, TLS failure, timeout or ambiguous state remains unavailable/uncertain; this overlay changes no accounting or disconnect logic.

## Software checks and remaining acceptance

```bash
node --test pasofi-backend/infra/production/router-control-config.test.mjs
node pasofi-backend/infra/production/run-lab.mjs
```

The offline tests validate the real PEM/file contract and reject malformed scope, credential shape, symlinks, unsafe modes and a CA mount containing private keys. The production lab renders both disabled and enabled configurations with disposable material and checks network/mount ownership without starting router control or contacting any device. The network service's existing `routeros.test.mjs` separately tests actual TLS, credential forwarding, redirects, timeouts, foreign-session rejection and post-delete re-query against its local fixture.

Physical acceptance remains deferred: device identity and least-privilege account, current certificate/hostname, private DNS/routing, actual source after NAT, disconnect plus re-query, accounting/reboot/outage behavior and local recovery. A prepared configuration or passing software test does not establish those live results.
