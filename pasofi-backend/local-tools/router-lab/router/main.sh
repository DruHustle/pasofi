#!/bin/sh
# First program of the router container: networks, relays, made-up internet, then the virtual
# router from its prepared disk. Without one (first start) it prepares the router and keeps it.
. /lab/router/lib.sh; D=/lab/state/router/$SITE; rm -f /run/ready; exec 2>&1
say(){ echo "$(now) $*"; }
power(){ sh /lab/router/boot.sh > /run/boot.txt; e=$?; say "$(cat /run/boot.txt)"; [ $e = 0 ] || exit 1; }
sh /lab/router/net.sh $GATEWAY
python3 /lab/router/web.py > /run/web.log 2>&1 &
python3 /lab/router/relay.py $GATEWAY $CONTROL > /run/relay.log 2>&1 &
mkdir -p /vm; cd /vm
if [ -f $D/r.img ]; then cp $D/r.img /vm/; [ ! -f $D/vars.fd ] || cp $D/vars.fd /vm/; power
else
 say "first start: the router is being prepared"
 unzip -oq /chr.zip && mv chr-*.img r.img || { say "the router's image cannot be used"; exit 1; }
 [ "$(uname -m)" != aarch64 ] || dd if=/dev/zero of=vars.fd bs=1M count=64 2>/dev/null   # that firmware keeps its settings in a second disk
 power; say "$(sh /lab/router/mode-home.sh)"; sh /lab/router/setup.sh > /run/setup.log 2>&1; cat /run/setup.log
 if grep -qE '^FAIL|failure:|syntax error|Nothing changed|Not finished' /run/setup.log; then say "the router is NOT set up as wanted, see above"; exit 1; fi
 # Switched off properly, so that every file is really on the disk, then kept for the next starts.
 (ros '/system shutdown' > /dev/null 2>&1 &); n=0; while curl -s -m 2 -o /dev/null http://10.99.0.2/ && [ $n -lt 40 ]; do sleep 1; n=$((n+1)); done; sleep 8
 sh /lab/router/boot.sh off; cp r.img $D/r.img.new; [ ! -f vars.fd ] || cp vars.fd $D/vars.fd; mv $D/r.img.new $D/r.img
 power
fi
touch /run/ready; say "router $SITE ready"
while :; do sleep 3600; done
