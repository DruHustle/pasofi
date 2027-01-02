#!/bin/bash
# Install the PasoFi site-health timers on the Onesa backend VM. Run from a
# reviewed checkout as the operator account that installed the other jobs:
#   bash 'pasofi-backend/local-tools/manual deployment/onesa/install-site-health.sh'
# Every three minutes: K0 (site01) and G0 (site02) WireGuard handshake age and
# ping, both sites' RADIUS containers and ensure timers, remote router access
# (only where the owner tunnel guard is installed), the free time by line speed
# (only where infra/free-time is installed), and the read-only queue checker.
# It also makes that guard wait for Tailscale when it starts. Daily: RADIUS
# transport certificate expiry. Failures use the installed PasoFi alert unit,
# which sends at most one alert per unit per 6 h. A site that is offline, and
# its return, have their own emails (site-outage-mail.py).
# Re-running is safe: it replaces only files it installed, never edits
# /etc/pasofi/site-health.env after creating it, and refuses foreign files.
set -euo pipefail
umask 077
here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
root=${PASOFI_SITE_HEALTH_ROOT:-}
marker='# Managed by pasofi install-site-health.sh'
units="$root/etc/systemd/system"
script="$root/usr/local/sbin/pasofi-site-health"
lib="$root/usr/local/lib/pasofi-site-health"
env_file="$root/etc/pasofi/site-health.env"
checker_source="$here/../../../infra/operations/check.mjs"
tmp=$(mktemp -d "${TMPDIR:-/tmp}/pasofi-site-health.XXXXXXXX")
trap 'rm -rf "$tmp"' EXIT
die() { printf 'install-site-health: %s\n' "$*" >&2; exit 1; }

for source in "$here/site-health-check.sh" "$here/site-outage-mail.py" "$here/site-health.env.example" "$here/owner-hub-wait-for-tailscale.conf" "$checker_source"; do
    [[ -f "$source" ]] || die "Run from a complete checkout; missing $source"
done
if [[ -f "$units/pasofi-alert@.service" ]]; then
    alert=pasofi-alert
elif [[ -f "$units/pamofi-alert@.service" ]]; then
    alert=pamofi-alert
else
    die 'No PasoFi alert unit is installed; run install-alerts.sh first.'
fi

node=${PASOFI_NODE:-$(command -v node || true)}
queues=1
if [[ -z "$node" ]] || ! "$node" -e 'process.exit(Number(process.versions.node.split(".")[0])>=20?0:1)' 2>/dev/null; then
    queues=0
    node=${node:-/usr/bin/node}
    printf 'Node.js 20 or newer was not found; the queue check is installed but not enabled.\n' >&2
fi

cp "$here/site-health-check.sh" "$tmp/pasofi-site-health"
cp "$checker_source" "$tmp/check.mjs"
cp "$here/site-outage-mail.py" "$tmp/"
printf '%s\n' "$marker" >"$tmp/.managed-by-install-site-health"
cat >"$tmp/pasofi-site-health@.service" <<EOF
$marker
[Unit]
Description=PasoFi site health check (%i)
After=docker.service network-online.target
Wants=network-online.target
OnFailure=$alert@%n.service
[Service]
Type=oneshot
EnvironmentFile=-/etc/pasofi/site-health.env
ExecStart=/usr/local/sbin/pasofi-site-health %i
# 3: the site is offline and its own email is out, so no general alert as well.
SuccessExitStatus=3
TimeoutStartSec=3m
NoNewPrivileges=yes
EOF
cat >"$tmp/pasofi-site-health@.timer" <<EOF
$marker
[Unit]
Description=PasoFi recurring site health check (%i)
[Timer]
OnBootSec=5m
OnUnitActiveSec=3m
RandomizedDelaySec=20s
AccuracySec=10s
[Install]
WantedBy=timers.target
EOF
cat >"$tmp/pasofi-radius-cert-expiry.timer" <<EOF
$marker
[Unit]
Description=PasoFi daily RADIUS transport certificate expiry check
[Timer]
OnCalendar=*-*-* 06:15:00 UTC
Persistent=true
RandomizedDelaySec=10m
Unit=pasofi-site-health@radius-certs.service
[Install]
WantedBy=timers.target
EOF
sed "s#^PASOFI_NODE=.*#PASOFI_NODE=$node#" "$here/site-health.env.example" >"$tmp/site-health.env"
bash -n "$tmp/pasofi-site-health"
cp "$here/owner-hub-wait-for-tailscale.conf" "$tmp/"

