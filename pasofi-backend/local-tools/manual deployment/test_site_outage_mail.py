"""Emails about an offline site: when they go out, how many, and what they say."""
import base64
import datetime
import http.server
import importlib.util
import json
import os
from pathlib import Path
import random
import re
import shutil
import ssl
import subprocess
import tempfile
import threading
import unittest
from unittest import mock

HERE = Path(__file__).resolve().parent
SCRIPT = HERE / 'onesa' / 'site-outage-mail.py'
SPEC = importlib.util.spec_from_file_location('site_outage_mail', SCRIPT)
MAIL = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(MAIL)
MAIL.log = lambda text: None

MINUTE, HOUR, DAY = 60, 3600, 86400


def cat(text, year=2027):
    """'01-01 19:33' in Zimbabwe time as an epoch."""
    return int(datetime.datetime.strptime(f'{year}-{text}', '%Y-%m-%d %H:%M').replace(tzinfo=MAIL.ZIMBABWE).timestamp())


class Line:
    """A site whose tunnel is up except in the given gaps, checked every 190 seconds."""
    def __init__(self, gaps, name='Goromonzi', boot=None, refuse=0, **settings):
        self.gaps, self.boots, self.reads, self.refuse, self.mails = gaps, boot, 0, refuse, []
        self.now = None
        self.site = MAIL.Site(name, {}, publish=self.publish, read_boot=self.read, **settings)

    def publish(self, title, body):
        if self.refuse:
            self.refuse -= 1
            return False
        self.mails.append((self.now, title, body))
        return True

    def read(self):
        self.reads += 1
        return self.boots

    def contact(self, now):
        up_since = 0
        for start, end in self.gaps:
            if start <= now < end:
                return ('lost' if now - start > 180 else 'unsure'), start
            if end <= now:
                up_since = end
        # The tunnel shakes hands when the line returns and every two minutes after that.
        return 'online', now - (now - up_since) % 120

    def run(self, start, end, every=190):
        codes = []
        for self.now in range(start, end, every):
            contact, handshake = self.contact(self.now)
            codes.append(self.site.run(contact, handshake, self.now))
            # What is kept between two runs must survive being written down.
            self.site.state = json.loads(json.dumps(self.site.state))
        return codes

    def titles(self):
        return [title.rsplit(' is ', 1)[1] for _, title, _ in self.mails]


