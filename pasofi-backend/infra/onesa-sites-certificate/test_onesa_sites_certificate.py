"""Runs the real scripts with stand-ins for Docker, Certbot, the firewall and the public DNS.

The real acme-dns.py answers on a free port of this computer. The stand-in for the public DNS
asks it only while the firewall rules are there, as a resolver outside this server would.
"""
import http.server
import json
import os
import pathlib
import random
import re
import shutil
import signal
import socket
import socketserver
import ssl
import struct
import subprocess
import sys
import tempfile
import threading
import time
import unittest
import urllib.parse

HERE = pathlib.Path(__file__).resolve().parent
APP = ['pasofi.mobile.onesa.eu']
CONFIG = (HERE / '../production/vercel-config.mjs').read_text()
OTHERS = re.findall(r"'([^']+)'", re.search(r'onesaOtherSites = \[(.*?)\]', CONFIG, re.S)[1])
CHALLENGE = '_acme-challenge.'


def label(name):
    return 'apex' if name == 'onesa.eu' else name[:-len('.onesa.eu')].replace('.', '-')


def question(name):
    return struct.pack('!6H', 7, 0, 1, 0, 0, 0) + b''.join(bytes([len(p)]) + p.encode() for p in name.split('.')) + b'\0' + struct.pack('!HH', 16, 1)


def free_port():
    """Free for UDP and TCP, and below the range from which a computer takes ports for its own connections."""
    while True:
        port = random.randrange(20000, 32000)
        try:
            for kind in (socket.SOCK_DGRAM, socket.SOCK_STREAM):
                with socket.socket(socket.AF_INET, kind) as one:
                    one.bind(('127.0.0.1', port))
            return port
        except OSError:
            continue


