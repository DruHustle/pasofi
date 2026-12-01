# Guarded notification startup

This preparation starts an **already-created, stopped notification container**.
It does not install a credential, create/recreate a container, invoke Compose
`up`, build/pull an image, change a network, qualify the email channel, or send a
message. Installation and the first actual guarded lifecycle remain separate
operator actions. Do not infer host/systemd/container acceptance from offline
Python tests.

The fixed scope is project `pasofi-production`, service `notification`, through
`unix:///var/run/docker.sock`. Preserve the currently observed immutable image,
all unrelated application settings, the internal services/database attachments,
mounts, security options and resource limits. The existing channel capability
must remain false until the real provider, sender and owned delivery are
qualified. Possession of a key alone is not that qualification.

## Private preparation and provenance

The operator first repeats the existing release-deploy origin inspection against
the current notification container. Retain the full private before-state and
the canonical `origin_record` result. Do not reuse an old container ID or origin
observation after another deployment. Render **every** ordered current Compose
input with its recorded environment input; do not guess a `.env`, omit an
overlay, or reconstruct the service from its image alone.

Prepare a full, self-contained resolved JSON model in the root-owned mode-0700
directory `/var/lib/onesa/pasofi-invoice-delivery/notification`. Preserve literal
Compose dollar escaping using the existing release helper's `write_compose`.
The model may contain the complete project; the startup helper never starts
another service. The only intended overlay changes are the reviewed direct
email settings/key mount, the invoice external network attachment, and
`restart: 'no'`. Pin notification's `image` to the exact existing
`sha256:...` image ID. Review that narrow before/after model difference privately.

After the separately authorized egress installation/route qualification, stop
and recreate **only notification**, in a stopped state, from those full inputs.
Use the private directory as the recorded Compose project working directory and
explicit `/dev/null` for its environment file. The helper refuses a running,
paused, restarting, foreign, or automatically restarting container. It cannot
be used to adopt the existing `unless-stopped` worker without that preparation.

Keep individual bind-mounted files read-only and include every actual source in
the manifest. Bind directories, writable binds and named volumes are deliberately
unsupported by this narrow lifecycle; an unexpected mount requires review, not
an ignored hash. Each input must be a regular file with one link, no symlink
traversal or group/other write permission. Its bytes, UID, GID and mode are bound.
Preserve readability by the image's existing service user; do not switch to root
or make a protected key world-readable to resolve a permission error.

The directory contains:

| File | Contract |
| --- | --- |
| `*.compose.json` | Ordered complete resolved inputs, root-owned mode 0600 |
| `origin.json` | Root-owned 0600 JSON with `before` and `prepared`, each the full canonical `release-deploy.py origin_record` result |
| `manifest.json` | Root-owned 0600 manifest described below |
| `startup-attempt.json` | Created atomically by the helper before any runtime action; never manually fabricate/delete uncertain state |
| `.pasofi-release-pasofi-production.lock` | Same origin deployment lock used by release-deploy; all future notification lifecycle changes must honor it |

The canonical origin records contain `service`, `container_id`, `image_id`,
`config_hash`, `runtime_sha256`, `working_directory`, ordered `compose_files`,
ordered `environment_files`, and `environment_mode`. Each recorded input has
`path` and `sha256`. Both before/prepared image IDs must match the preserved
image. The prepared record must describe the exact private inputs and explicit
empty environment. Its original `runtime_sha256` is retained as evidence; it is
**not** compared across start/stop because Docker endpoint fields legitimately
change.

The manifest has exactly this structure; placeholders below are not deployable
values and must be derived from fresh private observations:

```json
{
  "version": 1,
  "project": "pasofi-production",
  "service": "notification",
  "containerId": "<64-character prepared container ID>",
  "imageId": "sha256:<existing immutable image ID>",
  "compose": {
    "workingDirectory": "/var/lib/onesa/pasofi-invoice-delivery/notification",
    "environmentFile": "/dev/null",
    "files": [{"path": "<absolute private .compose.json path>", "sha256": "<file hash>"}],
    "configHash": "<actual Compose notification hash>",
    "resolvedSha256": "<digest of actual full resolved Compose model>"
  },
  "staticSha256": "<digest of stable_container(prepared inspect)>",
  "networks": {
    "pasofi-production_database": {"id": "<network ID>", "sha256": "<network projection digest>"},
    "pasofi-production_services": {"id": "<network ID>", "sha256": "<network projection digest>"},
    "pasofi-production_invoice_egress": {"id": "<network ID>", "sha256": "<network projection digest>"}
  },
  "inputs": [{"path": "<actual read-only mounted file>", "sha256": "<file hash>", "uid": 0, "gid": 0, "mode": 256}],
  "originEvidence": {"path": "/var/lib/onesa/pasofi-invoice-delivery/notification/origin.json", "sha256": "<origin file hash>"}
}
```

Use this module's pure `digest`, `stable_container`, `network_projection`, and
read-only `input_record` functions in the private preparation script to avoid a
different serialization convention. `digest` is SHA-256 of ASCII-escaped JSON
with sorted keys and compact separators. `mode` is the numeric permission value
(for example 0400 octal is 256 decimal), not a string. The manifest is private:
do not print it or hashes of low-entropy secret values in public receipts.

