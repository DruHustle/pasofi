# Undo known-phones-on.rsc: no sign-in by address, no on-logout scripts, the old Netwatch text.
# Nobody is cut off. Safe to run twice. First: :global pasofiRouter "K0"   (or "G0")
{
:global pasofiRouter
:local stop "Nothing changed: "
:if ($pasofiRouter != "K0" and $pasofiRouter != "G0") do={ :error ($stop . "first say which router this is, see README.md") }
:local name [/system identity get name]
:if ([:typeof [:find $name ("-" . $pasofiRouter . ".")]] != "num") do={ :error ($stop . "this router is " . $name . ", not " . $pasofiRouter) }
:local p [/ip hotspot profile find where dns-name="login.pasofi.mobile.onesa.eu"]
:if ([:len $p] != 1) do={ :error ($stop . "expected one HotSpot profile for the PasoFi login name") }
:local w [/tool netwatch find where comment~("re-bind " . $pasofiRouter . " RADIUS")]
:if ([:len $w] != 1) do={ :error ($stop . "expected one Netwatch entry that re-binds RADIUS") }
:local logout ":local a \$\"mac-address\"; :if (\$cause != \"user request\") do={:delay 1s; /ip hotspot host remove [find where mac-address=\$a and !authorized and !bypassed]}"
:local up [/tool netwatch get $w up-script]
:local cut [:find $up "\r\n# PasoFi known phones"]
:put ("Before: " . $name . ", login-by " . [:tostr [/ip hotspot profile get $p login-by]])
/ip hotspot profile set $p login-by=https,trial
:foreach u in=[/ip hotspot user profile find where on-logout=$logout] do={ /ip hotspot user profile set $u on-logout="" }
:if ([:typeof $cut] = "num") do={ /tool netwatch set $w up-script=[:pick $up 0 $cut] }
:if ([:tostr [/ip hotspot profile get $p login-by]] != "https;trial" or [:len [/ip hotspot user profile find where on-logout=$logout]] != 0 or [:typeof [:find [/tool netwatch get $w up-script] "known phones"]] = "num") do={ :error "Not finished: a value reads back differently. Look at the three settings in README.md" }
:put "After: Netwatch up-script:"
:put [/tool netwatch get $w up-script]
:put ("Done: " . $pasofiRouter . " no longer asks PasoFi about phones by their address")
}
