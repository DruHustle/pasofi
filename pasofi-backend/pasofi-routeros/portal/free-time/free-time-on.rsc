# PasoFi free time follows the line: 2 minutes while it is slow, 10 minutes while it is fast.
# Read README.md first. Safe to run twice. Undo: free-time-off.rsc
# First say at which router you are: :global pasofiRouter "K0"   (or "G0")
{
# free-time-log.rsc is the same file with "false" here: it only writes to the log.
:local change true
:local probe 1.1.1.1
:local wan "ether1"
# One test is 10 pings. Slow: above slowAvg or slowLoss for slowWait. Fast: below fastAvg and fastLoss for fastWait.
:local slowAvg 300ms; :local slowLoss 10; :local slowWait 3m
:local fastAvg 150ms; :local fastLoss 3; :local fastWait 10m
:local every 30s
# An answer later than about a second counts as lost, so a very full line looks dead. It is slow while
# this many bits a second still come in, and dead below that. A dead line changes nothing.
:local alive 100000
:global pasofiRouter
:local stop "Nothing changed: "
:if ($pasofiRouter != "K0" and $pasofiRouter != "G0") do={ :error ($stop . "first say which router this is, see README.md") }
:local name [/system identity get name]
:if ([:typeof [:find $name ("-" . $pasofiRouter . ".")]] != "num") do={ :error ($stop . "this router is " . $name . ", not " . $pasofiRouter) }
:local p [/ip hotspot profile find where dns-name="login.pasofi.mobile.onesa.eu"]
:if ([:len $p] != 1) do={ :error ($stop . "expected one HotSpot profile for the PasoFi login name") }
:local limit [/ip hotspot profile get $p trial-uptime-limit]
:if ($limit != 2m and $limit != 10m) do={ :error ($stop . "free time is " . $limit . ", run trial-policy.rsc first") }
:if ([:len [/interface find where name=$wan running]] != 1) do={ :error ($stop . $wan . " is not the running line") }
:if ([/ping $probe count=3] = 0) do={ :error ($stop . $probe . " does not answer this router") }
:put ("Before: " . $name . ", profile " . [/ip hotspot profile get $p name] . ", free time " . $limit . ", " . [:len [/tool netwatch find where comment~"^PasoFi free time:"]] . " tests")
/tool netwatch remove [find where comment~"^PasoFi free time:"]
:local head ":local p [/ip hotspot profile find where dns-name=\"login.pasofi.mobile.onesa.eu\"]; :local held ([:totime ([/system clock get date] . \" \" . [/system clock get time])]-[:totime [/tool netwatch get [find where comment=\"PasoFi free time: "
:local now "[/ip hotspot profile get \$p trial-uptime-limit]!=\$want"
:local write "/ip hotspot profile set \$p trial-uptime-limit=\$want; "
:local word ""
:local nowSlow $now; :local nowFast $now
# Only writing to the log, nothing remembers the last answer. So it is written once, when the waiting time is over.
:if (!$change) do={ :set write ""; :set word "would be "; :set nowSlow ("\$held<" . ($slowWait + $every)); :set nowFast ("\$held<" . ($fastWait + $every)) }
:local tail (") do={:local ms \"over 1000\"; :if (\$\"loss-percent\"<1000) do={:set ms (\$\"rtt-avg\"/1000)}; " . $write . ":log info (\"PasoFi: free time " . $word . "\" . \$want . \", line \" . \$ms . \" ms, loss \" . (\$\"loss-percent\"/10) . \" percent\")}")
:local slow (":local want 2m; " . $head . "slow line\"] since]]); :if (\$status=\"down\" and (\$\"loss-percent\"<1000 or ([/interface monitor-traffic " . $wan . " once as-value]->\"rx-bits-per-second\")>" . $alive . ") and \$held>=" . $slowWait . " and " . $nowSlow . $tail)
:local fast (":local want 10m; " . $head . "fast line\"] since]]); :if (\$status=\"up\" and \$held>=" . $fastWait . " and " . $nowFast . $tail)
/tool netwatch add comment="PasoFi free time: slow line" host=$probe type=icmp interval=$every packet-count=10 packet-interval=100ms startup-delay=1m thr-avg=$slowAvg thr-max=5s thr-stdev=5s thr-jitter=5s thr-loss-percent=$slowLoss test-script=$slow
/tool netwatch add comment="PasoFi free time: fast line" host=$probe type=icmp interval=$every packet-count=10 packet-interval=100ms startup-delay=1m thr-avg=$fastAvg thr-max=5s thr-stdev=5s thr-jitter=5s thr-loss-percent=$fastLoss test-script=$fast
:if ([:len [/tool netwatch find where comment~"^PasoFi free time:" host=$probe]] != 2) do={ :error "Not finished: expected two tests. Run free-time-off.rsc" }
:if ($change) do={ :put ("Done: free time at " . $pasofiRouter . " follows the line, 2 or 10 minutes. It is " . $limit . " now") } else={ :put ("Done: " . $pasofiRouter . " only writes to the log what free time would be. It stays " . $limit) }
}
