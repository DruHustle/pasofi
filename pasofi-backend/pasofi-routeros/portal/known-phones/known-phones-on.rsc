# PasoFi known phones: the router asks PasoFi about a phone by its Wi-Fi address as soon
# as the phone appears, so a phone with a running bundle is back online without a page.
# Read README.md first. Safe to run twice. Undo: known-phones-off.rsc
# First say at which router you are: :global pasofiRouter "K0"   (or "G0")
{
:global pasofiRouter
:local stop "Nothing changed: "
:if ($pasofiRouter != "K0" and $pasofiRouter != "G0") do={ :error ($stop . "first say which router this is, see README.md") }
:local name [/system identity get name]
:if ([:typeof [:find $name ("-" . $pasofiRouter . ".")]] != "num") do={ :error ($stop . "this router is " . $name . ", not " . $pasofiRouter) }
:local p [/ip hotspot profile find where dns-name="login.pasofi.mobile.onesa.eu"]
:if ([:len $p] != 1) do={ :error ($stop . "expected one HotSpot profile for the PasoFi login name") }
:local guest [/ip hotspot profile get $p name]
:if ([:len [/ip hotspot find where profile=$guest disabled=no]] != 1) do={ :error ($stop . "expected one enabled HotSpot with profile " . $guest) }
:local login [:tostr [/ip hotspot profile get $p login-by]]
:if ($login != "https;trial" and $login != "mac;https;trial") do={ :error ($stop . "unexpected login-by " . $login) }
:if (![/ip hotspot profile get $p use-radius]) do={ :error ($stop . "the profile does not ask RADIUS") }
:local r [/radius find where comment~("^PasoFi " . $pasofiRouter . " ")]
:if ([:len $r] != 1) do={ :error ($stop . "expected one RADIUS entry of PasoFi") }
:if ([/radius get $r timeout] < 3s) do={ :error ($stop . "set the RADIUS timeout to 3s first; PasoFi holds back a refusal for a second") }
:local trial [/ip hotspot profile get $p trial-user-profile]
:if ($trial = "default" or [:len [/ip hotspot user profile find where name=$trial]] != 1) do={ :error ($stop . "expected a user profile of its own for free time") }
:local w [/tool netwatch find where comment~("re-bind " . $pasofiRouter . " RADIUS")]
:if ([:len $w] != 1) do={ :error ($stop . "expected one Netwatch entry that re-binds RADIUS") }
# After a session the router forgets the phone, so it asks again. Not after "user request": that is Disconnect, or
# the end of free time because a bundle signs in just then, and forgetting the phone would break that sign-in.
# Waiting phones: when the line is back, and 45, 120, 210 and 300 s later.
:local logout ":local a \$\"mac-address\"; :if (\$cause != \"user request\") do={:delay 1s; /ip hotspot host remove [find where mac-address=\$a and !authorized and !bypassed]}"
:local forget "/ip hotspot host remove [find where !authorized and !bypassed]"
:local mark "\r\n# PasoFi known phones"
:local own ($mark . "\r\n" . $forget)
:foreach s in={45;75;90;90} do={ :set own ($own . "\r\n:delay " . $s . "s\r\n" . $forget) }
:local up [/tool netwatch get $w up-script]
# From the mark on the text is ours, maybe an older one.
:local want ([:pick $up 0 [:find ($up . $mark) $mark]] . $own)
:foreach u in={"default";$trial} do={ :local old [/ip hotspot user profile get [find where name=$u] on-logout]; :if ([:len $old] != 0 and $old != $logout) do={ :error ($stop . "user profile " . $u . " already has another on-logout script") } }
:put ("Before: " . $name . ", profile " . $guest . ", login-by " . $login . ", mac-auth-mode " . [/ip hotspot profile get $p mac-auth-mode])
:foreach u in={"default";$trial} do={ :put ("Before: " . $u . " on-logout: " . [/ip hotspot user profile get [find where name=$u] on-logout]) }
:put ("Before: Netwatch up-script: " . $up)
:foreach u in={"default";$trial} do={ /ip hotspot user profile set [find where name=$u] on-logout=$logout }
:if ($up != $want) do={ /tool netwatch set $w up-script=$want }
/ip hotspot profile set $p login-by=mac,https,trial mac-auth-mode=mac-as-username mac-auth-password=""
:if ([:tostr [/ip hotspot profile get $p login-by]] != "mac;https;trial" or [/ip hotspot profile get $p mac-auth-mode] != "mac-as-username") do={ :error "Not finished: the profile reads back differently. Run known-phones-off.rsc" }
:foreach u in={"default";$trial} do={ :if ([/ip hotspot user profile get [find where name=$u] on-logout] != $logout) do={ :error ("Not finished: on-logout of " . $u . " reads back differently. Run known-phones-off.rsc") } }
:if ([:typeof [:find [/tool netwatch get $w up-script] $own]] = "nil") do={ :error "Not finished: the Netwatch script reads back differently. Run known-phones-off.rsc" }
:put ("Done: " . $pasofiRouter . " asks PasoFi about phones by their address")
}
