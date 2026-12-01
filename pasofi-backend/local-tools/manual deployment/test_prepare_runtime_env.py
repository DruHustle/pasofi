import importlib.util
import os
from pathlib import Path
import tempfile
import unittest


spec = importlib.util.spec_from_file_location('prepare_env', Path(__file__).with_name('prepare-runtime-env.py'))
env = importlib.util.module_from_spec(spec)
spec.loader.exec_module(env)


class RetainedBindings(unittest.TestCase):
    def setUp(self):
        self.pins = dict(project='pasofi-production', volume='installed_pgdata', cluster_id='6871234567890123456',
                         role_prefix='pamofi', stanza='pamofi')

    def test_existing_volume_and_independent_backup_role_bindings_survive(self):
        source = "PAMOFI_DATABASE_VOLUME=installed_pgdata\nPAMOFI_PAYMENTS_ENABLED=false\nSECRET='keep/pamofi exactly'\n"
        result = env.convert(source, **self.pins)
        self.assertIn("SECRET='keep/pamofi exactly'\n", result)
        self.assertIn('PASOFI_DATABASE_VOLUME=installed_pgdata\n', result)
        self.assertIn('PASOFI_PAYMENTS_ENABLED=false\n', result)
        self.assertIn('PASOFI_ROLE_PREFIX=pamofi\n', result)
        self.assertIn('PASOFI_BACKUP_STANZA=pamofi\n', result)
        self.assertEqual(env.convert(result, **self.pins), result)
        self.assertIn('PASOFI_ROLE_PREFIX=pasofi\n', env.convert('', **{**self.pins, 'role_prefix': 'pasofi'}))

    def test_staged_project_change_is_explicit_and_preserves_comments(self):
        source = "COMPOSE_PROJECT_NAME='pamofi-production' # installed\n"
        with self.assertRaises(ValueError):
            env.convert(source, **self.pins)
        self.assertIn("COMPOSE_PROJECT_NAME='pasofi-production' # installed\n",
                      env.convert(source, **self.pins, cutover_from_project='pamofi-production'))

    def test_ambiguous_values_and_different_volume_fail_without_disclosing_values(self):
        for source in ('PAMOFI_DATABASE_VOLUME=another\n', 'PAMOFI_A=secret-a\nPASOFI_A=secret-b\n',
                       'APP=${PAMOFI_B}\n', "TOKEN='unclosed\nprivate value'\n"):
            with self.subTest(source=source), self.assertRaises(ValueError) as error:
                env.convert(source, **self.pins)
            self.assertNotIn('secret-', str(error.exception))

    def test_private_files_and_no_clobber(self):
        with tempfile.TemporaryDirectory() as directory:
            source, out = Path(directory) / 'source', Path(directory) / 'next'
            source.write_text('UNRELATED=keep\n')
            source.chmod(0o644)
            with self.assertRaises(ValueError):
                env.prepare(source, out, **self.pins)
            source.chmod(0o600)
            env.prepare(source, out, **self.pins)
            self.assertEqual(out.stat().st_mode & 0o777, 0o600)
            self.assertIn('UNRELATED=keep\n', out.read_text())
            with self.assertRaises(FileExistsError):
                env.prepare(source, out, **self.pins)
            source.unlink()
            source.symlink_to(out)
            with self.assertRaises(OSError):
                env.prepare(source, Path(directory) / 'other', **self.pins)
