# Free time follows the line: 2 to 10 minutes

On a slow line a new guest's ten free minutes cost the paying customers most. So our server
measures the line of each site, and new guests get about one minute for each Mbit/s the line
can still give at that moment.

| One more download could get | Free time of guests who start now |
|---|---|
| up to 2 Mbit/s | 2 minutes |
| 3 Mbit/s | 3 minutes |
| 4, 5, 6, 7, 8 Mbit/s | 4, 5, 6, 7, 8 minutes |
| 9 Mbit/s | 9 minutes |
| 10 Mbit/s and more | 10 minutes |
| No measurement: no internet, no tunnel, server half stopped | Stays as it is |

"Speed" is what is **left over** on the line right now. It is not the contract speed, and not
the Wi-Fi speed of the phone. A line with more than 10 Mbit/s to spare gives 10 minutes, so most
guests see fewer only when the line is crowded.

## How it works

The router asks [our server](../../../infra/free-time/README.md) once a minute through the site
tunnel. The answer is a number from 2 to 10 or "no opinion". Every 5 minutes one answer is a
short burst of at most 250 KB, and the server sees how fast it arrives: about 2.3 GB a month for
each site. A change of the line shows after about 10 to 25 minutes, so that one bad moment
decides nothing.

| Script | What it does |
|---|---|
| `speed-server-access.rsc` | Firewall: this router may ask the server, guests may not. Changes nothing for guests. |
| `free-time-log.rsc` | Asks, and only writes to the log what the free time would be. |
| `free-time-on.rsc` | The same file with one word changed: now the free time changes too. |
| `free-time-off.rsc` | No more questions. Ten minutes for everybody again. |
| `speed-server-access-off.rsc` | Takes the firewall rules out again. |

The free-time scripts add one Netwatch entry and change one value, `trial-uptime-limit` of the
guest HotSpot profile. They cut nobody off: a guest keeps the time he started with. The free-time
user profile keeps its ten minutes as the upper limit, and its speed.

The pages name no number before the free time starts, because RouterOS offers none there.
They say "2 to 10 minutes", and count down exactly once it runs.

## Order of work

