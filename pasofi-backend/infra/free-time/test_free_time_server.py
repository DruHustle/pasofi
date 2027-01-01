"""The server half of the free time by line speed: reading the speed, choosing the minutes, and who may ask.

Tests with real connections need Linux (its TCP_INFO and the whole of 127.0.0.0/8); elsewhere they are skipped.
"""
import contextlib
import importlib.util
import io
import json
import os
import pathlib
import re
import signal
import socket
import struct
import subprocess
import sys
import time
import types
import unittest
from unittest import mock

HERE = pathlib.Path(__file__).resolve().parent
SCRIPT = HERE / 'free-time-server.py'
ROUTER_SCRIPTS = HERE / '../../pasofi-routeros/portal/free-time'
spec = importlib.util.spec_from_file_location('free_time_server', SCRIPT)
half = importlib.util.module_from_spec(spec)
spec.loader.exec_module(half)
R = half.RULES
linux = unittest.skipUnless(sys.platform == 'linux', 'needs TCP_INFO and the loopback addresses of Linux')


def line(mbit, seconds=1.0, start=0.0, packet=1380):
    """What arrives over an even line: (time, bytes so far) for every packet."""
    gap = packet * 8 / (mbit * 1e6)
    return [(start + k * gap, k * packet) for k in range(int(seconds / gap) + 1)]


class Quiet(unittest.TestCase):
    """Catches the lines for the journal."""
    def setUp(self):
        self.out = io.StringIO()
        catcher = contextlib.redirect_stdout(self.out)
        catcher.__enter__()
        self.addCleanup(catcher.__exit__, None, None, None)

    def lines(self):
        return [json.loads(text) for text in self.out.getvalue().splitlines()]


class SpeedTest(unittest.TestCase):
    def test_an_even_line_reads_as_what_it_is(self):
        for mbit in (1, 2, 3.5, 5, 7, 10, 15):
            self.assertAlmostEqual(half.speed(line(mbit), 0, R), mbit, delta=mbit * 0.03)

    def test_a_slow_start_and_a_pause_do_not_count(self):
        slow, fast = line(1, 0.3), line(8, 0.2)
        after = [(0.3 + t, slow[-1][1] + n) for t, n in fast]
        later = [(1.5 + t, after[-1][1] + n) for t, n in fast]
        self.assertAlmostEqual(half.speed(slow + after[1:] + later, 0, R), 8, delta=0.5)

    def test_waiting_behind_other_people_makes_it_slower(self):
        # 50 ms of filler that waited 150 ms longer than on an empty line: a quarter of the speed.
        self.assertAlmostEqual(half.speed(line(8), 0.15, R), 2, delta=0.1)
        self.assertLess(half.speed(line(8), 1.0, R), 0.5)

    def test_48_kilobytes_are_enough_on_a_fast_line(self):
        quick = line(40, 0.012)
        self.assertLess(quick[-1][0], R['stretch'][0])
        self.assertAlmostEqual(half.speed(quick, 0, R), 40, delta=2)

    def test_too_little_to_read_anything(self):
        self.assertEqual(half.speed([(0.0, 0)], 0, R), 0)
        self.assertEqual(half.speed([(0.0, 0), (0.01, 1380)], 0, R), 0)


