#!/usr/bin/env python3
"""Run one scheduled task against the retained PasoFi database and protected repository."""
import argparse
from contextlib import ExitStack
import fcntl
import importlib.util
import os
from pathlib import Path
import stat
import sys


def load(name):
    file = Path(__file__).resolve().with_name(name + '.py')
    spec = importlib.util.spec_from_file_location(name.replace('-', '_'), file)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def run(kind, engine, backup, restore):
    if kind not in ('check', 'full', 'diff', 'restore'):
        raise ValueError('Unknown scheduled job.')
    _, containers = engine.inspect_project()
    postgres = containers['postgres']
    expected = engine.retained_database_identity()
    engine.database_identity(postgres, expected)
    image, bucket, profile = backup.configuration(postgres)
    base = ['docker', 'exec', '--user', 'postgres', postgres['Id'], 'pgbackrest',
            '--config=' + backup.BACKUP_CONFIG, '--stanza=' + profile['stanza']]
    info = [*base, '--repo=1', '--output=json', '--detail-level=full', 'info']
    def selected(label=None):
        return backup.backup_info(backup.command(info, timeout=90), expected,
                                  expected_stanza=profile['stanza'], exact_label=label)
    previous = selected()
    if kind == 'restore':
        # A known recovery point must restore into its own volume and match the
        # live migration catalog. A newer backup cannot silently change the target.
        ledgers = restore.capture_ledgers(backup.command, postgres['Id'], profile['bootstrap'])
        restore.restore_exact(backup.command, image=image, backup_label=previous['label'], expected_id=expected,
                              expected_ledgers=ledgers, bucket=bucket, **profile)
        backup.require(selected(previous['label']) == previous, 'The captured backup changed during the drill.')
    else:
        if kind in ('full', 'diff'):
            limits = ['--process-max=1'] if kind == 'full' else []
            backup.command([*base, '--repo=1', *limits, '--type=' + kind, 'backup'], timeout=4 * 3600)
            backup.require(selected()['label'] != previous['label'], 'A new scheduled backup could not be established.')
        backup.command([*base, 'check'], timeout=300)


def acquire_locks(files):
    # Old timers use a named flock. Take it when present so a previously started
    # legacy service cannot race the canonical scheduler during the cutover.
    for name in ('pamofi-backup.lock', 'pasofi-backup.lock'):
        path = Path('/run/lock') / name
        try:
            fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | (os.O_CREAT if name == 'pasofi-backup.lock' else 0), 0o600)
        except FileNotFoundError:
            if name == 'pamofi-backup.lock': continue
            raise
        files.callback(os.close, fd)
        details = os.fstat(fd)
        if not stat.S_ISREG(details.st_mode) or details.st_uid != 0:
            raise ValueError('Unsafe scheduler lock.')
        fcntl.flock(fd, fcntl.LOCK_EX)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('kind', choices=('full', 'diff', 'check', 'restore'))
    args = parser.parse_args()
    try:
        with ExitStack() as locks:
            acquire_locks(locks)
            run(args.kind, load('release-deploy'), load('deployment-backup'), load('deployment-restore'))
        print('PasoFi scheduled', args.kind, 'passed.')
    except Exception:
        sys.exit('PasoFi scheduled check failed. Review the retained database, protected repository and owned restore resources.')
