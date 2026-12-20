#!/usr/bin/env python3
"""Rotate one site's private RADIUS transport certificates in place.

The containers and the ensure jobs pin exact host file paths. This tool keeps
those paths: it prepares replacement files in a new private directory, then
replaces the six runtime files inside the existing material directory after a
private backup. Nothing is restarted here; the runbook restarts exactly the
authority and FreeRADIUS containers of that site. No key, secret or
certificate body is printed.

  status   MATERIAL_DIR [--warn-days=45]
  prepare  MATERIAL_DIR NEW_DIR [--ca-key=FILE] [--ca-days=3650] [--leaf-days=730] [--new-ca]
  install  NEW_DIR MATERIAL_DIR BACKUP_DIR
  rollback BACKUP_DIR MATERIAL_DIR
"""
import argparse
import datetime
import hashlib
import json
import os
import secrets
import shutil
import ssl
import stat
import subprocess
import sys
import tempfile
import time
from pathlib import Path

RUNTIME = ('radius_ca', 'radius_server_cert', 'radius_server_key',
           'radius_client_cert', 'radius_client_key', 'radius_client_fingerprint')
CERTS = ('radius_ca', 'radius_server_cert', 'radius_client_cert')
LEAVES = {
    'server': ('/CN=radius-api', 'CN=radius-api', 'subjectAltName=DNS:radius-api\nextendedKeyUsage=serverAuth\n'),
    'client': ('/CN=pamofi-freeradius', 'CN=pamofi-freeradius', 'extendedKeyUsage=clientAuth\n'),
}
OPENSSL = os.environ.get('PASOFI_OPENSSL', 'openssl')
REPOSITORY = Path(__file__).resolve().parents[3]


class Refusal(Exception):
    pass


def openssl(*args, data=None):
    result = subprocess.run([OPENSSL, *args], input=data, capture_output=True, text=True, timeout=60)
    if result.returncode != 0:
        raise Refusal('openssl ' + args[0] + ' failed')
    return result.stdout


def field(output):
    return output.strip().split('=', 1)[1]


def certificate(path):
    end = field(openssl('x509', '-in', str(path), '-noout', '-enddate'))
    return {
        'subject': field(openssl('x509', '-in', str(path), '-noout', '-subject', '-nameopt', 'RFC2253')),
        'notAfter': end,
        'daysLeft': int((ssl.cert_time_to_seconds(end) - time.time()) // 86400),
    }


def fingerprint(path):
    return field(openssl('x509', '-in', str(path), '-noout', '-fingerprint', '-sha256')).replace(':', '').lower()


def public_key(path, private=False):
    if private:
        return openssl('pkey', '-in', str(path), '-pubout')
    return openssl('x509', '-in', str(path), '-noout', '-pubkey')


def verifies(ca, leaf):
    result = subprocess.run([OPENSSL, 'verify', '-CAfile', str(ca), str(leaf)], capture_output=True, text=True, timeout=60)
    return result.returncode == 0


def regular(path, what):
    try:
        info = path.lstat()
    except FileNotFoundError:
        raise Refusal(what + ' is missing: ' + path.name) from None
    if not stat.S_ISREG(info.st_mode):
        raise Refusal(what + ' must be a regular file, not a link: ' + path.name)
    return info


def material_report(directory, warn_days):
    directory = Path(directory)
    for name in RUNTIME:
        regular(directory / name, 'Runtime file')
    certs = {name: certificate(directory / name) for name in CERTS}
    pinned = (directory / 'radius_client_fingerprint').read_text().strip().lower()
    report = {
        'certificates': certs,
        'fingerprintMatchesClient': pinned == fingerprint(directory / 'radius_client_cert'),
        'chainValid': all(verifies(directory / 'radius_ca', directory / f'radius_{kind}_cert') for kind in LEAVES),
        'keysMatch': all(public_key(directory / f'radius_{kind}_cert') == public_key(directory / f'radius_{kind}_key', True)
                         for kind in LEAVES),
        'warnDays': warn_days,
    }
    report['expiringSoon'] = sorted(name for name, info in certs.items() if info['daysLeft'] < warn_days)
    report['ok'] = (not report['expiringSoon'] and report['fingerprintMatchesClient']
                    and report['chainValid'] and report['keysMatch'])
    return report


def private_new_directory(target):
    target = Path(target)
    if not target.is_absolute():
        raise Refusal('Use an absolute new private directory')
    parent = target.parent.resolve(strict=True)
    resolved = parent / target.name
    if resolved == REPOSITORY or REPOSITORY in resolved.parents:
        raise Refusal('Keep RADIUS private material outside the repository')
    os.mkdir(resolved, 0o700)
    os.chmod(resolved, 0o700)
    return resolved


def write(path, content, mode):
    descriptor = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, mode)
    with os.fdopen(descriptor, 'w') as handle:
        handle.write(content)
    os.chmod(path, mode)


