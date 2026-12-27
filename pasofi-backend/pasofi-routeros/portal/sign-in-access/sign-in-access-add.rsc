# Sign-in after the free time: answer three names with the PasoFi gateway.
# Read README.md first. Safe to run twice. Undo: sign-in-access-remove.rsc
{
:local tag "PasoFi: sign-in after the free time"
:local gateway 92.5.170.138
:local portal "hotspot.pasofi.mobile.onesa.eu"
:local names {"auth.onesa.eu";"cdn.auth0.com";"onesa.eu"}
:if ([:len [/ip hotspot walled-garden ip find where action=accept protocol=tcp dst-port="443" dst-address=$gateway disabled=no]] = 0) do={ :error "Nothing changed: the walled garden has no TCP 443 entry for the PasoFi gateway" }
:if ([:resolve $portal] != $gateway) do={ :error "Nothing changed: the PasoFi portal name does not lead to the gateway" }
:foreach n in=$names do={ :if ([:len [/ip dns static find where name=$n comment!=$tag]] != 0) do={ :error ("Nothing changed: review the existing DNS entry for " . $n) } }
:foreach n in=$names do={ :if ([:len [/ip dns static find where name=$n]] = 0) do={ /ip dns static add name=$n type=CNAME cname=$portal ttl=5m comment=$tag } }
:foreach n in=$names do={ :if ([:resolve $n] != $gateway) do={ :error ("Not finished: " . $n . " has another answer. Run the remove script, then review the DNS entries") } }
:put "Done: 3 names lead to the PasoFi gateway"
}
