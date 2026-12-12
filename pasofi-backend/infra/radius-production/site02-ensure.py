#!/usr/bin/env python3
"""Check and, if necessary, start the standalone Goromonzi (site-02) RADIUS containers.

Docker cannot publish UDP 1812/1813 on the site-02 tunnel address until
wg-quick@pfi-site02 has created it, so a container started by the daemon at
boot can exit with a bind error. This oneshot runs after the guarded tunnel and
starts only the two reviewed site-02 containers. It never recreates, removes or
reconfigures a container and never touches the Kuwadzana (site-01) project.
"""
import json
import os
import subprocess
import sys
import time
from pathlib import Path

PROJECT = 'pasofi-radius-site02'
RADIUS = f'{PROJECT}-radius-site02-1'
AUTHORITY = f'{PROJECT}-radius-api-site02-1'
SITE01_BIND = '10.77.254.1'
SITE02_BIND = '10.77.254.4'
RADIUS_PORTS = (1812, 1813)
FREERADIUS_IMAGE = 'sha256:9e860a6d14ecbccc97448da1d0c5dd15b5e7e6b64777cea21b57e832187a2057'
# Same reviewed network image as the running Kuwadzana authority. Override only
# through the installed unit's environment after reviewing a new release.
NETWORK_IMAGE = os.environ.get('PASOFI_RADIUS_SITE02_NETWORK_IMAGE_ID', 'sha256:90eb0b01ceb667dc0b259a760f0730d559ed4f321c6f0b28e50963cfd0fea735')
EXPECTED = {RADIUS: FREERADIUS_IMAGE, AUTHORITY: NETWORK_IMAGE}
PORTS = {f'{port}/udp': [{'HostIp': SITE02_BIND, 'HostPort': str(port)}] for port in RADIUS_PORTS}
NETWORKS = {
    RADIUS: {f'{PROJECT}_radius_ingress', f'{PROJECT}_radius_transport'},
    AUTHORITY: {'pamofi-production_database', f'{PROJECT}_radius_transport', 'pamofi-production_services'},
}
MATERIAL_DIR = Path('/etc/pamofi/site02/radius')
SECRET_DIR = Path('/home/ubuntu/pamofi/production/secrets')
PROJECT_DIR = Path('/etc/pamofi/site02/project')
MOUNTS = {
    RADIUS: {
        '/opt/pamofi-radius/entrypoint.sh': PROJECT_DIR / 'entrypoint.sh',
        '/opt/etc/raddb/sites-enabled/default': PROJECT_DIR / 'default.conf',
        '/opt/etc/raddb/mods-enabled/rest': PROJECT_DIR / 'rest.conf',
        '/opt/etc/raddb/clients.conf': MATERIAL_DIR / 'clients.conf',
        **{'/run/secrets/' + x: MATERIAL_DIR / x for x in ('radius_ca', 'radius_client_cert', 'radius_client_key', 'radius_bind_ip')},
    },
    AUTHORITY: {
        '/opt/pamofi-radius/start-authority.mjs': PROJECT_DIR / 'start-authority.mjs',
        **{'/run/secrets/' + x: MATERIAL_DIR / x for x in ('radius_ca', 'radius_server_cert', 'radius_server_key', 'radius_client_fingerprint')},
        **{'/run/secrets/' + x: SECRET_DIR / x for x in ('network_runtime_url', 'internal_network_secret', 'internal_ca')},
    },
}
UNITS = ('pamofi-site02-guard.service', 'wg-quick@pfi-site02.service')
WILDCARDS = ('0.0.0.0:', '*:', '[::]:')


