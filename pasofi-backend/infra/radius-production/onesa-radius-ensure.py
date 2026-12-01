#!/usr/bin/env python3
"""Check and, if necessary, start the two reviewed Onesa RADIUS containers."""
import hashlib
import json
import os
import re
import stat
import subprocess
import sys
import time
from pathlib import Path

RADIUS='pasofi-production-radius-1'
AUTHORITY='pasofi-production-radius-api-1'
PORTS={'1812/udp':[{'HostIp':'10.77.254.1','HostPort':'1812'}],'1813/udp':[{'HostIp':'10.77.254.1','HostPort':'1813'}]}
NETWORKS={RADIUS:{'pasofi-production_radius_ingress','pasofi-production_radius_transport'},AUTHORITY:{'pasofi-production_database','pasofi-production_radius_transport','pasofi-production_services'}}
CERT_DIR=Path('/home/ubuntu/pasofi/production/radius-preparation-20261103/site01')
SECRET_DIR=Path('/home/ubuntu/pasofi/production/secrets')
PIN_FILE = Path('/etc/pasofi/radius-runtime.json')
CODE_BINDS = {
    RADIUS: {'/opt/pasofi-radius/entrypoint.sh': 'entrypoint.sh', '/opt/etc/raddb/sites-enabled/default': 'default.conf',
             '/opt/etc/raddb/mods-enabled/rest': 'rest.conf'},
    AUTHORITY: {'/opt/pasofi-radius/start-authority.mjs': 'start-authority.mjs'},
}
SECRET_BINDS = {
    RADIUS: {'/opt/etc/raddb/clients.conf': CERT_DIR/'clients.conf',
             **{'/run/secrets/'+x: CERT_DIR/x for x in ('radius_ca','radius_client_cert','radius_client_key','radius_bind_ip')}},
    AUTHORITY: {**{'/run/secrets/'+x: CERT_DIR/x for x in ('radius_ca','radius_server_cert','radius_server_key','radius_client_fingerprint')},
                **{'/run/secrets/'+x: SECRET_DIR/x for x in ('network_runtime_url','internal_network_secret','internal_ca')}},
}


def validate_pins(record):
    if not isinstance(record, dict) or set(record) != set(CODE_BINDS):
        raise ValueError('Both reviewed RADIUS services are required')
    for name, row in record.items():
        if not isinstance(row, dict) or set(row) != {'image', 'source_dir', 'sha256'} or not re.fullmatch(r'sha256:[0-9a-f]{64}', row['image']):
            raise ValueError('An exact image ID is required for each service')
        directory = Path(row['source_dir'])
        if not directory.is_absolute() or str(directory) != row['source_dir'] or directory.resolve(strict=True) != directory:
            raise ValueError('Expected an absolute release directory without symlinks')
        if not isinstance(row['sha256'], dict) or set(row['sha256']) != set(CODE_BINDS[name].values()):
            raise ValueError('Expected exact file digest set for the selected release')
        for filename, digest in row['sha256'].items():
            file = directory / filename
            if (not re.fullmatch(r'[0-9a-f]{64}', digest) or file.is_symlink() or not file.is_file()
                    or file.stat().st_size > 1024 * 1024 or hashlib.sha256(file.read_bytes()).hexdigest() != digest):
                raise ValueError('Published RADIUS configuration differs from its reviewed digest')
    return record


