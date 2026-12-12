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
readonly nft_sha256=9b0e5c29e6f8f83449be0aac7818a7a97d45c207b5e974ab23a307faa2bafec9

if [[ $EUID -ne 0 || $# -ne 1 || ( $1 != start && $1 != stop && $1 != reconcile ) ]]; then
  echo 'Run as root with exactly one argument: start, stop or reconcile.' >&2
  exit 2
fi

exec 9>/run/lock/pamofi-site02-firewall.lock
flock -x 9

rule=(-i "$wan" -p udp --dport "$port" -m comment --comment "$comment" -j ACCEPT)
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

if [[ $1 == start ]]; then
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
  echo 'PamoFi site-02 guard installed.'
elif [[ $1 == reconcile ]]; then
  # onesa-worker-firewall flushes and rebuilds the shared chain whenever Docker
  # or its own unit starts. Put back only this site's transport rule, and only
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
    exit 0
  fi
  iptables -I "$chain" 1 "${rule[@]}"
  echo 'Site-02 transport rule restored.'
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
  if ! nft list table inet "$table" >/dev/null 2>&1; then
    echo 'Transport closed, but the site guard table is missing or unreadable; inspect firewall state.' >&2
    exit 1
  fi
  nft delete table inet "$table"
  echo 'PamoFi site-02 guard removed.'
fi