def prepare(material, target, ca_key=None, ca_days=3650, leaf_days=730, new_ca=False):
    material = Path(material)
    if not 1 <= leaf_days <= ca_days <= 3650:
        raise Refusal('Lifetimes must satisfy 1 <= leaf days <= CA days <= 3650')
    before = material_report(material, 0)
    if not (before['fingerprintMatchesClient'] and before['keysMatch']):
        raise Refusal('The current material is inconsistent; inspect it before rotating')
    for kind, (_, subject, _) in LEAVES.items():
        if before['certificates'][f'radius_{kind}_cert']['subject'] != subject:
            raise Refusal('Unexpected current ' + kind + ' certificate subject')
    old_ca = material / 'radius_ca'
    key = Path(ca_key) if ca_key else material / 'radius_ca_key'
    if not new_ca:
        regular(key, 'CA signing key')
        if public_key(key, True) != public_key(old_ca):
            raise Refusal('The CA signing key does not belong to the current CA certificate')
    directory = private_new_directory(target)
    try:
        return prepare_into(material, directory, key, ca_days, leaf_days, new_ca)
    except BaseException:
        shutil.rmtree(directory, ignore_errors=True)
        raise


def prepare_into(material, directory, key, ca_days, leaf_days, new_ca):
    old_ca = material / 'radius_ca'
    work = Path(tempfile.mkdtemp(prefix='.work-', dir=directory))
    try:
        ca_pem = directory / 'radius_ca'
        if new_ca:
            # A different CA key: both sides trust old and new CA during the
            # overlap, so either container can restart first.
            key = directory / 'radius_ca_key'
            stamp = datetime.datetime.now(datetime.timezone.utc).strftime('%Y%m%d')
            openssl('req', '-x509', '-newkey', 'rsa:3072', '-nodes', '-keyout', str(key), '-out', str(work / 'ca'),
                    '-days', str(ca_days), '-subj', f'/CN=PasoFi private RADIUS transport {stamp}')
            os.chmod(key, 0o600)
            write(ca_pem, (work / 'ca').read_text() + old_ca.read_text(), 0o444)
            signing_ca = work / 'ca'
        else:
            # Same key and subject, new validity: every certificate signed by
            # the old CA still verifies, so no restart order is required.
            openssl('x509', '-in', str(old_ca), '-signkey', str(key), '-days', str(ca_days),
                    '-set_serial', '0x' + secrets.token_hex(16), '-out', str(work / 'ca'))
            if public_key(work / 'ca') != public_key(old_ca) or certificate(work / 'ca')['subject'] != certificate(old_ca)['subject']:
                raise Refusal('Re-certified CA does not keep the original key and subject')
            write(ca_pem, (work / 'ca').read_text(), 0o444)
            signing_ca = ca_pem
        for kind, (subject, _, extensions) in LEAVES.items():
            (work / f'{kind}.ext').write_text(extensions)
            openssl('req', '-newkey', 'rsa:2048', '-nodes', '-keyout', str(work / f'{kind}.key'),
                    '-out', str(work / f'{kind}.csr'), '-subj', subject)
            openssl('x509', '-req', '-in', str(work / f'{kind}.csr'), '-CA', str(signing_ca), '-CAkey', str(key),
                    '-set_serial', '0x' + secrets.token_hex(16), '-days', str(leaf_days),
                    '-extfile', str(work / f'{kind}.ext'), '-out', str(work / f'{kind}.crt'))
            # Runtime files are mode 0444 inside the private 0700 directory so
            # the unprivileged containers can read their individual mounts.
            write(directory / f'radius_{kind}_key', (work / f'{kind}.key').read_text(), 0o444)
            write(directory / f'radius_{kind}_cert', (work / f'{kind}.crt').read_text(), 0o444)
        write(directory / 'radius_client_fingerprint', fingerprint(directory / 'radius_client_cert') + '\n', 0o444)
    finally:
        for item in work.iterdir():
            item.unlink()
        work.rmdir()
    after = material_report(directory, 0)
    overlap = all(verifies(ca_pem, material / f'radius_{kind}_cert') for kind in LEAVES)
    if not (after['ok'] and overlap):
        raise Refusal('Prepared material failed its own verification')
    summary = {
        'mode': 'new-ca' if new_ca else 'recertified-ca',
        'preparedAt': datetime.datetime.now(datetime.timezone.utc).isoformat(timespec='seconds'),
        'certificates': after['certificates'],
        'previousClientFingerprint': fingerprint(material / 'radius_client_cert'),
        'clientFingerprint': fingerprint(directory / 'radius_client_cert'),
        'currentLeavesTrustedByNewCa': overlap,
        'newLeavesTrustedByCurrentCa': all(verifies(old_ca, directory / f'radius_{kind}_cert') for kind in LEAVES),
    }
    write(directory / 'rotation.json', json.dumps(summary, indent=2) + '\n', 0o600)
    return summary


