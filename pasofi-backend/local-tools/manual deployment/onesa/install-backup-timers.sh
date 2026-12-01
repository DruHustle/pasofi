#!/bin/bash
set -euo pipefail
umask 077
tmp=$(mktemp -d /tmp/pasofi-backup-units.XXXXXXXX)
trap 'rm -rf "$tmp"' EXIT
source "$(dirname -- "${BASH_SOURCE[0]}")/install-scheduler-runtime.sh"
prepare_scheduler pamofi-backup-{full,diff,check}.timer pamofi-backup@{full,diff,check}.service
cat > "$tmp/pasofi-backup@.service" <<'EOF'
[Unit]
Description=pasofi encrypted backup %i
After=docker.service network-online.target
Wants=network-online.target
[Service]
Type=oneshot
ExecStart=/usr/bin/python3 -I -B -S SCHEDULER_RUNTIME/scheduled-backup.py %i
TimeoutStartSec=4h
Nice=10
NoNewPrivileges=yes
EOF
cat > "$tmp/pasofi-backup-full.timer" <<'EOF'
[Unit]
Description=pasofi weekly full backup
[Timer]
OnCalendar=Sun *-*-* 01:15:00 UTC
RandomizedDelaySec=15m
Persistent=true
Unit=pasofi-backup@full.service
[Install]
WantedBy=timers.target
EOF
cat > "$tmp/pasofi-backup-diff.timer" <<'EOF'
[Unit]
Description=pasofi daily differential backup
[Timer]
OnCalendar=Mon..Sat *-*-* 02:15:00 UTC
RandomizedDelaySec=15m
Persistent=true
Unit=pasofi-backup@diff.service
[Install]
WantedBy=timers.target
EOF
cat > "$tmp/pasofi-backup-check.timer" <<'EOF'
[Unit]
Description=pasofi hourly backup health check
[Timer]
OnCalendar=*-*-* *:10:00 UTC
RandomizedDelaySec=5m
Persistent=true
Unit=pasofi-backup@check.service
[Install]
WantedBy=timers.target
EOF
sed -i "s|SCHEDULER_RUNTIME|$scheduler_runtime|" "$tmp/pasofi-backup@.service"
systemd-analyze calendar 'Sun *-*-* 01:15:00 UTC' 'Mon..Sat *-*-* 02:15:00 UTC' '*-*-* *:10:00 UTC' >/dev/null
install_scheduler_units pasofi-backup@.service pasofi-backup-{full,diff,check}.timer
sudo -n systemd-analyze verify /etc/systemd/system/pasofi-backup@.service /etc/systemd/system/pasofi-backup-{full,diff,check}.timer
sudo -n systemctl daemon-reload </dev/null
sudo -n systemctl enable --now pasofi-backup-full.timer pasofi-backup-diff.timer pasofi-backup-check.timer </dev/null
sudo -n systemctl list-timers --all --no-legend 'pasofi-backup-*'
printf 'PasoFi backup timers installed; failures are recorded locally in systemd journal. External alert delivery is not configured.\n'
