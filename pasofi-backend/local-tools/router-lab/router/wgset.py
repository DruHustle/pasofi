"""wgset.py IFACE PRIVKEY_B64 LISTENPORT PEER_PUB_B64 ALLOWED_IP : what "wg set" does, by generic netlink (the image has no wg tool)"""
import base64, socket, struct, sys
ifn, priv, port, pub, ip = sys.argv[1:6]
def attr(t, v): l = 4 + len(v); return struct.pack('=HH', l, t) + v + b'\0' * (-l % 4)
s = socket.socket(socket.AF_NETLINK, socket.SOCK_RAW, 16); s.bind((0, 0))
def call(fam, cmd, ver, body, flags):
    m = struct.pack('=BBH', cmd, ver, 0) + body
    s.send(struct.pack('=IHHII', 16 + len(m), fam, flags | 1, 1, 0) + m); r = s.recv(65536)
    if struct.unpack_from('=H', r, 4)[0] == 2:
        e = struct.unpack_from('=i', r, 16)[0]
        if e: raise OSError(-e, 'netlink')
    return r
r = call(16, 3, 1, attr(2, b'wireguard\0'), 0); o, fam = 20, None
while o < len(r):
    l, t = struct.unpack_from('=HH', r, o)
    if t == 1: fam = struct.unpack_from('=H', r, o + 4)[0]
    o += (l + 3) & ~3
N = 0x8000
allowed = attr(N | 9, attr(N | 0, attr(1, struct.pack('=H', 2)) + attr(2, socket.inet_aton(ip)) + attr(3, b'\x20')))
peer = attr(N | 8, attr(N | 0, attr(1, base64.b64decode(pub)) + allowed))
call(fam, 1, 1, attr(2, ifn.encode() + b'\0') + attr(3, base64.b64decode(priv)) + attr(6, struct.pack('=H', int(port))) + peer, 4); print('wireguard set')
