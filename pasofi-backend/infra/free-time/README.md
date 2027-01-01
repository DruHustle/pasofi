# Free time by line speed: the server half

The routers give new guests 2 to 10 free minutes, about one for each Mbit/s the line can give
at that moment. This service measures and decides; the router only asks for a number. The
whole order of work, the router scripts and what to do when something looks wrong are in
[Free time follows the line](../../pasofi-routeros/portal/free-time/README.md). Here is what
runs on the server.

| File | On the server |
|---|---|
| `free-time-server.py` | `/usr/local/sbin/pasofi-free-time`, Python 3 without other packages |
| `pasofi-free-time.service` | `/etc/systemd/system/`. Starts with the server and again after a fault, without end |
| `install.sh` | Installs or updates both and starts the service. Safe to run twice |
| `test_free_time_server.py`, `test-service.sh` | Tests. The second one only for a disposable machine, never here |

## Who can ask

| Site | Listens on | Answers only |
|---|---|---|
| K0 Kuwadzana | `10.77.254.1:8110` in `pfi-site01` | `10.77.254.2` |
| G0 Goromonzi | `10.77.254.4:8110` in `pfi-site02` | `10.77.254.5` |

It never listens on a public address. Three things keep everybody else out: the
[guard of each tunnel](../site-link/README.md#update-a-running-guard), the address limits of
the service unit, and the program itself, which closes other connections without a word. It
runs on the server and not in a container, because Docker could hide which router is asking.
It has no lasting user, no rights and nothing to write. It also starts while a tunnel is down.

## Install or update

From the reviewed checkout, as the operator account:

```sh
bash pasofi-backend/infra/free-time/install.sh
```

It ends with `PasoFi free time: the server half runs.` Nothing can ask it until the
[guards are updated](../site-link/README.md#update-a-running-guard). Then switch its health
check on:

```sh
bash 'pasofi-backend/local-tools/manual deployment/onesa/install-site-health.sh'
```

The check `free-time` ([site health alerts](../operations/SITE_HEALTH.md)) sends one mail when
the service is down, or when a site that is online was not measured for 45 minutes. It says
nothing about a router that has never asked, so it can be installed first.

## What it does

- The router asks every minute. Most answers are one status line: 902 to 910 means 2 to 10
  free minutes, 503 means "no opinion", and then the router keeps its number.
- Every 5 minutes one question gets at most 250 KB of filler for at most 2 seconds. Linux
  tells the service how fast it arrived. That is about 78 MB a day or 2.3 GB a month for
  each site.
- The middle one of the last five measurements counts. There is no opinion before the third
  measurement, and none that is older than 30 minutes counts.
- A change needs a difference of at least 0.7 minutes, and comes at most once in 15 minutes,
  because every change is a write to the router's flash.

## Look at it

```sh
systemctl status pasofi-free-time.service
sudo journalctl -u pasofi-free-time.service -o cat -n 30        # with -f it goes on
```

| Line | Meaning |
|---|---|
| `{"site": "K0", "listening": …}` | It has started. One line for each site. |
| `{"site": "K0", "mbit": 5.1, … "counts": true}` | One measurement: 5.1 Mbit/s. `waiting_ms` is the extra time behind other people's packets; on a crowded line it is long and `mbit` small. |
| `… "spoiled": true, "counts": false` | A packet was lost early, or nothing arrived at all (`"bytes": 0`): the line broke just then, or it is very full. Measured again a minute later, twice at most. The third one counts. |
| `{"site": "K0", "mbit": 0.0, "bytes": 5792, … "waiting_ms": 931, … "counts": true}` | The line is very full: next to nothing arrived in the two seconds. That counts, as a slow line. |
| Many lines one after the other with nearly the same high `waiting_ms`, also at night | The way to the site has become longer. See [below](#when-the-way-to-a-site-becomes-longer). |
| `{"site": "K0", "minutes": 5, "before": 7, …}` | From now on the answer is 5. |
| `{"site": "K0", "error": …}` | The router ended the connection during a test. Now and then is normal. |
| Nothing for K0 | Its router does not ask: the script there is off, or the tunnel or a guard is closed. |

The lines hold site names and numbers, nothing about guests.

## When the way to a site becomes longer

The service takes the shortest answer time of the last six hours for that of the empty line, and
everything above it for the wait behind other people's packets. If the provider sends the traffic
a longer way, an empty fast line therefore reads too slow, and guests get too few minutes for up
to six hours: with 150 ms more, an empty line of 20 Mbit/s read as 2 to 4. Then restart the
service at a quiet time. It learns the new way from the next measurement:

```sh
sudo systemctl restart pasofi-free-time.service
```

It does not do this by itself, because it cannot tell the two apart: in a trial one long download
on 50 Mbit/s kept the answer time 110 to 150 ms longer, evenly and without a lost packet. If it
forgot the empty line sooner, a full line would become the new normal on a busy evening, and
guests would get 10 minutes just then.

## Change a number

All numbers stand at the top of `free-time-server.py`. To try another one, put only that one
into `/etc/pasofi/free-time.env` and restart. The routers stay as they are. With 1.5 Mbit/s for
one minute, 10 minutes need 15 Mbit/s:

```sh
echo "RULES='{\"mbit\":1.5}'" | sudo tee /etc/pasofi/free-time.env
sudo systemctl restart pasofi-free-time.service
```

`every` in seconds changes how often it measures; 600 halves the data. Restart at a quiet
time: the service learns from its first measurements how long an answer takes on the empty line,
and reads a full line too high until it has seen that. The routers keep their number until there
are three new measurements, about 11 minutes. With a name that does
not exist the service does not start, and `status` names it.

## Back

`free-time-off.rsc` at both routers first, or the last number stays there. Then:

```sh
sudo systemctl disable --now pasofi-site-health@free-time.timer pasofi-free-time.service
sudo rm /etc/systemd/system/pasofi-free-time.service /usr/local/sbin/pasofi-free-time
sudo systemctl daemon-reload
```

The guards can stay open: nobody answers there then. Their way back is in
[Update a running guard](../site-link/README.md#update-a-running-guard).

For a short stop, stop the health check first. Otherwise it sends a mail after a few minutes,
because it cannot know that this is on purpose:

```sh
sudo systemctl stop pasofi-site-health@free-time.timer
sudo systemctl stop pasofi-free-time.service
```

The routers keep their last number meanwhile. And on again, in this order (a restart of the
server also brings both back):

```sh
sudo systemctl start pasofi-free-time.service
sudo systemctl start pasofi-site-health@free-time.timer
```

## Tests

```sh
python3 -m unittest discover -s pasofi-backend/infra/free-time -p 'test_*.py' -v
```

They read the speed from made-up arrivals for every number from 2 to 10, and check repeats, the
middle value, old measurements, small swings, the 15 minutes between two changes, and lines so
full that next to nothing arrives. On Linux they also start the real program with both listeners:
its own router is measured and answered, the other site's router and every other address get
nothing. `test-service.sh` runs on GitHub and starts the installed service under systemd with all
its limits.
