#!/usr/bin/python3
"""Wait until the public DNS shows every value that the certificate authority will look for.

The folder holds one file for each host name with its value. Two public resolvers must show
it, so a missing alias or a closed port is found here and not counted as a failed check by
the authority. A resolver remembers for up to half an hour that a name does not exist. With
--zone, for records that a person adds, the zone's own servers are therefore asked first.
"""
import argparse
import concurrent.futures
import json
import pathlib
import random
import socket
import struct
import sys
import time
import urllib.parse
import urllib.request

RESOLVERS = ('https://cloudflare-dns.com/dns-query', 'https://dns.google/resolve')
PORT, PAUSE = 53, 5
NS, CNAME, TXT = 2, 5, 16


def resolve(resolver, name, kind):
    """The answers of one public resolver, or nothing while it cannot say."""
    request = urllib.request.Request(resolver + '?' + urllib.parse.urlencode({'name': name, 'type': kind}), headers={'Accept': 'application/dns-json'})
    try:
        with urllib.request.urlopen(request, timeout=10) as answer:
            found = json.loads(answer.read(65536)).get('Answer', [])
        return [entry['data'].strip('"') for entry in found if entry['type'] == kind]
    except (OSError, ValueError, KeyError, TypeError, AttributeError):
        return []


def ask(server, name, kind):
    """The raw answer of one name server. The value in it is random, so finding it is enough."""
    ident = random.randrange(65536)
    question = struct.pack('!6H', ident, 0, 1, 0, 0, 0) + b''.join(bytes([len(part)]) + part.encode('ascii') for part in name.split('.')) + b'\0' + struct.pack('!HH', kind, 1)
    try:
        with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as udp:
            udp.settimeout(5)
            udp.connect((socket.gethostbyname(server.rstrip('.')), PORT))
            udp.send(question)
            answer = udp.recv(4096)
        return answer if answer[:2] == question[:2] else b''
    except OSError:
        return b''


def wait(seen, places, values, end):
    """Look for every value at every place until all are seen. Returns what is still missing."""
    missing = [(place, host, value) for place in places for host, value in values]
    with concurrent.futures.ThreadPoolExecutor(8) as pool:
        while missing:
            found = list(pool.map(lambda one: seen(*one), missing))
            missing = [one for one, there in zip(missing, found) if not there]
            if not missing or time.monotonic() > end:
                break
            time.sleep(PAUSE)
    return missing


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--seconds', type=int, required=True)
    parser.add_argument('--zone', help='ask the name servers of this zone first')
    parser.add_argument('folder', type=pathlib.Path)
    options = parser.parse_args()
    end = time.monotonic() + options.seconds
    values = [(file.name, value) for file in sorted(options.folder.iterdir()) for value in file.read_text('ascii').split()]
    if not values:
        sys.exit('There is no value to look for')
    name = '_acme-challenge.{}'.format
    if options.zone:
        servers = next(filter(None, (resolve(resolver, options.zone, NS) for resolver in RESOLVERS)), [])
        if not servers:
            sys.exit('The name servers of ' + options.zone + ' are unknown')
        missing = wait(lambda server, host, value: value.encode('ascii') in ask(server, name(host), TXT), servers, values, end)
        if missing:
            sys.exit('\n'.join(sorted({'Not in the DNS: the value for ' + name(host) for _, host, _ in missing})))
        end = max(end, time.monotonic() + 120)
    missing = wait(lambda resolver, host, value: value in resolve(resolver, name(host), TXT), RESOLVERS, values, end)
    for resolver, host, _ in missing:
        alias = resolve(resolver, name(host), CNAME)
        print('Not public at', urllib.parse.urlsplit(resolver).hostname + ':', name(host), 'leads to ' + alias[0] + ', which does not answer with the value' if alias else 'has no alias', file=sys.stderr)
    sys.exit(1 if missing else 0)


if __name__ == '__main__':
    main()
