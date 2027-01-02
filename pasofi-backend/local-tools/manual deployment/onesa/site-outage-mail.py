#!/usr/bin/env python3
# Managed by pasofi install-site-health.sh
"""Emails about a PasoFi site that is offline, and about its return.

pasofi-site-health calls this once per run for site01 and site02:

    site-outage-mail.py SITE lost|unsure|online [LAST_HANDSHAKE_EPOCH]

One outage gives two emails: one when the site is offline, one when it has been
back for a while. A line that goes up and down stays one outage until it holds.

Exit codes: 0 nothing to report, 3 the site is offline and that email is out,
1 an email could not be sent (the caller then uses the general alert).
"""
import datetime
import fcntl
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import time

# The same topic and pinned client as install-alerts.sh; a test compares them.
TOPIC = 'ocid1.onstopic.oc1.eu-frankfurt-1.amaaaaaadhe5tbaac2xweh2jnr6udw3t5c2uysergwizs7nuz7hipsxxbuia'
CLIENT = 'ghcr.io/oracle/oci-cli@sha256:daad6a840e60470dabc642ef2d18968bfa773bc8f5d2b0f488d061642f6d03b2'
ZIMBABWE = datetime.timezone(datetime.timedelta(hours=2), 'CAT')    # no summer time
DAY = 86400
REMINDER_SECONDS = DAY
UNCLEAR_SECONDS = 1800      # an email that may have gone out is not sent again before this
STEADY_RUNS_LIMIT = 3       # from this many outages in 24 hours on ...
RESTLESS_MINUTES = 120      # ... the line must hold this long before the email about its return
MONTHS = ('January February March April May June July August September October November December').split()
NAS_ID = re.compile(r'[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}')

# One small read, inside the container that already holds the router's address,
# account and certificate. It prints the uptime and nothing else. Like the
# network service (routeros.ts) it sends the account to one private address only.
READ_UPTIME = r'''
import dns from 'node:dns/promises'; import fs from 'node:fs'; import https from 'node:https';
const PRIVATE = /^(10|192\.168|172\.(1[6-9]|2\d|3[01]))\./;
const router = JSON.parse(fs.readFileSync(process.env.ROUTEROS_ROUTERS_FILE, 'utf8')).find(row => row.nasId === process.env.SITE_NAS_ID);
if (!router) process.exit(4);
const found = await dns.lookup(new URL(router.url).hostname, {all: true}).catch(() => []);
if (found.length !== 1 || found[0].family !== 4 || !PRIVATE.test(found[0].address)) process.exit(7);
const request = https.request(new URL('system/resource?.proplist=uptime', router.url), {
  agent: false, ca: fs.readFileSync(router.caFile), auth: router.username + ':' + router.password,
  lookup: (_host, options, done) => options.all ? done(null, found) : done(null, found[0].address, 4),
  headers: {accept: 'application/json'}, signal: AbortSignal.timeout(30000),
}, response => {
  const parts = []; let size = 0;
  response.on('data', part => { size += part.length; if (size > 4096) process.exit(5); parts.push(part); });
  response.on('end', () => {
    try { const body = JSON.parse(Buffer.concat(parts)); const row = Array.isArray(body) ? body[0] : body;
      if (response.statusCode !== 200 || !/^[0-9wdhms]{2,32}$/.test(row.uptime)) process.exit(5);
      process.stdout.write(row.uptime); } catch { process.exit(5); }
  });
});
request.on('error', () => process.exit(6)); request.end();
'''


def log(text):
    print(text, flush=True)


# ---- words ---------------------------------------------------------------

def moment(epoch):
    return datetime.datetime.fromtimestamp(epoch, ZIMBABWE)


def day(epoch):
    at = moment(epoch)
    return f'{at.day} {MONTHS[at.month - 1]}'


def clock(epoch):
    return f'{moment(epoch):%H:%M}'


def span(start, end, joined='to'):
    """'19:33 to 21:56 on 1 January', naming both days when they differ."""
    first = clock(start) if day(start) == day(end) else f'{clock(start)} on {day(start)}'
    return f'{first} {joined} {clock(end)} on {day(end)}'


