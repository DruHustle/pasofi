# PasoFi without a bundle, step 1: answer pasofi.mobile.onesa.eu with the PasoFi gateway.
# Read README.md first. Safe to run twice. Undo: onesa-access-remove.rsc
{
:local tag "PasoFi: own site without a bundle"
:local gateway 92.5.170.138
:local portal "hotspot.pasofi.mobile.onesa.eu"
:local names {"pasofi.mobile.onesa.eu"}
:local answer ""
:if ([:len [/ip hotspot walled-garden ip find where action=accept protocol=tcp dst-port="443" dst-address=$gateway disabled=no]] = 0) do={ :error "Nothing changed: the walled garden has no TCP 443 entry for the PasoFi gateway" }
:do { :set answer [:resolve $portal] } on-error={}
:if ($answer != $gateway) do={ :error "Nothing changed: the PasoFi portal name does not lead to the gateway, or the router has no internet" }
:foreach n in=$names do={ :if ([:len [/ip dns static find where name=$n comment!=$tag]] != 0) do={ :error ("Nothing changed: review the existing DNS entry for " . $n) } }
:foreach n in=$names do={ :if ([:len [/ip dns static find where name=$n]] = 0) do={ /ip dns static add name=$n type=CNAME cname=$portal ttl=5m comment=$tag } }
:foreach n in=$names do={ :set answer ""; :do { :set answer [:resolve $n] } on-error={}; :if ($answer != $gateway) do={ /ip dns static remove [find where comment=$tag]; :error ("Undone: " . $n . " still has another answer. Review the DNS entries that cover it") } }
:put ("Done: " . [:len [/ip dns static find where comment=$tag]] . " of " . [:len $names] . " names lead to the PasoFi gateway")
}