class SiteTest(Quiet):
    def site(self, *speeds, now=1000.0, gap=300):
        site = half.Site('K0', '10.77.254.2')
        for k, mbit in enumerate(speeds):
            self.assertTrue(site.add(now + k * gap, mbit, False, R))
        return site, now + (len(speeds) - 1) * gap

    def test_every_whole_number_from_2_to_10_and_nothing_else(self):
        for mbit in range(2, 11):
            site, now = self.site(*[half.speed(line(mbit), 0, R)] * 3)
            self.assertEqual(site.answer(now, R), mbit)
        for mbit, minutes in ((0, 2), (0.4, 2), (1, 2), (2.4, 2), (2.6, 3), (9.4, 9), (9.6, 10), (11, 10), (50, 10), (900, 10)):
            site, now = self.site(mbit, mbit, mbit)
            self.assertEqual(site.answer(now, R), minutes, mbit)

    def test_no_opinion_before_three_measurements(self):
        for some in ((), (5,), (5, 5)):
            site, now = self.site(*some)
            self.assertIsNone(site.answer(now, R))
        site, now = self.site(5, 5, 5)
        self.assertEqual(site.answer(now, R), 5)
        self.assertEqual(self.lines(), [{'site': 'K0', 'minutes': 5, 'before': None, 'middle': 5}])

    def test_old_measurements_do_not_count_and_the_service_then_has_no_opinion_again(self):
        site, now = self.site(5, 5, 5)
        self.assertEqual(site.answer(now, R), 5)
        self.assertEqual(site.answer(now + 1200, R), 5)     # the first is exactly 30 minutes old
        self.assertIsNone(site.answer(now + 1201, R))
        self.assertIsNone(site.answer(now + 9000, R))
        site.add(now + 9000, 8, False, R)
        self.assertIsNone(site.answer(now + 9000, R))

    def test_the_middle_one_of_the_last_five_counts(self):
        site, now = self.site(6, 6, 1, 20, 6)
        self.assertEqual(site.answer(now, R), 6)
        site, now = self.site(3, 3, 3, 9, 9, 9)     # the first has gone: 3 3 9 9 9
        self.assertEqual(site.answer(now, R), 9)
        site, now = self.site(4, 8, 4, 8)           # of two in the middle the slower one
        self.assertEqual(site.answer(now, R), 4)

    def test_a_small_swing_changes_nothing(self):
        site, now = self.site(5, 5, 5)
        self.assertEqual(site.answer(now, R), 5)
        for k in range(1, 6):
            site.add(now + k * 300, 5.6, False, R)
        self.assertEqual(site.answer(now + 1500, R), 5)     # 5.6 would round to 6, but is only 0.6 away
        for k in range(6, 11):
            site.add(now + k * 300, 5.8, False, R)
        self.assertEqual(site.answer(now + 3000, R), 6)

    def test_at_most_one_change_in_a_quarter_of_an_hour(self):
        site, now = self.site(5, 5, 5)
        self.assertEqual(site.answer(now, R), 5)
        for k in range(1, 4):
            site.add(now + k * 60, 9, False, R)
        self.assertEqual(site.answer(now + 180, R), 5)
        self.assertEqual(site.answer(now + R['hold'] - 1, R), 5)
        self.assertEqual(site.answer(now + R['hold'], R), 9)
        self.assertEqual([x['minutes'] for x in self.lines()], [5, 9])

    def test_a_measurement_every_five_minutes(self):
        site = half.Site('K0', '10.77.254.2')
        self.assertTrue(site.due(1000, R))
        # The router asks every minute, sometimes some seconds early.
        self.assertEqual([site.due(1000 + k * 60 - 3, R) for k in range(1, 7)], [False] * 4 + [True, False])

    def test_a_spoiled_test_is_done_again_twice_at_most(self):
        site = half.Site('K0', '10.77.254.2')
        for attempt in (1, 2):
            self.assertTrue(site.due(1000 + attempt * 60, R))
            self.assertFalse(site.add(1000 + attempt * 60, 1.5, True, R))
            self.assertEqual(len(site.seen), 0)
        self.assertTrue(site.due(1180, R))
        self.assertTrue(site.add(1180, 1.6, True, R))       # the third counts, spoiled or not
        self.assertEqual([x for _, x in site.seen], [1.6])
        self.assertFalse(site.due(1240, R))                 # and the next one is in five minutes
        self.assertTrue(site.due(1480, R))
        self.assertFalse(site.add(1480, 1.5, True, R))      # the counting of repeats began again

    def test_changed_numbers(self):
        site, now = self.site(3, 3, 3)
        self.assertEqual(site.answer(now, half.rules('{"mbit":0.5}')), 6)
        self.assertEqual(half.rules('{}'), R)
        for wrong in ('{"mbits":2}', '{"every":600,"Hold":1}'):
            with self.assertRaisesRegex(SystemExit, 'RULES has no'):
                half.rules(wrong)