In the release of January 2027 these steps have their place in [one order with the other
parts](../../../local-tools/manual%20deployment/RELEASE_DEPLOY.md#one-order-for-the-release-of-january-2027). The new posters also
name the phones per bundle, so they hang only once that is switched on, and step 5 comes after it.

| | Where | What | Guests notice |
|---|---|---|---|
| 1 | Server | The service | nothing |
| 2 | Server | The guards of both tunnels | nothing |
| 3 | K0 | `speed-server-access.rsc`, then `free-time-log.rsc` | nothing |
| 4 | K0 | Some days of watching, and a comparison with a phone | nothing |
| 5 | K0 | New posters, then `free-time-on.rsc` | 2 to 10 minutes |
| 6 | G0 | Steps 3 to 5, days later | 2 to 10 minutes |

Before the first change:

- The [new router pages](../welcome/README.md) and the website with the new texts are live.
- **The printed posters no longer say "10 free minutes".** Hang up the new ones before
  `free-time-on.rsc` runs. Everything before it may be done earlier.
- The server half runs and the tunnel guards on both sides let TCP 8110 through. Steps 1 to 3
  do that.
- The free time is 10 minutes today. The scripts stop if it is under 2 or over 10 minutes.

### 1 and 2. On the server

From the reviewed checkout:

```sh
bash pasofi-backend/infra/free-time/install.sh
```

Then follow [Update a running guard](../../../infra/site-link/README.md#update-a-running-guard)
for site 01 and site 02, one after the other. Customers stay online. Last, switch the health
check on. It sends a mail when the service is down or a site is no longer measured, and says
nothing about a router that has not asked yet:

```sh
bash 'pasofi-backend/local-tools/manual deployment/onesa/install-site-health.sh'
```

### 3. At K0: ask, and only write down

The owner is signed in to WebFig. Upload `speed-server-access.rsc` and `free-time-log.rsc` under
Files. In the terminal:

```
:global pasofiRouter "K0"
/import file-name=speed-server-access.rsc verbose=no
```

It prints how many rules deny everything else in the tunnel, and ends with
`Done: K0 may ask 10.77.254.1 port 8110 through pfi-k0-radius, guests may not`. Write the two
numbers of the line `Before:` down: what K0 has is not recorded here yet. Both may be 0 there.
Then:

```
/import file-name=free-time-log.rsc verbose=no
```

It ends with `Done: K0 only writes to the log what free time would be. It stays 00:10:00`.

### 4. Watch, and compare with a phone

Leave it for some days that include a busy evening. The router keeps only its latest log lines
and loses them at a restart. The server keeps them, so look there:

```sh
sudo journalctl -u pasofi-free-time.service -o short --since yesterday | grep '"K0", "minutes"'
```

At the router the same is `/log print where message~"free time would be"`. Every line says
`PasoFi: free time would be N minutes`.

Compare twice, once at a quiet time and once on a busy evening:

1. Stand close to the router with a phone on the PasoFi Wi-Fi. Use a phone **with a bundle**:
   in the free time a phone never gets more than 3 Mbit/s.
2. Open a speed test, for example fast.com, three times. Write down the middle number.
3. In the same minutes read `mbit` on the server:
   `sudo journalctl -u pasofi-free-time.service -n 10`

Up to about 10 the two should be close: a third more or less is normal. Above that the server
only has to say 10 or more. If the free time would be too short or too long for your taste,
change `mbit` [on the server](../../../infra/free-time/README.md#change-a-number), not the
numbers in the two router files. Look also how often 2 comes up, and that sign-ins and the tunnel
stay as quick as before.

### 5. At K0: switch it on

New posters up. Try one **card payment with the bank's confirmation within two minutes**. Then
upload `free-time-on.rsc` and run:

```
:global pasofiRouter "K0"
/import file-name=free-time-on.rsc verbose=no
```

It ends with `Done: free time at K0 follows the line, 2 to 10 minutes. It is 00:10:00 now`. The
first new number comes within a few minutes, or after about 11 if the log-only script was not
running before.

Check once, with a phone that had no free time in the last 24 hours:

1. `:put [/ip hotspot profile get [find where dns-name="login.pasofi.mobile.onesa.eu"] trial-uptime-limit]`
   shows a whole number from 00:02:00 to 00:10:00.
2. Start the free time. The page counts down from that number, and the connection really ends
   then.

### 6. At G0, days later

The same with `:global pasofiRouter "G0"`. G0 is a small device: upload one file at a time, and
wait for a CPU load under 20% and at least 7.5 MB of free memory before each step. Look at both
again after `free-time-log.rsc` has run for an hour, because nobody has tried this on such a
device yet. The first `Done:` line there names `pasofi-service` and the address 10.77.254.4.

## What the messages mean

`Done:` is good, and the script may be run again at any time. `Nothing changed:` names the one
thing that is not as expected:

| Nothing changed: | What to do |
|---|---|
| first say which router this is, see README.md | Type the line `:global pasofiRouter "K0"` (or `"G0"`) first. |
| this router is …, not K0 | You are signed in at the other router. |
| expected one HotSpot profile for the PasoFi login name | The HotSpot is not set up as expected. Ask before going on. |
| free time is 00:12:00, run trial-policy.rsc first | Somebody set a time outside 2 to 10 minutes. Put 10 back with the [welcome policy](../welcome/README.md). |
| the speed server 10.77.254.1 port 8110 does not answer this router | The service does not run (step 1), a guard is closed (step 2), or `speed-server-access.rsc` has not run here (step 3). Everything else goes on. |
| expected the tunnel address 10.77.254.2/32 once | The site tunnel is not there. Sign-in with bundles would not work either, so look at the tunnel first. |
| … is not a WireGuard tunnel | That address sits somewhere else than expected. Ask before going on. |
| a HotSpot user profile uses transparent-proxy | One of the rules would then stop guests' web pages. Ask before going on. |
| G0 should deny other service output and input on …. Look at its rules first | The guard rules of the site tunnel are missing at G0. That is a fault of its own. |
| this router still asks the speed server. Run free-time-off.rsc first | The order of the undo. See below. |

`Not finished:` is rare. Run the script it names, then begin that step again.

In the log of the router `PasoFi: free time 5 minutes, before 00:07:00` is one change. A mail about
`pasofi-site-health@free-time` means that nobody measures: read
`sudo journalctl -u pasofi-site-health@free-time.service -n 5` on the server, it names the reason.
Guests are not affected meanwhile; they get the last number.

## Set the time by hand

**To set the free time by hand, run `free-time-off.rsc` first. Otherwise the router puts its last
number back within a minute**, also while the server half is stopped. Then, for 5 minutes:

```
/ip hotspot profile set [find where dns-name="login.pasofi.mobile.onesa.eu"] trial-uptime-limit=5m
```

It stays until somebody changes it, or `free-time-on.rsc` runs again.

## Undo

Upload `free-time-off.rsc`, then:

```
:global pasofiRouter "K0"
/import file-name=free-time-off.rsc verbose=no
```

It ends with `Done: free time at K0 is 10 minutes again`. Tell the health check that this is on
purpose, or it sends a mail after 45 minutes: on the server add `PASOFI_FREE_TIME_SITES=G0` to
`/etc/pasofi/site-health.env`, that is, only the sites that still ask. Take the line out again
when `free-time-on.rsc` runs again.

This is enough. To take the firewall rules out too, import `speed-server-access-off.rsc` after
it. Normally leave them: they also keep guests from using the router's own proxy.

## Good to know

- A guest keeps the minutes he started with. Who started at two gets no more on that day, also
  when the line is fast again a little later.
- **Two minutes are short for buying.** Card payment works only while the phone is online, so a
  card purchase with a bank's confirmation has to finish in them. Vouchers and signing in work
  after the free time too.
- **If the server half is down, the last number stays**, and that can be 2. That is what the mail
  is for.
- After a restart the router keeps the last free time and changes nothing for ten minutes.
- It cannot see bad Wi-Fi, a slow upload, or one slow website. On a partly used line it can be
  too generous: 10 minutes where one more download really got 6 to 9 Mbit/s.
- If the provider sends the traffic a longer way to our server, the free time can be too short for
  up to six hours. [How it looks and what to do](../../../infra/free-time/README.md#when-the-way-to-a-site-becomes-longer).
- On a very slow line a test is felt for a moment: at 1 Mbit/s other people's answers took up to
  about one second longer, at 10 Mbit/s about 40 ms.
- A change is a write to the router's flash. There are at most 96 a day; a steady line caused 2 to
  27 in a simulation.
- **After every RouterOS update run `free-time-log.rsc` for an hour before `free-time-on.rsc`.**
  The update could treat the unusual answers differently.
- Without `speed-server-access.rsc` a signed-in guest could ask the server himself: through the
  router, which puts its own address on his packets, or through the HotSpot's own proxy. He would
  learn nothing, but could use up or spoil measurements. Both were possible in the lab, and both
  are closed by the script.

## Changing over from the earlier scripts

The first version of these files knew two steps only, 2 or 10 minutes, from the answer times of
1.1.1.1. If it is on a router, just go through the steps above: each of the new free-time
scripts first removes its three entries.

## Tested

On 1 January 2027 on a virtual router with RouterOS 7.25.1, K0's names and a real WireGuard
tunnel, over a line slowed down on purpose, with 180 ms there and back and shortened waiting
times.

| Line | Free minutes, three readings | Measured Mbit/s |
|---|---|---|
| 1 Mbit/s | 2, 2, 2 | 1.0 to 1.3 |
| 2 Mbit/s | 2, 2, 2 | 1.9 to 2.9 |
| 3 Mbit/s | 3, 3, 3 | 2.9 to 3.3 |
| 4 Mbit/s | 4, 4, 4 | 4.1 to 4.3 |
| 5 Mbit/s | 5, 5, 5 | 4.8 to 5.3 |
| 6 Mbit/s | 6, 6, 6 | 5.7 to 6.3 |
| 7 Mbit/s | 7, 7, 7 | 6.6 to 7.2 |
| 8 Mbit/s | 8, 8, 8 | 7.7 to 8.2 |
| 9 Mbit/s | 9, 9, 9 | 8.6 to 9.2 |
| 10 Mbit/s | 10, 10, 10 | 9.8 to 10.5 |
| 20 and 50 Mbit/s | 10, 10, 10 | 20 and more |
| 10 or 20 Mbit/s, filled by other downloads, long queue | 2 by the rule | 0.0 to 0.8; one more download really got 0.0 to 0.4 |
| 10 Mbit/s shared fairly with 1 download | 5 by the rule | 4.8 to 6.0; really 4.7 |

The table was measured with the first finished version of the service. The version in this folder
has two listeners and also counts a test on a line so full that next to nothing arrives; the rest
of the measuring is the same. It was run through the whole table once more, on a computer that was
very busy with other work:

- 1, 2, 3, 5, 7, 10 and 20 Mbit/s gave the same minutes. 4 gave 4, 4, 5 and 6 gave 6, 7, 7.
- **8 and 9 Mbit/s came out too low, 2 to 4 minutes.** Measured in turn afterwards, both versions
  scattered alike through the virtual router. Without it both read the line well on the same busy
  computer: 7.7 on 8 Mbit/s and 8.5 on 9 (middle of twelve). So the busy virtual router is the
  likely reason, but 8 and 9 minutes are confirmed only once.
- Without the virtual router the version in this folder read every line from 2 to 10 Mbit/s as its
  own number: 2.3, 3.2, 4.2, 5.0, 5.9, 6.9, 7.9, 8.8 and 9.8 (middle of five).
- A router that is itself very busy may therefore give too few minutes. Look at its CPU load
  during the days with the log-only script.

The other checks:

- Nothing changed while the line was dead for 150 seconds, the server half stopped, or something
  else answered: pages, other codes, silence, endless data.
- A line that fell from 20 to 2 Mbit/s with 20 downloads at once: 10 became 2 minutes within what
  stands for half an hour. In each test 0 to 11 KB arrived. Before such tests counted, the
  service had no opinion there, and the router stayed at 10.
- With the real times: 10 to 5 minutes after 11 minutes. From 5 to 8 Mbit/s: 7 minutes after
  about 15, then 8. Value and entry survived a power cut.
- `speed-server-access.rsc`: without any rule at the router, with today's rules of the site tunnel,
  and twice. Before it, a signed-in phone reached the server routed and through the proxy; after
  it neither, while phones went online, started their free time and signed out as before.
- The change-over from the three entries of the first version, with `free-time-on.rsc` and with
  `free-time-off.rsc`.

Not proven: the real K0 and G0, Starlink with its bursts and losses, the small G0 with this work,
and a phone being cut off after 5 or 7 minutes. That is why it starts with the log.
`node --test free-time.test.mjs` checks the scripts themselves.
