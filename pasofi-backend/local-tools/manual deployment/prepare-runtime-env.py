#!/usr/bin/env python3
"""Prepare private Compose input for an existing PasoFi installation without running Docker."""
import argparse
import os
from pathlib import Path
import re
import stat
import tempfile


LEGACY_PREFIX = 'PAMOFI_'
PREFIX = 'PASOFI_'
NAMES = {'pamofi', 'pasofi'}
ASSIGNMENT = re.compile(r'^([ \t]*(?:export[ \t]+)?)([A-Za-z_][A-Za-z0-9_]*)([ \t]*=[ \t]*)(.*)$')


def convert(text, project, volume, cluster_id, role_prefix, stanza, cutover_from_project=None):
    if not re.fullmatch(r'[a-z0-9][a-z0-9_-]*', project) or not re.fullmatch(r'[a-zA-Z0-9][a-zA-Z0-9_.-]*', volume):
        raise ValueError('Invalid observed Compose project or Docker volume name.')
    if not re.fullmatch(r'[0-9]{10,20}', cluster_id) or role_prefix not in NAMES or stanza not in NAMES:
        raise ValueError('Invalid retained cluster identifier, catalog prefix or backup stanza.')
    required = {'COMPOSE_PROJECT_NAME': project, 'PASOFI_DATABASE_VOLUME': volume,
                'PASOFI_ROLE_PREFIX': role_prefix, 'PASOFI_BACKUP_STANZA': stanza,
                'PASOFI_INSTALL_MODE': 'upgrade', 'PASOFI_EXPECTED_SYSTEM_ID': cluster_id}
    if cutover_from_project is not None and (not re.fullmatch(r'[a-z0-9][a-z0-9_-]*', cutover_from_project)
                                             or cutover_from_project == project):
        raise ValueError('Specify distinct, observed source and target projects for a staged cutover.')
    result, seen = [], set()
    for number, line in enumerate(text.splitlines(), 1):
        if not line.strip() or line.lstrip().startswith('#'):
            result.append(line)
            continue
        match = ASSIGNMENT.fullmatch(line)
        if not match:
            raise ValueError(f'Unsupported dotenv syntax at line {number}; migrate this record manually.')
        indent, old_key, equals, value = match.groups()
        key = PREFIX + old_key[len(LEGACY_PREFIX):] if old_key.startswith(LEGACY_PREFIX) else old_key
        if key in seen:
            raise ValueError(f'Duplicate setting after rename at line {number}.')
        seen.add(key)
        if value.lstrip().startswith(('"', "'")) and not re.fullmatch(r'''(?:"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*')(?:\s*#.*)?\s*''', value.lstrip()):
            raise ValueError(f'Unsupported multiline or quoted value at line {number}; migrate manually.')
        if re.search(r'\$\{?PAMOFI_[A-Za-z0-9_]+', value) or value.endswith('\\'):
            raise ValueError(f'Review the variable reference or continuation at line {number}.')
        if key in required:
            # Never silently change which project, existing volume, catalog or backup history an input selects.
            expected = required[key]
            literal = re.fullmatch(r'''(?:"([A-Za-z0-9_.-]+)"|'([A-Za-z0-9_.-]+)'|([A-Za-z0-9_.-]+))(?:\s+#.*)?\s*''', value)
            previous = next((x for x in literal.groups() if x is not None), None) if literal else None
            if key == 'COMPOSE_PROJECT_NAME' and cutover_from_project is not None and previous == cutover_from_project:
                value = value[:literal.start(literal.lastindex)] + project + value[literal.end(literal.lastindex):]
            elif previous != expected:
                raise ValueError(f'An existing binding differs from the verified upgrade selection at line {number}.')
        result.append(indent + key + equals + value)
    result.extend(f'{key}={value}' for key, value in required.items() if key not in seen)
    return '\n'.join(result) + '\n'


def prepare(source, destination, **bindings):
    fd = os.open(source, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(fd, 'r', encoding='utf-8', newline='') as handle:
        info = os.fstat(handle.fileno())
        if not stat.S_ISREG(info.st_mode) or info.st_mode & 0o077 or info.st_size > 1024 * 1024:
            raise ValueError('Expected a private, bounded regular dotenv file.')
        result = convert(handle.read(), **bindings)
    # Install only the complete private file. Never overwrite an existing destination or follow its symlink.
    with tempfile.NamedTemporaryFile(mode='w', encoding='utf-8', dir=destination.parent, delete=False) as out:
        temp = out.name
        try:
            out.write(result)
            out.flush()
            os.fsync(out.fileno())
            os.link(temp, destination)
        finally:
            os.unlink(temp)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('source', type=Path)
    parser.add_argument('destination', type=Path)
    parser.add_argument('--project', required=True, help='Target Compose project verified for this staged configuration')
    parser.add_argument('--cutover-from-project', help='Observed incumbent project when staging a separately named replacement')
    parser.add_argument('--volume', required=True, help='Actual named volume mounted on the existing PostgreSQL container')
    parser.add_argument('--cluster-id', required=True, help='Independently retained PostgreSQL system identifier')
    parser.add_argument('--role-prefix', required=True, choices=sorted(NAMES))
    parser.add_argument('--stanza', required=True, choices=sorted(NAMES))
    args = parser.parse_args()
    try:
        prepare(**vars(args))
    except (OSError, UnicodeError, ValueError) as error:
        parser.exit(1, f'Input preparation failed: {error}\n' if isinstance(error, ValueError) and not isinstance(error, UnicodeError) else 'Input preparation failed; check file paths, access and encoding.\n')
    print('Prepared private upgrade settings. Verify the retained volume with preflight-production-volume.sh before use.')
