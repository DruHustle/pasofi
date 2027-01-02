#!/bin/bash
# The free minutes follow the line: PasoFi's own service, its own router scripts, a real WireGuard tunnel. About 9 minutes. minutes.sh FIRSTPHONE
# The service is asked every 4 s instead of every 60 s. Accepted: what earlier runs of the same scripts gave (2 Mbit/s: 2 min, 5: 6 min, 9: 10 min), one minute to each side.
cd "$(dirname "$0")/.." || exit 1
R=$(sed -n "s/.*project = '\([a-z-]*\)'.*/\1/p" tools/config.mjs)-router; F(){ docker exec $R sh /lab/router/ft.sh "$@"; }; P(){ docker exec $R sh /lab/router/phone.sh "$@"; }
FAST='{"every":13,"hold":0,"swing":0.5,"fresh":60}'; BAD=; N=${1:-240}
say(){ echo "$(date -u +%H:%M:%S)  $*"; }
ok(){ if [ "$1" = 0 ]; then say "ok    $2"; else say "WRONG $2"; BAD="$BAD; $2"; fi; }
mins(){ echo "$1" | sed -n 's/^\([0-9][0-9]*\)m.*/\1/p'; }                       # 6m -> 6, 10m -> 10, anything else -> nothing
between(){ [ -n "$1" ] && [ "$1" -ge "$2" ] && [ "$1" -le "$3" ]; }
settle(){ F lim; sleep 5; F lim; sleep 5; F lim; }
trap 'F shape free; F stop; docker exec '$R' sh -c ". /lab/router/lib.sh; ros \"/ip hotspot profile set [find name=pfi-guest20] trial-uptime-limit=10m\"" >/dev/null 2>&1' EXIT
say "$(F link | tail -1)"; say "$(F far | tail -1)"; say "$(F imp speed-server-access.rsc | tail -2 | tr '\n' ' ')"
first=1
for row in "2 2 3" "5 5 7" "9 8 10"; do set -- $row
  if [ $first = 1 ]; then first=0; F stop >/dev/null 2>&1; F shape "$1" >/dev/null; sleep 6; say "$(F serve "$FAST")"; F setlim 10m; say "$(F imp free-time-on.rsc 4 | tail -2 | tr '\n' ' ')"
    # A router that has just started keeps the number for its first ten minutes. After that has been seen, the same script runs without the wait.
    sleep 60; r=$(settle | tr '\n' ' '); [ "${r%% *}" = 10m ]; ok $? "in the first ten minutes after its start the router keeps the number it has, $r"; say "$(F imp free-time-on.rsc 4 1s | tail -2 | tr '\n' ' ')"; else F shape "$1" >/dev/null; fi
  sleep 75; r=$(settle | tr '\n' ' '); m=$(mins "${r%% *}"); between "$m" "$2" "$3"; ok $? "$1 Mbit/s: $2 to $3 free minutes, the router has $r"
  # a guest who takes the free minutes now gets this number
  P "$N" new >/dev/null; P "$N" trial >/dev/null; left=$(docker exec $R sh -c ". /lab/router/lib.sh; act" | grep -i "$(printf '02:00:00:00:01:%02X' "$N")" | sed -n 's/.* left \([0-9a-z]*\).*/\1/p'); g=$(mins "$left"); [ -n "$m" ] && between "${g:-x}" "$((m-1))" "$m" 2>/dev/null; ok $? "a guest at $1 Mbit/s gets $m minutes: ${left:-not online}"; N=$((N+1))
done
# Nobody measures: the router keeps its last number, also when the line gets slower meanwhile. Over a number set by hand it may put its last one back
# within a minute (free-time/README.md, "Set the time by hand"). No other number may ever appear.
F stop >/dev/null; sleep 10; last=$(F lim); F shape 2 >/dev/null; r=; for _ in 1 2 3 4 5 6; do sleep 8; r="$r $(F lim)"; done; between "$(mins "$last")" 8 10 && [ "$(echo $r | tr ' ' '\n' | sort -u)" = "$last" ]; ok $? "the service is away for a minute and the line is slow: the last number stays, $last, then$r"
F setlim 7m; r=; for _ in 1 2 3 4 5; do sleep 8; r="$r $(F lim)"; done; [ -z "$(echo $r | tr ' ' '\n' | grep -vx "$last" | grep -vx 7m)" ]; ok $? "set to 7 minutes by hand meanwhile: 7 or the last number, nothing else,$r"; F shape 9 >/dev/null
P "$N" new >/dev/null; P "$N" trial >/dev/null; P "$N" probe | grep -q ': online'; ok $? "and a guest still gets his free minutes"
F serve "$FAST" >/dev/null; sleep 60; r=$(settle | tr '\n' ' '); m=$(mins "${r%% *}"); between "$m" 8 10; ok $? "the service is back: the number follows the line again, $r"
# The way back of the free minutes, as described there: 10 minutes for everybody, and then a number set by hand stays although the service runs.
say "$(F imp free-time-off.rsc | tail -2 | tr '\n' ' ')"; r=$(F lim); [ "$r" = 10m ]; ok $? "switched off: 10 minutes for everybody, $r"; F setlim 5m; sleep 20; r=$(F lim); [ "$r" = 5m ]; ok $? "switched off: a number set by hand stays, $r"
say "measured $(F log 60 | grep '"mbit"' | tail -5 | sed 's/.*"mbit": \([0-9.]*\).*/\1/' | tr '\n' ' ')"; say "$(F flog 4 | tr '\n' '|')"
if [ -z "$BAD" ]; then say "ALL AS EXPECTED"; else say "NOT PASSED: ${BAD#; }"; exit 1; fi
