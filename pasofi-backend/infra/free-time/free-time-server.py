#!/usr/bin/env python3
"""PasoFi free time follows the line: the server half. One free minute per Mbit/s, 2 to 10.

The router asks once a minute (Netwatch http-get, see free-time-on.rsc). The answer is one number in the
status line: 902 to 910 = give new guests 2 to 10 minutes, 503 = no opinion, change nothing.
Every five minutes one question gets a short burst of filler instead. How fast it arrives is the speed
the line can give at that moment. Netwatch reads until the connection is reset and then ignores it.

  free-time-server.py K0=10.77.254.1/10.77.254.2 G0=10.77.254.4/10.77.254.5
  (site=address to listen on/the only address that may ask there)

PORT=8110 and RULES='{"every":600}' in the environment change single numbers. The journal gets one line
for each measurement and each change: names of sites and numbers, nothing about guests."""
import collections, json, os, selectors, socket, struct, sys, threading, time

RULES = dict(
    low=2, high=10,   # free minutes: whole ones, never under or over these
    mbit=1.0,         # Mbit/s for one free minute
    every=300,        # seconds between two measurements of one site
    burst=250_000,    # bytes of filler at most
    limit=2.0,        # seconds of filler at most, so a slow or full line gets less
    pace=1.5,         # filler leaves this much faster than `high` needs, so that other people's packets get in between
    stretch=(0.05, 48_000),   # the speed is read from the fastest stretch of 0.05 s or 48 KB, whichever is shorter
    usual=0.04,       # seconds of extra delay that are normal on this line
    keep=5, need=3,   # the middle one of the last five counts, and nothing is said before there are three
    fresh=1800,       # seconds a measurement counts
    swing=0.7,        # the middle must be this many minutes from the present number before it changes
    hold=900,         # seconds between two changes: each one is a write to the router's flash
)
LOG = threading.Lock()
def say(**line):
    with LOG: print(json.dumps(line), flush=True)

Look = collections.namedtuple('Look', 'arrived delay again size under_way unsent')
def look(c):
    """What Linux knows about a connection: struct tcp_info of linux/tcp.h. Bytes, seconds, packets sent again."""
    b = c.getsockopt(socket.IPPROTO_TCP, socket.TCP_INFO, 232)
    delivered, size, rtt, again, unacked, sacked, unsent = (struct.unpack_from('=I', b, o)[0] for o in (192, 16, 68, 100, 24, 28, 144))
    # delivered: also what came after a lost packet. An rtt of 0 is unknown: the handshake took more than a second.
    return Look(delivered * size, (rtt or 1e6) / 1e6, again, size, (unacked - sacked) * size, unsent)

