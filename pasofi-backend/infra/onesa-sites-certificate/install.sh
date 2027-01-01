#!/bin/bash
# Install or update the scripts and units for the Onesa sites certificates on the server. It
# starts nothing: README.md says when to switch the two timers on.
set -euo pipefail
umask 077
here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
lib=/usr/local/lib/pasofi-onesa-sites
units=/etc/systemd/system
tmp=$(mktemp -d "${TMPDIR:-/tmp}/pasofi-onesa-sites.XXXXXXXX")
trap 'rm -rf "$tmp"' EXIT
# The alert unit has the old name on servers that were set up under it.
alert=pasofi-alert
[ -f "$units/$alert@.service" ] || alert=pamofi-alert
[ -f "$units/$alert@.service" ] || { echo 'No PasoFi alert unit is installed; run install-alerts.sh first.' >&2; exit 1; }
for script in issue.sh check.sh names.sh; do bash -n "$here/$script"; done
sudo -n install -d -o root -g root -m 0755 "$lib"
sudo -n install -o root -g root -m 0755 "$here/dns-hook.sh" "$lib/dns-hook.sh"
sudo -n install -o root -g root -m 0644 "$here/names.sh" "$here/dns-seen.py" "$here/../production/acme-dns.py" "$lib/"
sudo -n install -o root -g root -m 0755 "$here/issue.sh" /usr/local/sbin/pasofi-onesa-sites-cert
sudo -n install -o root -g root -m 0755 "$here/check.sh" /usr/local/sbin/pasofi-onesa-sites-check
for unit in "$here"/pasofi-onesa-sites-*.service "$here"/pasofi-onesa-sites-*.timer; do
  sed "s/^OnFailure=.*/OnFailure=$alert@%n.service/" "$unit" > "$tmp/${unit##*/}"
  sudo -n install -o root -g root -m 0644 "$tmp/${unit##*/}" "$units/${unit##*/}"
done
sudo -n systemd-analyze verify "$units"/pasofi-onesa-sites-{cert,check}.{service,timer}
sudo -n systemctl daemon-reload </dev/null
echo 'Installed. No timer was switched on and no certificate was requested.'