class CrowdedLineTest(Quiet):
    """One test after the other, with what Linux reported about each: bytes that arrived, and the delay."""
    def setUp(self):
        super().setUp()
        self.site, self.now = half.Site('K0', '10.77.254.2'), 1000.0

    def measured(self, *reports, gap=300):
        for samples, delay, again in reports:
            self.now += gap
            with mock.patch.object(half, 'measure', return_value=(samples, delay, again, 13680)), \
                 mock.patch.object(half.time, 'monotonic', return_value=self.now):
                half.test(None, self.site, R)
        return self.site.answer(self.now, R)

    FAST = (line(20, 0.1), 0.18, 0)
    NOTHING = [(0.0, 0)]

    def test_a_full_line_that_lets_almost_nothing_through_is_a_slow_line(self):
        self.assertEqual(self.measured(*[self.FAST] * 5), 10)
        # Seen on 2 Mbit/s with 20 downloads and a queue of one second: nothing to 9 KB in the two seconds.
        full = [([(0.0, 0), (1.3, 1448)], 1.174, 2), ([(0.0, 0), (1.25, 1448), (1.31, 8688)], 1.143, 2), ([(0.0, 0), (1.2, 5792)], 1.151, 2)]
        self.assertEqual([self.measured(one) for one in full], [10, 10, 2])
        self.assertEqual([(x['bytes'], x['counts']) for x in self.lines() if 'mbit' in x][-3:], [(1448, True), (8688, True), (5792, True)])

    def test_a_short_queue_makes_a_full_line_no_faster(self):
        # Seen on 2 Mbit/s with 40 downloads and a queue of 0.1 s: most packets are lost, but hardly one waits.
        self.assertEqual(self.measured(*[self.FAST] * 5), 10)
        self.assertEqual(self.measured(*[([(0.0, 0), (0.28, 1448), (0.6, 2896)], 0.276, 4)] * 3), 2)

    def test_a_service_that_started_on_the_full_line_says_2_and_not_nothing(self):
        # It does not know the empty line yet, so it cannot know that 1.2 seconds are a long way.
        self.assertEqual(self.measured(*[([(0.0, 0), (1.2, 1448), (1.26, 6840)], 1.2, 2)] * 3), 2)

    def test_a_line_that_broke_is_measured_again_and_changes_nothing(self):
        self.assertEqual(self.measured(*[self.FAST] * 5), 10)
        for _ in range(4):
            self.assertTrue(self.site.due(self.now + 300, R))
            self.assertEqual(self.measured((self.NOTHING, 0.19, 1)), 10)
            self.assertTrue(self.site.due(self.now + 60, R))        # the next question, not the one in five minutes
            self.assertEqual(self.measured(self.FAST, gap=60), 10)
        self.assertEqual({x['counts'] for x in self.lines() if x.get('bytes') == 0}, {False})

    def test_a_line_that_lets_nothing_through_three_times_is_a_slow_line(self):
        # Seen on 1 Mbit/s with 20 downloads and a queue of 30 ms: in half of the tests every packet was lost.
        self.assertEqual(self.measured(*[self.FAST] * 5), 10)
        nothing = (self.NOTHING, 0.229, 1)
        self.assertEqual([self.measured(nothing, gap=gap) for gap in (300, 60, 60) * 3], [10] * 8 + [2])
        self.assertEqual([x['counts'] for x in self.lines() if x.get('bytes') == 0], [False, False, True] * 3)

    def test_an_unknown_delay_is_not_taken_for_an_empty_line(self):
        # When the first answer had to be sent again, Linux may not know the delay and says 0.
        def connection(rtt):
            info = bytearray(232)
            struct.pack_into('=I', info, 68, rtt)
            return types.SimpleNamespace(getsockopt=lambda *_: bytes(info))
        with mock.patch.object(half.socket, 'TCP_INFO', 11, create=True):
            self.assertEqual([half.look(connection(rtt)).delay for rtt in (180_000, 0)], [0.18, 1.0])


