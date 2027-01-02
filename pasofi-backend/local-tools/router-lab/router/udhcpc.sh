#!/bin/sh
# Called by udhcpc in the phone's namespace. Only the phone's own resolv.conf is written.
NS=$(ip netns identify $$)
case $1 in deconfig) ip addr flush dev $interface;; bound|renew)
 ip addr flush dev $interface; ip addr add $ip/${mask:-24} dev $interface; ip route replace default via $router dev $interface
 echo "nameserver ${dns%% *}" > /etc/netns/$NS/resolv.conf
 echo "address $ip lease ${lease}s" > /run/dhcp-$interface-$NS;; esac
