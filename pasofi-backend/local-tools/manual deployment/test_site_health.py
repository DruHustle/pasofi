"""Site-health check and installer behaviour against stubbed host tools."""
import json
import os
from pathlib import Path
import shutil
import stat
import subprocess
import tempfile
import time
import unittest

HERE = Path(__file__).resolve().parent
CHECK = HERE / 'onesa' / 'site-health-check.sh'
INSTALLER = HERE / 'onesa' / 'install-site-health.sh'
MARKER = '# Managed by pasofi install-site-health.sh'

STUBS = {
    # wg show IFACE allowed-ips|latest-handshakes, from files; missing = down.
    'wg': '#!/bin/sh\n[ "$1" = show ] || exit 9\nf="$FAKE/wg/$2.$3"\n[ -f "$f" ] || exit 1\ncat "$f"\n',
    'ping': '#!/bin/sh\nexit "$(cat "$FAKE/ping")"\n',
    'docker': ('#!/bin/sh\n[ "$1" = inspect ] || exit 9\nname=$4\n'
               'case "$3" in *Mounts*) f="$FAKE/docker/$name.mounts";; *) f="$FAKE/docker/$name.state";; esac\n'
               '[ -f "$f" ] || exit 1\ncat "$f"\n'),
    'systemctl': '#!/bin/sh\n[ "$1" = is-active ] || exit 9\n[ -f "$FAKE/active/$3" ]\n',
    'ip': '#!/bin/sh\n[ -f "$FAKE/link/$5" ] || exit 1\ncat "$FAKE/link/$5"\n',
    'nft': '#!/bin/sh\n[ -f "$FAKE/nft" ] || exit 1\ncat "$FAKE/nft"\n',
    'timeout': '#!/bin/sh\nshift\nexec "$@"\n',
    'fake-node': '#!/bin/sh\necho "$@" >"$FAKE/node-args"\ncat "$FAKE/node-output"\nexit "$(cat "$FAKE/node-status")"\n',
}
SITE01 = ('pamofi-production-radius-1', 'pamofi-production-radius-api-1')
ROUTER_ACCESS = ('pasofi-owner-hub-guard.service', 'wg-quick@pfi-owner-hub.service',
                 'onesa-pasofi-k0-controller-egress.service', 'onesa-pasofi-g0-controller-egress.service')
SITE02 = ('pasofi-radius-site02-radius-site02-1', 'pasofi-radius-site02-radius-api-site02-1')


