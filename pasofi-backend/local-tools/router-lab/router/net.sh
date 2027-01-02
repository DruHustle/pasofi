#!/bin/sh
# Networks inside the router container. "wan" leads to the made-up internet, "lan" is the
# guest Wi-Fi with every phone in a network namespace of its own. Nothing can leave: all
# Docker networks of the lab are internal, and the addresses below exist only in here.
# net.sh GATEWAY_ADDRESS (the one that PasoFi's router scripts name)
GW=$1; [ -n "$GW" ] || exit 1
mount --make-shared / 2>/dev/null; mkdir -p /var/run/netns /etc/netns; ip link set lo up
ip tuntap add wan mode tap; ip addr add 10.99.0.1/24 dev wan; ip link set wan up
ip addr add 198.51.100.10/32 dev lo   # the internet
ip addr add $GW/32 dev lo             # PasoFi's gateway: relayed to the gateway container
ip addr add 198.51.100.30/32 dev lo   # the main website: relayed to the stand-in for Vercel
ip addr add 1.1.1.1/32 dev lo
ip link add br-lan type bridge forward_delay 0; ip link set br-lan up
ip tuntap add lan mode tap; ip link set lan master br-lan up
dnsmasq --interface=wan --bind-interfaces --except-interface=lo --no-resolv --no-hosts --dhcp-range=10.99.0.2,10.99.0.2,12h \
  --dhcp-option=3,10.99.0.1 --dhcp-option=6,10.99.0.1 --address=/hotspot.pasofi.mobile.onesa.eu/$GW --address=/api.pasofi.mobile.onesa.eu/$GW \
  --address=/login.pasofi.mobile.onesa.eu/$GW --address=/pasofi.mobile.onesa.eu/198.51.100.30 --address=/#/198.51.100.10 --local=/#/ --log-facility=/run/dnsmasq.log
