#!/bin/bash
set -euo pipefail
umask 077
tmp=$(mktemp -d /tmp/pasofi-restore-units.XXXXXXXX)
trap 'rm -rf "$tmp"' EXIT
source "$(dirname -- "${BASH_SOURCE[0]}")/install-scheduler-runtime.sh"
prepare_scheduler pamofi-restore-drill.timer pamofi-restore-drill.service
cat > "$tmp/pasofi-restore-drill.service" <<'EOF'
[Unit]
Description=pasofi isolated backup restore drill
After=docker.service network-online.target
Wants=network-online.target
[Service]
Type=oneshot
ExecStart=/usr/bin/python3 -I -B -S SCHEDULER_RUNTIME/scheduled-backup.py restore
TimeoutStartSec=4h
Nice=10
NoNewPrivileges=yes
EOF
cat > "$tmp/pasofi-restore-drill.timer" <<'EOF'
[Unit]
Description=pasofi monthly isolated backup restore drill
[Timer]
OnCalendar=*-*-08 04:30:00 UTC
RandomizedDelaySec=15m
Persistent=true
Unit=pasofi-restore-drill.service
[Install]
WantedBy=timers.target
EOF
sed -i "s|SCHEDULER_RUNTIME|$scheduler_runtime|" "$tmp/pasofi-restore-drill.service"
systemd-analyze calendar '*-*-08 04:30:00 UTC' >/dev/null
install_scheduler_units pasofi-restore-drill.service pasofi-restore-drill.timer
sudo -n systemd-analyze verify /etc/systemd/system/pasofi-restore-drill.service /etc/systemd/system/pasofi-restore-drill.timer
sudo -n systemctl daemon-reload </dev/null
sudo -n systemctl enable --now pasofi-restore-drill.timer </dev/null
sudo -n systemctl list-timers --all --no-legend pasofi-restore-drill.timer
printf 'Monthly PasoFi restore drill timer installed; external alert delivery remains unconfigured.\n'