def validate_definition(name, obj):
    if obj.get('Name') != '/' + name or obj.get('Image') != EXPECTED[name]:
        raise ValueError('Unexpected container identity')
    labels = obj.get('Config', {}).get('Labels') or {}
    if labels.get('com.docker.compose.project') != PROJECT:
        raise ValueError('Container is not part of the site-02 project')
    host = obj.get('HostConfig', {})
    if host.get('RestartPolicy', {}).get('Name') != 'unless-stopped' or host.get('NetworkMode') == 'host':
        raise ValueError('Unexpected container runtime')
    if (host.get('PortBindings') or {}) != (PORTS if name == RADIUS else {}):
        raise ValueError('Unexpected RADIUS port bindings')
    if set(obj.get('NetworkSettings', {}).get('Networks', {})) != NETWORKS[name]:
        raise ValueError('Unexpected RADIUS networks')
    mounts = obj.get('Mounts', [])
    if len(mounts) != len(MOUNTS[name]) or any(m.get('RW') is not False for m in mounts):
        raise ValueError('Unexpected RADIUS mounts')
    if {m.get('Destination'): m.get('Source') for m in mounts} != {k: str(v) for k, v in MOUNTS[name].items()}:
        raise ValueError('Unexpected RADIUS mount sources')
    env = obj.get('Config', {}).get('Env', [])

    def exact_setting(key, value):
        return [item for item in env if isinstance(item, str) and item.startswith(key + '=')] == [key + '=' + value]

    if not exact_setting('PAMOFI_RADIUS_QUALIFIED', 'true'):
        raise ValueError('Site-02 RADIUS transport is not qualified')
    if name == RADIUS and not exact_setting('PAMOFI_RADIUS_TUNNEL_IP', SITE02_BIND):
        raise ValueError('Unexpected tunnel binding')


def validate_listeners(output):
    """Require exactly the site-02 pair on its tunnel address and no wildcard RADIUS listener."""
    addresses = [fields[3] for line in output.splitlines() if len(fields := line.split()) >= 4]
    observed = set(addresses)
    site01 = {f'{SITE01_BIND}:{port}' for port in RADIUS_PORTS}
    site02 = {f'{SITE02_BIND}:{port}' for port in RADIUS_PORTS}
    if len(addresses) != len(observed) or any(a.startswith(WILDCARDS) for a in observed):
        raise ValueError('Unexpected live RADIUS listeners')
    if not site02 <= observed or not observed <= site01 | site02:
        raise ValueError('Unexpected live RADIUS listeners')


def run(args):
    return subprocess.run(args, check=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True).stdout


def inspect(name):
    data = json.loads(run(['docker', 'inspect', name]))
    if len(data) != 1:
        raise ValueError('Unexpected container count')
    validate_definition(name, data[0])
    return data[0]


def main():
    if os.geteuid() != 0 or sys.argv[1:] != ['ensure']:
        raise ValueError('Run as root with the ensure argument')
    for unit in UNITS:
        run(['systemctl', 'is-active', '--quiet', unit])
    for cert in ('radius_ca', 'radius_client_cert', 'radius_server_cert'):
        run(['openssl', 'x509', '-in', str(MATERIAL_DIR / cert), '-noout', '-checkend', '2592000'])
    # Validate both stored definitions before starting anything.
    authority = inspect(AUTHORITY)
    radius = inspect(RADIUS)
    if not authority['State']['Running']:
        run(['docker', 'start', AUTHORITY])
    for _ in range(60):
        authority = inspect(AUTHORITY)
        if authority['State'].get('Health', {}).get('Status') == 'healthy':
            break
        time.sleep(1)
    else:
        raise ValueError('Site-02 RADIUS authority is not healthy')
    if not radius['State']['Running']:
        run(['docker', 'start', RADIUS])
    radius = inspect(RADIUS)
    if not radius['State']['Running'] or radius['State'].get('Restarting'):
        raise ValueError('Site-02 RADIUS is not running')
    validate_listeners(run(['ss', '-H', '-lun', '( sport = :1812 or sport = :1813 )']))
    print('Site-02 RADIUS containers and tunnel bindings are ready; NAS and customer eligibility are checked separately.')


if __name__ == '__main__':
    try:
        main()
    except Exception as exc:
        print('PasoFi site-02 RADIUS readiness failed (' + type(exc).__name__ + ').', file=sys.stderr)
        sys.exit(1)