class Lab(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.lab = lab = pathlib.Path(folder.name).resolve()
        self.root, self.run_folder = lab / 'home/production', lab / 'run'
        self.live, self.secrets = self.root / 'acme/config/live', self.root / 'secrets/onesa-sites'
        for path in ('bin', 'lib', 'onesa', 'home/production/acme/config', 'home/production/acme/log', 'home/production/acme/work', 'home/production/secrets', 'home/releases/one'):
            (lab / path).mkdir(parents=True)
        for name in ('compose.yaml', 'one.env'):
            (lab / 'home/releases/one' / name).write_text('')
        for tool in (HERE / 'test-tools').iterdir():
            if tool.name not in ('flock', 'timeout') or not shutil.which(tool.name):
                shutil.copy(tool, lab / 'bin' / tool.name)
        self.port, self.zone_port = free_port(), free_port()
        # What the public DNS knows: aliases, records added by a person, and whether the cloud lets port 53 in.
        self.aliases, self.records, self.cloud_open = set(APP + OTHERS), {}, True
        self.serve(http.server.ThreadingHTTPServer(('127.0.0.1', 0), self.resolver()))
        self.serve(socketserver.UDPServer(('127.0.0.1', self.zone_port), self.zone_server()))
        for source, target in (('issue.sh', 'bin/issue'), ('check.sh', 'bin/check'), ('names.sh', 'lib/names.sh'), ('dns-hook.sh', 'lib/dns-hook.sh'),
                               ('dns-seen.py', 'lib/dns-seen.py'), ('../production/acme-dns.py', 'lib/acme-dns.py')):
            (lab / target).write_text(self.moved((HERE / source).read_text()))
            (lab / target).chmod(0o755)
        self.environment = dict(os.environ, PATH=f'{lab}/bin:{os.environ["PATH"]}', LAB=str(lab), LAB_RESOLVER=self.address + '/a', SSL_CERT_FILE=str(lab / 'ca.pem'))
        subprocess.run(['openssl', 'req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-keyout', lab / 'ca.key', '-out', lab / 'ca.pem',
                        '-days', '100', '-subj', '/CN=Test root'], check=True, stderr=subprocess.DEVNULL)
        self.state(image=re.search(r'image_id=(\S+)', (HERE / 'issue.sh').read_text())[1], due=True, days='90', names=[], gateways=['ab12'], switch='true', hash='h1', log='', ups=0, up_fails=False,
                   labels={'project': 'pamofi-production', 'project.working_dir': f'{lab}/home/releases/one', 'project.config_files': f'{lab}/home/releases/one/compose.yaml',
                           'project.environment_file': f'/dev/null,{lab}/home/releases/one/one.env', 'config-hash': 'h1'})

    def moved(self, text):
        """The same script with the folders, ports and waiting times of the test."""
        for old, new in (('/home/ubuntu/pamofi', self.lab / 'home'), ('/root/.local/share/pasofi-releases', self.lab / 'root/pasofi-releases'), ('/var/lib/onesa', self.lab / 'onesa'), ('/run/pasofi-onesa-sites', self.run_folder), ('/usr/local/lib/pasofi-onesa-sites', self.lab / 'lib'),
                         ('/usr/bin/python3 ', f'"{sys.executable}" '), ('address=10.245.242.10', 'address=127.0.0.1'), ('port=53\n', f'port={self.port}\n'), ('PORT, PAUSE = 53, 5', f'PORT, PAUSE = {self.zone_port}, 0.1'),
                         ("'https://cloudflare-dns.com/dns-query', 'https://dns.google/resolve'", f"'{self.address}/a', '{self.address}/b'"),
                         ('--seconds 300', '--seconds 3'), ('--seconds 3600', '--seconds 20'), ('flock -w 600', 'flock -w 1'), ('sleep 1\n', 'sleep 0.1\n'),
                         ('hotspot.pasofi.mobile.onesa.eu:443', f'127.0.0.1:{self.port}'), ('served onesa.eu:443', f'served 127.0.0.1:{self.port}'), ('pause=20', 'pause=0')):
            text = text.replace(old, str(new))
        return text

    def serve(self, server):
        if isinstance(server, http.server.HTTPServer):
            self.address = 'http://127.0.0.1:%d' % server.server_address[1]
        threading.Thread(target=server.serve_forever, kwargs={'poll_interval': 0.05}, daemon=True).start()
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)

    def resolver(test):
        class Resolver(http.server.BaseHTTPRequestHandler):
            def do_GET(self):
                query = dict(urllib.parse.parse_qsl(urllib.parse.urlsplit(self.path).query))
                name, kind = query['name'], int(query['type'])
                host, data = name[len(CHALLENGE):], []
                if kind == 2:
                    data = ['localhost.']
                elif host in test.aliases:
                    data = [label(host) + '.acme.onesa.eu.'] if kind == 5 else test.records.get(label(host)) or test.ask_server(label(host))
                body = json.dumps({'Status': 0, 'Answer': [{'name': name, 'type': kind, 'data': f'"{one}"' if kind == 16 else one} for one in data]}).encode()
                self.send_response(200)
                self.end_headers()
                self.wfile.write(body)

            def log_message(self, *_):
                pass
        return Resolver

    def zone_server(test):
        class ZoneServer(socketserver.BaseRequestHandler):
            def handle(self):
                data, sock = self.request
                known = [one for host in test.aliases if question(CHALLENGE + host)[12:] == data[12:] for one in test.records.get(label(host), [])]
                sock.sendto(data[:12] + ''.join(known).encode(), self.client_address)
        return ZoneServer

    def ask_server(self, name):
        rules = self.text('rules')
        if not self.cloud_open or not all(f'-p {protocol} --dport {self.port} ' in rules for protocol in ('udp', 'tcp')):
            return []
        with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as udp:
            udp.settimeout(2)
            udp.connect(('127.0.0.1', self.port))
            udp.send(question(name + '.acme.onesa.eu'))
            try:
                return [one.decode() for one in re.findall(rb'\x2b([A-Za-z0-9_-]{43})', udp.recv(4096))]
            except OSError:
                return []

    def state(self, **changes):
        file = self.lab / 'state.json'
        now = json.loads(file.read_text()) if file.exists() else {}
        now.update(changes)
        file.write_text(json.dumps(now))
        return now

    def text(self, name):
        file = self.lab / name
        return file.read_text() if file.exists() else ''

    def start(self, *arguments, script='issue', **environment):
        return subprocess.Popen(['/bin/bash', self.lab / 'bin' / script, *arguments], env={**self.environment, **environment}, text=True, stdout=subprocess.PIPE, stderr=subprocess.STDOUT)

    def script(self, *arguments, code=0, **more):
        process = self.start(*arguments, **more)
        output, _ = process.communicate(timeout=60)
        self.assertEqual(process.returncode, code, output)
        self.assertEqual(self.text('rules'), '', 'a firewall rule was left behind')
        self.assertFalse((self.run_folder / 'app').exists() or (self.run_folder / 'others').exists())
        return output

    def certificate(self, group, days='90', names=None):
        subprocess.run([self.lab / 'bin/make-certificate', self.live / ('onesa-' + group), days, *(names or (APP if group == 'app' else OTHERS))], check=True, env=self.environment)

    def installed(self, group):
        files = [self.secrets / f'{group}.{kind}' for kind in ('crt', 'key')]
        return [file.read_bytes() for file in files] if all(file.exists() for file in files) else None

    def issued(self, group):
        return [(self.live / ('onesa-' + group) / name).read_bytes() for name in ('fullchain.pem', 'privkey.pem')]

    def until(self, condition):
        for _ in range(200):
            if condition():
                return
            time.sleep(0.05)
        self.fail('waited in vain')


