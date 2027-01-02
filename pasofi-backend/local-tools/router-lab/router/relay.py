#!/usr/bin/env python3
"""Connects the virtual router's outside with the real services in the other containers.
relay.py GATEWAY CONTROL : GATEWAY is the address of PasoFi's gateway, CONTROL this container's
address on the router-control network. It only copies bytes and ends TLS nowhere."""
import asyncio, sys, json, time
GATEWAY, CONTROL = sys.argv[1:3]
TCP = [((GATEWAY, 443), ('gateway', 443)), ((GATEWAY, 80), ('gateway', 80)), (('198.51.100.30', 443), ('website', 443)), (('198.51.100.30', 80), ('website', 80)),
       ((CONTROL, 443), ('10.99.0.2', 443))]
UDP = [(('10.99.0.1', 1812), ('radius', 1812)), (('10.99.0.1', 1813), ('radius', 1813))]
async def pump(r, w):
    try:
        while data := await r.read(65536):
            w.write(data); await w.drain()
    except (OSError, asyncio.CancelledError): pass
    finally:
        try: w.close()
        except OSError: pass
def tcp(target):
    async def serve(r, w):
        try: r2, w2 = await asyncio.wait_for(asyncio.open_connection(*target), 5)
        except (OSError, asyncio.TimeoutError): w.close(); return
        await asyncio.gather(pump(r, w2), pump(r2, w))
    return serve
# The tester's own record of every RADIUS packet, apart from all of PasoFi's books.
CODES = {1: 'ask', 2: 'accept', 3: 'refuse', 4: 'account', 5: 'ack'}
NUM = {40: 'status', 42: 'in', 43: 'out', 52: 'inG', 53: 'outG', 46: 'time', 49: 'cause', 27: 'timeout'}
TEXT = {1: 'user', 18: 'words', 31: 'mac', 44: 'session', 25: 'class'}
log = open('/run/radius.log', 'a', buffering=1)
def note(data):
    try:
        r = {'t': round(time.time(), 3), 'k': CODES.get(data[0], data[0]), 'id': data[1]}; i = 20
        while i + 2 <= len(data):
            t, l = data[i], data[i + 1]; v = data[i + 2:i + l]
            if l < 2: break
            if t in NUM: r[NUM[t]] = int.from_bytes(v, 'big')
            elif t in TEXT: r[TEXT[t]] = v.decode('utf8', 'replace')
            elif t == 26 and v[:4] == b'\x00\x00\x3a\x8c' and v[4] in (17, 18): r['limit' if v[4] == 17 else 'limitG'] = int.from_bytes(v[6:10], 'big')
            i += l
        log.write(json.dumps(r) + '\n')
    except Exception as e: log.write(json.dumps({'error': repr(e)}) + '\n')
class Back(asyncio.DatagramProtocol):
    def __init__(self, front, client): self.front, self.client = front, client
    def datagram_received(self, data, _): note(data); self.front.sendto(data, self.client)
    def error_received(self, e): pass
class Front(asyncio.DatagramProtocol):
    """One socket behind for every port of the router, so that answers find their way back."""
    def __init__(self, target): self.target, self.backs = target, {}
    def connection_made(self, t): self.t = t
    def datagram_received(self, data, client): note(data); asyncio.ensure_future(self.pass_on(data, client))
    async def pass_on(self, data, client):
        loop = asyncio.get_running_loop(); old = self.backs.get(client)
        try:
            # The name is looked up again each time: a replaced FreeRADIUS has a new address.
            info = await loop.getaddrinfo(*self.target, family=2, type=2)
            address = info[0][4]
            if not old or old[1] != address:
                if old: old[0].close()
                t, _ = await loop.create_datagram_endpoint(lambda: Back(self.t, client), remote_addr=address); self.backs[client] = old = (t, address)
            old[0].sendto(data)
        except OSError: pass
async def main():
    loop = asyncio.get_running_loop()
    for (at, target) in TCP: await asyncio.start_server(tcp(target), *at)
    for (at, target) in UDP: await loop.create_datagram_endpoint(lambda target=target: Front(target), local_addr=at)
    print('relays ready', flush=True); await asyncio.Event().wait()
asyncio.run(main())