# name source destination mode, in this order: the check needs its helper, and
# the unit that accepts its exit code 3.
targets=(
    "lib|$tmp/.managed-by-install-site-health|$lib/.managed-by-install-site-health|0644"
    "lib|$tmp/check.mjs|$lib/check.mjs|0644"
    "lib|$tmp/site-outage-mail.py|$lib/site-outage-mail.py|0644"
    "unit|$tmp/pasofi-site-health@.service|$units/pasofi-site-health@.service|0644"
    "unit|$tmp/pasofi-site-health@.timer|$units/pasofi-site-health@.timer|0644"
    "unit|$tmp/pasofi-radius-cert-expiry.timer|$units/pasofi-radius-cert-expiry.timer|0644"
    "script|$tmp/pasofi-site-health|$script|0755"
)
guard_unit="$units/pasofi-owner-hub-guard.service"
guard=0
if [[ -f "$guard_unit" ]]; then
    guard=1
    targets+=("unit|$tmp/owner-hub-wait-for-tailscale.conf|$guard_unit.d/30-wait-for-tailscale.conf|0644")
fi
# Refuse before writing anything if a path belongs to someone else.
if [[ -e "$lib" || -L "$lib" ]] && ! grep -qxF "$marker" "$lib/.managed-by-install-site-health" 2>/dev/null; then
    die "Existing $lib was not installed by this script; refusing overwrite."
fi
for entry in "${targets[@]}"; do
    IFS='|' read -r kind _ destination _ <<<"$entry"
    [[ ! -L "$destination" ]] || die "Refusing symbolic link: $destination"
    if [[ "$kind" != lib && -e "$destination" ]] && ! grep -qxF "$marker" "$destination"; then
        die "Existing $destination was not installed by this script; refusing overwrite."
    fi
done

changed_units=0
sudo -n install -d -o root -g root -m 0755 "$lib"
(( ! guard )) || sudo -n install -d -o root -g root -m 0755 "$guard_unit.d"
for entry in "${targets[@]}"; do
    IFS='|' read -r kind source destination mode <<<"$entry"
    if [[ -f "$destination" ]] && cmp -s "$source" "$destination"; then
        continue
    fi
    sudo -n install -o root -g root -m "$mode" "$source" "$destination"
    printf 'Installed %s\n' "$destination"
    [[ "$kind" != unit ]] || changed_units=1
done
if [[ ! -e "$env_file" ]]; then
    sudo -n install -d -o root -g root -m 0755 "$(dirname "$env_file")"
    sudo -n install -o root -g root -m 0600 "$tmp/site-health.env" "$env_file"
    printf 'Created %s with the production defaults; review it.\n' "$env_file"
else
    printf 'Kept existing %s.\n' "$env_file"
fi

sudo -n systemd-analyze verify "$units/pasofi-site-health@.service" "$units/pasofi-site-health@.timer" "$units/pasofi-radius-cert-expiry.timer"
if (( changed_units )); then sudo -n systemctl daemon-reload </dev/null; fi
instances=(site01 site02)
(( ! guard )) || instances+=(router-access)
[[ ! -f "$units/pasofi-free-time.service" ]] || instances+=(free-time)
(( ! queues )) || instances+=(queues)
for instance in "${instances[@]}"; do
    sudo -n systemctl enable --now "pasofi-site-health@$instance.timer" </dev/null
done
sudo -n systemctl enable --now pasofi-radius-cert-expiry.timer </dev/null
# One immediate run of each, so the operator sees today's state. A first site
# failure is logged as "failure 1 of 2", a site without contact as "run 1 of 2"; the certificate check alerts at once
# while any RADIUS certificate is within 45 days of expiry.
for instance in "${instances[@]}" radius-certs; do
    sudo -n systemctl start "pasofi-site-health@$instance.service" </dev/null || true
    printf '\n== pasofi-site-health@%s: ' "$instance"
    sudo -n systemctl show "pasofi-site-health@$instance.service" --property=Result --value </dev/null
    sudo -n journalctl --unit "pasofi-site-health@$instance.service" --lines 3 --no-pager --output cat </dev/null || true
done
printf '\nPasoFi site-health timers installed (alerts via %s@.service).\n' "$alert"