class NamesTest(unittest.TestCase):
    def test_names_are_those_of_the_gateway(self):
        out = subprocess.run(['/bin/bash', '-c', '. ./names.sh; choose app; echo "${names[@]}"; choose others; echo "${names[@]}"; ! choose more'], cwd=HERE, check=True, capture_output=True, text=True).stdout.split('\n')
        self.assertEqual([re.search(r"onesaAppSite = '([^']+)'", CONFIG)[1]], APP)
        self.assertEqual([out[0].split(), out[1].split()], [APP, OTHERS])
        self.assertEqual((len(OTHERS), len({label(name) for name in APP + OTHERS})), (22, 23))
        for name in APP + OTHERS:
            self.assertRegex(name, r'^(?:[a-z-]+\.)*onesa\.eu$')
            self.assertNotRegex(name, r'^auth\.|staging|portainer|it-infrastructure|collector')

    def test_the_table_of_the_readme_is_complete(self):
        text = (HERE / 'README.md').read_text()
        for name in APP + OTHERS:
            self.assertIn(f'| `_acme-challenge.{name}` | CNAME | `{label(name)}.acme.onesa.eu` |', text)
        self.assertEqual(text.count('| `_acme-challenge.'), 23)

    def test_units_are_watched_and_close_the_port(self):
        for unit in ('cert', 'check'):
            text = (HERE / f'pasofi-onesa-sites-{unit}.service').read_text()
            self.assertIn('OnFailure=pamofi-alert@%n.service', text)
            self.assertIn(f'ExecStart=/usr/local/sbin/pasofi-onesa-sites-{unit}\n', text)
        text = (HERE / 'pasofi-onesa-sites-cert.service').read_text()
        self.assertIn('ExecStopPost=/usr/local/sbin/pasofi-onesa-sites-cert cleanup\n', text)
        self.assertRegex(text, r'After=.*pamofi-cert-renew\.service')