class SiteHealth(unittest.TestCase):
    def setUp(self):
        self.root = Path(tempfile.mkdtemp(prefix='pasofi-site-health-'))
        self.fake = self.root / 'fake'
        self.bin = self.root / 'bin'
        for folder in ('wg', 'docker', 'active', 'certs', 'link'):
            (self.fake / folder).mkdir(parents=True)
        self.bin.mkdir()
        for name, body in STUBS.items():
            path = self.bin / name
            path.write_text(body)
            path.chmod(0o755)
        (self.fake / 'ping').write_text('0')
        now = int(time.time())
        (self.fake / 'wg' / 'pfi-site01.allowed-ips').write_text('KEYK0=\t10.77.254.2/32\nKEYK1=\t10.77.254.3/32\n')
        (self.fake / 'wg' / 'pfi-site01.latest-handshakes').write_text(f'KEYK0=\t{now - 40}\nKEYK1=\t0\n')
        (self.fake / 'wg' / 'pfi-site02.allowed-ips').write_text('KEYG0=\t10.77.254.5/32\n')
        (self.fake / 'wg' / 'pfi-site02.latest-handshakes').write_text(f'KEYG0=\t{now - 20}\n')
        for name in SITE01 + SITE02:
            self.state(name, 'running healthy' if 'api' in name else 'running none')
        for timer in ('pamofi-radius-ensure.timer', 'pasofi-radius-site02-ensure.timer'):
            (self.fake / 'active' / timer).write_text('')
        for unit in ROUTER_ACCESS:
            (self.fake / 'active' / unit).write_text('')
        (self.fake / 'link' / 'pfi-owner-hub').write_text('7: pfi-owner-hub: <POINTOPOINT,NOARP,UP,LOWER_UP>\n')
        (self.fake / 'nft').write_text('accept comment "pasofi-k0-controller-egress"\naccept comment "pasofi-g0-controller-egress"\n')
        (self.fake / 'wg' / 'pfi-owner-hub.allowed-ips').write_text(
            'OWNERG0=\t10.78.254.2/32\nOWNERK1=\t10.78.254.5/32\nOWNERK0=\t10.78.254.4/32\n')
        self.owner_handshakes(OWNERG0=20, OWNERK1=80, OWNERK0=60)

    def tearDown(self):
        shutil.rmtree(self.root, ignore_errors=True)

    def state(self, name, value):
        (self.fake / 'docker' / f'{name}.state').write_text(value + '\n')

    def owner_handshakes(self, **ages):
        now = int(time.time())
        (self.fake / 'wg' / 'pfi-owner-hub.latest-handshakes').write_text(
            ''.join(f'{key}=\t{0 if age is None else now - age}\n' for key, age in ages.items()))

    def run_check(self, mode, **extra):
        env = {'PATH': f'{self.bin}:{os.environ["PATH"]}', 'FAKE': str(self.fake),
               'PASOFI_SITE_HEALTH_STATE_DIR': str(self.root / 'state'),
               'PASOFI_SITE_HEALTH_CHECKER': '/fake/check.mjs', 'PASOFI_NODE': str(self.bin / 'fake-node'), **extra}
        return subprocess.run(['bash', str(CHECK), mode], env=env, capture_output=True, text=True, timeout=60)

    def test_healthy_sites_pass_and_pick_the_router_peer_among_several(self):
        for mode in ('site01', 'site02'):
            result = self.run_check(mode)
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertIn(f'PasoFi {mode} checks passed.', result.stdout)

    def test_stale_handshake_alerts_on_the_second_consecutive_failure_then_resets(self):
        (self.fake / 'wg' / 'pfi-site01.latest-handshakes').write_text(f'KEYK0=\t{int(time.time()) - 400}\nKEYK1=\t0\n')
        first = self.run_check('site01')
        self.assertEqual(first.returncode, 0)
        self.assertIn('failure 1 of 2', first.stdout)
        second = self.run_check('site01')
        self.assertEqual(second.returncode, 1)
        self.assertRegex(second.stderr, r'pfi-site01 peer 10\.77\.254\.2 last handshake 4\d\ds ago \(limit 180s\)')
        (self.fake / 'wg' / 'pfi-site01.latest-handshakes').write_text(f'KEYK0=\t{int(time.time())}\n')
        self.assertEqual(self.run_check('site01').returncode, 0)
        self.assertFalse((self.root / 'state' / 'site01.failures').exists())

    def test_each_site_failure_is_named(self):
        cases = {
            'down': (lambda: (self.fake / 'wg' / 'pfi-site02.allowed-ips').unlink(), 'pfi-site02 is not up'),
            'never': (lambda: (self.fake / 'wg' / 'pfi-site02.latest-handshakes').write_text('KEYG0=\t0\n'), 'never completed a handshake'),
            'peer': (lambda: (self.fake / 'wg' / 'pfi-site02.allowed-ips').write_text('OTHER=\t10.77.254.9/32\n'), 'has 0 peers for 10.77.254.5'),
            'ping': (lambda: (self.fake / 'ping').write_text('1'), '10.77.254.5 did not answer ping'),
            'unhealthy': (lambda: self.state(SITE02[1], 'running unhealthy'), f'{SITE02[1]} is running unhealthy'),
            'stopped': (lambda: self.state(SITE02[0], 'exited none'), f'{SITE02[0]} is exited'),
            'missing': (lambda: (self.fake / 'docker' / f'{SITE02[0]}.state').unlink(), f'{SITE02[0]} missing'),
            'ensure': (lambda: (self.fake / 'active' / 'pasofi-radius-site02-ensure.timer').unlink(), 'pasofi-radius-site02-ensure.timer is not active'),
        }
        for name, (break_it, message) in cases.items():
            with self.subTest(name):
                self.setUp()
                break_it()
                result = self.run_check('site02', PASOFI_SITE_FAILURES_BEFORE_ALERT='1')
                self.assertEqual(result.returncode, 1)
                self.assertIn(message, result.stderr)
                self.assertNotIn('KEYG0', result.stdout + result.stderr)

    def test_router_access_passes_and_names_each_failure(self):
        healthy = self.run_check('router-access')
        self.assertEqual(healthy.returncode, 0, healthy.stderr)
        self.assertIn('PasoFi router-access checks passed.', healthy.stdout)
        cases = {f'{unit} is not active': (lambda unit=unit: (self.fake / 'active' / unit).unlink()) for unit in ROUTER_ACCESS}
        cases.update({
            'pfi-owner-hub is not up': lambda: (self.fake / 'link' / 'pfi-owner-hub').write_text(''),
            'pasofi-k0-controller-egress firewall rules are missing': lambda: (self.fake / 'nft').write_text('comment "pasofi-g0-controller-egress"\n'),
            'pasofi-g0-controller-egress firewall rules are missing': lambda: (self.fake / 'nft').unlink(),
            'Goromonzi is online but its owner tunnel 10.78.254.2 was last seen': lambda: self.owner_handshakes(OWNERG0=900, OWNERK1=80, OWNERK0=60),
            'Kuwadzana is online but its owner tunnel 10.78.254.5 has no handshake': lambda: self.owner_handshakes(OWNERG0=20, OWNERK1=None, OWNERK0=60),
        })
        for message, break_it in cases.items():
            with self.subTest(message):
                self.setUp()
                break_it()
                first = self.run_check('router-access')
                self.assertEqual(first.returncode, 0)
                self.assertIn('failure 1 of 2', first.stdout)
                second = self.run_check('router-access')
                self.assertEqual(second.returncode, 1)
                self.assertIn(message, second.stderr)
                self.assertNotIn('OWNER', second.stdout + second.stderr)

    def test_router_access_leaves_an_offline_site_to_its_own_alert(self):
        (self.fake / 'wg' / 'pfi-site01.latest-handshakes').write_text(f'KEYK0=\t{int(time.time()) - 90000}\nKEYK1=\t0\n')
        self.owner_handshakes(OWNERG0=20, OWNERK1=None, OWNERK0=None)
        result = self.run_check('router-access', PASOFI_SITE_FAILURES_BEFORE_ALERT='1')
        self.assertEqual(result.returncode, 0, result.stderr)
        (self.fake / 'wg' / 'pfi-site01.allowed-ips').unlink()
        self.assertEqual(self.run_check('router-access', PASOFI_SITE_FAILURES_BEFORE_ALERT='1').returncode, 0)

    def test_queue_check_passes_thresholds_and_reports_problem_codes(self):
        (self.fake / 'node-output').write_text(json.dumps({'ok': True, 'problems': []}))
        (self.fake / 'node-status').write_text('0')
        ok = self.run_check('queues', PASOFI_UNCERTAIN_GRANT_MINUTES='20')
        self.assertEqual(ok.returncode, 0, ok.stderr)
        self.assertEqual((self.fake / 'node-args').read_text().split(),
                         ['/fake/check.mjs', '--queues', '--uncertain-grant-minutes=20', '--stale-accounting-minutes=5'])
        (self.fake / 'node-output').write_text(json.dumps({'ok': False, 'problems': ['prepaid-access:grants_uncertain_stale:2', 'network:nas_enabled_without_router_control:1']}))
        (self.fake / 'node-status').write_text('1')
        failed = self.run_check('queues', PASOFI_QUEUE_FAILURES_BEFORE_ALERT='1', PASOFI_ROUTER_CONTROL_FILE='/etc/x/routers.json')
        self.assertEqual(failed.returncode, 1)
        self.assertIn('queues: prepaid-access:grants_uncertain_stale:2 network:nas_enabled_without_router_control:1', failed.stderr)
        self.assertIn('--router-control-file=/etc/x/routers.json', (self.fake / 'node-args').read_text())
        self.assertEqual(self.run_check('queues', PASOFI_UNCERTAIN_GRANT_MINUTES='0').returncode, 2)
        # A checker that exits 0 without an explicit ok report must not pass.
        (self.fake / 'node-output').write_text('')
        (self.fake / 'node-status').write_text('0')
        silent = self.run_check('queues', PASOFI_QUEUE_FAILURES_BEFORE_ALERT='1')
        self.assertEqual(silent.returncode, 1)
        self.assertIn('queues: check_unavailable', silent.stderr)

    def certificate(self, name, days):
        path = self.fake / 'certs' / name
        subprocess.run(['openssl', 'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', str(path) + '.key',
                        '-out', str(path), '-days', str(days), '-subj', '/CN=test'], check=True, capture_output=True)
        return path

    def test_certificate_check_reads_mounted_files_and_alerts_within_the_window(self):
        long_ca, long_leaf = self.certificate('ca', 400), self.certificate('leaf', 400)
        for name in SITE01 + SITE02:
            leaf = 'radius_server_cert' if 'api' in name else 'radius_client_cert'
            (self.fake / 'docker' / f'{name}.mounts').write_text(
                f'/run/secrets/radius_ca\t{long_ca}\n/run/secrets/{leaf}\t{long_leaf}\n/run/secrets/radius_client_key\t/never/read\n')
        self.assertEqual(self.run_check('radius-certs').returncode, 0)
        soon = self.certificate('soon', 10)
        (self.fake / 'docker' / f'{SITE01[1]}.mounts').write_text(f'/run/secrets/radius_ca\t{long_ca}\n/run/secrets/radius_server_cert\t{soon}\n')
        result = self.run_check('radius-certs')
        self.assertEqual(result.returncode, 1)
        self.assertIn(f'{SITE01[1]} radius_server_cert expires', result.stderr)
        self.assertIn('within 45 days', result.stderr)
        (self.fake / 'docker' / f'{SITE02[0]}.mounts').write_text('/run/secrets/radius_bind_ip\t/x\n')
        self.assertIn(f'{SITE02[0]} has no mounted RADIUS certificate', self.run_check('radius-certs').stderr)

    def test_unknown_mode_is_refused(self):
        self.assertEqual(self.run_check('everything').returncode, 2)


