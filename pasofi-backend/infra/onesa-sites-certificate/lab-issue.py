#!/usr/bin/env python3
"""Issue both certificates for real, in a closed laboratory with its own authority.

Four things are real here that the unit tests replace: Certbot with the hooks, the firewall
rules, the restricted DNS program on port 53, and resolving through a delegated zone. The
authority is Pebble, the test server of Let's Encrypt; BIND plays the public DNS. The network
has no way out, so nothing reaches the real authority or the real DNS. Docker itself, the
gateway and systemd are stand-ins. Needs Docker and the network once, for the images.
"""
import json
import pathlib
import re
import subprocess
import tempfile
import time

HERE = pathlib.Path(__file__).resolve().parent
NAME = 'pasofi-own-cert-'
NETWORK, SERVER, RESOLVER, AUTHORITY = (NAME + part for part in ('net', 'server', 'resolver', 'authority'))
PEBBLE = 'ghcr.io/letsencrypt/pebble@sha256:0c81f05db371f436c97fb894bd6d2ab8fc9c8e2ce40f8bef8a8e15941bcd75ef'
IMAGES = {
    SERVER: 'FROM certbot/certbot:v5.9.0\nRUN apk add --no-cache bash coreutils curl flock gawk grep iptables setpriv && ln -s "$(command -v python3)" /usr/bin/python3 && adduser -D ubuntu\nENTRYPOINT ["sleep", "infinity"]\n',
    RESOLVER: 'FROM alpine:3.22\nRUN apk add --no-cache bind bind-tools python3\nENTRYPOINT ["sleep", "infinity"]\n',
}
BRIDGE = '''
import http.server, json, subprocess, urllib.parse
class Bridge(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        query = dict(urllib.parse.parse_qsl(urllib.parse.urlsplit(self.path).query))
        kind = int(query["type"])
        lines = subprocess.run(["dig", "+noall", "+answer", "+tries=1", "+time=4", "@127.0.0.1", query["name"], {2: "NS", 5: "CNAME", 16: "TXT"}[kind]], capture_output=True, text=True).stdout.splitlines()
        rows = [line.split(None, 4) for line in lines if not line.startswith(";")]
        numbers = {"NS": 2, "CNAME": 5, "TXT": 16}
        body = json.dumps({"Answer": [{"name": row[0], "type": numbers.get(row[3], 0), "data": row[4]} for row in rows]}).encode()
        self.send_response(200); self.end_headers(); self.wfile.write(body)
    def log_message(self, *_): pass
http.server.ThreadingHTTPServer(("", 8053), Bridge).serve_forever()
'''


def docker(*args, **more):
    return subprocess.run(['docker', *map(str, args)], check=more.pop('check', True), text=True, capture_output=True, **more)


def inside(container, command, **more):
    return docker('exec', *(part for key, value in more.pop('env', {}).items() for part in ('-e', f'{key}={value}')), *(['-i'] if 'input' in more else []), container, 'sh', '-c', command, **more)


def put(container, path, text):
    inside(container, f'mkdir -p "$(dirname {path})" && cat > {path}', input=text)


