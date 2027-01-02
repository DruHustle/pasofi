#!/bin/bash
# Install or update the server half of the free time by line speed. Run it as the operator account
# from a reviewed checkout on the server. It starts the service and changes no firewall, so nothing
# can ask it before the guard steps in README.md.
set -euo pipefail
umask 077
here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
unit=pasofi-free-time.service
python3 -I - "$here/free-time-server.py" <<'PY'
import ast, sys
ast.parse(open(sys.argv[1]).read())
assert sys.version_info >= (3, 9), 'Python 3.9 or newer is needed'
PY
# "reno" measures a line in two seconds. Without the right to use it every measurement would fail.
case " $(cat /proc/sys/net/ipv4/tcp_allowed_congestion_control) " in
  *' reno '*) ;;
  *) echo 'This kernel does not let ordinary programs use TCP "reno". Nothing was installed.' >&2; exit 1 ;;
esac
sudo -n install -o root -g root -m 0755 "$here/free-time-server.py" /usr/local/sbin/pasofi-free-time
sudo -n install -o root -g root -m 0644 "$here/$unit" "/etc/systemd/system/$unit"
sudo -n systemd-analyze verify "/etc/systemd/system/$unit"
sudo -n systemctl daemon-reload </dev/null
sudo -n systemctl enable "$unit" </dev/null
sudo -n systemctl restart "$unit" </dev/null
sudo -n systemctl --no-pager --lines 4 status "$unit" </dev/null
echo 'PasoFi free time: the server half runs. Next: the guard of the tunnel, see README.md.'
