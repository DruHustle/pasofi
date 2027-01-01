# Free time follows the line: 2 or 10 minutes

On a slow line a new guest's ten free minutes cost the paying customers most. So the router
measures the line and gives new guests two minutes while it is slow and ten while it is
fast.

| State of the line | Free time of guests who start now |
|---|---|
| Slow for 3 minutes: answers take over 300 ms on average, or more than 10% are lost | 2 minutes |
| Fast for 10 minutes: under 150 ms and under 3% lost | 10 minutes |
| Between the two, or no internet at all | Stays as it is |

This measures how **full** the line is, not the contract speed. The limits are a first guess,
so each router first only writes to its log what it would do.

| Script | What it does |
|---|---|
| `free-time-log.rsc` | Measures and writes to the log. Changes nothing for guests. |
| `free-time-on.rsc` | The same file with one word changed: now the free time changes too. |
| `free-time-off.rsc` | Removes the measuring. Ten minutes for everybody again. |

The scripts add three Netwatch entries and change one value, `trial-uptime-limit` of the guest
HotSpot profile. They cut nobody off: a guest keeps the time he started with. The free-time
user profile keeps its ten minutes as the upper limit, and its speed. Measuring sends 30
small packets every 30 seconds, about 10 MB a day.

The pages name no number before the free time starts, because RouterOS offers none there.
They say "2 to 10 minutes", and count down exactly once it runs.

## Before the first change

- The [new router pages](../welcome/README.md) and the website with the new texts are live.
- **The printed posters no longer say "10 free minutes".** Hang up the new ones before
  `free-time-on.rsc` runs. `free-time-log.rsc` may run earlier.
- The free time is 10 minutes today. The scripts stop if it is anything but 2 or 10.

## Install

The owner is signed in to WebFig. K0 first, G0 days later. On G0 upload one file at a time,
and wait for a CPU load under 20% and at least 7.5 MB of free memory before each step.

1. Upload `free-time-log.rsc` under Files. In the terminal:

   ```
   :global pasofiRouter "K0"
   /import file-name=free-time-log.rsc verbose=no
   ```

   On G0 say `:global pasofiRouter "G0"`. It prints the old values and ends with
   `Done: K0 only writes to the log what free time would be. It stays 00:10:00`.
2. Leave it for some days that include a busy evening. The router keeps only its latest log
   lines and loses them at a restart, so read them once a day:

   ```
   /log print where message~"free time would be"
   /tool netwatch print stats where comment~"PasoFi free time"
   ```

   Every line names the new free time, the average answer time and the loss. "over 1000 ms,
   loss 100 percent" means that answers came, but all of them later than a second. If it says two
   minutes on a quiet morning, or never on a full evening, change the numbers at the top of
   **both** files and begin again with step 1.
3. New posters up. Then upload `free-time-on.rsc` and run:

   ```
   :global pasofiRouter "K0"
   /import file-name=free-time-on.rsc verbose=no
   ```

   It ends with `Done: free time at K0 follows the line, 2 or 10 minutes. It is 00:10:00 now`

If the message starts with `Nothing changed`, it names the one thing that is not as expected.

## Check

Once at each router, with a phone that had no free time in the last 24 hours:

1. `:put [/ip hotspot profile get [find where dns-name="login.pasofi.mobile.onesa.eu"] trial-uptime-limit]`
   shows 00:02:00 or 00:10:00.
2. While it shows two minutes, start the free time. The page counts down from 2:00, and the
   connection really ends then.

## Undo

Upload `free-time-off.rsc`, then:

```
:global pasofiRouter "K0"
/import file-name=free-time-off.rsc verbose=no
```

It ends with `Done: free time at K0 is 10 minutes again`.

## Good to know

- A guest who used two minutes gets no more on that day, also when the line is fast again a
  little later. The router keeps the limit he started with.
- **Two minutes are short for buying.** Card payment works only while the phone is online,
  so a card purchase with a bank's confirmation has to finish in them. Vouchers and signing
  in work after the free time too. Try a card purchase at two minutes before
  `free-time-on.rsc` stays on.
- After a restart the router keeps the last free time, and decides nothing new for ten minutes.
  Without a battery its clock is late after a power cut, and jumps when the line is back. The
  waiting times above are read from that clock.
- **With no internet nothing changes, and that time never counts as slow.** The third entry
  (`any answer`) is down only while nothing at all comes back. The three slow minutes begin when
  the line answers again, so new guests do not get two minutes just because an outage has ended.
- A line can be so full that answers need longer than a second. The other two entries take
  these for lost. The third one waits ten seconds, so such a line counts as slow.
- Lost packets alone seldom decide. One test is ten pings, and one good test in between starts
  the three minutes again. On a full line the slow answers decide.

## Tested

On 1 January 2027 on a virtual router with RouterOS 7.25.1 and K0's names, with a line that
was slowed down on purpose.

With the real waiting times:

- Four minutes without any answer, then a slow line for a minute, then a good one: still 10
  minutes.
- A line that stays slow (450 ms): 2 minutes after 194 seconds. Fast again (60 ms): 10 minutes
  after 623 seconds. Answers after 2.5 seconds: 2 minutes after 202 seconds.
- Slow from the start of the router on: nothing changed until it had run for ten minutes.

With waiting times of 45 and 75 seconds:

- All three scripts, the undo twice, and all refusals: no router named, the other router
  named, another free time than 2 or 10 minutes, no answer from the address that is asked.
  None of the refusals changed anything, and the undo brought every setting back.
- Writing only to the log: one line for each change of the line, and the free time stayed.
- Answers after 400 ms: 2 minutes. After 90 ms: 10 minutes. After 220 ms: unchanged, from
  both sides. No internet: unchanged, tried at 2 and at 10.
- At two minutes the page counted down from 2:00, and the connection ended after two minutes
  although the free-time user profile says ten.

Not yet on K0 or G0, and not with a real line: whether 300 ms and 150 ms are good limits
is open until the log says so. `node --test free-time.test.mjs` checks the scripts
themselves.