@linux
class ConnectionTest(unittest.TestCase):
    """The real program with both listeners. Every 127.x address is there on Linux."""
    SITES = (('K0', '127.0.0.2', '127.0.0.3'), ('G0', '127.0.0.5', '127.0.0.6'))

    def start(self, *sites, **environment):
        with socket.socket() as one:
            one.bind(('127.0.0.1', 0))
            self.port = one.getsockname()[1]
        self.server = subprocess.Popen([sys.executable, '-IB', str(SCRIPT), *['%s=%s/%s' % site for site in sites or self.SITES]],
                                       env={**os.environ, 'PORT': str(self.port), **environment}, stdout=subprocess.PIPE, text=True)
        self.addCleanup(self.server.stdout.close)
        self.addCleanup(self.server.wait)
        self.addCleanup(self.server.kill)
        return [json.loads(self.server.stdout.readline()) for _ in sites or self.SITES]

    def ask(self, to, as_router, question=b'GET / HTTP/1.1\r\nHost: x\r\nUser-Agent: MikroTik\r\n\r\n'):
        """Everything that comes back until the connection ends. None: closed without a word."""
        with socket.create_connection((to, self.port), 5, (as_router, 0)) as c:
            c.settimeout(8)
            data = b''
            try:
                if question: c.sendall(question)
                else: c.shutdown(socket.SHUT_WR)
                while True:
                    part = c.recv(65536)
                    if not part: break
                    data += part
                    if data.startswith(b'HTTP/1.1 ') and data.endswith(b'\r\n\r\n'): break
            except ConnectionResetError:
                pass
            return data or None

    def test_both_sites_are_measured_and_answered_apart_from_each_other(self):
        told = self.start(RULES='{"every":5.5,"burst":60000,"need":1}')
        self.assertEqual([(x['site'], x['listening'], x['router']) for x in told], [(n, '%s:%d' % (a, self.port), b) for n, a, b in self.SITES])
        for name, ours, router in self.SITES:
            filler = self.ask(ours, router)
            self.assertEqual(filler.strip(b'x'), b'')
            self.assertGreater(len(filler), 30000)
            seen = json.loads(self.server.stdout.readline())
            self.assertEqual((seen['site'], seen['counts'], 'error' in seen), (name, True, False))
            answer = self.ask(ours, router)
            chosen = json.loads(self.server.stdout.readline())
            self.assertEqual((chosen['site'], chosen['before']), (name, None))
            self.assertIn(chosen['minutes'], range(2, 11))     # which one depends on how busy this machine is
            self.assertEqual(answer, b'HTTP/1.1 9%02d PasoFi\r\nContent-Length: 0\r\nConnection: close\r\n\r\n' % chosen['minutes'])

    def test_no_opinion_while_measurements_are_missing(self):
        self.start(RULES='{"every":600,"burst":60000}')
        _, ours, router = self.SITES[0]
        self.assertTrue(self.ask(ours, router).startswith(b'xxx'))
        for _ in range(2):
            self.assertTrue(self.ask(ours, router).startswith(b'HTTP/1.1 503 PasoFi\r\n'))

    def test_nobody_else_gets_a_word_or_uses_up_a_measurement(self):
        self.start(RULES='{"every":600,"burst":60000}')
        k0, g0 = self.SITES
        for to, who in ((k0[1], '127.0.0.1'), (k0[1], g0[2]), (g0[1], k0[2]), (g0[1], g0[1])):
            self.assertIsNone(self.ask(to, who), (to, who))
        # An empty question is somebody who only looks whether the port answers, like the router script.
        self.assertIsNone(self.ask(k0[1], k0[2], b''))
        self.assertTrue(self.ask(k0[1], k0[2]).startswith(b'xxx'))
        for address in ('127.0.0.1', '127.0.0.9'):
            with self.assertRaises(ConnectionRefusedError):
                socket.create_connection((address, self.port), 5).close()

    def test_silent_connections_take_no_room_from_the_other_site(self):
        self.start(RULES='{"every":600,"burst":60000}')
        k0, g0 = self.SITES
        for _ in range(12):
            silent = socket.create_connection((k0[1], self.port), 5, (k0[2], 0))
            self.addCleanup(silent.close)
        self.assertTrue(self.ask(g0[1], g0[2]).startswith(b'xxx'))

    def test_it_starts_before_its_address_exists_and_tells_systemd_when_it_is_ready(self):
        with socket.socket(socket.AF_UNIX, socket.SOCK_DGRAM) as systemd:
            name = '@pasofi-free-time-test-%d' % os.getpid()
            systemd.bind('\0' + name[1:])
            systemd.settimeout(5)
            told = self.start(('K0', '192.0.2.1', '192.0.2.2'), NOTIFY_SOCKET=name)
            self.assertEqual(systemd.recv(64), b'READY=1')
        self.assertEqual(told[0]['listening'], '192.0.2.1:%d' % self.port)
        self.server.send_signal(signal.SIGTERM)
        self.assertEqual(self.server.wait(5), -signal.SIGTERM)


