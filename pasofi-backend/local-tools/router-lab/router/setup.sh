#!/bin/sh
# Set the virtual router up as a guest HotSpot of PasoFi. SITE, SITE_NAME, LAN
# and GATEWAY come from the container. Settings that PasoFi has as scripts come from there.
. /lab/router/lib.sh; D=/lab/state/router/$SITE
put(){ q PUT "$1" -d "$(printf '%s' "$2" | sed "s/LAN\./$LAN./g")"; }
q PATCH ip/dhcp-client/*1 -d '{"use-peer-dns":"yes"}'
put ip/address '{"address":"LAN.1/24","interface":"ether2"}'
put ip/pool '{"name":"guest","ranges":"LAN.50-LAN.199"}'
put ip/dhcp-server/network '{"address":"LAN.0/24","gateway":"LAN.1","dns-server":"LAN.1"}'
put ip/dhcp-server '{"name":"guest","interface":"ether2","address-pool":"guest","lease-time":"30m","disabled":"no"}'
put ip/dns/static '{"name":"login.pasofi.mobile.onesa.eu","address":"LAN.1"}'
q POST ip/dns/set -d '{"allow-remote-requests":"yes"}'
q PUT ip/firewall/nat -d '{"chain":"srcnat","out-interface":"ether1","action":"masquerade"}'
for f in ca.crt router.crt router.key; do jq -n --arg n lab-$f --rawfile c $D/$f '{name:$n,contents:$c}' > /tmp/b; q PUT file --data-binary @/tmp/b; done
ros '/certificate import file-name=lab-ca.crt name=lab-ca passphrase="" trusted=yes; /certificate import file-name=lab-router.crt name=lab-router passphrase="" trusted=yes; /certificate import file-name=lab-router.key passphrase=""' | tr '\r\n' '  '; echo
q PUT user/group -d '{"name":"pasofi-control","policy":"read,write,api,rest-api"}'
q PUT user -d "{\"name\":\"pasofi-control\",\"group\":\"pasofi-control\",\"password\":\"$(cat $D/control-password)\"}"
ros '/ip service set www-ssl certificate=lab-router disabled=no'
sh /lab/router/pages.sh /lab/build/live/pages-$SITE pasofi-live; sh /lab/router/pages.sh /lab/build/now/pages-$SITE pasofi-now
q PUT radius -d "{\"service\":\"hotspot\",\"address\":\"10.99.0.1\",\"secret\":\"$(cat $D/radius-secret)\",\"timeout\":\"3s\",\"require-message-auth\":\"yes-for-request-resp\",\"comment\":\"PasoFi $SITE protected RADIUS\"}"
q PUT ip/hotspot/user/profile -d '{"name":"pasofi-welcome","rate-limit":"1M/3M","session-timeout":"10m","shared-users":"1","keepalive-timeout":"2m","status-autorefresh":"1m"}'
put ip/hotspot/profile '{"name":"pfi-guest20","dns-name":"login.pasofi.mobile.onesa.eu","hotspot-address":"LAN.1","html-directory":"pasofi-live","login-by":"https,trial","ssl-certificate":"lab-router","trial-uptime-limit":"10m","trial-uptime-reset":"1d","trial-user-profile":"pasofi-welcome","use-radius":"yes","radius-accounting":"yes","radius-interim-update":"1m"}'
q POST system/identity/set -d "{\"name\":\"$SITE_NAME\"}"
q PUT ip/hotspot -d '{"name":"lab","interface":"ether2","profile":"pfi-guest20","address-pool":"guest","addresses-per-mac":"2","idle-timeout":"5m","disabled":"false"}'
q PUT ip/hotspot/walled-garden/ip -d "{\"action\":\"accept\",\"dst-address\":\"$GATEWAY\",\"dst-port\":\"443\",\"protocol\":\"tcp\"}"
# The Netwatch entry that known-phones-on.rsc expects and adds to.
ros "$(echo '/tool netwatch add host=10.99.0.1 type=icmp interval=30s thr-avg=2000ms thr-max=3000ms startup-delay=30s comment="PasoFi: re-bind K0 RADIUS when the link comes up" up-script="/radius disable [find comment=\"PasoFi K0 protected RADIUS\"]\r\n:delay 2s\r\n/radius enable [find comment=\"PasoFi K0 protected RADIUS\"]\r\n:log info \"PasoFi: K0 RADIUS re-bound (link up)\""' | sed "s/K0/$SITE/g")"
q PUT system/logging -d '{"topics":"hotspot","action":"memory"}'
q PUT system/logging -d '{"topics":"radius","action":"memory"}'
q PATCH system/logging/action/*0 -d '{"memory-lines":"5000"}'
echo "sign-in names: $(sh /lab/router/imp.sh /lab/src/now/pasofi-backend/pasofi-routeros/portal/sign-in-access/sign-in-access-add.rsc | tail -1)"