class IssueTest(Lab):
    def test_first_certificate_before_the_gateway_uses_it(self):
        self.state(switch='false')
        output = self.script('app')
        self.assertIn('was not restarted', output)
        self.assertEqual(self.installed('app'), self.issued('app'))
        self.assertEqual([oct(path.stat().st_mode & 0o777) for path in (self.secrets, self.secrets / 'app.crt', self.secrets / 'app.key')], ['0o700', '0o444', '0o444'])
        self.assertEqual((self.state()['ups'], self.text('authority.log')), (0, 'onesa-app\n'))
        self.assertIsNone(self.installed('others'))
        self.assertEqual(sorted(line.split()[0] for line in self.text('iptables.log').split('\n') if '-D' in line or '-I' in line), ['-D', '-D', '-I', '-I'])

    def test_both_groups_restart_the_gateway_once_and_then_never_without_a_change(self):
        for group in ('app', 'others'):
            self.certificate(group)
        output = self.script()
        self.assertIn('Up to date: app others', output)
        self.assertEqual((self.state()['ups'], self.installed('app'), self.installed('others')), (1, self.issued('app'), self.issued('others')))
        self.assertIn('up -d --no-deps --force-recreate --wait --wait-timeout 120 gateway', self.text('docker.log'))
        self.state(due=False)
        (self.lab / 'iptables.log').unlink()
        self.script()
        self.assertEqual(self.state()['ups'], 1)
        self.assertNotIn('-I', self.text('iptables.log'))

    def test_a_certificate_with_few_days_left_is_renewed_early(self):
        self.certificate('app', '29')
        self.state(due=False)
        self.script()
        self.assertIn('--force-renewal', self.text('docker.log'))
        self.assertIn('Up to date: app', self.script())
        self.assertEqual(self.text('authority.log'), 'onesa-app\n')

    def test_one_group_fails_and_the_other_is_installed(self):
        for group in ('app', 'others'):
            self.certificate(group)
        before = self.issued('others')
        self.aliases.discard('farmer.onesa.eu')
        output = self.script(code=1)
        self.assertRegex(output, r'Not public at \S+ _acme-challenge\.farmer\.onesa\.eu has no alias')
        self.assertIn('Failed: others', output)
        self.assertEqual((self.installed('app'), self.installed('others'), self.issued('others')), (self.issued('app'), None, before))
        # The authority is not even asked, so nothing counts against its limits.
        self.assertEqual((self.text('authority.log'), self.state()['ups']), ('onesa-app\n', 1))

    def test_a_closed_cloud_firewall_is_named(self):
        self.cloud_open = False
        output = self.script('app', code=1)
        self.assertIn('leads to pasofi-mobile.acme.onesa.eu., which does not answer with the value', output)
        self.assertIn('cloud firewall lets UDP and TCP', output)
        self.assertEqual((self.text('authority.log'), self.installed('app'), self.state()['ups']), ('', None, 0))

    def test_a_port_in_use_is_named(self):
        with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as other:
            other.bind(('127.0.0.1', self.port))
            output = self.script('app', code=1)
        self.assertIn('cannot be answered', output)
        self.assertNotIn('-I', self.text('iptables.log'))

    def test_a_person_adds_the_values(self):
        self.state(switch='false')
        process = self.start('--manual', 'others')
        file = self.run_folder / 'others/records.txt'
        self.until(lambda: file.exists() and file.read_text().count('\n') == 22)
        lines = [line.split() for line in file.read_text().splitlines()]
        self.assertEqual({one[0] for one in lines}, {label(name) + '.acme.onesa.eu' for name in OTHERS})
        for name, _, value in lines[1:]:
            self.records[name.split('.')[0]] = [value]
        time.sleep(1)
        self.assertIsNone(process.poll())
        self.assertEqual(self.text('authority.log'), '')
        self.records[lines[0][0].split('.')[0]] = [lines[0][2]]
        output, _ = process.communicate(timeout=30)
        self.assertEqual(process.returncode, 0, output)
        self.assertEqual(self.installed('others'), self.issued('others'))
        self.assertNotIn('-I', self.text('iptables.log'))
        # The next renewal needs nobody, because the hooks and the lineage are the same.
        self.records.clear()
        self.script()
        self.assertEqual(self.text('authority.log'), 'onesa-others\n' * 2)

    def test_rehearsal_changes_nothing(self):
        self.assertIn('rehearsal passed', self.script('--dry-run', 'app'))
        self.assertIn('--dry-run', self.text('docker.log'))
        self.assertEqual((self.live.exists(), self.installed('app'), self.state()['ups']), (False, None, 0))

    def test_unusable_certificates_are_refused(self):
        for names, days, reason in ((APP + ['auth.onesa.eu'], '90', 'exactly the names'), (['*.mobile.onesa.eu'], '90', 'exactly the names'), (['www.onesa.eu'], '90', 'exactly the names'), ([], '20', 'less than 21 days')):
            shutil.rmtree(self.live, ignore_errors=True)
            self.state(names=names, days=days)
            self.assertIn(reason, self.script('app', code=1))
        self.certificate('app')
        self.state(names=[], due=False)
        (self.live / 'onesa-app/privkey.pem').write_bytes((self.lab / 'ca.key').read_bytes())
        self.assertIn('do not match', self.script(code=1))
        self.certificate('app')
        subprocess.run(['openssl', 'req', '-x509', '-key', self.lab / 'ca.key', '-out', self.lab / 'other.pem', '-subj', '/CN=Another root'], check=True)
        self.assertIn('public root', self.script(code=1, SSL_CERT_FILE=str(self.lab / 'other.pem')))
        self.assertEqual((self.installed('app'), self.state()['ups']), (None, 0))

    def test_the_gateway_is_recreated_from_the_files_of_the_release_tool(self):
        review, pack, record = self.lab / 'onesa/pasofi-release-1/baseline-review', self.lab / 'onesa/pasofi-release-1/pack', self.lab / 'root/pasofi-releases/1'
        for folder in (review, pack, record):
            folder.mkdir(parents=True)
        for path in (review / 'baseline.json.compose.json', review / 'baseline.json.empty.env', record / 'upgrade.compose.json'):
            path.write_text('')
        self.certificate('app')
        self.state(due=False, labels=dict(self.state()['labels'], **{'project.working_dir': str(review), 'project.environment_file': f'{pack}/../baseline-review/baseline.json.empty.env',
                                                                    'project.config_files': f'{review}/baseline.json.compose.json,{record}/upgrade.compose.json'}))
        self.script()
        self.assertEqual(self.state()['ups'], 1)

    def test_the_gateway_is_left_alone_when_in_doubt(self):
        self.certificate('app')
        self.state(due=False)
        labels = self.state()['labels']
        for change, reason in (({'hash': 'h2'}, 'differs from the running gateway'), ({'gateways': []}, 'exactly one'), ({'gateways': ['ab12', 'cd34']}, 'exactly one'),
                               ({'labels': dict(labels, **{'project.working_dir': '/tmp'})}, 'Unexpected Compose folder'), ({'labels': dict(labels, **{'project.config_files': '/etc/hosts'})}, 'Unexpected Compose file')):
            before = self.state()
            self.state(**change)
            self.assertIn(reason, self.script(code=1))
            self.state(**{key: before[key] for key in change})
        for lock, reason in ((self.lab / 'onesa/portfolio-deploy.lock', 'server lock'), (self.lab / 'home/releases/one/.pasofi-release-pamofi-production.lock', 'release is in progress')):
            holder = subprocess.Popen([sys.executable, '-c', 'import fcntl,sys,time; f=open(sys.argv[1],"a"); fcntl.flock(f,fcntl.LOCK_EX); print("held",flush=True); time.sleep(60)', lock], stdout=subprocess.PIPE)
            holder.stdout.readline()
            self.assertIn(reason, self.script(code=1))
            holder.kill()
            holder.communicate()
        self.assertEqual((self.installed('app'), self.state()['ups']), (None, 0))
        self.script()
        self.assertEqual((self.installed('app'), self.state()['ups']), (self.issued('app'), 1))

    def test_a_failed_restart_is_repeated_and_a_group_that_is_off_is_reported(self):
        self.certificate('app')
        self.state(due=False, up_fails=True)
        self.script(code=1)
        self.state(up_fails=False)
        self.script()
        self.assertEqual(self.state()['ups'], 2)
        self.state(log="WARNING: Onesa sites group 'others' is OFF: its certificate, key or configuration was refused.")
        self.script()
        self.state(log="WARNING: Onesa sites group 'app' is OFF: its certificate, key or configuration was refused.")
        self.assertIn('the gateway left this group out', self.script(code=1))
        self.assertEqual(self.state()['ups'], 2)
        self.assertIn("Onesa sites group '$group' is OFF", (HERE / '../production/gateway/vercel-entrypoint.sh').read_text())

    def test_a_killed_run_leaves_no_open_port(self):
        self.cloud_open = False
        for stop, repair in ((signal.SIGTERM, False), (signal.SIGINT, False), (signal.SIGKILL, True)):
            process = self.start('app')
            self.until(lambda: self.text('rules').count('\n') == 2)
            container = int(self.text('container'))
            self.assertIn('Another run is active', self.start('app').communicate(timeout=20)[0])
            process.send_signal(stop)
            process.wait(20)
            process.stdout.close()
            if repair:
                self.assertEqual(self.text('rules').count('\n'), 2)
                self.script('cleanup')
            self.assertEqual(self.text('rules'), '')
            with self.assertRaises(ProcessLookupError):
                for _ in range(50):
                    os.kill(container, 0)
                    time.sleep(0.05)
            # The answering program is gone too, so the next run can use the port.
            time.sleep(1)
            with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as one:
                one.bind(('127.0.0.1', self.port))

    def test_the_other_renewal_goes_first(self):
        self.assertIn('is running', self.script('app', code=1, LAB_RENEWAL='activating'))
        self.assertIn('between 03:00 and 05:00', self.script('app', code=1, LAB_HOUR='04'))
        self.assertIn('No group has a certificate yet', self.script(code=1))
        self.assertIn('Usage', self.script('everything', code=2))
        self.state(image='sha256:0')
        self.assertIn('Unexpected Certbot image', self.script('app', code=1))
        self.assertNotIn('run ', self.text('docker.log').replace('certbot', ''))


