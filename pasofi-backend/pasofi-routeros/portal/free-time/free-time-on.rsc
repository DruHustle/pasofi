# PasoFi free time follows the line: one free minute per Mbit/s it can give right now, 2 to 10 minutes.
# The server half (free-time-server.py) measures and decides, the router asks it every minute.
# Read README.md first. Safe to run twice. Undo: free-time-off.rsc
# First say at which router you are: :global pasofiRouter "K0"   (or "G0")
{
# free-time-log.rsc is the same file with "false" here: it only writes to the log.
:local change true
:local servers {"K0"=10.77.254.1;"G0"=10.77.254.4}
:local port 8110; :local every 1m; :local low 2; :local high 10; :local calm 10m
:global pasofiRouter
:local stop "Nothing changed: "
:if ($pasofiRouter != "K0" and $pasofiRouter != "G0") do={ :error ($stop . "first say which router this is, see README.md") }
:local name [/system identity get name]
:if ([:typeof [:find $name ("-" . $pasofiRouter . ".")]] != "num") do={ :error ($stop . "this router is " . $name . ", not " . $pasofiRouter) }
:local p [/ip hotspot profile find where dns-name="login.pasofi.mobile.onesa.eu"]
:if ([:len $p] != 1) do={ :error ($stop . "expected one HotSpot profile for the PasoFi login name") }
:local limit [/ip hotspot profile get $p trial-uptime-limit]
:if ($limit < ($low * 1m) or $limit > ($high * 1m)) do={ :error ($stop . "free time is " . $limit . ", run trial-policy.rsc first") }
# Does the server half answer at all? Any answer counts, also "no opinion".
:local server ($servers->$pasofiRouter)
/tool netwatch remove [find where comment="PasoFi speed server: try"]
/tool netwatch add comment="PasoFi speed server: try" host=$server port=$port type=tcp-conn interval=10s timeout=3s startup-delay=0s
:local up "unknown"; :local i 0
:while ($up = "unknown" and $i < 10) do={ :delay 1s; :set i ($i + 1); :set up [/tool netwatch get [find where comment="PasoFi speed server: try"] status] }
/tool netwatch remove [find where comment="PasoFi speed server: try"]
:if ($up != "up") do={ :error ($stop . "the speed server " . $server . " port " . $port . " does not answer this router") }
:put ("Before: " . $name . ", profile " . [/ip hotspot profile get $p name] . ", free time " . $limit . ", " . [:len [/tool netwatch find where comment~"^PasoFi free time:"]] . " tests")
/tool netwatch remove [find where comment~"^PasoFi free time:"]
# The answer is 900 + minutes. Anything else (no opinion, a measurement, another server, no answer) changes nothing.
:local ask (":local m ([:tonum \$\"http-status-code\"] - 900); :if (\$m >= " . $low . " and \$m <= " . $high . " and [/system resource get uptime] >= " . $calm . ") do={")
:local set ":local p [/ip hotspot profile find where dns-name=\"login.pasofi.mobile.onesa.eu\"]; :local old [/ip hotspot profile get \$p trial-uptime-limit]; :if (\$old != (\$m * 1m)) do={/ip hotspot profile set \$p trial-uptime-limit=(\$m * 1m); :log info (\"PasoFi: free time \" . \$m . \" minutes, before \" . \$old)}}"
# Only writing to the log: one line when the number is not the one of the last line.
:if (!$change) do={ :set set ":local w (\"PasoFi: free time would be \" . \$m . \" minutes\"); :local l [/log find where message~\"^PasoFi: free time would be\"]; :local last \"\"; :if ([:len \$l] > 0) do={:set last [/log get (\$l->([:len \$l] - 1)) message]}; :if (\$last != \$w) do={:log info \$w}}" }
/tool netwatch add comment="PasoFi free time: ask the speed server" host=$server port=$port type=http-get interval=$every timeout=10s thr-http-time=10s startup-delay=1m test-script=($ask . $set)
:if ([:len [/tool netwatch find where comment~"^PasoFi free time:" host=$server]] != 1) do={ :error "Not finished: expected one test. Run free-time-off.rsc" }
:if ($change) do={ :put ("Done: free time at " . $pasofiRouter . " follows the line, " . $low . " to " . $high . " minutes. It is " . $limit . " now") } else={ :put ("Done: " . $pasofiRouter . " only writes to the log what free time would be. It stays " . $limit) }
}
