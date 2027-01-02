# Undo free-time-on.rsc and free-time-log.rsc: no tests, 10 minutes for everybody.
# Nobody is cut off. Safe to run twice. First: :global pasofiRouter "K0"   (or "G0")
{
:global pasofiRouter
:local stop "Nothing changed: "
:if ($pasofiRouter != "K0" and $pasofiRouter != "G0") do={ :error ($stop . "first say which router this is, see README.md") }
:local name [/system identity get name]
:if ([:typeof [:find $name ("-" . $pasofiRouter . ".")]] != "num") do={ :error ($stop . "this router is " . $name . ", not " . $pasofiRouter) }
:local p [/ip hotspot profile find where dns-name="login.pasofi.mobile.onesa.eu"]
:if ([:len $p] != 1) do={ :error ($stop . "expected one HotSpot profile for the PasoFi login name") }
:put ("Before: " . $name . ", free time " . [/ip hotspot profile get $p trial-uptime-limit] . ", " . [:len [/tool netwatch find where comment~"^PasoFi free time:"]] . " tests")
/tool netwatch remove [find where comment~"^PasoFi free time:"]
:if ([/ip hotspot profile get $p trial-uptime-limit] != 10m) do={ /ip hotspot profile set $p trial-uptime-limit=10m }
:if ([/ip hotspot profile get $p trial-uptime-limit] != 10m or [:len [/tool netwatch find where comment~"^PasoFi free time:"]] != 0) do={ :error "Not finished: a value reads back differently" }
:put ("Done: free time at " . $pasofiRouter . " is 10 minutes again")
}