def measure(c, shortest, r):
    """Send the filler, never faster than `pace`, and write down when how much of it has arrived."""
    filler, rate = memoryview(b'x' * r['burst']), r['high'] * r['mbit'] * 1e6 / 8 * r['pace']
    c.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
    c.setsockopt(socket.IPPROTO_TCP, socket.TCP_CONGESTION, b'reno')   # doubles until something is lost; the usual "cubic" stops early
    c.setblocking(False); first = look(c); delay = first.delay; shortest = min(shortest, delay)
    start = last = time.monotonic(); samples, left, sent, credit, most = [(0.0, 0)], collections.deque([(0.0, 0)]), 0, 10 * first.size, 0
    while True:
        now, x = time.monotonic(), look(c); t, n = now - start, x.arrived - first.arrived; most = max(most, x.under_way)
        if sent - x.unsent > left[-1][1]: left.append((t, sent - x.unsent))
        then, had = samples[-1]
        if n > had:
            if not had: delay = min(delay, t)      # the filler does not fill the line yet: the smaller one of two
            # After a pause of ours the line's time begins when the next byte has left and travelled.
            while len(left) > 1 and left[0][1] <= had: left.popleft()
            if then < left[0][0] + shortest < t: samples.append((left[0][0] + shortest, had))
            samples.append((t, n))
        if n >= len(filler) or t > r['limit']: return samples, delay, x.again, most
        credit, last = min(credit + (now - last) * rate, 10 * x.size), now
        if credit >= x.size and not x.unsent and sent < len(filler):
            try: k = c.send(filler[sent:sent + int(credit // x.size) * x.size]); sent += k; credit -= k
            except BlockingIOError: pass
        time.sleep(0.001)

def speed(samples, waiting, r):
    """Mbit/s in the fastest stretch. Slow starts, pauses and lost packets lie outside of it. On a full line the
    filler also waits behind other people's packets. That time counts, or a full line would look like an empty one."""
    (long, big), best, i = r['stretch'], 0.0, 0
    enough = lambda a, b: b[0] - a[0] >= long or b[1] - a[1] >= big
    for k, now in enumerate(samples):
        while i < k and enough(samples[i + 1], now): i += 1
        if enough(samples[i], now): best = max(best, (now[1] - samples[i][1]) / max(now[0] - samples[i][0] + waiting, 0.001))
    return best * 8 / 1e6

class Site:
    def __init__(self, name, router):
        self.name, self.router, self.lock, self.seen = name, router, threading.Lock(), collections.deque()
        self.room = threading.BoundedSemaphore(4)    # connections at the same time; the router needs one
        self.delays = collections.deque(maxlen=72)   # of the last 72 tests, six hours: the shortest one is the empty line
        self.measured = self.changed = self.minutes = None; self.repeats = 0
    def due(self, now, r):
        """Is this question the one that gets the filler?"""
        if self.measured is not None and now - self.measured < r['every'] - 5: return False
        self.measured = now; return True
    def add(self, now, mbit, spoiled, r):
        """A spoiled test is done again at the next question, twice at most. Says whether this one counts."""
        if spoiled and self.repeats < 2: self.repeats += 1; self.measured = None; return False
        self.repeats = 0; self.seen.append((now, mbit))
        while len(self.seen) > r['keep']: self.seen.popleft()
        return True
    def answer(self, now, r):
        """Free minutes for guests who start now, or None."""
        while self.seen and now - self.seen[0][0] > r['fresh']: self.seen.popleft()
        if len(self.seen) < r['need']: return None
        v = sorted(x for _, x in self.seen); mid = v[(len(v) - 1) // 2] / r['mbit']
        want = min(r['high'], max(r['low'], int(mid + 0.5)))
        if self.minutes is None or (want != self.minutes and abs(mid - self.minutes) >= r['swing'] and now - self.changed >= r['hold']):
            say(site=self.name, minutes=want, before=self.minutes, middle=round(mid, 1)); self.minutes, self.changed = want, now
        return self.minutes

def test(c, site, r):
    samples, delay, again, most = measure(c, min(site.delays, default=9.0), r); site.delays.append(delay)
    waiting = max(0.0, delay - min(site.delays) - r['usual']); v = speed(samples, waiting, r)
    # A packet lost early keeps TCP small. Then the test shows what TCP sent, not what the line can give. And when
    # nothing at all arrived, the line may have broken just then. Next to nothing is a full line, and that counts.
    spoiled = not samples[-1][1] or again > 0 and v < r['high'] * r['mbit'] and v * 1e6 / 8 * (r['stretch'][0] + waiting) > 0.75 * most
    with site.lock: counts = site.add(time.monotonic(), v, spoiled, r)
    # The health check pasofi-site-health@free-time looks for "site" and "counts": true in this line.
    say(site=site.name, mbit=round(v, 1), bytes=samples[-1][1], seconds=round(samples[-1][0], 2), delay_ms=int(delay * 1000), waiting_ms=int(waiting * 1000), again=again, spoiled=spoiled, counts=counts)

def serve(c, site, r):
    filler = False
    try:
        c.settimeout(5)
        if not c.recv(2048): return                # somebody only looked whether the port answers
        now = time.monotonic()                     # what is asked does not matter, only who asks
        with site.lock: filler = site.due(now, r); m = None if filler else site.answer(now, r)
        if filler: test(c, site, r)
        else: c.sendall(b'HTTP/1.1 %d PasoFi\r\nContent-Length: 0\r\nConnection: close\r\n\r\n' % (900 + m if m else 503)); c.recv(64)
    except OSError as e:
        if filler: say(site=site.name, error=str(e))   # after an answer Netwatch resets the connection: normal
    finally:
        try: c.setsockopt(socket.SOL_SOCKET, socket.SO_LINGER, struct.pack('ii', 1, 0))   # close = reset, also with filler left
        except OSError: pass
        c.close(); site.room.release()

def rules(text):
    """RULES with single numbers changed. A name that does not exist is a mistake, not a wish."""
    changes = json.loads(text); unknown = set(changes) - set(RULES)
    if unknown: raise SystemExit('RULES has no ' + ', '.join(sorted(unknown)))
    return {**RULES, **changes}

def listen(arg, port):
    """One listener for one site. Every site has its own tunnel, and its router may ask only there."""
    name, addresses = arg.split('='); ours, router = addresses.split('/')
    s = socket.socket(); s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    # The address belongs to a tunnel that may come later, or go and come back.
    if sys.platform == 'linux': s.setsockopt(socket.IPPROTO_IP, 15, 1)   # IP_FREEBIND of linux/in.h
    s.bind((ours, port)); s.listen(8); s.setblocking(False)
    return s, Site(name, router)

def ready():
    """Tell systemd that every address is open (Type=notify)."""
    where = os.environ.get('NOTIFY_SOCKET')
    if where:
        with socket.socket(socket.AF_UNIX, socket.SOCK_DGRAM) as s: s.sendto(b'READY=1', '\0' + where[1:] if where[0] == '@' else where)

def main(args):
    if not args: raise SystemExit(__doc__)
    r, port, doors = rules(os.environ.get('RULES') or '{}'), int(os.environ.get('PORT') or 8110), selectors.DefaultSelector()
    for s, site in [listen(arg, port) for arg in args]:
        doors.register(s, selectors.EVENT_READ, site); say(site=site.name, listening='%s:%d' % s.getsockname(), router=site.router)
    ready()
    while True:
        for door, _ in doors.select():
            try: c, peer = door.fileobj.accept()
            except OSError: time.sleep(0.1); continue
            site = door.data
            if peer[0] == site.router and site.room.acquire(blocking=False): threading.Thread(target=serve, args=(c, site, r), daemon=True).start()
            else: c.close()

if __name__ == '__main__': main(sys.argv[1:])
