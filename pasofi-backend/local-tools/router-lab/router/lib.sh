# Helpers inside the router container: . /lab/router/lib.sh
A=http://10.99.0.2/rest; H=login.pasofi.mobile.onesa.eu; J='content-type: application/json'
now(){ date +%H:%M:%S; }
g(){ curl -s -m 40 -u admin: "$A/$1"; }
q(){ local m=$1 p=$2 r; shift 2; r=$(curl -s -m 60 -u admin: -X $m -H "$J" "$A/$p" "$@"); case "$r" in *'"error"'*) echo "FAIL $m $p: $r" | cut -c1-300;; esac; }
ros(){ curl -s -m 70 -u admin: -X POST -H "$J" $A/execute -d "$(jq -n --arg s "$1" '{script:$s,"as-string":"yes"}')" | jq -r '.ret // .'; }
mac(){ cat /run/mac-p$1 2>/dev/null || printf '02:00:00:00:01:%02X' $1; }
act(){ g "ip/hotspot/active?.proplist=user,mac-address,login-by,uptime,session-time-left,limit-bytes-total,bytes-in,bytes-out" | jq -r 'if length==0 then "nobody" else .[]|[."mac-address",.user,."login-by","up "+.uptime,"left "+(."session-time-left"//"-"),"limit "+(."limit-bytes-total"//"-"),"used "+(((."bytes-in"//"0")|tonumber)+((."bytes-out"//"0")|tonumber)|tostring)]|join(" ") end'; }
hosts(){ g "ip/hotspot/host?.proplist=mac-address,address,authorized,uptime,idle-time" | jq -r '.[]|[."mac-address",.address,"signed-in="+.authorized,"up "+.uptime,"idle "+(."idle-time"//"-")]|join(" ")'; }
hslog(){ g "log?.proplist=time,topics,message" | jq -r '.[]|select(.topics|test("hotspot|radius|script"))|(.time+" "+.topics+" "+.message[0:220])' | tail -${1:-20}; }