class WhenMailsGoOut(unittest.TestCase):
    def test_goromonzi_1_january_one_evening_is_one_outage_with_two_mails(self):
        line = Line([(cat('01-01 19:33'), cat('01-01 21:56')), (cat('01-01 21:57'), cat('01-01 22:12'))], boot=cat('12-31 05:34', 2026))
        codes = line.run(cat('01-01 19:00'), cat('01-01 23:30'))
        self.assertEqual(line.titles(), ['offline', 'back online'])
        (sent, _, offline), (back_sent, _, back) = line.mails
        self.assertLess(sent - cat('01-01 19:33'), 10 * MINUTE)
        self.assertIn('Goromonzi has been offline since about 19:33 on 1 January (Zimbabwe time).', offline)
        self.assertIn('back for 15 minutes', offline)
        self.assertLess(back_sent - cat('01-01 22:12'), 20 * MINUTE)
        self.assertRegex(back, r'back online since about 22:1[2-5] on 1 January')
        self.assertIn('The router kept running, which points to the internet connection, not the power.', back)
        self.assertEqual((line.reads, codes[-1], codes[0]), (1, 0, 0))
        self.assertIn(3, codes)

    def test_kuwadzana_2_january_power_cut(self):
        line = Line([(cat('01-02 01:30'), cat('01-02 06:57')), (cat('01-02 07:03'), cat('01-02 07:17'))], name='Kuwadzana', boot=cat('01-02 07:14'))
        line.run(cat('01-02 01:00'), cat('01-02 09:00'))
        self.assertEqual(line.titles(), ['offline', 'back online'])
        back = line.mails[1][2]
        self.assertRegex(back, r'It was offline twice, 5 hours 4[1-5] minutes in all:\n- 01:30 to 0(6:5[7-9]|7:00) on 2 January\n- 07:03 to 07:(1[7-9]|20) on 2 January\n')
        self.assertTrue(back.endswith('The router restarted at 07:14, which points to a power cut.'), back)

    def test_a_dropout_that_ends_before_the_second_failed_run_stays_silent(self):
        for seconds in (30, 120, 180, 190):
            line = Line([(cat('01-05 10:00'), cat('01-05 10:00') + seconds)])
            self.assertEqual(set(line.run(cat('01-05 09:00'), cat('01-05 12:00'))), {0}, seconds)
            self.assertEqual((line.mails, line.reads, line.site.state), ([], 0, {**MAIL.Site.EMPTY}), seconds)

    def test_a_new_outage_after_the_return_is_reported_again(self):
        line = Line([(cat('01-05 10:00'), cat('01-05 10:30')), (cat('01-05 11:30'), cat('01-05 12:00'))])
        line.run(cat('01-05 09:00'), cat('01-05 13:00'))
        self.assertEqual(line.titles(), ['offline', 'back online'] * 2)
        self.assertEqual(line.reads, 2)
        self.assertRegex(line.mails[3][2], r'from 11:30 to 12:0[0-3] on 5 January')

    def test_a_line_that_goes_up_and_down_is_one_outage(self):
        start = cat('01-05 08:00')
        gaps = [(start + n * 20 * MINUTE, start + n * 20 * MINUTE + 10 * MINUTE) for n in range(18)]
        line = Line(gaps)
        line.run(start - HOUR, start + 9 * HOUR)
        self.assertEqual(line.titles(), ['offline', 'back online'])
        self.assertRegex(line.mails[1][2], r'It was offline 18 times, 3 hours( \d\d? minutes)? in all, between 08:00 and 13:5[0-3] on 5 January\.')

    def test_the_third_outage_in_a_day_waits_longer_for_the_all_clear(self):
        start = cat('01-05 08:00')
        gaps = [(start + n * HOUR, start + n * HOUR + 20 * MINUTE) for n in range(8)]
        line = Line(gaps)
        line.run(start - HOUR, start + 12 * HOUR)
        self.assertEqual(line.titles(), ['offline', 'back online'] * 3)
        self.assertIn('This is outage number 3 in 24 hours. The next email comes only when the connection has held for 2 hours.', line.mails[4][2])
        self.assertIn('It was offline 6 times', line.mails[5][2])
        self.assertGreaterEqual(line.mails[5][0] - gaps[-1][1], 2 * HOUR)
        # A day later the count starts again.
        self.assertEqual(line.site.state['recent'][-1], start + 2 * HOUR)
        line.gaps.append((start + 40 * HOUR, start + 41 * HOUR))
        line.run(start + 39 * HOUR, start + 43 * HOUR)
        self.assertEqual(line.titles()[6:], ['offline', 'back online'])
        self.assertIn('back for 15 minutes', line.mails[6][2])

    def test_a_long_outage_is_repeated_once_a_day(self):
        line = Line([(cat('01-05 10:00'), cat('01-08 12:00'))])
        line.run(cat('01-05 09:00'), cat('01-08 13:00'))
        self.assertEqual(line.titles(), ['offline', 'still offline', 'still offline', 'still offline', 'back online'])
        self.assertIn('Goromonzi has been offline for 2 days, since about 10:00 on 5 January (Zimbabwe time).', line.mails[2][2])
        self.assertRegex(line.mails[4][2], r'It was offline for 3 days 2 hours, from 10:00 on 5 January to 12:0[0-3] on 8 January\.')

    def test_a_refused_mail_fails_the_run_and_is_sent_by_the_next_one(self):
        start = cat('01-05 10:00')
        line = Line([(start, start + 30 * MINUTE)], refuse=2)
        codes = line.run(start - 10 * MINUTE, start + 30 * MINUTE)
        self.assertEqual((codes.count(1), line.titles()), (2, ['offline']))
        self.assertIn('since about 10:00', line.mails[0][2])
        line.refuse = 3
        codes = line.run(start + 30 * MINUTE, start + 2 * HOUR)
        self.assertEqual((codes.count(1), line.titles(), line.reads), (3, ['offline', 'back online'], 1))

    def test_a_site_that_returns_before_any_mail_was_accepted_still_gets_the_second_one(self):
        start = cat('01-05 10:00')
        line = Line([(start, start + 12 * MINUTE)], refuse=99)
        line.run(start - 10 * MINUTE, start + 12 * MINUTE)
        line.refuse = 0
        line.run(start + 12 * MINUTE, start + HOUR)
        self.assertEqual(line.titles(), ['back online'])

    def test_a_restarted_server_tunnel_without_any_handshake(self):
        line, now = Line([]), cat('01-05 10:00')
        line.now = now
        self.assertEqual(line.site.run('lost', None, now), 0)
        self.assertEqual(line.site.run('lost', None, now + 190), 3)
        self.assertIn('since about 10:00', line.mails[0][2])

    def test_a_power_cut_after_a_refused_all_clear_is_read_again(self):
        line = Line([(cat('01-05 10:00'), cat('01-05 10:30')), (cat('01-05 10:53'), cat('01-05 12:00'))], boot=cat('01-01 08:00'))
        line.run(cat('01-05 09:00'), cat('01-05 10:40'))
        line.refuse = 99
        line.run(cat('01-05 10:40'), cat('01-05 11:00'))
        self.assertEqual((line.titles(), line.reads), (['offline'], 1))
        line.refuse, line.boots = 0, cat('01-05 12:00')
        line.run(cat('01-05 11:00'), cat('01-05 13:00'))
        self.assertEqual((line.titles(), line.reads), (['offline', 'back online'], 2))
        self.assertIn('The router restarted at 12:00', line.mails[1][2])

    def test_an_email_without_an_answer_waits_half_an_hour(self):
        now, sent = cat('01-05 10:00'), []
        site = MAIL.Site('Kuwadzana', {}, publish=lambda *mail: sent.append(mail) or (None if len(sent) == 1 else True))
        codes = [site.run('lost', now, now + n * 190) for n in range(1, 14)]
        self.assertEqual((codes[:3], codes[-1], len(sent)), ([0, 1, 1], 3, 2))
        self.assertEqual(codes.index(3), 1 + -(-1800 // 190))
        self.assertIsNone(site.state['sending'])

    def test_a_new_outage_after_an_all_clear_without_an_answer_is_not_silent(self):
        line = Line([(cat('01-05 10:00'), cat('01-05 10:30')), (cat('01-05 10:58'), cat('01-05 12:00'))])
        answered, line.site.publish = line.publish, lambda *mail: answered(*mail) and ('back' not in mail[0] or None)
        line.run(cat('01-05 09:00'), cat('01-05 10:58'))
        self.assertEqual(line.titles(), ['offline', 'back online'])
        line.site.publish = answered
        line.run(cat('01-05 10:58'), cat('01-05 13:00'))
        self.assertEqual(line.titles(), ['offline', 'back online'] * 2)
        self.assertLess(line.mails[2][0], cat('01-05 11:08'))
        self.assertIn('since about 10:58', line.mails[2][2])
        self.assertRegex(line.mails[3][2], r'It was offline for 1 hour( \d minutes?)?, from 10:58')

    def test_nor_when_the_second_try_was_refused(self):
        line, answers = Line([(cat('01-05 10:00'), cat('01-05 10:30')), (cat('01-05 11:22'), cat('01-05 12:30'))]), []
        answered = line.publish
        line.site.publish = lambda *mail: answered(*mail) and (True if 'back' not in mail[0] else answers.append(1) or (None if len(answers) == 1 else False))
        line.run(cat('01-05 09:00'), cat('01-05 11:22'))
        self.assertGreater(len(answers), 1)
        line.site.publish, before = answered, len(line.mails)
        line.run(cat('01-05 11:22'), cat('01-05 12:00'))
        self.assertEqual(line.titles()[before:], ['offline'])
        self.assertIn('since about 11:22', line.mails[-1][2])

    def test_an_unclear_offline_email_does_not_hold_up_the_all_clear(self):
        line = Line([(cat('01-05 10:00'), cat('01-05 10:10'))])
        answered, line.site.publish = line.publish, lambda *mail: answered(*mail) and ('back' in mail[0] or None)
        line.run(cat('01-05 09:00'), cat('01-05 11:30'))
        self.assertEqual(line.titles(), ['offline', 'back online'])
        self.assertLess(line.mails[1][0], cat('01-05 10:32'))

    def test_both_sites_at_once_are_not_blamed(self):
        now = cat('01-05 10:00')
        for boot, last in ((now - DAY, 'Goromonzi lost contact at about the same time, so the cause may not have been at the site.'),
                           (now + 600, 'The router restarted at 10:10, which points to a power cut.')):
            line = Line([], name='Kuwadzana', boot=boot)
            line.now = now
            for n, together in ((1, None), (2, 'Goromonzi'), (3, None)):    # the other site may return first
                line.site.run('lost', now, now + n * 190, together)
            for n in range(4, 12):
                line.site.run('online', now + n * 190, now + n * 190)
            self.assertEqual(line.titles(), ['offline', 'back online'])
            self.assertIn("Goromonzi lost contact at about the same time. That points to the server's own connection", line.mails[0][2])
            self.assertNotIn('at the site has failed', line.mails[0][2])
            self.assertTrue(line.mails[1][2].endswith(last), line.mails[1][2])
            self.assertEqual(line.site.state['together'], None)

    def test_a_server_fault_says_nothing_about_the_site(self):
        line, now = Line([]), cat('01-05 10:00')
        line.now = now
        for n, (contact, handshake) in enumerate([('unsure', None)] * 3 + [('lost', None), ('online', now)]):
            self.assertEqual(line.site.run(contact, handshake, now + n * 190), 0)
        self.assertEqual((line.mails, line.site.state), ([], MAIL.Site.EMPTY))

    def test_any_pattern_gives_pairs_within_the_limit_and_ends_with_the_all_clear(self):
        rng = random.Random(20270102)
        for _ in range(150):
            at, gaps = cat('01-05 00:00'), []
            while at < cat('01-09 00:00'):
                start = at + rng.choice((90, 400, 1000, 4000, 20000)) * rng.uniform(0.5, 2)
                at = start + rng.choice((60, 200, 500, 2000, 20000)) * rng.uniform(0.5, 2)
                gaps.append((int(start), int(at)))
            line = Line(gaps, boot=rng.choice((None, cat('01-06 12:00'))))
            codes = line.run(cat('01-05 00:00'), gaps[-1][1] + 4 * HOUR)
            kinds = [title for title in line.titles() if title != 'still offline']
            self.assertEqual(kinds, ['offline', 'back online'] * (len(kinds) // 2))
            self.assertLessEqual(line.reads, len(kinds) // 2)
            self.assertNotIn(1, codes)
            self.assertEqual((line.site.state['downs'], line.site.state['failed']), ([], 0))
            times = [sent for sent, _, _ in line.mails]
            for first in times:
                self.assertLessEqual(sum(first <= sent < first + DAY for sent in times), 30)


class WhatTheySay(unittest.TestCase):
    def test_cause_is_named_only_when_the_last_start_proves_it(self):
        downs = [[1000, 2000], [3000, 4000]]
        self.assertIn('kept running', MAIL.cause(downs, 900))
        self.assertIn('points to a power cut', MAIL.cause(downs, 1500))
        self.assertIn('points to a power cut', MAIL.cause(downs, 3500))
        for boot in (2500, 4100, None):
            self.assertEqual(MAIL.cause(downs, boot), '')
        self.assertIn('restarted at 11:00 on 6 January,', MAIL.cause([[cat('01-05 10:00'), cat('01-08 12:00')]], cat('01-06 11:00')))

    def test_uptime(self):
        for text, seconds in {'2d12h40m44s': 218444, '11h13s': 39613, '1w3d2m': 864120, '59s': 59}.items():
            self.assertEqual(MAIL.uptime_seconds(text), seconds)
        for text in ('', 'yesterday', '5x', '-3s'):
            self.assertIsNone(MAIL.uptime_seconds(text))

    def test_length(self):
        for seconds, text in {20: '1 minute', 3600: '1 hour', 8580: '2 hours 23 minutes', 90000: '1 day 1 hour', 86460: '1 day', 93600 + 1500: '1 day 2 hours'}.items():
            self.assertEqual(MAIL.length(seconds), text)

    def test_subjects_and_bodies_are_plain(self):
        now = cat('01-05 12:00')
        mails = [MAIL.offline_mail('Kuwadzana', now, 15, 1), MAIL.reminder_mail('Kuwadzana', [[now - 2 * DAY, None]], now),
                 MAIL.reminder_mail('Kuwadzana', [[now - 2 * DAY, now - DAY], [now - HOUR, None]], now),
                 MAIL.back_mail('Kuwadzana', [[now - HOUR, now]], now - 60)]
        for title, body in mails:
            self.assertRegex(title, r'^PasoFi: Kuwadzana is (offline|still offline|back online)$')
            self.assertNotRegex(body, r'systemd|journal|service|site0\d|pfi-|\d+\.\d+\.\d+|[—]')
        self.assertIn('has dropped 2 times and never held for long', mails[2][1])


class OutsideWorld(unittest.TestCase):
    def test_topic_and_client_are_those_of_the_general_alert(self):
        general = (HERE / 'onesa' / 'install-alerts.sh').read_text()
        self.assertEqual(re.findall(r'ocid1\.onstopic[a-z0-9.\-]+', general), [MAIL.TOPIC])
        self.assertEqual(re.findall(r'ghcr\.io/oracle/oci-cli@sha256:[0-9a-f]{64}', general), [MAIL.CLIENT])

    def test_the_router_is_named_by_id_only_and_a_bad_answer_is_no_answer(self):
        nas = 'b98ffb54-bafb-41d4-8562-0f601d780a96'
        with mock.patch.object(MAIL.subprocess, 'run') as run:
            run.return_value = mock.Mock(returncode=0, stdout='1h')
            self.assertAlmostEqual(MAIL.read_boot(nas, 'network'), MAIL.time.time() - 3600, delta=5)
            command = run.call_args.args[0]
            self.assertEqual(command, ['docker', 'exec', '-i', '-e', f'SITE_NAS_ID={nas}', 'network', 'node', '--input-type=module', '-'])
            for returncode, stdout in ((0, 'nonsense'), (5, '1h')):
                run.return_value = mock.Mock(returncode=returncode, stdout=stdout)
                self.assertIsNone(MAIL.read_boot(nas, 'network'))
            run.side_effect = MAIL.subprocess.TimeoutExpired('docker', 40)
            self.assertIsNone(MAIL.read_boot(nas, 'network'))
            run.reset_mock(side_effect=True)
            for missing in ('', None, 'K0', nas + ' -v /:/x'):
                self.assertIsNone(MAIL.read_boot(missing, 'network'))
            run.assert_not_called()

    @unittest.skipUnless(shutil.which('node') and shutil.which('openssl'), 'needs node and openssl')
    def test_the_read_itself_is_one_checked_request_that_prints_only_the_uptime(self):
        folder = Path(tempfile.mkdtemp(prefix='pasofi-router-'))
        self.addCleanup(shutil.rmtree, folder)
        for name in ('router', 'other'):
            subprocess.run(['openssl', 'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2', '-subj', f'/CN={name}', '-addext', 'subjectAltName=IP:127.0.0.1',
                            '-keyout', str(folder / f'{name}.key'), '-out', str(folder / f'{name}.pem')], check=True, capture_output=True)
        seen = []

        class Router(http.server.BaseHTTPRequestHandler):
            answer = (200, b'[{"uptime":"2d12h40m44s"}]')

            def do_GET(self):
                seen.append((self.path, self.headers['authorization']))
                self.send_response(self.answer[0])
                self.end_headers()
                self.wfile.write(self.answer[1])

            def log_message(self, *_):
                pass

        server = http.server.HTTPServer(('127.0.0.1', 0), Router)
        context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        context.load_cert_chain(folder / 'router.pem', folder / 'router.key')
        server.socket = context.wrap_socket(server.socket, server_side=True)
        server.handle_error = lambda *_: None
        threading.Thread(target=server.serve_forever, daemon=True).start()
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)

        snippet = MAIL.READ_UPTIME

        def read(nas='b98ffb54-bafb-41d4-8562-0f601d780a96', ca='router'):
            (folder / 'routers.json').write_text(json.dumps([{
                'nasId': 'b98ffb54-bafb-41d4-8562-0f601d780a96', 'url': f'https://127.0.0.1:{server.server_port}/rest/',
                'username': 'reader', 'password': 'pass:word', 'caFile': str(folder / f'{ca}.pem')}]))
            return subprocess.run(['node', '--input-type=module', '-'], input=snippet, capture_output=True, text=True, timeout=40,
                                  env={'PATH': os.environ['PATH'], 'ROUTEROS_ROUTERS_FILE': str(folder / 'routers.json'), 'SITE_NAS_ID': nas})

        # Like the network service it talks to private addresses only; here 127.0.0.1 stands in for one.
        strict = read()
        self.assertEqual((strict.returncode, strict.stdout, seen), (7, '', []))
        snippet = MAIL.READ_UPTIME.replace('/^(10|', '/^(127|10|')
        self.assertNotEqual(snippet, MAIL.READ_UPTIME)
        good = read()
        self.assertEqual((good.returncode, good.stdout, good.stderr), (0, '2d12h40m44s', ''))
        self.assertEqual(seen, [('/rest/system/resource?.proplist=uptime', 'Basic ' + base64.b64encode(b'reader:pass:word').decode())])
        for answer in ((200, b'{"uptime":"<b>1h</b>"}'), (200, b'no json'), (401, b'{"uptime":"1h"}'), (200, b'x' * 9000)):
            Router.answer = answer
            bad = read()
            self.assertEqual(bad.stdout, '', answer[1][:20])
            self.assertNotEqual(bad.returncode, 0, answer[1][:20])
            self.assertNotIn('word', bad.stderr)
        asked = len(seen)
        for refused in (read(nas='dac88db6-0c0a-41ef-a118-36211473ce21'), read(ca='other')):
            self.assertEqual((refused.stdout, refused.returncode != 0), ('', True))
        self.assertEqual(len(seen), asked)    # an unknown router or a wrong certificate gets no password

    def test_a_slow_email_is_ended_and_its_answer_is_unclear(self):
        with mock.patch.object(MAIL.subprocess, 'run') as run:
            run.return_value = mock.Mock(returncode=0)
            self.assertIs(MAIL.publish('title', 'body'), True)
            run.return_value = mock.Mock(returncode=1)
            self.assertIs(MAIL.publish('title', 'body'), False)
            run.side_effect = OSError('no docker')
            self.assertIs(MAIL.publish('title', 'body'), False)
            for end in (mock.Mock(returncode=0), MAIL.subprocess.TimeoutExpired('docker', 15)):
                run.reset_mock()
                run.side_effect = [MAIL.subprocess.TimeoutExpired('docker', 60), end]
                self.assertIsNone(MAIL.publish('title', 'body'))
                started, ended = (call.args[0] for call in run.call_args_list)
                self.assertEqual(ended, ['docker', 'rm', '-f', started[started.index('--name') + 1]])

    def test_a_memory_that_cannot_be_written_sends_and_reads_nothing(self):
        folder = Path(tempfile.mkdtemp(prefix='pasofi-outage-'))
        self.addCleanup(shutil.rmtree, folder)
        environment = {'PASOFI_SITE_HEALTH_STATE_DIR': str(folder), 'PASOFI_SITE_NAME': 'Goromonzi', 'PASOFI_SITE_NAS_ID': 'b98ffb54-bafb-41d4-8562-0f601d780a96'}
        now = int(MAIL.time.time())
        offline = {**MAIL.Site.EMPTY, 'failed': 1, 'failed_since': now - 190}
        returned = {**MAIL.Site.EMPTY, 'downs': [[now - 2 * HOUR, now - HOUR]], 'mailed': now - 2 * HOUR}
        for state, contact in ((offline, 'lost'), (returned, 'online')):
            (folder / 'site02.outage.json').write_text(json.dumps(state))
            with mock.patch.object(MAIL.subprocess, 'run') as run, mock.patch.object(MAIL.Path, 'write_text', side_effect=OSError(28, 'No space left on device')):
                for _ in range(4):
                    self.assertEqual(MAIL.main(['site02', contact, str(now)], environment), 1)
                run.assert_not_called()
            # A run that is stopped while it reads or sends has written that down first.
            with mock.patch.object(MAIL.subprocess, 'run', side_effect=KeyboardInterrupt) as run:
                for _ in range(4):
                    try:
                        MAIL.main(['site02', contact, str(now)], environment)
                    except KeyboardInterrupt:
                        pass
            self.assertEqual([call.args[0][1] for call in run.call_args_list], ['run'] if contact == 'lost' else ['exec', 'run'])

    def test_memory_is_private_and_an_unreadable_one_starts_again(self):
        folder = Path(tempfile.mkdtemp(prefix='pasofi-outage-'))
        self.addCleanup(shutil.rmtree, folder)
        environment = {'PASOFI_SITE_HEALTH_STATE_DIR': str(folder / 'state'), 'PASOFI_SITE_NAME': 'Kuwadzana'}
        old = os.umask(0o077)
        self.addCleanup(os.umask, old)
        for broken in (None, 'not json', '{}', '[]'):
            path = folder / 'state' / 'site01.outage.json'
            if broken is not None:
                path.write_text(broken)
            self.assertEqual(MAIL.main(['site01', 'lost', '0'], environment), 0)
            self.assertEqual(json.loads(path.read_text())['failed'], 1)
            self.assertEqual(path.stat().st_mode & 0o777, 0o600)
        for wrong in ([], ['site01'], ['site01', 'down'], ['../x', 'lost'], ['site01', 'lost', '1', '2']):
            with mock.patch('sys.stderr'):
                self.assertEqual(MAIL.main(wrong, environment), 2)


if __name__ == '__main__':
    unittest.main()