class FilesTest(unittest.TestCase):
    unit = (HERE / 'pasofi-free-time.service').read_text()

    def test_the_service_listens_only_in_the_two_tunnels(self):
        command = re.search(r'^ExecStart=(.*)$', self.unit, re.M)[1]
        self.assertEqual(command, '/usr/bin/python3 -IB /usr/local/sbin/pasofi-free-time K0=10.77.254.1/10.77.254.2 G0=10.77.254.4/10.77.254.5')
        self.assertEqual(re.findall(r'^IPAddress\w+=.*$', self.unit, re.M), ['IPAddressDeny=any', 'IPAddressAllow=10.77.254.1 10.77.254.2', 'IPAddressAllow=10.77.254.4 10.77.254.5'])
        self.assertNotIn('0.0.0.0', self.unit + SCRIPT.read_text())
        # The router scripts ask the same addresses.
        for name in ('on', 'log'):
            self.assertIn(':local servers {"K0"=10.77.254.1;"G0"=10.77.254.4}', (ROUTER_SCRIPTS / f'free-time-{name}.rsc').read_text())
            self.assertIn(':local port 8110;', (ROUTER_SCRIPTS / f'free-time-{name}.rsc').read_text())

    def test_the_service_has_no_rights_and_starts_again_by_itself(self):
        for text in ('Type=notify', 'Restart=always', 'StartLimitIntervalSec=0', 'DynamicUser=yes', 'NoNewPrivileges=yes', 'ProtectSystem=strict', 'CapabilityBoundingSet=', 'RestrictAddressFamilies=AF_INET AF_UNIX', 'MemoryMax=64M', 'TasksMax=16'):
            self.assertRegex(self.unit, '(?m)^' + re.escape(text) + '$')
        self.assertNotRegex(self.unit, r'(?m)^(?:User|ReadWritePaths|StateDirectory|Requires|BindsTo|Before)=')

    def test_the_readme_never_stops_the_service_without_its_health_check(self):
        # The check runs every three minutes and sends a mail when the service is down, also when that is on purpose.
        readme = (HERE / 'README.md').read_text()
        stops = re.findall(r'systemctl (?:stop|disable)[^`\n]*pasofi-free-time\.service', readme)
        self.assertEqual(len(stops), 2)                     # the way back, and a short stop
        for block in readme.split('```'):
            at = re.search(r'systemctl (?:stop|disable)[^`\n]*pasofi-free-time\.service', block)
            if at:
                self.assertRegex(block[:at.end()], r'systemctl (?:stop|disable) .*pasofi-site-health@free-time\.timer')
        # On again: first the service, or the first check finds it missing.
        on = readme.index('systemctl start pasofi-free-time.service')
        self.assertLess(on, readme.index('systemctl start pasofi-site-health@free-time.timer'))

    def test_the_log_lines_are_those_the_health_check_looks_for(self):
        check = (HERE / '../../local-tools/manual deployment/onesa/site-health-check.sh').read_text()
        self.assertIn('pasofi-free-time.service', check)
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            half.say(site='K0', mbit=5.0, counts=True)
        self.assertEqual(out.getvalue(), '{"site": "K0", "mbit": 5.0, "counts": true}\n')
        for text in ('\\"site\\": \\"$site\\"', '\\"counts\\": true'):
            self.assertIn(text, check)


if __name__ == '__main__':
    unittest.main()
