#!/bin/bash
set -euo pipefail
umask 077
# Never start a second owner for an installed timer or firewall rule.
for unit in pamofi-health.timer pamofi-health.service; do
  if systemctl is-active --quiet "$unit" || systemctl is-enabled --quiet "$unit"; then
    echo "Complete the scheduled unit cutover before installing replacement units." >&2
    exit 1
  fi
done
tmp=$(mktemp -d /tmp/pasofi-alert-units.XXXXXXXX)
trap 'rm -rf "$tmp"' EXIT
for p in /usr/local/sbin/pasofi-send-alert /usr/local/sbin/pasofi-health-check /etc/systemd/system/pasofi-alert@.service /etc/systemd/system/pasofi-health.service /etc/systemd/system/pasofi-health.timer; do [ ! -e "$p" ] || { echo "Existing PasoFi alert file; refusing overwrite: $p" >&2; exit 1; }; done
for unit in 'pasofi-backup@.service' pasofi-restore-drill.service pasofi-cert-renew.service; do [ ! -e "/etc/systemd/system/$unit.d/pasofi-alert.conf" ] || { echo "Existing PasoFi alert drop-in; refusing overwrite." >&2; exit 1; }; done
cat > "$tmp/pasofi-send-alert" <<'EOF'
#!/bin/bash
set -euo pipefail
umask 077
unit=${1:-}
[[ "$unit" =~ ^(pasofi|pamofi)-[A-Za-z0-9@_.:-]+$ ]] || { echo 'Invalid PasoFi unit name' >&2; exit 2; }
state=/var/lib/pasofi-alerts
install -d -o root -g root -m 0700 "$state"
exec 9>"$state/lock"
flock -w 15 9
stamp="$state/$(printf '%s' "$unit" | sha256sum | cut -d' ' -f1)"
now=$(date +%s)
if [ -f "$stamp" ]; then last=$(cat "$stamp"); [[ "$last" =~ ^[0-9]+$ ]] && [ $((now-last)) -lt 21600 ] && { echo 'pasofi alert rate-limited for this unit.'; exit 0; }; fi
/usr/bin/docker run --label eu.onesa.product=pasofi --rm --network host --read-only --tmpfs /tmp -e HOME=/tmp ghcr.io/oracle/oci-cli@sha256:daad6a840e60470dabc642ef2d18968bfa773bc8f5d2b0f488d061642f6d03b2 ons message publish --topic-id ocid1.onstopic.oc1.eu-frankfurt-1.amaaaaaadhe5tbaac2xweh2jnr6udw3t5c2uysergwizs7nuz7hipsxxbuia --title 'pasofi operational alert' --body "pasofi service $unit failed on Onesa Backend. Inspect its systemd journal and verify backups and service availability." --auth instance_principal --region eu-frankfurt-1 --query 'data."message-id"' --raw-output >/dev/null
printf '%s\n' "$now" > "$stamp"
echo 'pasofi operational alert accepted by Oracle Notifications.'
EOF
cat > "$tmp/pasofi-health-check" <<'EOF'
#!/bin/bash
set -euo pipefail
for service in postgres identity prepaid-access network notification assistant web internal-gateway gateway; do
 mapfile -t ids < <(docker ps --filter label=com.docker.compose.project=pasofi-production --filter "label=com.docker.compose.service=$service" --format '{{.ID}}')
 [ "${#ids[@]}" -eq 1 ] || { echo "Expected one running PasoFi $service container." >&2; exit 1; }
 container=${ids[0]}
 state=$(docker inspect "$container" --format '{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}')
 case "$state" in healthy|running) ;; *) echo "pasofi $service is $state" >&2; exit 1;; esac
done
curl -fsS --max-time 15 https://api.pasofi.mobile.onesa.eu/health/live | python3 -c 'import json,sys; d=json.load(sys.stdin); assert d.get("status")=="ok" and d.get("service")=="gateway"'
curl -fsS --max-time 20 https://pasofi.mobile.onesa.eu/api/capabilities | python3 -c 'import json,sys; d=json.load(sys.stdin); assert isinstance(d.get("networkAccess"),bool) and isinstance(d.get("staffSales"),bool)'
openssl x509 -in /home/ubuntu/pasofi/production/secrets/public_tls_cert -noout -checkend 1209600 >/dev/null
available=$(df -Pk / | awk 'NR==2 {print $4}')
[ "$available" -ge 2097152 ] || { echo 'pasofi host has less than 2 GiB free.' >&2; exit 1; }
echo 'pasofi service, public HTTPS, certificate and disk checks passed.'
EOF
cat > "$tmp/pasofi-alert@.service" <<'EOF'
[Unit]
Description=Send a pasofi failure alert for %i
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
Description=pasofi service and public HTTPS health check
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
Description=pasofi recurring service health check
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
bash -n "$tmp/pasofi-send-alert" "$tmp/pasofi-health-check"
for name in pasofi-send-alert pasofi-health-check; do sudo -n install -o root -g root -m 0755 "$tmp/$name" "/usr/local/sbin/$name"; done
for unit in pasofi-alert@.service pasofi-health.service pasofi-health.timer; do sudo -n install -o root -g root -m 0644 "$tmp/$unit" "/etc/systemd/system/$unit"; done
for unit in 'pasofi-backup@.service' pasofi-restore-drill.service pasofi-cert-renew.service; do sudo -n install -d -o root -g root -m 0755 "/etc/systemd/system/$unit.d"; sudo -n install -o root -g root -m 0644 "$tmp/pasofi-alert.conf" "/etc/systemd/system/$unit.d/pasofi-alert.conf"; done
sudo -n systemd-analyze verify /etc/systemd/system/pasofi-alert@.service /etc/systemd/system/pasofi-health.service /etc/systemd/system/pasofi-health.timer
sudo -n systemctl daemon-reload </dev/null
sudo -n systemctl enable --now pasofi-health.timer </dev/null
sudo -n systemctl start pasofi-health.service </dev/null
sudo -n systemctl show pasofi-health.service --property=Result --property=ExecMainStatus
printf 'PasoFi health and failure alert jobs installed.\n'
