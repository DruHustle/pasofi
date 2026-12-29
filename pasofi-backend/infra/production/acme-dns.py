#!/usr/bin/python3
"""Answer the certificate authority's DNS check for the names the gateway serves itself.

The public DNS of these names leads to their web host, so the usual check over port 80
cannot reach this server. Instead `_acme-challenge.<name>` is an alias into one small
zone that is delegated to this server. This program answers for that zone only, only
while a certificate is being issued, and holds no credential for the company's DNS.
"""
import argparse
import ipaddress
import pathlib
import re
import signal
import socketserver
import struct
import sys
import threading
import time

A, NS, SOA, TXT, OPT, ANY = 1, 2, 6, 16, 41, 255
NOERROR, FORMERR, NXDOMAIN, NOTIMP, REFUSED = 0, 1, 3, 4, 5
TTL = 5
HOST = re.compile(r'(?=.{4,200}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,}')
VALUE = re.compile(r'[A-Za-z0-9_-]{43}')


def label(host, parent):
    """pasofi.mobile.onesa.eu -> pasofi-mobile: one label, so no name in between needs an answer."""
    if host == parent:
        return 'apex'
    if not HOST.fullmatch(host) or not host.endswith('.' + parent):
        raise ValueError('unexpected host name')
    return host[:-len(parent) - 1].replace('.', '-')


def encode(name):
    return b''.join(bytes([len(part)]) + part.encode('ascii') for part in name.split('.')) + b'\0'


class Zone:
    def __init__(self, zone, server, hosts, folder):
        parent = zone.split('.', 1)[1]
        if not HOST.fullmatch(zone) or not HOST.fullmatch(server) or not hosts:
            raise ValueError('unexpected zone')
        self.zone, self.folder = zone, pathlib.Path(folder)
        self.hosts = {label(host, parent) + '.' + zone: host for host in hosts}
        if len(self.hosts) != len(hosts):
            raise ValueError('two host names share one label')
        self.ns = encode(server)
        self.soa = self.ns + encode('hostmaster.' + parent) + struct.pack('!5I', 1, 3600, 600, 86400, TTL)

    def values(self, host):
        """Values are read for every question: the check starts right after they are written."""
        try:
            lines = (self.folder / host).read_text('ascii').split()
        except (OSError, UnicodeDecodeError):
            return []
        return [line for line in lines[:4] if VALUE.fullmatch(line)]

    def answer(self, packet):
        """The reply for one question, or None where no reply is due."""
        if len(packet) < 12:
            return None
        ident, flags, questions, answers, authorities, extras = struct.unpack('!6H', packet[:12])
        if flags & 0x8000:
            return None
        def reply(code, question=b'', records=(), authority=(), edns=False):
            head = 0x8400 if code in (NOERROR, NXDOMAIN) else 0x8000
            opt = b'\0' + struct.pack('!HHIH', OPT, 1232, 0, 0) if edns else b''
            return (struct.pack('!6H', ident, head | (flags & 0x7900) | code, 1 if question else 0, len(records), len(authority), 1 if edns else 0)
                    + question + b''.join(records) + b''.join(authority) + opt)
        if flags & 0x7800:
            return reply(NOTIMP)
        if questions != 1 or answers or authorities:
            return reply(FORMERR)
        parts, at = [], 12
        while True:
            if at >= len(packet) or packet[at] > 63 or at + 1 + packet[at] > len(packet):
                return reply(FORMERR)
            size = packet[at]
            at += 1
            if not size:
                break
            parts.append(packet[at:at + size])
            at += size
        if at + 4 > len(packet) or at - 12 > 255:
            return reply(FORMERR)
        kind, network = struct.unpack('!HH', packet[at:at + 4])
        question, rest = packet[12:at + 4], packet[at + 4:]
        edns = extras > 0 and rest[:3] == b'\0' + struct.pack('!H', OPT)
        try:
            name = b'.'.join(parts).decode('ascii').lower()
        except UnicodeDecodeError:
            return reply(REFUSED, question, edns=edns)
        if network != 1 or (name != self.zone and not name.endswith('.' + self.zone)):
            return reply(REFUSED, question, edns=edns)
        # The answer's name points back at the question, so its spelling is repeated exactly.
        def record(kind, data, owner=b'\xc0\x0c'):
            return owner + struct.pack('!HHIH', kind, 1, TTL, len(data)) + data
        none = (record(SOA, self.soa, encode(self.zone)),)
        if name == self.zone:
            found = {NS: [record(NS, self.ns)], SOA: [record(SOA, self.soa)]}.get(kind, [])
        elif name in self.hosts:
            found = [record(TXT, bytes([len(v)]) + v.encode('ascii')) for v in self.values(self.hosts[name])] if kind in (TXT, ANY) else []
        else:
            return reply(NXDOMAIN, question, authority=none, edns=edns)
        return reply(NOERROR, question, found, () if found else none, edns)


class Tcp(socketserver.TCPServer):
    allow_reuse_address = True


def servers(zone, address, port):
    class OverUdp(socketserver.BaseRequestHandler):
        def handle(self):
            data, sock = self.request
            out = zone.answer(data)
            if out:
                sock.sendto(out, self.client_address)

    class OverTcp(socketserver.BaseRequestHandler):
        def handle(self):
            # One question in three seconds altogether, so a slow visitor cannot hold the others up.
            data, end = b'', time.monotonic() + 3
            try:
                while len(data) < 2 or len(data) < 2 + min(struct.unpack('!H', data[:2])[0], 512):
                    self.request.settimeout(max(end - time.monotonic(), 0.01))
                    part = self.request.recv(514 - len(data))
                    if not part:
                        return
                    data += part
                out = zone.answer(data[2:])
                if out:
                    self.request.sendall(struct.pack('!H', len(out)) + out)
            except OSError:
                pass

    # Without address reuse this fails if any other program already answers on the port.
    udp = socketserver.UDPServer((address, port), OverUdp)
    try:
        tcp = Tcp((address, udp.server_address[1]), OverTcp)
    except OSError:
        udp.server_close()
        raise
    return udp, tcp


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--address', required=True)
    parser.add_argument('--port', type=int, default=53)
    parser.add_argument('--zone', required=True)
    parser.add_argument('--server', required=True)
    parser.add_argument('--values', required=True, help='folder with one file for each host name; without it the program stops')
    parser.add_argument('--seconds', type=int, default=900, help='stop by itself after this time')
    parser.add_argument('host', nargs='+')
    options = parser.parse_args()
    address = str(ipaddress.IPv4Address(options.address))
    # The threads end with the program, whatever they are doing.
    pair = servers(Zone(options.zone, options.server, options.host, options.values), address, options.port)
    done = threading.Event()
    for name in (signal.SIGTERM, signal.SIGINT):
        signal.signal(name, lambda *_: done.set())
    for server in pair:
        threading.Thread(target=server.serve_forever, kwargs={'poll_interval': 0.2}, daemon=True).start()
    print('ready', flush=True)
    # The folder goes away with the run that needs the answers.
    end = time.monotonic() + options.seconds
    while time.monotonic() < end and pathlib.Path(options.values).is_dir() and not done.wait(0.5):
        pass


if __name__ == '__main__':
    main()
