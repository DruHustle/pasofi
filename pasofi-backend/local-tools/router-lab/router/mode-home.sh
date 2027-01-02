#!/bin/sh
# The device mode: "home" with the HotSpot allowed. RouterOS wants a power cut to confirm it.
. /lab/router/lib.sh
(curl -s -m 60 -u admin: -X POST -H "$J" $A/system/device-mode/update -d '{"mode":"home","hotspot":"yes"}' > /dev/null 2>&1 &); sleep 6
sh /lab/router/boot.sh cut; g system/device-mode | jq -r '"device mode "+.mode+", hotspot "+.hotspot'
