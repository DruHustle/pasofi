#!/bin/bash
# Sourced by the two timer installers. Installs only the recorded source files.
set -euo pipefail
scheduler_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)
prepare_scheduler() {
  # The existing operator decides when to retire legacy schedules. Do not mask,
  # remove or stop any host units while staging the replacement.
  local unit state enabled record name
  for unit in "$@"; do
    state=$(systemctl show --property=ActiveState --value "$unit")
    case "$state" in inactive|failed) ;; *) echo 'A retained scheduler is active. Finish the job before switching timers.' >&2; return 1;; esac
    enabled=$(systemctl is-enabled "$unit" 2>/dev/null || true)
    case "$enabled" in disabled|static|not-found|masked|'') ;; *) echo 'A retained scheduler is enabled. Keep its tasks single-owned during the switch.' >&2; return 1;; esac
  done
  local names=(release-deploy.py deployment-backup.py deployment-restore.py scheduled-backup.py)
  for name in "${names[@]}"; do
    if [[ $name == scheduled-backup.py ]]; then cp -- "$scheduler_dir/$name" "$tmp/$name"; else cp -- "$scheduler_dir/../$name" "$tmp/$name"; fi
  done
  record=$(cd "$tmp" && sha256sum -- "${names[@]}" | sha256sum | cut -d' ' -f1)
  scheduler_runtime="/usr/local/lib/pasofi/scheduler/$record"
  sudo -n install -d -o root -g root -m 0755 "$scheduler_runtime"
  for name in "${names[@]}"; do
    if sudo -n test -e "$scheduler_runtime/$name"; then
      sudo -n cmp -s -- "$tmp/$name" "$scheduler_runtime/$name" || return 1
    else
      sudo -n install -o root -g root -m 0644 -- "$tmp/$name" "$scheduler_runtime/$name"
    fi
  done
}

install_scheduler_units() {
  local name target
  # Accept a byte-identical partial installation so interrupted runs can resume.
  for name in "$@"; do
    target="/etc/systemd/system/$name"
    if [[ -e $target || -L $target ]]; then
      [[ -f $target && ! -L $target ]] && sudo -n cmp -s -- "$tmp/$name" "$target" || {
        echo 'A different canonical unit is already installed. No unit was replaced.' >&2; return 1;
      }
    fi
  done
  for name in "$@"; do
    target="/etc/systemd/system/$name"
    if [[ ! -e $target ]]; then sudo -n install -o root -g root -m 0644 -- "$tmp/$name" "$target"; fi
  done
}