class CheckTest(Lab):
    def test_every_name_is_opened_through_the_gateway(self):
        files = {}
        for name, days, names in (('app', '90', APP), ('others', '90', OTHERS), ('short', '20', APP), ('foreign', '90', APP + OTHERS)):
            subprocess.run([self.lab / 'bin/make-certificate', self.lab / name, days, *names], check=True, env=self.environment)
            files[name] = (self.lab / name / 'fullchain.pem', self.lab / name / 'privkey.pem')
        contexts = {}
        for name, pair in files.items():
            contexts[name] = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
            contexts[name].load_cert_chain(*pair)
        serving, broken, strict = {name: 'app' if name in APP else 'others' for name in APP + OTHERS}, {}, [True]

        class Gateway(http.server.BaseHTTPRequestHandler):
            def do_GET(self):
                host = self.headers['Host'].split(':')[0]
                self.send_response(broken.get(host, 200) if host in serving or not strict[0] else 421)
                self.send_header('Content-Length', '0')
                self.end_headers()

            def log_message(self, *_):
                pass

        class Server(http.server.ThreadingHTTPServer):
            def handle_error(self, *_):
                pass
        server = Server(('127.0.0.1', self.port), Gateway)
        first = contexts['app']
        first.sni_callback = lambda connection, name, _: setattr(connection, 'context', contexts[serving[name]])
        server.socket = first.wrap_socket(server.socket, server_side=True)
        self.serve(server)
        self.environment['CURL_CA_BUNDLE'] = str(self.lab / 'ca.pem')
        check = lambda **more: self.script(script='check', **more)
        self.assertIn('No Onesa sites certificate', check(code=1))
        self.secrets.mkdir()
        shutil.copy(files['app'][0], self.secrets / 'app.crt')
        self.assertIn('1 names answer', check())
        shutil.copy(files['others'][0], self.secrets / 'others.crt')
        self.assertIn('23 names answer', check())
        broken.update({'farmer.onesa.eu': 502, 'portal-api.onesa.eu': 404, 'onesa.eu': 421})
        serving['drone.onesa.eu'] = 'foreign'
        output = check(code=1)
        self.assertEqual([line for line in output.splitlines()], ['onesa.eu: refused by the gateway', 'farmer.onesa.eu: no answer of the site (502)', 'drone.onesa.eu: not answered with our certificate'])
        broken.clear()
        serving.update({'drone.onesa.eu': 'others', APP[0]: 'short'})
        shutil.copy(files['short'][0], self.secrets / 'app.crt')
        self.assertEqual(check(code=1), APP[0] + ': the certificate has less than 21 days left\n')
        strict[0] = False
        self.assertIn('a request for another site got 200 instead of 421', check(code=1))


if __name__ == '__main__':
    unittest.main()
