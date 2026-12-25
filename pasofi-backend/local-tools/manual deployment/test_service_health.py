"""The recurring PasoFi check and its installer, against stubbed host tools."""
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest

HERE = Path(__file__).resolve().parent / 'onesa'
CHECK = HERE / 'service-health-check.sh'
# identity follows the scripted states, one per check, and keeps the last one.
DOCKER = '''#!/bin/sh
[ "$1" = inspect ] || exit 9
[ "$2" = pamofi-production-identity-1 ] || { echo healthy; exit 0; }
head -n 1 "$FAKE/identity"
echo checked >>"$FAKE/checks"
[ "$(wc -l <"$FAKE/identity")" -le 1 ] || { sed 1d "$FAKE/identity" >"$FAKE/next"; mv "$FAKE/next" "$FAKE/identity"; }
'''
CURL = '''#!/bin/sh
[ ! -e "$FAKE/offline" ] || exit 22
case "$*" in
  *health/live) echo '{"status":"ok","service":"gateway"}';;
  *) echo '{"networkAccess":true,"staffSales":false}';;
esac
'''
STUBS = {
    'docker': DOCKER,
    'curl': CURL,
    'openssl': '#!/bin/sh\n[ ! -e "$FAKE/expired" ]\n',
    'df': '#!/bin/sh\nprintf "Filesystem\\nroot 9 9 %s 1%% /\\n" "$(cat "$FAKE/free")"\n',
    # Runs nothing as root: keeps what would have been installed, and its mode.
    'sudo': ('#!/bin/sh\necho "$*" >>"$FAKE/as-root"\n[ "$2" = install ] || exit 0\n'
             'for last; do source=$previous; previous=$last; done\n'
             '[ ! -f "$source" ] || cp "$source" "$FAKE/installed/$(basename "$last")"\n'),
}


class ServiceHealth(unittest.TestCase):
    def setUp(self):
        self.root = Path(tempfile.mkdtemp(prefix='pasofi-service-health-'))
        self.addCleanup(shutil.rmtree, self.root)
        (self.root / 'installed').mkdir()
        for name, body in STUBS.items():
            path = self.root / name
            path.write_text(body)
            path.chmod(0o755)
        (self.root / 'free').write_text('9000000')
        self.identity('healthy')

    def identity(self, *states):
        (self.root / 'identity').write_text('\n'.join(states) + '\n')
        (self.root / 'checks').write_text('')

    def run_script(self, script, *args, **settings):
        environment = {**os.environ, 'PATH': f'{self.root}:{os.environ["PATH"]}', 'FAKE': str(self.root),
                       'PASOFI_HEALTH_RETRY_SECONDS': '20', 'PASOFI_HEALTH_RETRY_PAUSE': '1', **settings}
        return subprocess.run(['/bin/bash', str(script), *args], env=environment, text=True,
                              capture_output=True, timeout=30)

    def checks(self):
        return (self.root / 'checks').read_text().count('checked')

    def test_a_healthy_service_is_checked_once(self):
        result = self.run_script(CHECK)
        self.assertEqual((result.returncode, self.checks(), result.stderr), (0, 1, ''))
        self.assertIn('checks passed', result.stdout)

    def test_a_release_in_progress_does_not_fail_the_check(self):
        self.identity('created', 'starting', 'healthy')
        result = self.run_script(CHECK)
        self.assertEqual((result.returncode, self.checks()), (0, 3))
        self.assertIn('PasoFi identity is created', result.stderr)
        self.assertIn('checking again', result.stderr)

    def test_a_lasting_problem_still_fails(self):
        self.identity('unhealthy')
        result = self.run_script(CHECK, PASOFI_HEALTH_RETRY_SECONDS='2')
        self.assertEqual(result.returncode, 1)
        self.assertGreaterEqual(self.checks(), 2)
        self.assertNotIn('checks passed', result.stdout)
        self.identity('healthy')
        for name, content in (('offline', ''), ('expired', ''), ('free', '2097151')):
            original = (self.root / name).read_text() if (self.root / name).exists() else None
            (self.root / name).write_text(content)
            with self.subTest(name):
                self.assertNotEqual(self.run_script(CHECK, PASOFI_HEALTH_RETRY_SECONDS='0').returncode, 0)
            if original is None:
                (self.root / name).unlink()
            else:
                (self.root / name).write_text(original)
        self.assertEqual(self.run_script(CHECK).returncode, 0)

    def test_once_never_repeats(self):
        self.identity('created', 'healthy')
        self.assertEqual((self.run_script(CHECK, '--once').returncode, self.checks()), (1, 1))

    def test_repeats_end_before_the_unit_time_limit(self):
        source = CHECK.read_text()
        self.assertIn('PASOFI_HEALTH_RETRY_SECONDS:-60', source)
        slowest_check = sum(int(part.split()[0]) for part in source.split('--max-time ')[1:])
        self.assertLess(60 + slowest_check, 120)
        self.assertIn('TimeoutStartSec=2m', (HERE / 'install-alerts.sh').read_text())

    def test_the_installer_installs_this_exact_check(self):
        result = self.run_script(HERE / 'install-alerts.sh')
        self.assertEqual(result.returncode, 0, result.stderr)
        installed = self.root / 'installed' / 'pasofi-health-check'
        self.assertEqual(installed.read_bytes(), CHECK.read_bytes())
        self.assertRegex((self.root / 'as-root').read_text(),
                         r'install -o root -g root -m 0755 \S+ /usr/local/sbin/pasofi-health-check')
        lone = self.root / 'install-alerts.sh'
        shutil.copy(HERE / 'install-alerts.sh', lone)
        self.assertIn('Run from a complete checkout', self.run_script(lone).stderr)


if __name__ == '__main__':
    unittest.main()