class Installer(unittest.TestCase):
    def setUp(self):
        self.root = Path(tempfile.mkdtemp(prefix='pasofi-site-health-install-'))
        self.bin = self.root / 'bin'
        self.bin.mkdir()
        self.log = self.root / 'commands'
        stubs = {
            # Runs the command without privilege; install drops owner flags.
            'sudo': '#!/bin/bash\n[ "$1" = -n ] && shift\nexec "$@"\n',
            'install': ('#!/bin/bash\nargs=()\nwhile [ $# -gt 0 ]; do case "$1" in -o|-g) shift 2;; *) args+=("$1"); shift;; esac; done\n'
                        'exec /usr/bin/install "${args[@]}"\n'),
            'systemctl': f'#!/bin/sh\necho "systemctl $*" >>"{self.log}"\n[ "$1" = show ] && echo success\nexit 0\n',
            'systemd-analyze': f'#!/bin/sh\necho "systemd-analyze $*" >>"{self.log}"\n',
            'journalctl': '#!/bin/sh\necho "PasoFi checks passed."\n',
            'node': '#!/bin/sh\nexit 0\n',
        }
        for name, body in stubs.items():
            (self.bin / name).write_text(body)
            (self.bin / name).chmod(0o755)
        (self.root / 'etc/systemd/system').mkdir(parents=True)
        (self.root / 'usr/local/sbin').mkdir(parents=True)
        (self.root / 'usr/local/lib').mkdir(parents=True)

    def tearDown(self):
        shutil.rmtree(self.root, ignore_errors=True)

    def install(self):
        env = {'PATH': f'{self.bin}:{os.environ["PATH"]}', 'PASOFI_SITE_HEALTH_ROOT': str(self.root),
               'PASOFI_NODE': str(self.bin / 'node'), 'TMPDIR': str(self.root)}
        return subprocess.run(['bash', str(INSTALLER)], env=env, capture_output=True, text=True, timeout=60)

    def test_requires_an_alert_unit_and_uses_the_installed_name(self):
        self.assertIn('run install-alerts.sh first', self.install().stderr)
        (self.root / 'etc/systemd/system/pamofi-alert@.service').write_text('[Service]\n')
        result = self.install()
        self.assertEqual(result.returncode, 0, result.stderr)
        unit = (self.root / 'etc/systemd/system/pasofi-site-health@.service').read_text()
        self.assertIn('OnFailure=pamofi-alert@%n.service', unit)
        self.assertIn('EnvironmentFile=-/etc/pasofi/site-health.env', unit)

    def test_guard_wait_and_router_access_are_installed_only_beside_the_guard(self):
        units = self.root / 'etc/systemd/system'
        (units / 'pasofi-alert@.service').write_text('[Service]\n')
        self.assertEqual(self.install().returncode, 0)
        self.assertFalse((units / 'pasofi-owner-hub-guard.service.d').exists())
        self.assertNotIn('router-access', self.log.read_text())
        (units / 'pasofi-owner-hub-guard.service').write_text('[Service]\n')
        self.log.unlink()
        result = self.install()
        self.assertEqual(result.returncode, 0, result.stderr)
        drop_in = (units / 'pasofi-owner-hub-guard.service.d/30-wait-for-tailscale.conf').read_text()
        self.assertIn('\nExecStartPre=-/usr/bin/tailscale wait --timeout=5m\n', drop_in)
        commands = self.log.read_text()
        self.assertIn('daemon-reload', commands)
        self.assertIn('enable --now pasofi-site-health@router-access.timer', commands)
        # The running guard is never restarted; the wait applies at its next start.
        self.assertNotRegex(commands, r'(re)?start [^\n]*owner-hub')
        self.assertEqual((units / 'pasofi-owner-hub-guard.service').read_text(), '[Service]\n')

    def test_install_is_idempotent_keeps_operator_settings_and_refuses_foreign_files(self):
        (self.root / 'etc/systemd/system/pasofi-alert@.service').write_text('[Service]\n')
        first = self.install()
        self.assertEqual(first.returncode, 0, first.stderr)
        env_file = self.root / 'etc/pasofi/site-health.env'
        self.assertEqual(stat.S_IMODE(env_file.stat().st_mode), 0o600)
        self.assertIn(f'PASOFI_NODE={self.bin / "node"}', env_file.read_text())
        self.assertEqual((self.root / 'usr/local/lib/pasofi-site-health/check.mjs').read_bytes(),
                         (HERE.parents[1] / 'infra/operations/check.mjs').read_bytes())
        self.assertTrue(os.access(self.root / 'usr/local/sbin/pasofi-site-health', os.X_OK))
        commands = self.log.read_text()
        for timer in ('pasofi-site-health@site01.timer', 'pasofi-site-health@site02.timer',
                      'pasofi-site-health@queues.timer', 'pasofi-radius-cert-expiry.timer'):
            self.assertIn(f'enable --now {timer}', commands)
        env_file.write_text('PASOFI_SITE_PING=0\n')
        self.log.unlink()
        second = self.install()
        self.assertEqual(second.returncode, 0, second.stderr)
        self.assertNotIn('Installed ', second.stdout)
        self.assertNotIn('daemon-reload', self.log.read_text())
        self.assertEqual(env_file.read_text(), 'PASOFI_SITE_PING=0\n')
        (self.root / 'etc/systemd/system/pasofi-radius-cert-expiry.timer').write_text('[Timer]\n')
        refused = self.install()
        self.assertEqual(refused.returncode, 1)
        self.assertIn('was not installed by this script', refused.stderr)


if __name__ == '__main__':
    unittest.main()
