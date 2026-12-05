#!/bin/bash
set -euo pipefail
umask 077
tmp=$(mktemp -d /tmp/pasofi-backup-units.XXXXXXXX)
trap 'rm -rf "$tmp"' EXIT
for kind in full diff check; do
  if [ -e "/etc/systemd/system/pamofi-backup-$kind.timer" ]; then
    echo 'Migrate the existing backup timer before installing a second schedule.' >&2
    exit 1
  fi
done
for p in /usr/local/sbin/pasofi-backup-run /etc/systemd/system/pasofi-backup@.service /etc/systemd/system/pasofi-backup-full.timer /etc/systemd/system/pasofi-backup-diff.timer /etc/systemd/system/pasofi-backup-check.timer; do
 [ ! -e "$p" ] || { echo "Existing PasoFi scheduler file; refusing overwrite: $p" >&2; exit 1; }
done
cat > "$tmp/pasofi-backup-run" <<'EOF'
#!/bin/bash
set -euo pipefail
case "${1:-}" in full|diff|check) kind=$1;; *) echo 'Invalid PasoFi backup job' >&2; exit 2;; esac
exec 9>/run/lock/pamofi-backup.lock
flock -w 900 9 || { echo 'PasoFi backup job lock timed out' >&2; exit 1; }
if [ "$kind" = check ]; then
 /usr/bin/docker exec -u postgres pamofi-production-postgres-1 pgbackrest --stanza=pamofi check
else
 /usr/bin/docker exec -u postgres pamofi-production-postgres-1 pgbackrest --stanza=pamofi --type="$kind" backup
 /usr/bin/docker exec -u postgres pamofi-production-postgres-1 pgbackrest --stanza=pamofi check
fi
EOF
cat > "$tmp/pasofi-backup@.service" <<'EOF'
[Unit]
Description=pasofi encrypted backup %i
After=docker.service network-online.target
Wants=network-online.target
[Service]
Type=oneshot
ExecStart=/usr/local/sbin/pasofi-backup-run %i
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
bash -n "$tmp/pasofi-backup-run"
systemd-analyze calendar 'Sun *-*-* 01:15:00 UTC' 'Mon..Sat *-*-* 02:15:00 UTC' '*-*-* *:10:00 UTC' >/dev/null
sudo -n install -o root -g root -m 0755 "$tmp/pasofi-backup-run" /usr/local/sbin/pasofi-backup-run
sudo -n install -o root -g root -m 0644 "$tmp/pasofi-backup@.service" /etc/systemd/system/pasofi-backup@.service
for kind in full diff check; do sudo -n install -o root -g root -m 0644 "$tmp/pasofi-backup-$kind.timer" "/etc/systemd/system/pasofi-backup-$kind.timer"; done
sudo -n systemd-analyze verify /etc/systemd/system/pasofi-backup@.service /etc/systemd/system/pasofi-backup-{full,diff,check}.timer
sudo -n systemctl daemon-reload </dev/null
sudo -n systemctl enable --now pasofi-backup-full.timer pasofi-backup-diff.timer pasofi-backup-check.timer </dev/null
sudo -n systemctl list-timers --all --no-legend 'pasofi-backup-*'
printf 'PasoFi backup timers installed; failures are recorded locally in systemd journal. External alert delivery is not configured.\n'
