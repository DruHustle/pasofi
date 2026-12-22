"""Isolated exact-restore protocol checks using an in-memory Docker boundary."""
import hashlib
import importlib.util
import ipaddress
import json
from pathlib import Path
import shlex
import subprocess
import sys
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location('restore_under_test', Path(__file__).with_name('deployment-restore.py'))
RESTORE = importlib.util.module_from_spec(spec)
spec.loader.exec_module(RESTORE)
IMAGE = 'sha256:' + 'a' * 64
DATABASE_ID = '1234567890123456789'
BACKUP_LABEL = '20261106-000001F_20261106-140001D'
LEDGER_ROWS = [{'name': '001_initial.sql', 'checksum': 'b' * 64}]
LEDGERS = {name: {'001_initial.sql': 'b' * 64} for name in RESTORE.DATABASES}
FIXTURE_BUCKET = 'pasofi-disposable-repository-fixture'
FIXTURE_BUCKET_SHA256 = hashlib.sha256(FIXTURE_BUCKET.encode()).hexdigest()


class DockerBoundary:
    def __init__(self):
        self.calls, self.removed = [], []
        self.resources = {kind: {} for kind in ('container', 'volume', 'network')}
        self.counter = 0
        self.fail_fetch = False
        self.lose_create = False
        self.fail_cleanup = False
        self.wrong_cluster = False
        self.wrong_ledger = False
        self.route = []
        self.existing_networks = []

    def identifier(self):
        self.counter += 1
        return format(self.counter, '064x')

    def __call__(self, argv, *, timeout=30):
        self.calls.append(argv)
        if argv[:2] == ['ip', '-json']:
            return json.dumps(self.route)
        assert argv[0] == 'docker', argv
        if argv[1:3] == ['network', 'ls'] and '--quiet' in argv:
            return '\n'.join(row['Id'] for row in self.existing_networks)
        if argv[1:3] == ['network', 'inspect'] and self.existing_networks:
            existing = {row['Id']: row for row in self.existing_networks}
            if all(identifier in existing for identifier in argv[3:]):
                return json.dumps([existing[identifier] for identifier in argv[3:]])
        if argv[1] in self.resources:
            kind, operation = argv[1:3]
            rows = self.resources[kind]
            if operation == 'ls':
                token = argv[argv.index('--filter') + 1].split('=', 2)[2]
                selected = [row for row in rows.values() if (row.get('Config', {}).get('Labels') or row.get('Labels'))['pasofi.restore.run'] == token]
                return '\n'.join(row['Name'] if kind == 'volume' else row['Id'] for row in selected)
            if operation == 'inspect':
                row = next(row for key, row in rows.items() if key == argv[3] or row['Name'].lstrip('/') == argv[3])
                return json.dumps([row])
            if operation == 'create':
                labels = dict(argv[index + 1].split('=', 1) for index, value in enumerate(argv) if value == '--label')
                name = argv[-1]
                identifier = name if kind == 'volume' else self.identifier()
                row = {'Name': name, 'Labels': labels, 'Id': identifier}
                rows[identifier] = row
                return identifier
            if operation == 'rm':
                if self.fail_cleanup and kind == 'volume':
                    raise OSError('cleanup-failed')
                self.removed.append((kind, argv[-1]))
                del rows[argv[-1]]
                return ''
        if argv[1] == 'create':
            name = argv[argv.index('--name') + 1]
            labels = dict(argv[index + 1].split('=', 1) for index, value in enumerate(argv) if value == '--label')
            identifier = self.identifier()
            self.resources['container'][identifier] = {'Id': identifier, 'Name': '/' + name,
                'Image': next(value for value in argv if value.startswith('sha256:')), 'Config': {'Labels': labels},
                'HostConfig': {'PortBindings': {}}, 'State': {'Running': False, 'ExitCode': 0}}
            if self.lose_create and name.endswith('-fetch'):
                raise OSError('lost-result-after-create')
            return identifier
        if argv[1] == 'start':
            row = self.resources['container'][argv[-1]]
            if self.fail_fetch and row['Name'].endswith('-fetch'):
                raise OSError('SECRET-RESTORE-DIAGNOSTIC')
            if '--attach' not in argv:
                row['State']['Running'] = True
            return ''
        if argv[1] == 'exec':
            if 'pg_controldata' in argv:
                return 'Database system identifier: ' + ('9999999999999999999' if self.wrong_cluster else DATABASE_ID) + '\n'
            if argv[-1] == 'SELECT pg_is_in_recovery()':
                return 'f\n'
            if argv[-1] == RESTORE.LEDGER_SQL:
                rows = [{'name': '001_initial.sql', 'checksum': 'c' * 64}] if self.wrong_ledger else LEDGER_ROWS
                return json.dumps(rows)
        raise AssertionError(argv)


