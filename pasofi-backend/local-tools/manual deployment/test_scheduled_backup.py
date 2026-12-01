import importlib.util
from pathlib import Path
import unittest
from unittest.mock import Mock, patch

from test_deployment_backup import BACKUP, BackupBoundary, container
from test_deployment_restore import RESTORE, FIXTURE_BUCKET_SHA256, DATABASE_ID

SCRIPTS = Path(__file__).with_name('onesa')
spec = importlib.util.spec_from_file_location('scheduled_backup', SCRIPTS / 'scheduled-backup.py')
SCHEDULE = importlib.util.module_from_spec(spec)
spec.loader.exec_module(SCHEDULE)


class ScheduledTasks(unittest.TestCase):
    def setUp(self):
        self.engine = Mock()
        self.postgres = container()
        self.engine.inspect_project.return_value = ('current', {'postgres': self.postgres})
        self.engine.retained_database_identity.return_value = DATABASE_ID
        self.docker = BackupBoundary()
        for module in [BACKUP, RESTORE]: self.enterContext(patch.object(module, 'BUCKET_SHA256', FIXTURE_BUCKET_SHA256))
        self.enterContext(patch.object(BACKUP, 'command', self.docker))

    def test_jobs_use_retained_database_and_qualified_repo(self):
        for kind in ['check', 'diff', 'full']:
            self.docker.created_backup = False
            self.docker.calls.clear()
            SCHEDULE.run(kind, self.engine, BACKUP, RESTORE)
            self.engine.database_identity.assert_called_with(self.postgres, DATABASE_ID)
            commands = [call for call in self.docker.calls if 'pgbackrest' in call]
            self.assertTrue(all(call[4] == self.postgres['Id'] and '--stanza=pasofi' in call for call in commands))
            check = next(call for call in commands if call[-1] == 'check')
            self.assertNotIn('--repo=1', check)
            backups = [call for call in commands if call[-1] == 'backup']
            self.assertEqual(len(backups), int(kind != 'check'))
            if backups:
                self.assertIn('--type=' + kind, backups[0]); self.assertIn('--repo=1', backups[0])
                self.assertEqual('--process-max=1' in backups[0], kind == 'full')

    def test_monthly_drill_uses_exact_existing_label_and_subnet_guard(self):
        SCHEDULE.run('restore', self.engine, BACKUP, RESTORE)
        self.assertTrue(any('--set=20261105-000001F' in arg for call in self.docker.calls for arg in call))
        self.assertFalse(any(call[-1] == 'backup' for call in self.docker.calls))
        self.assertFalse(any(self.docker.resources.values()))
        self.docker.calls.clear(); self.docker.route = [{'dst':RESTORE.SUBNET}]
        with self.assertRaises(RESTORE.RestoreError): SCHEDULE.run('restore', self.engine, BACKUP, RESTORE)
        self.assertFalse(any(call[:3] == ['docker','volume','create'] for call in self.docker.calls))

    def test_differing_cluster_stops_before_repo_or_mutations(self):
        self.engine.database_identity.side_effect = ValueError('wrong cluster')
        with self.assertRaises(ValueError): SCHEDULE.run('full', self.engine, BACKUP, RESTORE)
        self.assertEqual(self.docker.calls, [])

    def test_installers_keep_one_schedule_owner(self):
        for script, old, target in [('install-restore-timer.sh','pamofi-restore-drill.timer','restore'),
                                    ('install-backup-timers.sh','pamofi-backup-{full,diff,check}.timer','%i')]:
            content=(SCRIPTS / script).read_text()
            self.assertIn('prepare_scheduler ' + old, content)
            self.assertIn('scheduled-backup.py ' + target,content)
            self.assertLess(content.index('prepare_scheduler '),content.index('enable --now'))
            self.assertNotIn('disable --now',content)
            self.assertNotIn('B2_BUCKET=',content)