def main():
    out = subprocess.run(['bash', '-c', '. ./names.sh; echo "${app_names[@]}"; echo "${others_names[@]}"'], cwd=HERE, check=True, capture_output=True, text=True).stdout.splitlines()
    app, others = (line.split() for line in out)
    label = lambda name: 'apex' if name == 'onesa.eu' else name[:-len('.onesa.eu')].replace('.', '-')
    for tag, text in IMAGES.items():
        docker('build', '-q', '-t', tag, '-', input=text)
    docker('network', 'create', '--internal', NETWORK)
    docker('run', '-d', '--name', RESOLVER, '--network', NETWORK, RESOLVER)
    address = lambda name: docker('inspect', '--format', '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}', name).stdout.strip()
    docker('run', '-d', '--name', SERVER, '--network', NETWORK, '--dns', address(RESOLVER), '--cap-add', 'NET_ADMIN', SERVER)
    server = address(SERVER)

    # The public DNS: the aliases of README.md and, like today, no delegated zone yet.
    put(RESOLVER, '/zone/onesa.eu', '$TTL 5\n@ SOA ns1 hostmaster 1 60 60 600 5\n@ NS ns1\nns1 A ' + address(RESOLVER) + '\napi.pasofi.mobile A ' + server + '\n'
        + ''.join(f'_acme-challenge.{name}. CNAME {label(name)}.acme.onesa.eu.\n' for name in app + others))
    put(RESOLVER, '/zone/named.conf', 'options { directory "/zone"; recursion yes; allow-query { any; }; allow-recursion { any; }; dnssec-validation no; lame-ttl 0; };\n'
        'zone "onesa.eu" { type master; file "onesa.eu"; allow-update { 127.0.0.1; }; };\n')
    put(RESOLVER, '/zone/bridge.py', BRIDGE)
    inside(RESOLVER, 'chown -R named /zone; named -c /zone/named.conf -u named; (python3 /zone/bridge.py >/dev/null 2>&1 &)')
    update = lambda lines: inside(RESOLVER, 'nsupdate', input='server 127.0.0.1\nzone onesa.eu\n' + lines + 'send\n')

    with tempfile.TemporaryDirectory() as folder:
        config = pathlib.Path(folder, 'config.json')
        config.write_text(json.dumps({'pebble': {
            'listenAddress': '0.0.0.0:14000', 'managementListenAddress': '0.0.0.0:15000', 'certificate': 'test/certs/localhost/cert.pem', 'privateKey': 'test/certs/localhost/key.pem',
            'httpPort': 5002, 'tlsPort': 5001, 'profiles': {'long': {'description': 'as today', 'validityPeriod': 7776000}, 'short': {'description': 'due at once', 'validityPeriod': 2505600}}}}))
        docker('create', '--name', AUTHORITY, '--network', NETWORK, '-e', 'PEBBLE_VA_NOSLEEP=1', '-e', 'PEBBLE_WFE_NONCEREJECT=0', PEBBLE, '-config', '/lab.json', '-dnsserver', address(RESOLVER) + ':53')
        docker('cp', config, AUTHORITY + ':/lab.json')
    docker('start', AUTHORITY)

    # The server: the reviewed files, put in place by the real installer. Only the network card,
    # the address and the two public resolvers are those of the laboratory.
    docker('cp', HERE, SERVER + ':/tools')
    docker('cp', HERE / '../production/acme-dns.py', SERVER + ':/acme-dns.py')
    inside(SERVER, f'''set -e
      mkdir -p /infra/production /lab/bin /usr/local/sbin /etc/systemd/system /var/lib/onesa /home/ubuntu/pamofi/releases/one /home/ubuntu/pamofi/production/secrets
      mv /tools /infra/onesa-sites-certificate; mv /acme-dns.py /infra/production/
      cd /infra/onesa-sites-certificate
      sed -i 's/^interface=enp0s6$/interface=eth0/; s/^address=10.245.242.10$/address={server}/' issue.sh
      sed -i "s#'https://cloudflare-dns.com/dns-query', 'https://dns.google/resolve'#'http://{RESOLVER}:8053/a', 'http://{RESOLVER}:8053/b'#" dns-seen.py
      cp test-tools/docker test-tools/systemctl test-tools/date /lab/bin/
      printf '#!/bin/sh\\n[ "$1" != -n ] || shift\\nexec "$@"\\n' > /lab/bin/sudo; printf '#!/bin/sh\\n' > /lab/bin/systemd-analyze; chmod 755 /lab/bin/*
      mkdir -p /home/ubuntu/pamofi/production/acme/config /home/ubuntu/pamofi/production/acme/log /home/ubuntu/pamofi/production/acme/work
      touch /etc/systemd/system/pamofi-alert@.service /home/ubuntu/pamofi/releases/one/compose.yaml /home/ubuntu/pamofi/releases/one/one.env
      PATH=/lab/bin:$PATH bash install.sh >&2
      iptables -N ONESA_WORKER_INPUT; iptables -A INPUT -j ONESA_WORKER_INPUT
      iptables -A INPUT -p udp --dport 53 -j DROP; iptables -A INPUT -p tcp --dport 53 -j DROP
      iptables-save > /lab/rules-before''')
    one = '/home/ubuntu/pamofi/releases/one'
    put(SERVER, '/lab/state.json', json.dumps({
        'image': re.search(r'image_id=(\S+)', (HERE / 'issue.sh').read_text())[1], 'gateways': ['ab12'], 'switch': 'true', 'hash': 'h1', 'log': '', 'ups': 0, 'up_fails': False,
        'labels': {'project': 'pamofi-production', 'project.working_dir': one, 'project.config_files': one + '/compose.yaml', 'project.environment_file': one + '/one.env', 'config-hash': 'h1'}}))
    for _ in range(50):
        if inside(SERVER, f'curl -sfk https://{AUTHORITY}:15000/roots/0 -o /lab/root.pem', check=False).returncode == 0:
            break
        time.sleep(0.2)

    acme = f'--server https://{AUTHORITY}:14000/dir --no-verify-ssl --agree-tos --register-unsafely-without-email --required-profile '
    def environment(profile):
        return {'PATH': '/lab/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin', 'LAB': '/lab', 'SSL_CERT_FILE': '/lab/root.pem', 'PYTHONWARNINGS': 'ignore', 'LAB_CERTBOT': acme + profile}
    def run(arguments, profile='short', code=0):
        started = time.monotonic()
        done = inside(SERVER, 'pasofi-onesa-sites-cert ' + arguments + ' 2>&1', env=environment(profile), check=False)
        print(f'--- pasofi-onesa-sites-cert {arguments} ({profile}): exit {done.returncode} after {time.monotonic() - started:.0f} s\n' + '\n'.join(done.stdout.splitlines()[-6:]))
        assert done.returncode == code, done.stdout
        # Counters aside, the firewall is exactly as before.
        inside(SERVER, "iptables-save | grep -v '^#' | sed 's/\\[.*//' > /lab/now; grep -v '^#' /lab/rules-before | sed 's/\\[.*//' | cmp - /lab/now; ! pgrep -f '[a]cme-dns.py'")
        return done.stdout
    ups = lambda: json.loads(inside(SERVER, 'cat /lab/state.json').stdout)['ups']

    print('1. A person adds 22 values to the public DNS.')
    waiting = subprocess.Popen(['docker', 'exec', *(part for key, value in environment('short').items() for part in ('-e', f'{key}={value}')), SERVER, 'pasofi-onesa-sites-cert', '--manual', 'others'],
                               text=True, stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
    records = ''
    while records.count('\n') < 22:
        assert waiting.poll() is None, waiting.stdout.read()
        time.sleep(0.5)
        records = inside(SERVER, 'cat /run/pasofi-onesa-sites/others/records.txt', check=False).stdout
    update(''.join('update add {} 5 {} "{}"\n'.format(*line.split()) for line in records.splitlines()))
    output, _ = waiting.communicate(timeout=120)
    assert waiting.returncode == 0 and ups() == 1, output
    print(output[-200:])

    print('2. The zone is delegated, but the cloud firewall is still closed.')
    update(''.join('update delete {} TXT\n'.format(line.split()[0]) for line in records.splitlines()) + 'update add acme.onesa.eu 5 NS api.pasofi.mobile.onesa.eu\n')
    inside(SERVER, "iptables -I INPUT 1 -p udp --dport 53 -j DROP; iptables-save > /lab/rules-before; sed -i 's/--seconds 300/--seconds 8/' /usr/local/sbin/pasofi-onesa-sites-cert")
    assert 'cloud firewall' in run('app', code=1) and ups() == 1

    print('3. The cloud firewall is open: both groups, one gateway restart.')
    inside(SERVER, "iptables -D INPUT 1; iptables-save > /lab/rules-before; sed -i 's/--seconds 8/--seconds 60/' /usr/local/sbin/pasofi-onesa-sites-cert")
    run('app')
    run('')
    assert ups() == 3

    print('4. Long certificates are renewed once and then left alone.')
    run('', 'long')
    assert ups() == 4
    assert 'not yet due' in run('', 'long').lower() and ups() == 4

    folder = '/home/ubuntu/pamofi/production/secrets/onesa-sites'
    print(inside(SERVER, f'ls -ld {folder} {folder}/*; for one in app others; do openssl x509 -in {folder}/$one.crt -noout -enddate -ext subjectAltName; done; grep -E "hook|pref_chall|authenticator" /home/ubuntu/pamofi/production/acme/config/renewal/onesa-app.conf').stdout)
    print('Passed.')


if __name__ == '__main__':
    try:
        main()
    except subprocess.CalledProcessError as error:
        raise SystemExit(f'{error}\n{error.stdout}\n{error.stderr}') from None
    finally:
        docker('rm', '-f', SERVER, RESOLVER, AUTHORITY, check=False)
        docker('network', 'rm', NETWORK, check=False)
        docker('image', 'rm', *IMAGES, check=False)
