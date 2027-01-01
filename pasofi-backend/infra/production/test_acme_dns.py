import importlib.util
import pathlib
import socket
import struct
import subprocess
import sys
import tempfile
import threading
import unittest

HERE = pathlib.Path(__file__).parent
spec = importlib.util.spec_from_file_location('acme_dns', HERE / 'acme-dns.py')
dns = importlib.util.module_from_spec(spec)
spec.loader.exec_module(dns)
VALUE = 'A' * 21 + '_-' + 'z' * 20
HOSTS = ['pasofi.mobile.example.test', 'farmer.example.test', 'example.test']


def ask(name, kind=dns.TXT, network=1, flags=0x0100, edns=False, ident=0x1234):
    opt = b'\0' + struct.pack('!HHIH', dns.OPT, 1232, 0, 0) if edns else b''
    return struct.pack('!6H', ident, flags, 1, 0, 0, 1 if edns else 0) + dns.encode(name) + struct.pack('!HH', kind, network) + opt


def read(reply):
    ident, flags, _, answers, authorities, extras = struct.unpack('!6H', reply[:12])
    return {'id': ident, 'code': flags & 15, 'final': bool(flags & 0x0400), 'reply': bool(flags & 0x8000), 'recursion': bool(flags & 0x0080),
            'answers': answers, 'authorities': authorities, 'extras': extras}


class AcmeDnsTest(unittest.TestCase):
    def setUp(self):
        self.folder = tempfile.TemporaryDirectory()
        self.addCleanup(self.folder.cleanup)
        self.zone = dns.Zone('acme.example.test', 'ns.example.test', HOSTS, self.folder.name)

    def put(self, host, text):
        (pathlib.Path(self.folder.name) / host).write_text(text)

    def test_value_is_answered_as_soon_as_it_is_written(self):
        question = ask('pasofi-mobile.acme.example.test')
        before = read(self.zone.answer(question))
        self.assertEqual((before['code'], before['answers'], before['authorities']), (0, 0, 1))
        self.put(HOSTS[0], VALUE + '\n')
        reply = self.zone.answer(question)
        after = read(reply)
        self.assertEqual((after['id'], after['code'], after['final'], after['reply'], after['recursion'], after['answers']), (0x1234, 0, True, True, False, 1))
        self.assertIn(bytes([43]) + VALUE.encode(), reply)
        self.assertEqual(read(self.zone.answer(ask('farmer.acme.example.test')))['answers'], 0)

    def test_spelling_of_the_question_is_repeated(self):
        self.put(HOSTS[0], VALUE)
        reply = self.zone.answer(ask('PaSoFi-MoBiLe.aCmE.example.TEST', edns=True))
        self.assertIn(b'PaSoFi-MoBiLe', reply)
        self.assertEqual((read(reply)['answers'], read(reply)['extras']), (1, 1))

    def test_the_parent_itself_has_its_own_label(self):
        self.put('example.test', VALUE)
        self.assertIn(VALUE.encode(), self.zone.answer(ask('apex.acme.example.test')))
        self.assertEqual(read(self.zone.answer(ask('acme.example.test')))['answers'], 0)

    def test_zone_names_its_server_and_nothing_else_exists(self):
        self.assertEqual(read(self.zone.answer(ask('acme.example.test', dns.NS)))['answers'], 1)
        self.assertEqual(read(self.zone.answer(ask('acme.example.test', dns.SOA)))['answers'], 1)
        self.assertEqual((read(self.zone.answer(ask('acme.example.test', dns.A)))['code'], read(self.zone.answer(ask('acme.example.test', dns.A)))['authorities']), (0, 1))
        self.assertEqual(read(self.zone.answer(ask('pasofi-mobile.acme.example.test', dns.A)))['answers'], 0)
        self.assertEqual(read(self.zone.answer(ask('other.acme.example.test')))['code'], dns.NXDOMAIN)

    def test_other_zones_are_refused(self):
        for name in ('example.test', 'notacme.example.test', 'example.com', 'acme.example.test.evil.test'):
            self.assertEqual(read(self.zone.answer(ask(name)))['code'], dns.REFUSED, name)
        self.assertEqual(read(self.zone.answer(ask('acme.example.test', network=3)))['code'], dns.REFUSED)

    def test_only_well_formed_values_are_published(self):
        self.put(HOSTS[0], 'short\n' + VALUE + '\n../../etc/passwd\n' + VALUE[:-1] + '!\n')
        self.assertEqual(self.zone.values(HOSTS[0]), [VALUE])

    def test_broken_packets_never_raise_or_grow(self):
        good = ask('pasofi-mobile.acme.example.test', edns=True)
        self.put(HOSTS[0], VALUE)
        for packet in [b'', b'\0' * 11, good[:20], good[:-20], good[:12] + b'\xc0\x0c' + good[14:], good[:12] + b'\x3f' * 80, b'\xff' * 512,
                       good[:12] + b'\x01\xff\0' + good[-15:]] + [good[:n] for n in range(len(good))]:
            reply = self.zone.answer(packet)
            self.assertLess(len(reply or b''), 300)
        self.assertIsNone(self.zone.answer(good[:2] + b'\x80\0' + good[4:]))
        self.assertEqual(read(self.zone.answer(ask('acme.example.test', flags=0x2800)))['code'], dns.NOTIMP)

    def test_unusable_names_are_refused_at_the_start(self):
        for hosts in ([], ['test'], ['other.test'], ['Farmer.example.test'], ['a.example.test/../b'], ['a-b.example.test', 'a.b.example.test'],
                      ['apex.example.test', 'example.test']):
            with self.assertRaises(ValueError, msg=str(hosts)):
                dns.Zone('acme.example.test', 'ns.example.test', hosts, self.folder.name)

    def test_program_answers_over_udp_and_tcp_and_stops_with_its_folder(self):
        self.put(HOSTS[0], VALUE)
        with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as free:
            free.bind(('127.0.0.1', 0))
            port = free.getsockname()[1]
        with subprocess.Popen([sys.executable, '-B', str(HERE / 'acme-dns.py'), '--address', '127.0.0.1', '--port', str(port), '--zone', 'acme.example.test',
                               '--server', 'ns.example.test', '--values', self.folder.name, '--seconds', '20', *HOSTS], stdout=subprocess.PIPE, text=True) as program:
            stop = threading.Timer(20, program.kill)
            stop.start()
            try:
                self.assertEqual(program.stdout.readline().strip(), 'ready')
                question = ask('pasofi-mobile.acme.example.test')
                with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as udp:
                    udp.settimeout(5)
                    udp.sendto(question, ('127.0.0.1', port))
                    self.assertIn(VALUE.encode(), udp.recv(1500))
                slow = socket.create_connection(('127.0.0.1', port), 5)
                self.addCleanup(slow.close)
                slow.sendall(b'\0')
                with socket.create_connection(('127.0.0.1', port), 5) as tcp:
                    tcp.sendall(struct.pack('!H', len(question)) + question)
                    self.assertIn(VALUE.encode(), tcp.makefile('rb').read())
                self.folder.cleanup()
                self.assertEqual(program.wait(5), 0)
            finally:
                stop.cancel()


if __name__ == '__main__':
    unittest.main()
