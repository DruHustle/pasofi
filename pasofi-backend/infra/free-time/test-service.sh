#!/bin/bash
# The installer, the unit and its limits under a real systemd, on a machine that is thrown away
# afterwards (the GitHub runner). Never on the server: it gives this machine the tunnel addresses.
set -euo pipefail
here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
unit=pasofi-free-time.service
[[ "${PASOFI_DISPOSABLE_HOST:-}" == 1 ]] || { echo 'Only for a disposable machine: PASOFI_DISPOSABLE_HOST=1' >&2; exit 2; }
if [[ -e /etc/pasofi || -e /etc/pamofi || -e "/etc/systemd/system/$unit" ]]; then echo 'This looks like the real server.' >&2; exit 2; fi
fail() { echo "$*" >&2; sudo -n journalctl --unit "$unit" --lines 40 --no-pager >&2; exit 1; }
ask() { rm -f /tmp/pasofi-free-time-answer; curl --silent --http0.9 --max-time 10 --output /tmp/pasofi-free-time-answer --write-out '%{http_code}' --interface "$1" "http://$2:8110/" || true; }

bash "$here/install.sh"
# No tunnel address exists yet, and the service is ready all the same.
systemctl is-active --quiet "$unit" || fail 'The service does not start without the tunnels.'
main=$(systemctl show "$unit" --property MainPID --value)
[[ "$(ps -o user= -p "$main")" != root ]] || fail 'The service runs as root.'
listening=$(ss --listening --tcp --numeric --no-header 'sport = :8110' | awk '{print $4}' | sort | tr '\n' ' ')
[[ "$listening" == '10.77.254.1:8110 10.77.254.4:8110 ' ]] || fail "It listens on: $listening"

# The tunnels come up. Every site gets its filler, then "no opinion" until there are three measurements.
for last in 1 2 4 5 9; do sudo -n ip address add "10.77.254.$last/32" dev lo; done
for pair in '2 1' '5 4'; do
  read -r router server <<<"$pair"
  ask "10.77.254.$router" "10.77.254.$server" >/dev/null
  [[ "$(head -c 1000 /tmp/pasofi-free-time-answer | tr -d x | wc -c)" == 0 && "$(wc -c </tmp/pasofi-free-time-answer)" -gt 10000 ]] || fail "No measurement for 10.77.254.$router"
  [[ "$(ask "10.77.254.$router" "10.77.254.$server")" == 503 ]] || fail "No answer for 10.77.254.$router"
done
# Everybody else gets nothing: the limits of the unit, and the program behind them.
for pair in '9 1' '5 1' '2 4'; do
  read -r other server <<<"$pair"
  [[ "$(ask "10.77.254.$other" "10.77.254.$server")" == 000 && ! -s /tmp/pasofi-free-time-answer ]] || fail "10.77.254.$other got an answer from 10.77.254.$server"
done
count=$(sudo -n journalctl --unit "$unit" --output cat --no-pager | grep -c '"counts": true' || true)
[[ "$count" == 2 ]] || fail "$count measurements in the journal"

# It comes back by itself.
sudo -n systemctl kill --signal=KILL "$unit"
for _ in $(seq 40); do
  sleep 0.5
  now=$(systemctl show "$unit" --property MainPID --value)
  [[ "$now" == 0 || "$now" == "$main" ]] || ! systemctl is-active --quiet "$unit" || break
done
[[ "$now" != 0 && "$now" != "$main" ]] || fail 'It did not come back.'
for last in 1 2 4 5 9; do sudo -n ip address del "10.77.254.$last/32" dev lo; done
sudo -n systemctl disable --now "$unit"
echo 'The free-time service works under systemd with its real limits.'
