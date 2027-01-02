#!/bin/sh
# version.sh pages|settings now|live : the router's pages, or the settings of known-phones
. /lab/router/lib.sh; K=/lab/src/now/pasofi-backend/pasofi-routeros/portal/known-phones
case $1 in
pages) ros "/ip hotspot profile set [find name=pfi-guest20] html-directory=pasofi-$2"; sleep 1; echo "router pages: $(g 'ip/hotspot/profile?name=pfi-guest20' | jq -r '.[0]."html-directory"')";;
settings) f=on; [ $2 = live ] && f=off; echo "router settings: $(sh /lab/router/imp.sh $K/known-phones-$f.rsc | tr -d '\r' | grep -E 'Done|Nothing|Not finished|error|FAIL' | tail -1)";;
esac
