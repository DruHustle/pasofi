#!/bin/sh
# line.sh up | down | MS [LOSS%] : the site's internet line. "down": nobody behind the router
# reaches anything, PasoFi included; the router itself stays on. MS slows every answer down.
tc qdisc del dev wan root 2>/dev/null; tc qdisc del dev wan ingress 2>/dev/null
case $1 in up) :;;
down) tc qdisc add dev wan handle ffff: ingress
 # Only the lab's own view of the router (its plain web port) goes on working.
 tc filter add dev wan parent ffff: protocol ip prio 1 u32 match ip protocol 6 0xff match ip sport 80 0xffff match ip src 10.99.0.2/32 action ok
 tc filter add dev wan parent ffff: protocol all prio 9 u32 match u32 0 0 action drop;;
*) tc qdisc add dev wan root netem delay ${1}ms ${2:+loss $2%} limit 20000;; esac
echo "line: $1 $2"
