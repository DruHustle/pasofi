#!/usr/bin/env bash
# Install or remove the dedicated PamoFi site-02 guards without replacing the
# shared host's firewall. Run as root only after reviewing the named nft batch.
set -euo pipefail

readonly nft_file=${PAMOFI_SITE02_NFT_FILE:-/etc/pamofi/site02/guard.nft}
readonly interface=pfi-site02
readonly table=pfi_site02
readonly chain=ONESA_WORKER_INPUT
readonly comment=pamofi-site02-wireguard
readonly wan=enp0s6
readonly port=51823
readonly nft_sha256=a870a08b9753338e02cdefea892643739e2960d2b50be2985ed2d0b6e17a80f6

if [[ $EUID -ne 0 || $# -ne 1 || ( $1 != start && $1 != stop && $1 != reconcile && $1 != update ) ]]; then
  echo 'Run as root with exactly one argument: start, stop, reconcile or update.' >&2
  exit 2
fi

exec 9>/run/lock/pamofi-site02-firewall.lock
flock -x 9

rule=(-i "$wan" -p udp --dport "$port" -m comment --comment "$comment" -j ACCEPT)
# The router's speed question (infra/free-time) ends on this host itself, not in a
# container, so the shared chain must let it in as well as the guard table.
question=(-i "$interface" -s 10.77.254.5/32 -d 10.77.254.4/32 -p tcp --dport 8110 -m comment --comment pamofi-site02-speed-question -j ACCEPT)
allow_question() {
  iptables -C "$chain" "${question[@]}" 2>/dev/null || iptables -I "$chain" 1 "${question[@]}"
}
close_question() {
  if iptables -C "$chain" "${question[@]}" 2>/dev/null; then iptables -D "$chain" "${question[@]}"; fi
}
if ! interface_snapshot=$(ip -o link show); then
  echo 'Cannot inspect host interfaces; leave firewall state unchanged.' >&2
  exit 1
fi
interface_present=false
while IFS= read -r link_line; do
  if [[ $link_line == *": $interface:"* || $link_line == *": $interface@"* ]]; then
    interface_present=true
  fi
done <<< "$interface_snapshot"

if [[ $1 == start || $1 == update ]]; then
  [[ -f "$nft_file" && ! -L "$nft_file" ]] || { echo 'Reviewed nft batch is missing or is a symlink.' >&2; exit 1; }
  file_owner=$(stat -c '%u' "$nft_file")
  file_mode=$(stat -c '%a' "$nft_file")
  if [[ $file_owner != 0 || ! $file_mode =~ ^[0-7]{3,4}$ ]] || (( (8#$file_mode & 8#022) != 0 )); then
    echo 'Reviewed nft batch must be root-owned and not group/other writable.' >&2
    exit 1
  fi
  actual_sha256=$(sha256sum "$nft_file")
  if [[ ${actual_sha256%% *} != "$nft_sha256" ]]; then
    echo 'Reviewed nft batch digest does not match the site-02 plan.' >&2
    exit 1
  fi
fi

if [[ $1 == start ]]; then
  if [[ $interface_present == true ]]; then
    echo 'An existing site interface requires inspection before starting the guard.' >&2
    exit 1
  fi
  iptables -S "$chain" >/dev/null
  if nft list table inet "$table" >/dev/null 2>&1 || iptables -C "$chain" "${rule[@]}" 2>/dev/null; then
    echo 'Existing site guard requires inspection before starting.' >&2
    exit 1
  fi
  nft -c -f "$nft_file"
  nft -f "$nft_file"
  # If installing the port rule fails, undo only the table created above.
  if ! iptables -I "$chain" 1 "${rule[@]}"; then
    nft delete table inet "$table"
    echo 'Could not add the site transport rule; the new guard was removed.' >&2
    exit 1
  fi
  if ! allow_question; then
    echo 'Could not let the speed question in; free time keeps its last number. The tunnel is not affected.' >&2
  fi
  echo 'PamoFi site-02 guard installed.'
elif [[ $1 == update ]]; then
  # Put a newer reviewed batch in place of the running table while the tunnel is
  # up. nft applies delete and create as one transaction: there is no moment
  # without the guard, and a batch that fails leaves the old table as it is.
  # Connections, Docker's rules and the transport rule are not touched.
  if ! nft list table inet "$table" >/dev/null 2>&1; then
    echo 'There is no running site-02 guard table to update; use start.' >&2
    exit 1
  fi
  iptables -S "$chain" >/dev/null
  { printf 'delete table inet %s\n' "$table"; cat -- "$nft_file"; } | nft -c -f -
  { printf 'delete table inet %s\n' "$table"; cat -- "$nft_file"; } | nft -f -
  if ! allow_question; then
    echo 'The guard table is updated, but the speed question could not be let in.' >&2
    exit 1
  fi
  echo 'PamoFi site-02 guard updated in one step.'
elif [[ $1 == reconcile ]]; then
  # onesa-worker-firewall flushes and rebuilds the shared chain whenever Docker
  # or its own unit starts. Put back only this site's two tagged rules, and only
  # while the interface and its guard table are both in place.
  if [[ $interface_present != true ]]; then
    echo 'Site-02 interface is absent; nothing to reconcile.'
    exit 0
  fi
  if ! nft list table inet "$table" >/dev/null 2>&1; then
    echo 'Site-02 guard table is missing; the transport stays closed. Inspect before restarting the guard.' >&2
    exit 1
  fi
  iptables -S "$chain" >/dev/null
  if iptables -C "$chain" "${rule[@]}" 2>/dev/null; then
    echo 'Site-02 transport rule is present.'
  else
    iptables -I "$chain" 1 "${rule[@]}"
    echo 'Site-02 transport rule restored.'
  fi
  allow_question
else
  if [[ $interface_present == true ]]; then
    echo 'Stop the PamoFi WireGuard interface before removing its guard.' >&2
    exit 1
  fi
  # A missing or unreadable rule is not proof that the transport is closed.
  # Require the exact rule before changing anything and close it first.
  iptables -S "$chain" >/dev/null
  if ! iptables -C "$chain" "${rule[@]}" 2>/dev/null; then
    echo 'Site transport rule is missing or unreadable; inspect firewall state.' >&2
    exit 1
  fi
  iptables -D "$chain" "${rule[@]}"
  close_question
  if ! nft list table inet "$table" >/dev/null 2>&1; then
    echo 'Transport closed, but the site guard table is missing or unreadable; inspect firewall state.' >&2
    exit 1
  fi
  nft delete table inet "$table"
  echo 'PamoFi site-02 guard removed.'
fi
