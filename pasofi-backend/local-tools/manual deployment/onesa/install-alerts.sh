#!/bin/bash
set -euo pipefail
umask 077
check="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/service-health-check.sh"
[[ -f "$check" ]] || { echo "Run from a complete checkout; missing $check" >&2; exit 1; }
tmp=$(mktemp -d /tmp/pasofi-alert-units.XXXXXXXX)
trap 'rm -rf "$tmp"' EXIT
for path in /etc/systemd/system/pamofi-health.timer /etc/systemd/system/pamofi-health.service; do
    if [[ -e "$path" || -L "$path" ]]; then
        printf 'Retire the existing legacy PasoFi health unit before installing: %s\n' "$path" >&2
        exit 1
    fi
done
for p in /usr/local/sbin/{pamofi,pasofi}-{send-alert,health-check} /etc/systemd/system/{pamofi,pasofi}-alert@.service /etc/systemd/system/pasofi-health.{service,timer}; do
    [[ ! -e "$p" && ! -L "$p" ]] || { echo "Existing PasoFi alert file; refusing overwrite: $p" >&2; exit 1; }
done
monitored_units=()
for suffix in 'backup@.service' restore-drill.service cert-renew.service; do
    unit="pasofi-$suffix"
    legacy_unit="pamofi-$suffix"
    if [[ ! -e "/etc/systemd/system/$unit" && -e "/etc/systemd/system/$legacy_unit" ]]; then
        unit="$legacy_unit"
    fi
    monitored_units+=("$unit")
done
for unit in "${monitored_units[@]}"; do
    for p in "/etc/systemd/system/$unit.d/"{pamofi,pasofi}-alert.conf; do
        [[ ! -e "$p" && ! -L "$p" ]] || { echo "Existing PasoFi alert drop-in; refusing overwrite: $p" >&2; exit 1; }
    done
done
cat > "$tmp/pasofi-send-alert" <<'EOF'
#!/bin/bash
set -euo pipefail
umask 077
unit=${1:-}
[[ "$unit" =~ ^(pamofi|pasofi)-[A-Za-z0-9@_.:-]+$ ]] || { echo 'Invalid PasoFi unit name' >&2; exit 2; }
state=/var/lib/pamofi-alerts
install -d -o root -g root -m 0700 "$state"
exec 9>"$state/lock"
flock -w 15 9
stamp="$state/$(printf '%s' "$unit" | sha256sum | cut -d' ' -f1)"
now=$(date +%s)
if [ -f "$stamp" ]; then last=$(cat "$stamp"); [[ "$last" =~ ^[0-9]+$ ]] && [ $((now-last)) -lt 21600 ] && { echo 'PasoFi alert rate-limited for this unit.'; exit 0; }; fi
/usr/bin/docker run --label eu.onesa.product=pasofi --rm --network host --read-only --tmpfs /tmp -e HOME=/tmp ghcr.io/oracle/oci-cli@sha256:daad6a840e60470dabc642ef2d18968bfa773bc8f5d2b0f488d061642f6d03b2 ons message publish --topic-id ocid1.onstopic.oc1.eu-frankfurt-1.amaaaaaadhe5tbaac2xweh2jnr6udw3t5c2uysergwizs7nuz7hipsxxbuia --title 'PasoFi operational alert' --body "PasoFi service $unit failed on Onesa Backend. Inspect its systemd journal and verify backups and service availability." --auth instance_principal --region eu-frankfurt-1 --query 'data."message-id"' --raw-output >/dev/null
printf '%s\n' "$now" > "$stamp"
echo 'PasoFi operational alert accepted by Oracle Notifications.'
EOF
cp "$check" "$tmp/pasofi-health-check"
cat > "$tmp/pasofi-alert@.service" <<'EOF'
[Unit]
Description=Send a PasoFi failure alert for %i
After=docker.service network-online.target
Wants=network-online.target
[Service]
Type=oneshot
ExecStart=/usr/local/sbin/pasofi-send-alert %i
TimeoutStartSec=2m
NoNewPrivileges=yes
EOF
cat > "$tmp/pasofi-health.service" <<'EOF'
[Unit]
Description=PasoFi service and public HTTPS health check
After=docker.service network-online.target
Wants=network-online.target
OnFailure=pasofi-alert@%n.service
[Service]
Type=oneshot
ExecStart=/usr/local/sbin/pasofi-health-check
TimeoutStartSec=2m
NoNewPrivileges=yes
EOF
cat > "$tmp/pasofi-health.timer" <<'EOF'
[Unit]
Description=PasoFi recurring service health check
[Timer]
OnBootSec=5m
OnUnitActiveSec=5m
RandomizedDelaySec=30s
Unit=pasofi-health.service
[Install]
WantedBy=timers.target
EOF
cat > "$tmp/pasofi-alert.conf" <<'EOF'
[Unit]
OnFailure=pasofi-alert@%n.service
EOF
for name in pasofi-send-alert pasofi-health-check; do bash -n "$tmp/$name"; done
for name in pasofi-send-alert pasofi-health-check; do sudo -n install -o root -g root -m 0755 "$tmp/$name" "/usr/local/sbin/$name"; done
for unit in pasofi-alert@.service pasofi-health.service pasofi-health.timer; do sudo -n install -o root -g root -m 0644 "$tmp/$unit" "/etc/systemd/system/$unit"; done
for unit in "${monitored_units[@]}"; do sudo -n install -d -o root -g root -m 0755 "/etc/systemd/system/$unit.d"; sudo -n install -o root -g root -m 0644 "$tmp/pasofi-alert.conf" "/etc/systemd/system/$unit.d/pasofi-alert.conf"; done
sudo -n systemd-analyze verify /etc/systemd/system/pasofi-alert@.service /etc/systemd/system/pasofi-health.service /etc/systemd/system/pasofi-health.timer
sudo -n systemctl daemon-reload </dev/null
sudo -n systemctl enable --now pasofi-health.timer </dev/null
sudo -n systemctl start pasofi-health.service </dev/null
sudo -n systemctl show pasofi-health.service --property=Result --property=ExecMainStatus
printf 'PasoFi health and failure alert jobs installed.\n'