def counted(number, unit):
    return f'{number} {unit}' + ('' if number == 1 else 's')


def length(seconds):
    minutes = max(1, round(seconds / 60))
    days, hours, minutes = minutes // 1440, minutes // 60 % 24, minutes % 60
    parts = ((days, 'day'), (hours, 'hour')) if days else ((hours, 'hour'), (minutes, 'minute'))
    return ' '.join(counted(number, unit) for number, unit in parts if number)


def minutes_text(minutes):
    return counted(minutes // 60, 'hour') if minutes % 60 == 0 else counted(minutes, 'minute')


def offline_mail(name, since, steady, number, together=None):
    body = (f'{name} has been offline since about {clock(since)} on {day(since)} (Zimbabwe time).\n\n'
            + (f'{together} lost contact at about the same time. That points to the server\'s own connection, or to a power '
               'or internet failure in the whole area.' if together else
               'Most likely the power or the internet connection at the site has failed.') + '\n\n')
    if number >= STEADY_RUNS_LIMIT:
        body += (f'This is outage number {number} in 24 hours. The next email comes only when the connection '
                 f'has held for {minutes_text(steady)}.')
    else:
        body += f'You will get another email when the site has been back for {minutes_text(steady)}.'
    return f'PasoFi: {name} is offline', body


def reminder_mail(name, downs, now):
    since = downs[0][0]
    if len(downs) == 1:
        body = f'{name} has been offline for {length(now - since)}, since about {clock(since)} on {day(since)} (Zimbabwe time).'
    else:
        body = (f'{name} is offline again. Since {clock(since)} on {day(since)} (Zimbabwe time) its connection '
                f'has dropped {len(downs)} times and never held for long.')
    return f'PasoFi: {name} is still offline', body


def cause(downs, boot, together=None):
    """What the router's last start says about the outage, or nothing."""
    if boot is not None and any(start <= boot <= end for start, end in downs):
        at = clock(boot) if day(downs[0][0]) == day(downs[-1][1]) else f'{clock(boot)} on {day(boot)}'
        return f'The router restarted at {at}, which points to a power cut.'
    if together:
        return f'{together} lost contact at about the same time, so the cause may not have been at the site.'
    if boot is not None and boot < downs[0][0]:
        return 'The router kept running, which points to the internet connection, not the power.'
    return ''


def back_mail(name, downs, boot, together=None):
    start, end = downs[0][0], downs[-1][1]
    total = sum(stop - begin for begin, stop in downs)
    body = f'{name} has been back online since about {clock(end)} on {day(end)} (Zimbabwe time).\n\n'
    if len(downs) == 1:
        body += f'It was offline for {length(total)}, from {span(start, end)}.'
    elif len(downs) <= 3:
        body += f'It was offline {("twice", "3 times")[len(downs) - 2]}, {length(total)} in all:\n' + '\n'.join(f'- {span(*down)}' for down in downs)
    else:
        body += f'It was offline {counted(len(downs), "time")}, {length(total)} in all, between {span(start, end, "and")}.'
    why = cause(downs, boot, together)
    return f'PasoFi: {name} is back online', body + (f'\n\n{why}' if why else '')


# ---- the outside world ---------------------------------------------------

def publish(title, body):
    """Hand one email to Oracle Notifications: True accepted, False refused, None unclear."""
    container = f'pasofi-site-mail-{os.getpid()}'
    command = ['docker', 'run', '--name', container, '--label', 'eu.onesa.product=pasofi', '--rm', '--network', 'host', '--read-only',
               '--tmpfs', '/tmp', '-e', 'HOME=/tmp', CLIENT, 'ons', 'message', 'publish', '--topic-id', TOPIC,
               '--title', title, '--body', body, '--auth', 'instance_principal', '--region', 'eu-frankfurt-1',
               '--query', 'data."message-id"', '--raw-output']
    try:
        return subprocess.run(command, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, timeout=60).returncode == 0
    except OSError:
        return False
    except subprocess.TimeoutExpired:
        pass
    # Only the client was stopped. End its container too; the email may be out.
    try:
        subprocess.run(['docker', 'rm', '-f', container], stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=15)
    except (OSError, subprocess.TimeoutExpired):
        pass
    return None


def uptime_seconds(text):
    match = re.fullmatch(r'(?:(\d+)w)?(?:(\d+)d)?(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?', text.strip())
    if not match or not any(match.groups()):
        return None
    return sum(int(n or 0) * size for n, size in zip(match.groups(), (604800, DAY, 3600, 60, 1)))


def read_boot(nas_id, container):
    """When the router last started, or None. One request, never repeated."""
    if not NAS_ID.fullmatch(nas_id or ''):
        return None
    try:
        result = subprocess.run(['docker', 'exec', '-i', '-e', f'SITE_NAS_ID={nas_id}', container, 'node', '--input-type=module', '-'],
                                input=READ_UPTIME, capture_output=True, text=True, timeout=40)
    except (OSError, subprocess.TimeoutExpired):
        return None
    up = uptime_seconds(result.stdout) if result.returncode == 0 else None
    return None if up is None else int(time.time()) - up


# ---- the decision --------------------------------------------------------

class Site:
    """One site's memory between runs.

    failed    consecutive runs without a good answer, and since when
    downs     the open outage as [start, end] pairs; the last end is None while offline
    mailed    when the last email about the open outage went out, or None
    sending   when an email was handed over whose answer is not known, and which one, or None
    together  the other site, if it lost contact at about the same time
    recent    starts of the outages of the last 24 hours
    boot      the router's last start, read once per return ('boot_read')

    The memory is written down before each step outside, so that neither a full
    disk nor a stopped run can repeat the router read or the email.
    """
    EMPTY = {'failed': 0, 'failed_since': None, 'downs': [], 'mailed': None, 'sending': None, 'together': None, 'recent': [], 'boot': None, 'boot_read': False}

    def __init__(self, name, state, needed=2, steady=15, publish=publish, read_boot=lambda: None, save=lambda state: None):
        self.name, self.needed, self.steady = name, needed, steady
        self.publish, self.read_boot, self.save = publish, read_boot, save
        self.state = {**self.EMPTY, 'downs': [], 'recent': [], **state}

    def steady_minutes(self):
        """How long the line must hold before its return is reported."""
        return max(self.steady, RESTLESS_MINUTES) if len(self.state['recent']) >= STEADY_RUNS_LIMIT else self.steady

    def close(self):
        self.state.update({key: self.EMPTY[key] for key in ('mailed', 'sending', 'together', 'boot', 'boot_read')}, downs=[])

    def run(self, contact, handshake, now, together=None):
        state = self.state
        state['recent'] = [start for start in state['recent'] if now - start < DAY]
        if contact == 'online':
            state['failed'], state['failed_since'] = 0, None
            return self.online(min(handshake or now, now), now) if state['downs'] else 0
        if contact == 'unsure' and handshake is None:
            # The server's own tunnel is at fault: this run says nothing about the site.
            state['failed'], state['failed_since'] = 0, None
        else:
            state['failed'] += 1
            state['failed_since'] = state['failed_since'] or now
        # A fresh handshake without a ping reply counts, but proves neither.
        if contact == 'unsure':
            return 3 if state['downs'] and state['downs'][-1][1] is None else 0
        return self.lost(min(handshake or state['failed_since'], now), now, together)

    def lost(self, since, now, together):
        state = self.state
        downs = state['downs']
        if state['failed'] < self.needed and not (downs and downs[-1][1] is None):
            log(f'PasoFi {self.name}: no contact, run {state["failed"]} of {self.needed} before an email')
            return 0
        if downs and downs[-1][1] is not None and state['sending'] and state['sending'][1] == 'back':
            # The email about the return may be out, so this is a new outage.
            self.close()
            downs = state['downs']
        state['together'] = state['together'] or together
        if not downs:
            downs.append([since, None])
            state['recent'].append(since)
        elif downs[-1][1] is not None:
            state['boot'], state['boot_read'] = None, False
            if since - downs[-1][1] < 60:       # it came back for one handshake only
                downs[-1][1] = None
            else:
                downs.append([since, None])
        log(f'PasoFi {self.name} is offline since {clock(downs[-1][0])} on {day(downs[-1][0])}')
        if state['mailed'] is None:
            kind, mail = 'offline', offline_mail(self.name, downs[0][0], self.steady_minutes(), len(state['recent']), state['together'])
        elif now - state['mailed'] >= REMINDER_SECONDS:
            kind, mail = 'still', reminder_mail(self.name, downs, now)
        else:
            return 3
        if not self.send(kind, mail, now):
            return 1
        state['mailed'] = now
        return 3

    def online(self, contact_at, now):
        state = self.state
        downs = state['downs']
        if downs[-1][1] is None:
            downs[-1][1] = max(contact_at, downs[-1][0])
        held, steady = now - downs[-1][1], self.steady_minutes()
        if held < steady * 60:
            log(f'PasoFi {self.name} is back since {clock(downs[-1][1])}; the email follows when it has held for {minutes_text(steady)}')
            return 0
        if not state['boot_read']:
            state['boot_read'] = True
            self.save(state)
            state['boot'] = self.read_boot()
        if not self.send('back', back_mail(self.name, downs, state['boot'], state['together']), now):
            return 1
        self.close()
        return 0

    def send(self, kind, mail, now):
        state = self.state
        if state['sending'] and state['sending'][1] == kind and 0 <= now - state['sending'][0] < UNCLEAR_SECONDS:
            log(f'PasoFi email "{mail[0]}" waits: whether the last one went out is not clear.')
            return False
        earlier, state['sending'] = state['sending'], [now, kind]
        self.save(state)
        accepted = self.publish(*mail)
        if accepted is not None:
            # A refusal does not answer whether an earlier one went out.
            state['sending'] = None if accepted else earlier
        log(f'PasoFi email "{mail[0]}" ' + {True: 'accepted by Oracle Notifications.', False: 'could not be sent.', None: 'got no answer in time.'}[accepted])
        return accepted is True


def load(path):
    try:
        state = json.loads(path.read_text())
        return {key: state[key] for key in Site.EMPTY}
    except FileNotFoundError:
        return {}
    except (ValueError, KeyError, TypeError):
        log(f'{path.name} was unreadable and starts again.')
        return {}


def save(path, state):
    fresh = path.with_suffix('.new')
    fresh.write_text(json.dumps(state) + '\n')
    fresh.replace(path)


def main(arguments, environment=os.environ):
    if len(arguments) not in (2, 3) or not re.fullmatch(r'site\d\d', arguments[0]) or arguments[1] not in ('lost', 'unsure', 'online'):
        print(__doc__, file=sys.stderr)
        return 2
    site, contact = arguments[:2]
    handshake = int(arguments[2]) if len(arguments) == 3 and arguments[2].isdigit() and int(arguments[2]) else None
    folder = Path(environment.get('PASOFI_SITE_HEALTH_STATE_DIR') or '/var/lib/pasofi-site-health')
    folder.mkdir(mode=0o700, parents=True, exist_ok=True)
    path = folder / f'{site}.outage.json'
    with open(folder / f'{site}.outage.lock', 'w') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        memory = Site(environment.get('PASOFI_SITE_NAME') or site, load(path),
                      needed=int(environment.get('PASOFI_SITE_FAILURES_BEFORE_ALERT') or 2),
                      steady=int(environment.get('PASOFI_SITE_STEADY_MINUTES') or 15),
                      save=lambda state: save(path, state),
                      read_boot=lambda: read_boot(environment.get('PASOFI_SITE_NAS_ID'),
                                                  environment.get('PASOFI_NETWORK_CONTAINER') or 'pamofi-production-network-1'))
        try:
            code = memory.run(contact, handshake, int(time.time()), environment.get('PASOFI_SITE_LOST_TOGETHER_WITH') or None)
            save(path, memory.state)
        except OSError as error:
            log(f'PasoFi {site}: its memory {path} cannot be written ({error.strerror}).')
            return 1
        return code


if __name__ == '__main__':
    os.umask(0o077)
    sys.exit(main(sys.argv[1:]))
