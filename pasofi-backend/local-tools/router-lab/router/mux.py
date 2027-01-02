#!/usr/bin/env python3
"""A browser's network, from inside a phone. Runs in the phone's namespace and carries any
number of connections over its own input and output, so no port is opened anywhere.
Frame: id(4) kind(1) length(4) data.  kind: O open "host port", D data, E end, C close."""
import asyncio, struct, sys
async def main():
    loop = asyncio.get_running_loop(); r = asyncio.StreamReader(limit=1 << 22)
    await loop.connect_read_pipe(lambda: asyncio.StreamReaderProtocol(r), sys.stdin)
    t, p = await loop.connect_write_pipe(asyncio.streams.FlowControlMixin, sys.stdout); out = asyncio.StreamWriter(t, p, None, loop)
    streams = {}
    def send(i, kind, data=b''): out.write(struct.pack('>IcI', i, kind, len(data)) + data)
    async def run(i, host, port, queue):
        w = None
        try:
            rd, w = await asyncio.wait_for(asyncio.open_connection(host, port, family=2), 20); send(i, b'O')
            async def up():
                while (data := await queue.get()) is not None: w.write(data); await w.drain()
                if w.can_write_eof(): w.write_eof()
            task = asyncio.ensure_future(up())
            while data := await rd.read(32768): send(i, b'D', data); await out.drain()
            task.cancel()
        except (OSError, asyncio.TimeoutError, ValueError) as e: print(type(e).__name__, host, port, file=sys.stderr, flush=True)
        finally:
            send(i, b'C'); streams.pop(i, None)
            if w: w.close()
    while True:
        try: i, kind, n = struct.unpack('>IcI', await r.readexactly(9)); data = await r.readexactly(n) if n else b''
        except asyncio.IncompleteReadError: return
        if kind == b'O':
            host, port = data.decode().rsplit(' ', 1); queue = asyncio.Queue(); streams[i] = (queue, asyncio.ensure_future(run(i, host, int(port), queue)))
        elif i in streams:
            if kind == b'D': streams[i][0].put_nowait(data)
            elif kind == b'E': streams[i][0].put_nowait(None)
            elif kind == b'C': streams[i][1].cancel()
asyncio.run(main())
