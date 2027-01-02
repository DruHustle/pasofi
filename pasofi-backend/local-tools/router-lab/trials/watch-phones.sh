#!/bin/sh
# watch-phones.sh N... : asks every 2 s for each phone whether it is online, writes every change with the time; runs until /run/mon.stop
. /lab/router/lib.sh; rm -f /run/mon.stop /run/mon.log
one(){ last=; while [ ! -f /run/mon.stop ]; do a=$(ip netns exec p$1 curl -s -m 5 -o /dev/null -w '%{http_code}' http://connectivitycheck.gstatic.com/generate_204); [ "$a" = 204 ] && s=online || s="OFFLINE($a)"; [ "$s" != "$last" ] && { echo "$(date +%H:%M:%S) phone $1 $s" >> /run/mon.log; last=$s; }; sleep 2; done; }
for n in "$@"; do one $n & done; wait
