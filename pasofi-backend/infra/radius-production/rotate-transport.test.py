import importlib.util
import json
import os
import pathlib
import shutil
import stat
import subprocess
import tempfile
import unittest

spec = importlib.util.spec_from_file_location('rotate', pathlib.Path(__file__).with_name('rotate-transport.py'))
m = importlib.util.module_from_spec(spec)
spec.loader.exec_module(m)


def run(*args, cwd):
    subprocess.run([m.OPENSSL, *args], cwd=cwd, check=True, capture_output=True, timeout=60)


def site_material(directory, days='90'):
    """The same commands prepare.mjs runs, in a throwaway directory."""
    os.mkdir(directory, 0o700)
    run('req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', 'radius_ca_key', '-out', 'radius_ca',
        '-days', days, '-subj', '/CN=PamoFi private RADIUS transport', cwd=directory)
    for kind, subject in (('server', '/CN=radius-api'), ('client', '/CN=pamofi-freeradius')):
        pathlib.Path(directory, f'{kind}.ext').write_text(m.LEAVES[kind][2])
        run('req', '-newkey', 'rsa:2048', '-nodes', '-keyout', f'radius_{kind}_key', '-out', f'{kind}.csr', '-subj', subject, cwd=directory)
        run('x509', '-req', '-in', f'{kind}.csr', '-CA', 'radius_ca', '-CAkey', 'radius_ca_key', '-CAcreateserial',
            '-out', f'radius_{kind}_cert', '-days', days, '-extfile', f'{kind}.ext', cwd=directory)
    pathlib.Path(directory, 'radius_client_fingerprint').write_text(m.fingerprint(pathlib.Path(directory, 'radius_client_cert')) + '\n')
    for name in m.RUNTIME:
        os.chmod(os.path.join(directory, name), 0o444)
    for name in ('clients.conf', 'radius_bind_ip'):
        pathlib.Path(directory, name).write_text('unchanged\n')
    return pathlib.Path(directory)


