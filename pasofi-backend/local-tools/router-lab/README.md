# Router lab

The whole of PasoFi with a virtual MikroTik router: the HotSpot with its pages and scripts, FreeRADIUS, the five
services, the gateways, the database and both websites. Every part can run in the version under test or in the live
one, both taken from Git. Phones join the router, lose the Wi-Fi, buy bundles and share them; 22 trials check what
happens, and afterwards the books: every sale, bundle and connection against the packets that the router really sent.

People, sites, vouchers, keys and payments are made up by each run. Nothing can leave: all Docker networks are
internal, no port is open on the machine, and the browsers go through the virtual phones.

## On GitHub

`.github/workflows/router-lab.yml` runs every trial on a machine of its own, side by side, and prints one table with
one line for each trial. A push to `ci/router-lab` starts all of them. To run only some, or one several times, write
them into the message of the pushed commit:

    Trials: move duo duo

Each job keeps `result-NAME` (one small file) and `logs-NAME` (the output of every step, the logs of all parts,
pictures) for three days. Once the workflow is on `main` it can also be started by hand, with the same names.

## On a Linux machine or a Mac

Needed: Docker with Compose, Node 24, Git, curl, openssl. On Linux (x86-64) the router needs KVM; `./host.sh` prepares the
machine. A Mac with Apple silicon works without KVM, more slowly.

    ./host.sh                       Linux only: KVM and the kernel's parts for slow lines and tunnels
    ./build.sh                      both versions from Git: NOW=COMMIT (default HEAD), LIVE=COMMIT (default origin/main)
    ./get-router.sh                 MikroTik's free test router (CHR) from MikroTik, checked against its published checksum
    ./images.sh now live            the container images ("live" only for the trial "back")
    node trial.mjs move             one trial with everything around it; the result is in results/move
    node plan.mjs jobs              the names and limits of all trials, as GitHub gets them

The trials with pages need browsers in the version that the website names:
`node src/now/pasofi-frontend/web/node_modules/playwright/cli.js install chromium webkit`.

MikroTik's image is never put into Git, an artifact, a shared cache or a container image. `get-router.sh` refuses any
other image than the one the trials were written for.

## The trials

`trials/list.txt` has their names, limits and needs; the heading above each of them in `trials/cases.mjs` says what it
is about. `small-screen.mjs`, `move-page.mjs` and `part-away.mjs` look at the pages in a browser, `minutes.sh` tries the
free minutes that follow the speed of the line. A trial is good only if it says ALL AS EXPECTED, nothing was WRONG,
it kept its time limit and the books are right afterwards.

## By hand

    ./lab start                     everything in the version under test ("./lab start live": everything live)
    ./lab stop                      people, bundles and versions stay; "people": forget them; "all": also keys and the prepared router
    ./lab                           all commands

| What | Command |
|---|---|
| a voucher | `./lab voucher lab-day` (names: `./lab bundles`) |
| a new phone | `./lab phone 7 new`, then `./lab phone 7 probe` |
| a guest with a bundle, no browser | `./lab guest 7 lab-day` |
| many guests (30 at most) | `./lab crowd 10 37` |
| a short dropout | `./lab dropout 7 5` |
| a power cut | `./lab power cut`, then `./lab online 10 37` |
| the internet line gone or slow | `./lab line down`, `./lab line up`, `./lab line 400 2` (ms, % lost) |
| single parts live or under test | `./lab parts`, `./lab set PART... live`, `./lab set PART... now` |
| known phones, several phones on one bundle | `./lab known off`, `learn`, `on`; `./lab phones off`, `learn`, `on` |
| shorter free time | `./lab freetime 20`, back with `./lab freetime 600` |
| the second site | `./lab site2 start`, then `SITE=G0 ./lab phone 7 new` |
| database, logs | `./lab sql prepaid "SELECT ..."`, `./lab log 50`, `./lab logs radius-api` |

Bundles for tests: `lab-day` (0.5 GB, one day), `lab-3mb`, `lab-2min`, `lab-5min`, `lab-unlimited-2min`,
`lab-unlimited-day`; `trials/more-bundles.sql` adds some for several phones. The test router passes about 1 Mbit/s.

Programs with a browser import `lib/phone.mjs`; its first lines show how. iPhone windows are WebKit, Android windows are
Chromium; neither is a real phone.

## What is real and what is not

Real: RouterOS in the version of `tools/config.mjs` with PasoFi's pages and scripts; FreeRADIUS with PasoFi's own
settings; `radius-server.js` over mutual TLS; all services, migrations, database roles and gateways from
`infra/production`; the control of the router over HTTPS; the relay of the main website; for the free minutes a
WireGuard tunnel with PasoFi's own service at its end.

Not real: the internet (one page for every name), the host of the main website (`tools/website.mjs` follows its
`vercel.json`), the Onesa sign-in (PasoFi's own stand-in from `onesa-signin-lab`), the radio (a cable). Not there: card
payment, mobile money, delivery of e-mail and SMS, the help assistant and the phone apps. One FreeRADIUS and one authority serve both
sites, and the database does not wait for the disk.

A good result here does not replace a check with a real router and a real phone.

Traps: after a power cut the phones keep their addresses, like phones on a second access point; use `phone N off` and `on`
for phones that lose the router's own Wi-Fi. Stopping the lab is a power cut for the router. The second router answers
"EHOSTUNREACH" in `./lab status` while it is off. The made-up keys lie in `state/`; they are in no artifact.