`staticSha256` covers `Id`, `Image`, full `Config`, full `HostConfig`, all mount
attributes sorted by destination, and configured network properties. The one
HostConfig normalization is a present `OomKillDisable` value that is exactly
Boolean `false` or JSON `null`: both hash as `false`. An isolated actual Docker
lifecycle observed that first-start initialization, and reconstructing only that
field reproduced the affected notification's original prepared hash. Missing,
`true`, numeric zero, strings and all other fields remain distinct; the input
inspection object is never mutated. This does not require rewriting a manifest
prepared with `false`, or infer the host's cgroup version. The projection omits
dynamic endpoint addresses/IDs and sandbox fields. Network names are fixed;
separate actual network IDs and structural hashes bind their identity. A never
started stopped container may have an empty endpoint NetworkID only when the
separate network inspection matches. A running container must report the exact
IDs. The database/services networks must remain internal, and the invoice
network must have no other container endpoint during startup.

Each startup rerenders the full private models with explicit `/dev/null`, checks
the actual Compose service hash against its container label, and verifies the
immutable local image. All file/model/static checks run again immediately before
start and after readiness. No inherited Docker host, Compose environment or
credential directory is used.

## Installation and lifecycle

Install the exact reviewed `invoice-egress.py` as root-owned mode 0755 at
`/usr/local/sbin/pasofi-invoice-egress`. The startup source pins its SHA-256 to
`625b65e539d5d0a03cd72c0a74ec4f86a81ed64e15433d1228700ad9a3145179`;
do not replace either helper with an unreviewed version. Install
`notification-startup.py` as root-owned mode 0755 at
`/usr/local/sbin/pasofi-notification-startup`, and install the adjacent startup
unit from the reviewed source. The default command is a read-only preflight:

```sh
/usr/local/sbin/pasofi-notification-startup inspect
```

The startup unit uses `Requisite=docker.service`; it never starts/restarts the
Docker daemon. `PartOf=docker.service` propagates an already-requested Docker
stop/restart to notification only. `RemainAfterExit=yes` retains the successful
notification lifecycle for the matching stop/cleanup invocation. There is no
automatic notification restart loop or repeated provider operation.

After successful preflight, an explicit unit start follows this sequence:

1. Acquire the notification origin lock and recheck all private/runtime inputs.
2. Atomically fsync an invocation-bound marker for the exact container/image.
3. Run the pinned egress helper's `guard --apply`, then `refresh --apply`.
4. Recheck the stopped container and inputs, then `docker container start` only
   that full immutable container ID.
5. Wait at most 60 seconds for the existing approved Docker healthcheck, then
   verify the inputs/static container/network identity again.

Mutating modes require `--apply` and the systemd-provided `INVOCATION_ID`.
The same unit cycle passes that ID to startup, normal stop and `ExecStopPost`.
Do not spoof a new ID to adopt another running worker. A refused preflight has no
marker and therefore cannot stop or deny a pre-existing running container.

Any exception after the durable marker triggers a bounded owned-container stop
and an independent egress deny attempt. A lost start/stop response is resolved
only by inspecting the exact ID; no replacement container is created. Cleanup
checks ID, immutable image and Compose ownership, even if current private model
files have changed. It will not stop a replacement/foreign container. The marker
is cleared only after the exact container is observed stopped with restart=no
**and** the accepted egress helper confirms its deny. Otherwise the unit fails,
the marker is retained, and operator containment is required. No raw stderr,
environment value, model, credential or Docker output reaches diagnostics.

`ExecStopPost` covers a killed/timed-out startup under a functioning system
manager. It cannot guarantee cleanup after a killed manager, unavailable kernel,
failed Docker daemon or host failure. The 25-minute start budget includes the
bounded egress subprocesses and provenance/readiness checks; stop has a ten-minute
budget. Keep the existing notification SIGTERM shutdown policy and durable queue.

The periodic refresh service must be ordered after and bound to the successful
notification lifecycle before enabling its timer. An independently active timer
could otherwise release a cleanup deny after a startup failure. Install only the
reviewed `notification-refresh-ordering.conf` at
`/etc/systemd/system/pasofi-invoice-egress-refresh.service.d/notification-startup.conf`
(root-owned mode 0644). Its `Requisite`, `After` and `PartOf` dependencies target
only `pasofi-notification-startup.service`: a refresh needs an already successful
startup and finishes its stop before notification cleanup. Reload the reviewed
units deliberately; the helper itself performs no systemctl mutation. It reads
the resolved dependencies and refuses startup unless all three bindings are
present and no refresh is active. No whole-Docker drop-in is involved. A
controlled actual start/stop and later reboot qualification are separate from
source review.

## Offline acceptance

```sh
python3 -B -m unittest discover -s pasofi-backend/infra/production -p test_notification_startup.py -v
python3 -B -m unittest discover -s pasofi-backend/infra/production -p test_invoice_egress.py -v
```

These tests replace every Docker, egress and readiness operation with owned
fixtures. They verify ordering, identity/input drift, uncertain start/stop
responses, failure containment, marker boundaries and secret-free diagnostics.
They are not actual Docker, firewall, systemd, network, provider or email tests.

Primary systemd contracts: [service cleanup and oneshot state](https://www.freedesktop.org/software/systemd/man/latest/systemd.service.html),
[invocation IDs](https://www.freedesktop.org/software/systemd/man/latest/systemd.exec.html#%24INVOCATION_ID),
and [unit dependency ordering](https://www.freedesktop.org/software/systemd/man/latest/systemd.unit.html).