class TestRotation(unittest.TestCase):
    def setUp(self):
        self.root = pathlib.Path(tempfile.mkdtemp(prefix='pasofi-rotate-'))
        self.material = site_material(self.root / 'site01')

    def tearDown(self):
        shutil.rmtree(self.root, ignore_errors=True)

    def test_status_flags_material_inside_the_warning_window(self):
        report = m.material_report(self.material, 100)
        self.assertFalse(report['ok'])
        self.assertEqual(report['expiringSoon'], ['radius_ca', 'radius_client_cert', 'radius_server_cert'])
        self.assertTrue(report['chainValid'] and report['keysMatch'] and report['fingerprintMatchesClient'])
        self.assertTrue(m.material_report(self.material, 45)['ok'])
        self.assertNotIn('PRIVATE KEY', json.dumps(report))

    def test_recertified_ca_keeps_key_and_subject_so_old_and_new_leaves_overlap(self):
        summary = m.prepare(self.material, str(self.root / 'next'))
        new = self.root / 'next'
        self.assertEqual(summary['mode'], 'recertified-ca')
        self.assertTrue(summary['currentLeavesTrustedByNewCa'] and summary['newLeavesTrustedByCurrentCa'])
        self.assertEqual(m.public_key(new / 'radius_ca'), m.public_key(self.material / 'radius_ca'))
        self.assertNotEqual(summary['clientFingerprint'], summary['previousClientFingerprint'])
        self.assertGreater(summary['certificates']['radius_ca']['daysLeft'], 3640)
        self.assertIn(summary['certificates']['radius_server_cert']['daysLeft'], range(725, 731))
        self.assertEqual(summary['certificates']['radius_server_cert']['subject'], 'CN=radius-api')
        self.assertTrue(m.material_report(new, 45)['ok'])
        self.assertEqual(stat.S_IMODE(new.stat().st_mode), 0o700)
        self.assertEqual(sorted(p.name for p in new.iterdir()), sorted([*m.RUNTIME, 'rotation.json']))
        self.assertFalse((new / 'radius_ca_key').exists())
        with self.assertRaises(FileExistsError):
            m.prepare(self.material, str(new))

    def test_refuses_wrong_ca_key_inconsistent_material_and_repository_targets(self):
        other = site_material(self.root / 'other')
        with self.assertRaises(m.Refusal):
            m.prepare(self.material, str(self.root / 'a'), ca_key=str(other / 'radius_ca_key'))
        self.assertFalse((self.root / 'a').exists())
        with self.assertRaises(m.Refusal):
            m.prepare(self.material, str(m.REPOSITORY / 'never-here'))
        self.assertFalse((m.REPOSITORY / 'never-here').exists())
        with self.assertRaises(m.Refusal):
            m.prepare(self.material, 'relative-dir')
        with self.assertRaises(m.Refusal):
            m.prepare(self.material, str(self.root / 'b'), leaf_days=4000)
        os.chmod(self.material / 'radius_client_fingerprint', 0o644)
        (self.material / 'radius_client_fingerprint').write_text('0' * 64 + '\n')
        with self.assertRaises(m.Refusal):
            m.prepare(self.material, str(self.root / 'c'))

    def test_install_replaces_in_place_with_backup_and_rollback_restores(self):
        original = {name: (self.material / name).read_bytes() for name in m.RUNTIME}
        os.chmod(self.material / 'radius_server_key', 0o440)
        m.prepare(self.material, str(self.root / 'next'))
        result = m.install(self.root / 'next', self.material, str(self.root / 'backup'))
        self.assertEqual(result['installed'], list(m.RUNTIME))
        for name in m.RUNTIME:
            self.assertEqual((self.material / name).read_bytes(), (self.root / 'next' / name).read_bytes())
        self.assertEqual(stat.S_IMODE((self.material / 'radius_server_key').stat().st_mode), 0o440)
        self.assertEqual((self.material / 'clients.conf').read_text(), 'unchanged\n')
        self.assertTrue(m.material_report(self.material, 45)['ok'])
        self.assertEqual(sorted(p.name for p in self.material.iterdir() if p.name.startswith('.')), [])
        m.rollback(self.root / 'backup', self.material)
        for name in m.RUNTIME:
            self.assertEqual((self.material / name).read_bytes(), original[name])
        with self.assertRaises(m.Refusal):
            m.rollback(self.root / 'backup', self.root / 'other-site')

    def test_new_ca_bundle_trusts_both_generations_and_replaces_a_colocated_key(self):
        summary = m.prepare(self.material, str(self.root / 'next'), new_ca=True)
        new = self.root / 'next'
        self.assertEqual(summary['mode'], 'new-ca')
        self.assertTrue(summary['currentLeavesTrustedByNewCa'])
        self.assertFalse(summary['newLeavesTrustedByCurrentCa'])
        self.assertEqual((new / 'radius_ca').read_text().count('BEGIN CERTIFICATE'), 2)
        self.assertEqual(stat.S_IMODE((new / 'radius_ca_key').stat().st_mode), 0o600)
        result = m.install(new, self.material, str(self.root / 'backup'))
        self.assertIn('radius_ca_key', result['installed'])
        self.assertEqual(result['keptInPreparedDirectory'], [])
        self.assertTrue(m.material_report(self.material, 45)['ok'])

    def test_command_line_status_exit_codes(self):
        script = str(pathlib.Path(__file__).with_name('rotate-transport.py'))
        soon = subprocess.run(['python3', '-B', script, 'status', str(self.material), '--warn-days=100'], capture_output=True, text=True)
        self.assertEqual(soon.returncode, 1)
        self.assertEqual(json.loads(soon.stdout)['expiringSoon'], ['radius_ca', 'radius_client_cert', 'radius_server_cert'])
        later = subprocess.run(['python3', '-B', script, 'status', str(self.material)], capture_output=True, text=True)
        self.assertEqual(later.returncode, 0, later.stderr)
        missing = subprocess.run(['python3', '-B', script, 'status', str(self.root / 'absent')], capture_output=True, text=True)
        self.assertEqual(missing.returncode, 1)
        self.assertIn('missing', missing.stderr)


if __name__ == '__main__':
    unittest.main()