class ExactRestoreTests(unittest.TestCase):
    def setUp(self):
        self.enterContext(patch.object(RESTORE, 'BUCKET_SHA256', FIXTURE_BUCKET_SHA256))

    def invoke(self, docker, **overrides):
        args = dict(image=IMAGE, backup_label=BACKUP_LABEL, expected_id=DATABASE_ID, expected_ledgers=LEDGERS,
                    bucket=FIXTURE_BUCKET)
        args.update(overrides)
        return RESTORE.restore_exact(docker, **args)

    def test_exact_label_immutable_image_ledgers_and_owned_cleanup(self):
        docker = DockerBoundary()
        result = self.invoke(docker)
        self.assertEqual(result['backup_label'], BACKUP_LABEL)
        self.assertEqual(result['image_id'], IMAGE)
        self.assertEqual(result['migration_ledgers'], 'matched_all_five')
        self.assertFalse(result['off_host_recovery_tested'])
        self.assertEqual(result['repository_bucket_sha256'], FIXTURE_BUCKET_SHA256)
        creates = [argv for argv in docker.calls if argv[:2] == ['docker', 'create']]
        self.assertEqual(len(creates), 3)
        repository_creates = [argv for argv in creates if '--tmpfs' in argv]
        self.assertEqual(len(repository_creates), 2)
        self.assertTrue(all(argv.count('B2_BUCKET=' + FIXTURE_BUCKET) == 1 for argv in repository_creates))
        self.assertTrue(all(IMAGE in argv and '--pull=never' in argv for argv in creates))
        restore = next(argv for argv in creates if any('--set=' in item for item in argv))
        self.assertIn('--set=' + BACKUP_LABEL, restore[-1])
        self.assertIn('--repo=1', restore[-1])
        self.assertIn('--type=immediate', restore[-1])
        self.assertTrue(all('--publish' not in argv and '-p' not in argv for argv in creates))
        self.assertFalse(any('pamofi_postgres_data' in item for argv in creates for item in argv))
        self.assertTrue(all(not rows for rows in docker.resources.values()))
        self.assertEqual(len(docker.removed), 5)

    def test_lost_create_and_failed_restore_still_remove_only_owned_resources(self):
        for attribute in ('fail_fetch', 'lose_create'):
            docker = DockerBoundary()
            setattr(docker, attribute, True)
            with self.subTest(attribute=attribute), self.assertRaises(OSError):
                self.invoke(docker)
            self.assertTrue(all(not rows for rows in docker.resources.values()))

    def test_cluster_and_ledger_mismatches_fail_with_cleanup(self):
        for attribute in ('wrong_cluster', 'wrong_ledger'):
            docker = DockerBoundary()
            setattr(docker, attribute, True)
            with self.subTest(attribute=attribute), self.assertRaises(RESTORE.RestoreError):
                self.invoke(docker)
            self.assertTrue(all(not rows for rows in docker.resources.values()))

    def test_unconfirmed_cleanup_prevents_success(self):
        docker = DockerBoundary()
        docker.fail_cleanup = True
        with self.assertRaisesRegex(RESTORE.RestoreError, 'cleanup could not be confirmed'):
            self.invoke(docker)
        self.assertTrue(docker.resources['volume'])

    def test_existing_stripe_network_and_route_are_preserved(self):
        docker = DockerBoundary()
        network = {'Id': 'f' * 64, 'Name': 'pamofi-production_stripe_egress',
                   'Labels': {'eu.onesa.product': 'pasofi'},
                   'IPAM': {'Config': [{'Subnet': '10.245.244.0/28'}]}}
        docker.existing_networks = [network, *[
            {'Id': marker * 64, 'Name': name, 'IPAM': {'Config': [{'Subnet': subnet}]}}
            for marker, name, subnet in [('a', 'site02_transport', '10.245.246.0/28'),
                                         ('b', 'site02_ingress', '10.245.246.16/28')]]]
        original = json.dumps(docker.existing_networks, sort_keys=True)
        docker.route = [{'dst': '10.245.244.0/28', 'dev': 'stripe-example0'}]
        result = self.invoke(docker)
        self.assertEqual(result['status'], 'passed')
        create = next(argv for argv in docker.calls if argv[:3] == ['docker', 'network', 'create'])
        self.assertEqual(create[create.index('--subnet') + 1], '10.245.246.240/28')
        self.assertEqual(json.dumps(docker.existing_networks, sort_keys=True), original)
        self.assertFalse(any(identifier == network['Id'] for _, identifier in docker.removed))
        self.assertTrue(all(not rows for rows in docker.resources.values()))

    def test_designated_restore_overlaps_stop_before_creation(self):
        for subnet in ('10.245.246.0/24', '10.245.246.240/28', '10.245.246.248/29', '10.245.244.0/22'):
            for source in ('network', 'route'):
                with self.subTest(subnet=subnet, source=source):
                    docker = DockerBoundary()
                    if source == 'network':
                        docker.existing_networks = [{'Id': 'e' * 64, 'Name': 'unrelated-network',
                                                     'IPAM': {'Config': [{'Subnet': subnet}]}}]
                    else:
                        docker.route = [{'dst': subnet}]
                    with self.assertRaisesRegex(RESTORE.RestoreError, 'overlaps'):
                        self.invoke(docker)
                    self.assertFalse(any('create' in argv for argv in docker.calls))
                    self.assertEqual(docker.removed, [])

    def test_scheduler_checks_and_creation_use_the_same_disjoint_restore_range(self):
        installer = Path(__file__).with_name('onesa').joinpath('install-restore-timer.sh').read_text()
        script = installer.split('cat > "$tmp/pasofi-restore-drill" <<\'EOF\'\n', 1)[1].split('\nEOF\n', 1)[0]
        lines = script.splitlines()
        create = shlex.split(next(line for line in lines if line.startswith('docker network create ')))
        self.assertEqual(create[create.index('--subnet') + 1], '10.245.246.224/28')
        # The drill must stay clear of the deployment restore and both site-02
        # RADIUS networks, which exist on the same host.
        drill = ipaddress.ip_network('10.245.246.224/28')
        for other in (RESTORE.SUBNET, '10.245.246.0/28', '10.245.246.16/28', '10.245.244.0/28', '10.245.245.0/28'):
            self.assertFalse(drill.overlaps(ipaddress.ip_network(other)), other)
        compose = (Path(__file__).parents[2] / 'infra/radius-production/site02.compose.yaml').read_text()
        self.assertIn('10.245.246.0/28', compose)
        self.assertIn('10.245.246.16/28', compose)
        for prefix, make_input in (
                ('docker network inspect ', lambda cidr: cidr + '\n'),
                ('ip -j -4 route ', lambda cidr: json.dumps([{'dst': cidr}]))):
            arguments = shlex.split(next(line for line in lines if line.startswith(prefix)))
            code = arguments[arguments.index('python3') + 2]
            for subnet, accepted in (('10.245.244.0/28', True), ('10.245.246.0/28', True),
                                     ('10.245.246.16/28', True), ('10.245.246.240/28', True),
                                     ('10.245.246.224/28', False), ('10.245.246.0/24', False),
                                     ('10.245.246.192/26', False), ('10.245.244.0/22', False)):
                with self.subTest(guard=prefix, subnet=subnet):
                    # Execute only the extracted pure-Python inventory guard;
                    # never run the installer, shell, Docker or host commands.
                    result = subprocess.run([sys.executable, '-I', '-c', code], input=make_input(subnet),
                                            text=True, capture_output=True, timeout=5)
                    self.assertEqual(result.returncode == 0, accepted, result.stderr)

    def test_mutable_image_bad_label_and_missing_ledgers_stop_before_inventory(self):
        for overrides in ({'image': 'postgres:latest'}, {'backup_label': BACKUP_LABEL + ';touch bad'}, {'expected_ledgers': {}},
                          {'bucket': 'unapproved-repository'}, {'bucket': None},
                          {'bucket': FIXTURE_BUCKET + '\nrepo1-path=/elsewhere'}):
            docker = DockerBoundary()
            with self.subTest(overrides=overrides), self.assertRaises(RESTORE.RestoreError):
                self.invoke(docker, **overrides)
            self.assertEqual(docker.calls, [])

    def test_ownership_mismatch_cannot_delete_foreign_resource(self):
        docker = DockerBoundary()
        resources = RESTORE.Resources(docker, FIXTURE_BUCKET)
        foreign = 'f' * 64
        docker.resources['container'][foreign] = {'Id': foreign, 'Name': '/production-postgres',
            'Config': {'Labels': {'pasofi.restore.run': resources.token, 'pasofi.purpose': RESTORE.PURPOSE}}}
        with self.assertRaisesRegex(RESTORE.RestoreError, 'cleanup could not be confirmed'):
            resources.cleanup()
        self.assertIn(foreign, docker.resources['container'])
        self.assertEqual(docker.removed, [])

    def test_duplicate_or_invalid_ledger_is_rejected(self):
        for rows in ([], LEDGER_ROWS + LEDGER_ROWS, [{'name': '../private', 'checksum': 'b' * 64}],
                     [{'name': '001_initial.sql', 'checksum': True}]):
            with self.subTest(rows=rows), self.assertRaises(RESTORE.RestoreError):
                RESTORE.ledger(json.dumps(rows))


if __name__ == '__main__':
    unittest.main()
