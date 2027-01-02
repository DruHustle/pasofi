# Let this router, and nobody behind it, ask the speed server through the site tunnel (TCP 8110).
# Run it before free-time-log.rsc. Changes only firewall rules of its own. Safe to run twice.
# Undo: speed-server-access-off.rsc. Read README.md first.
# First say at which router you are: :global pasofiRouter "K0"   (or "G0")
{
:global pasofiRouter
:local stop "Nothing changed: "
:if ($pasofiRouter != "K0" and $pasofiRouter != "G0") do={ :error ($stop . "first say which router this is, see README.md") }
:local name [/system identity get name]
:if ([:typeof [:find $name ("-" . $pasofiRouter . ".")]] != "num") do={ :error ($stop . "this router is " . $name . ", not " . $pasofiRouter) }
:local ours ({"K0"=10.77.254.2;"G0"=10.77.254.5}->$pasofiRouter)
:local server ({"K0"=10.77.254.1;"G0"=10.77.254.4}->$pasofiRouter)
:local a [/ip address find where address=($ours . "/32") and disabled=no]
:if ([:len $a] != 1) do={ :error ($stop . "expected the tunnel address " . $ours . "/32 once") }
:local link [/ip address get $a interface]
:if ([:len [/interface wireguard find where name=$link]] != 1) do={ :error ($stop . $link . " is not a WireGuard tunnel") }
:if ([:len [/ip hotspot user profile find where transparent-proxy=yes]] != 0) do={ :error ($stop . "a HotSpot user profile uses transparent-proxy") }
# G0 has the rules of infra/site-link/plan.mjs. What K0 has is not written down: say what is there.
:local out [:len [/ip firewall filter find where chain=output and action=drop and out-interface=$link and !disabled]]
:local in [:len [/ip firewall filter find where chain=input and action=drop and in-interface=$link and !disabled]]
:put ("Before: " . $name . ", tunnel " . $link . ", rules that deny the rest: " . $out . " for output, " . $in . " for input")
:if ($pasofiRouter = "G0" and ($out = 0 or $in = 0)) do={ :error ($stop . "G0 should deny other service output and input on " . $link . ". Look at its rules first") }
/ip firewall filter
remove [find where comment~"^PasoFi speed server:"]
add chain=output action=accept out-interface=$link src-address=$ours dst-address=$server protocol=tcp dst-port=8110 comment="PasoFi speed server: question"
add chain=input action=accept in-interface=$link src-address=$server dst-address=$ours protocol=tcp src-port=8110 connection-state=established,related comment="PasoFi speed server: answers"
add chain=forward action=drop out-interface=$link dst-address=$server protocol=tcp dst-port=8110 comment="PasoFi speed server: not for guests"
# A signed-in guest could also ask through the HotSpot's own proxy, and would look like the router.
add chain=pre-hs-input action=reject reject-with=tcp-reset protocol=tcp dst-port=64874 hotspot=auth comment="PasoFi speed server: no guest proxy"
:local good 0
# Each rule to the top of its chain, before every deny rule.
:foreach c in={"output";"input";"forward";"pre-hs-input"} do={
:local mine ([find where chain=$c and comment~"^PasoFi speed server:"]->0)
:local top ([find where chain=$c and dynamic=no]->0)
:if ($mine != $top) do={ move $mine destination=$top }
:if (([find where chain=$c and dynamic=no]->0) = $mine) do={ :set good ($good + 1) }
}
:delay 1s
:if ($good != 4 or [:len [find where comment~"^PasoFi speed server:" and !invalid]] != 4) do={ :error "Not finished: a rule is not at the top of its chain or not valid. Run speed-server-access-off.rsc" }
:put ("Done: " . $pasofiRouter . " may ask " . $server . " port 8110 through " . $link . ", guests may not")
}
