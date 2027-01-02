#!/bin/sh
# ft.sh link | far | serve [RULES] | stop | shape MBIT|free | log [N] | imp FILE [SECONDS] | lim | setlim T | flog [N]
# The free time by line speed inside this lab: a real WireGuard tunnel between the virtual router and this container, and PasoFi's own service at its end.
# The tunnel's two addresses are the ones that PasoFi's router scripts name for K0; they are read from there and exist only in here.
. /lab/router/lib.sh; R=/run/ft; mkdir -p $R; FT=/lab/src/now/pasofi-backend/pasofi-routeros/portal/free-time; S=/lab/src/now/pasofi-backend/infra/free-time/free-time-server.py
of(){ sed -n "s/^:local $1 ({\"K0\"=\([0-9.]*\);.*/\1/p" $FT/speed-server-access.rsc; }; ROUTER=$(of ours); SERVER=$(of server); [ -n "$ROUTER" ] && [ -n "$SERVER" ] || { echo "speed-server-access.rsc has changed: no addresses found"; exit 1; }
c=$1; [ $# -gt 0 ] && shift
case $c in
link) ros "/interface/wireguard/add name=lab-tunnel listen-port=51821 mtu=1420; /ip/address/add address=$ROUTER/32 interface=lab-tunnel; /ip/route/add dst-address=$SERVER/32 gateway=lab-tunnel; /ip/firewall/nat/add chain=srcnat out-interface=lab-tunnel action=masquerade comment=lab"
 g interface/wireguard | jq -r '.[0]."public-key"' > $R/router.pub; cd $R; openssl genpkey -algorithm X25519 -outform DER -out w.der 2>/dev/null; tail -c 32 w.der | base64 > srv.key; PB=$(openssl pkey -inform DER -in w.der -pubout -outform DER | tail -c 32 | base64)
 q PUT interface/wireguard/peers -d "{\"interface\":\"lab-tunnel\",\"public-key\":\"$PB\",\"endpoint-address\":\"10.99.0.1\",\"endpoint-port\":\"51821\",\"allowed-address\":\"$SERVER/32\",\"persistent-keepalive\":\"25s\"}"
 ip link del wg-lab 2>/dev/null; ip link add wg-lab type wireguard && python3 /lab/router/wgset.py wg-lab "$(cat srv.key)" 51821 "$(cat router.pub)" $ROUTER; ip addr add $SERVER/32 dev wg-lab; ip link set wg-lab mtu 1420 up; ip route add $ROUTER/32 dev wg-lab; ip link set wan gso_max_segs 1
 sleep 3; ping -c 2 -W 2 $ROUTER | tail -2;;
far) # the service gets a place of its own, two hops away: far -- mid -- this container -- router. The narrow place is mid's way towards here, the delay comes behind it.
 [ -f $R/pid ] && kill $(cat $R/pid) 2>/dev/null; rm -f $R/pid; tc qdisc del dev wan root 2>/dev/null; ip link del wg-lab 2>/dev/null; ip netns add far; ip netns add mid
 ip link add c0 type veth peer name m0; ip link set m0 netns mid; ip netns exec mid ip link add m1 type veth peer name f0; ip netns exec mid ip link set f0 netns far
 ip addr add 10.98.1.1/30 dev c0; ip link set c0 up; ip netns exec mid sh -c 'ip addr add 10.98.1.2/30 dev m0; ip addr add 10.98.2.1/30 dev m1; ip link set m0 up; ip link set m1 up; ip route add default via 10.98.1.1; [ "$(cat /proc/sys/net/ipv4/ip_forward)" = 1 ] || echo 1 > /proc/sys/net/ipv4/ip_forward'
 ip netns exec far sh -c 'ip link set lo up; ip addr add 10.98.2.2/30 dev f0; ip link set f0 up; ip route add default via 10.98.2.1'; ip route add 10.98.2.0/30 via 10.98.1.2
 ip link set c0 gso_max_segs 1; ip netns exec mid ip link set m0 gso_max_segs 1; ip netns exec mid ip link set m1 gso_max_segs 1; ip netns exec far ip link set f0 gso_max_segs 1
 cd $R; ROUTER=$ROUTER SERVER=$SERVER ip netns exec far sh -c 'ip link add wg-lab type wireguard && python3 /lab/router/wgset.py wg-lab "$(cat srv.key)" 51821 "$(cat router.pub)" $ROUTER; ip addr add $SERVER/32 dev wg-lab; ip link set wg-lab mtu 1420 up; ip route add $ROUTER/32 dev wg-lab'
 ros '/ip/route/add dst-address=10.98.2.0/30 gateway=10.99.0.1; /interface/wireguard/peers/set [find interface=lab-tunnel] endpoint-address=10.98.2.2'; sleep 6; ip netns exec far ping -c 3 -W 2 $ROUTER | tail -2;;
serve) [ -f $R/pid ] && kill $(cat $R/pid) 2>/dev/null; sleep 0.5; RULES="$1" setsid ip netns exec far python3 -IB $S K0=$SERVER/$ROUTER >> $R/log 2>&1 < /dev/null & echo $! > $R/pid; sleep 1; tail -1 $R/log;;
stop) kill $(cat $R/pid); rm -f $R/pid; echo "the service is stopped";;
shape) for d in wan c0; do tc qdisc del dev $d root 2>/dev/null; done; M="ip netns exec mid tc"; $M qdisc del dev m0 root 2>/dev/null; [ "$1" = free ] && { echo "line: free"; exit 0; }; k=$(echo "$1" | awk '{printf "%d",$1*1000}')
 $M qdisc add dev m0 root handle 1: htb default 1 r2q 1; $M class add dev m0 parent 1: classid 1:1 htb rate ${k}kbit burst 1600 cburst 1600 quantum 1514; $M qdisc add dev m0 parent 1:1 bfifo limit $(( k * 1000 / 8 ))
 tc qdisc add dev wan root netem delay 90ms limit 20000; tc qdisc add dev c0 root netem delay 90ms limit 20000; echo "line: $1 Mbit/s, 180 ms there and back";;
log) tail -${1:-10} $R/log;;
imp) f=$FT/$1; n=$1; if [ -n "$2" ]; then sed "s/:local every 1m/:local every ${2}s/; s/startup-delay=1m/startup-delay=1s/; s/timeout=10s thr-http-time=10s/timeout=${2}s thr-http-time=${2}s/; s/:local calm 10m/:local calm ${3:-10m}/" $f > $R/$n; f=$R/$n; fi; jq -n --arg n "$n" --rawfile c "$f" '{name:$n,contents:$c}' > /tmp/imp; id=$(g "file?name=$n&.proplist=.id" | jq -r '.[0].".id"//empty'); [ -n "$id" ] && q DELETE "file/$id"; q PUT file --data-binary @/tmp/imp
 ros ":global pasofiRouter \"K0\"; :onerror e in={/import file-name=$n verbose=no} do={:put \$e}" | tr -d '\r' | grep -v '^Script file loaded' | grep .;;
lim) g "ip/hotspot/profile?name=pfi-guest20&.proplist=trial-uptime-limit" | jq -r '.[0]."trial-uptime-limit"';;
setlim) ros "/ip hotspot profile set [find name=pfi-guest20] trial-uptime-limit=$1";;
flog) g "log?.proplist=time,topics,message" | jq -r '.[]|select(.message|test("^PasoFi: free time"))|.time[11:]+" "+.message' | tail -${1:-8};;
*) sed -n 2,3p $0;;
esac