def load_pins():
    fd = os.open(PIN_FILE, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(fd, 'rb') as handle:
        meta = os.fstat(handle.fileno())
        if (PIN_FILE.parent.resolve(strict=True) != PIN_FILE.parent or not stat.S_ISREG(meta.st_mode)
                or meta.st_uid != 0 or meta.st_mode & 0o022 or not 0 < meta.st_size <= 8192):
            raise ValueError('Expected a bounded, root-owned qualification record')
        return validate_pins(json.loads(handle.read()))


def expected_mounts(name, pins):
    directory = Path(pins[name]['source_dir'])
    return {**SECRET_BINDS[name], **{target: directory/leaf for target, leaf in CODE_BINDS[name].items()}}


def validate_definition(name,obj,pins):
    expected = expected_mounts(name, pins)
    if obj.get('Name')!='/'+name or obj.get('Image')!=pins[name]['image']:raise ValueError('Unexpected container identity')
    host=obj.get('HostConfig',{})
    if host.get('RestartPolicy',{}).get('Name')!='unless-stopped' or host.get('NetworkMode')=='host':raise ValueError('Unexpected container runtime')
    bindings=host.get('PortBindings') or {}
    if bindings!=(PORTS if name==RADIUS else {}):raise ValueError('Unexpected RADIUS port bindings')
    if set(obj.get('NetworkSettings',{}).get('Networks',{}))!=NETWORKS[name]:raise ValueError('Unexpected RADIUS networks')
    mounts=obj.get('Mounts',[])
    if len(mounts)!=len(expected) or any(m.get('RW') is not False for m in mounts):raise ValueError('Unexpected RADIUS mounts')
    if {m.get('Destination'):m.get('Source') for m in mounts}!={k:str(v) for k,v in expected.items()}:raise ValueError('Unexpected RADIUS mount sources')
    env=obj.get('Config',{}).get('Env',[])
    def exact_setting(key,value):
        return [item for item in env if isinstance(item,str) and item.startswith(key+'=')]==[key+'='+value]
    if not exact_setting('PASOFI_RADIUS_QUALIFIED','true'):raise ValueError('RADIUS transport is not qualified')
    if name==RADIUS and not exact_setting('PASOFI_RADIUS_TUNNEL_IP','10.77.254.1'):raise ValueError('Unexpected tunnel binding')

def run(args):
    return subprocess.run(args,check=True,stdout=subprocess.PIPE,stderr=subprocess.PIPE,text=True).stdout

def inspect(name,pins):
    data=json.loads(run(['docker','inspect',name]))
    if len(data)!=1:raise ValueError('Unexpected container count')
    validate_definition(name,data[0],pins)
    return data[0]

def main():
    if os.geteuid()!=0 or sys.argv[1:]!=['ensure']:raise ValueError('Run as root with the ensure argument')
    pins = load_pins()
    for unit in ('pasofi-site01-guard.service','wg-quick@pfi-site01.service'):
        run(['systemctl','is-active','--quiet',unit])
    for cert in ('radius_ca','radius_client_cert','radius_server_cert'):
        run(['openssl','x509','-in',str(CERT_DIR/cert),'-noout','-checkend','2592000'])
    # Validate the stored container definitions before starting anything.
    authority=inspect(AUTHORITY,pins);radius=inspect(RADIUS,pins)
    if not authority['State']['Running']:run(['docker','start',AUTHORITY])
    for _ in range(60):
        authority=inspect(AUTHORITY,pins)
        if authority['State'].get('Health',{}).get('Status')=='healthy':break
        time.sleep(1)
    else:raise ValueError('RADIUS authority is not healthy')
    if not radius['State']['Running']:run(['docker','start',RADIUS])
    radius=inspect(RADIUS,pins)
    if not radius['State']['Running'] or radius['State'].get('Restarting'):raise ValueError('RADIUS is not running')
    lines=run(['ss','-H','-lun','( sport = :1812 or sport = :1813 )']).splitlines()
    addresses=[line.split()[3] for line in lines if len(line.split())>=4]
    if sorted(addresses)!=['10.77.254.1:1812','10.77.254.1:1813']:raise ValueError('Unexpected live RADIUS listeners')
    print('Private RADIUS containers and tunnel bindings are ready; NAS and customer eligibility are checked separately.')

if __name__=='__main__':
    try:main()
    except Exception as exc:
        print('PasoFi RADIUS readiness failed ('+type(exc).__name__+').',file=sys.stderr)
        sys.exit(1)
