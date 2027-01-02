#!/bin/sh
# phone.sh N new|off|on|leave|address XX|dhcp|probe|online|get URL|trial|login USER PASS|page [PATH]|load BYTES
# A phone is a network namespace of its own behind the router, with its own Wi-Fi address
# (02:00:00:00:01:N, N from 1 to 250; "address XX" gives it a new one: 02:00:00:00:XX:N).
# new: joins for the first time. off: radio gone at once. on: back, asks for an IP address again.
. /lab/router/lib.sh
n=$1; c=$2; shift 2; NS=p$n; X="ip netns exec $NS"; C="$X curl -sk -m ${TO:-20} -A Mozilla/5.0"
lease(){ $X udhcpc -i wlan0 -n -q -t 6 -T 1 -s /lab/router/udhcpc.sh 2>&1 | grep -iE 'fail|no lease'; [ -f /run/dhcp-wlan0-$NS ] && sed 's/ lease.*//' /run/dhcp-wlan0-$NS; }
words(){ sed 's/<script>.*<\/script>//; s/<[^>]*>/ /g' | tr -s ' \n\r\t' ' ' | cut -c1-${1:-300}; echo; }
case $c in
new) ip netns del $NS 2>/dev/null; ip link del v$n 2>/dev/null; rm -f /run/mac-$NS /run/dhcp-wlan0-$NS; ip netns add $NS; mkdir -p /etc/netns/$NS; echo > /etc/netns/$NS/resolv.conf
  ip link add v$n type veth peer name w$n; ip link set v$n master br-lan up; ip link set w$n netns $NS; $X ip link set lo up; $X ip link set w$n name wlan0; $X ip link set wlan0 address $(mac $n) up; echo "phone $n ($(mac $n)) $(lease)";;
off) ip link set v$n down; echo "phone $n: Wi-Fi gone";;
on) ip link set v$n up; echo "phone $n: back, $(lease)";;
leave) ip netns del $NS; ip link del v$n 2>/dev/null; rm -f /run/mac-$NS; echo "phone $n is gone for good";;
address) printf '02:00:00:00:%s:%02X' "$1" $n > /run/mac-$NS; ip link set v$n up; $X ip link set wlan0 down; $X ip link set wlan0 address $(mac $n) up; echo "phone $n has the address $(mac $n) now, $(lease)";;
dhcp) lease;;
probe) # what Android and iPhone ask to find out whether they are online; joining phones do this by themselves
  a=$($C -o /dev/null -w '%{http_code} %{redirect_url}' http://connectivitycheck.gstatic.com/generate_204); echo "phone $n: $([ "$a" = "204 " ] && echo online || echo "not online ($a)")"; [ "$a" = "204 " ];;
online) # online MAX_SECONDS : asks every second until the phone is online, without opening any page
  up(){ cut -d' ' -f1 /proc/uptime; }; s=$(up); e=$(( $(date +%s) + ${1:-30} )); while [ $(date +%s) -le $e ]; do a=$($C -m 4 -o /dev/null -w '%{http_code}' http://connectivitycheck.gstatic.com/generate_204); [ "$a" = 204 ] && { echo "phone $n: online after $(echo "$s $(up)" | awk '{printf "%.1f", $2-$1}') s"; exit 0; }; sleep 1; done; echo "phone $n: still not online after ${1:-30} s"; exit 1;;
get) $C "$@";;
trial) $C -o /tmp/t$n -w '%{http_code} in %{time_total}s ' -d "username=T-$(mac $n)" https://$H/login; words < /tmp/t$n;;
login) $C -o /tmp/t$n -w '%{http_code} in %{time_total}s ' --data-urlencode "username=$1" --data-urlencode "password=$2" https://$H/login; grep -oE 'data-error="[^"]*"' /tmp/t$n || words < /tmp/t$n;;
page) $C -L -o /tmp/t$n -w '%{http_code} %{url_effective} in %{time_total}s ' https://$H${1:-/login}; words 400 < /tmp/t$n;;
disconnect) $C -o /tmp/t$n -w '%{http_code} ' https://$H/logout; words < /tmp/t$n;;
load) $C -m ${TO:-50} -o /dev/null -w "phone $n: %{size_download} bytes in %{time_total}s\n" "http://example.com/bytes/$1";;
*) sed -n 2,6p $0; exit 1;;
esac
