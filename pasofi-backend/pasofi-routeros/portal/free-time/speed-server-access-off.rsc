# Undo speed-server-access.rsc: remove its four firewall rules, nothing else. Safe to run twice.
# Run free-time-off.rsc first, or the free time keeps its last number.
# First: :global pasofiRouter "K0"   (or "G0")
{
:global pasofiRouter
:local stop "Nothing changed: "
:if ($pasofiRouter != "K0" and $pasofiRouter != "G0") do={ :error ($stop . "first say which router this is, see README.md") }
:local name [/system identity get name]
:if ([:typeof [:find $name ("-" . $pasofiRouter . ".")]] != "num") do={ :error ($stop . "this router is " . $name . ", not " . $pasofiRouter) }
:if ([:len [/tool netwatch find where comment~"^PasoFi free time:" and port=8110]] != 0) do={ :error ($stop . "this router still asks the speed server. Run free-time-off.rsc first") }
:put ("Before: " . $name . ", " . [:len [/ip firewall filter find where comment~"^PasoFi speed server:"]] . " rules")
/ip firewall filter remove [find where comment~"^PasoFi speed server:"]
:if ([:len [/ip firewall filter find where comment~"^PasoFi speed server:"]] != 0) do={ :error "Not finished: a rule is still there" }
:put ("Done: " . $pasofiRouter . " has no rules for the speed server any more")
}