def digest(path):
    return hashlib.sha256(Path(path).read_bytes()).hexdigest()


def replace_preserving(source, destination):
    """Atomically replace destination with source's bytes, keeping its owner and mode."""
    info = regular(destination, 'Installed file')
    temporary = destination.with_name('.' + destination.name + '.rotate-' + secrets.token_hex(4))
    descriptor = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
    try:
        with os.fdopen(descriptor, 'wb') as handle:
            handle.write(Path(source).read_bytes())
            handle.flush()
            os.fsync(handle.fileno())
        if os.geteuid() == 0:
            os.chown(temporary, info.st_uid, info.st_gid)
        os.chmod(temporary, stat.S_IMODE(info.st_mode))
        os.replace(temporary, destination)
    except BaseException:
        temporary.unlink(missing_ok=True)
        raise


def install(prepared, material, backup):
    prepared, material = Path(prepared), Path(material)
    if not material_report(prepared, 0)['ok']:
        raise Refusal('Prepared material does not verify; prepare it again')
    # A new CA key (--new-ca) replaces the old one only where the old one is
    # kept beside the runtime files; otherwise it stays in the new directory.
    new_key = (prepared / 'radius_ca_key').exists()
    names = list(RUNTIME) + (['radius_ca_key'] if new_key and (material / 'radius_ca_key').exists() else [])
    for name in names:
        regular(prepared / name, 'Prepared file')
        regular(material / name, 'Installed file')
    backup_dir = private_new_directory(backup)
    manifest = {}
    for name in names:
        info = (material / name).lstat()
        content = (material / name).read_bytes()
        write_mode = stat.S_IMODE(info.st_mode)
        descriptor = os.open(backup_dir / name, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
        with os.fdopen(descriptor, 'wb') as handle:
            handle.write(content)
        manifest[name] = {'sha256': hashlib.sha256(content).hexdigest(), 'mode': oct(write_mode),
                          'uid': info.st_uid, 'gid': info.st_gid}
    write(backup_dir / 'backup.json', json.dumps({'material': str(material), 'files': manifest}, indent=2) + '\n', 0o600)
    for name in names:
        replace_preserving(prepared / name, material / name)
    for name in names:
        if digest(material / name) != digest(prepared / name):
            raise Refusal('Installed file differs after replacement: ' + name)
    kept = ['radius_ca_key'] if new_key and 'radius_ca_key' not in names else []
    return {'installed': names, 'backup': str(backup_dir), 'keptInPreparedDirectory': kept}


def rollback(backup, material):
    backup, material = Path(backup), Path(material)
    record = json.loads((backup / 'backup.json').read_text())
    if Path(record['material']) != material:
        raise Refusal('This backup belongs to a different material directory')
    for name, expected in record['files'].items():
        if digest(backup / name) != expected['sha256']:
            raise Refusal('Backup file changed since it was taken: ' + name)
    for name in record['files']:
        replace_preserving(backup / name, material / name)
    return {'restored': sorted(record['files'])}


def main(argv):
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = parser.add_subparsers(dest='command', required=True)
    status_parser = sub.add_parser('status')
    status_parser.add_argument('material')
    status_parser.add_argument('--warn-days', type=int, default=45)
    prepare_parser = sub.add_parser('prepare')
    prepare_parser.add_argument('material')
    prepare_parser.add_argument('new_dir')
    prepare_parser.add_argument('--ca-key')
    prepare_parser.add_argument('--ca-days', type=int, default=3650)
    prepare_parser.add_argument('--leaf-days', type=int, default=730)
    prepare_parser.add_argument('--new-ca', action='store_true')
    install_parser = sub.add_parser('install')
    install_parser.add_argument('prepared')
    install_parser.add_argument('material')
    install_parser.add_argument('backup')
    rollback_parser = sub.add_parser('rollback')
    rollback_parser.add_argument('backup')
    rollback_parser.add_argument('material')
    args = parser.parse_args(argv)
    if args.command == 'status':
        result = material_report(args.material, args.warn_days)
    elif args.command == 'prepare':
        if args.new_ca and args.ca_key:
            raise Refusal('--new-ca creates its own CA key; do not combine it with --ca-key')
        result = prepare(args.material, args.new_dir, args.ca_key, args.ca_days, args.leaf_days, args.new_ca)
    elif args.command == 'install':
        result = install(args.prepared, args.material, args.backup)
    else:
        result = rollback(args.backup, args.material)
    print(json.dumps(result, indent=2))
    return 0 if result.get('ok', True) else 1


if __name__ == '__main__':
    try:
        sys.exit(main(sys.argv[1:]))
    except (Refusal, OSError, ValueError, subprocess.TimeoutExpired) as error:
        print('rotate-transport: ' + (str(error) if isinstance(error, Refusal) else type(error).__name__), file=sys.stderr)
        sys.exit(1)
