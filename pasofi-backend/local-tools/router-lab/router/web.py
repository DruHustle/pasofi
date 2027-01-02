#!/usr/bin/env python3
"""The made-up internet: one page for every name."""
import http.server, ssl, subprocess, threading, os
class H(http.server.BaseHTTPRequestHandler):
    protocol_version = 'HTTP/1.1'
    def log_message(self, *a): pass
    def send(self, code, body=b'', kind='text/html'):
        self.send_response(code); self.send_header('content-type', kind); self.send_header('content-length', str(len(body))); self.end_headers()
        if self.command != 'HEAD': self.wfile.write(body)
    def do_GET(self):
        if self.path == '/generate_204': return self.send(204)
        if 'hotspot-detect' in self.path: return self.send(200, b'<HTML><HEAD><TITLE>Success</TITLE></HEAD><BODY>Success</BODY></HTML>')
        if self.path.startswith('/bytes/'):
            n = min(int(self.path.split('/')[2]), 50_000_000); return self.send(200, os.urandom(n), 'application/octet-stream')
        self.send(200, b'<h1>INTERNET OK</h1>')
    do_HEAD = do_GET
    def do_POST(self):
        n = int(self.headers.get('content-length') or 0); self.rfile.read(n); self.send(200, b'ok')
if not os.path.exists('/tmp/web.pem'):
    subprocess.run('openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -days 30 -subj /CN=lab -keyout /tmp/web.key -out /tmp/web.pem', shell=True, check=True, capture_output=True)
def serve(ip, port):
    s = http.server.ThreadingHTTPServer((ip, port), H); s.daemon_threads = True
    if port == 443:
        c = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER); c.load_cert_chain('/tmp/web.pem', '/tmp/web.key'); s.socket = c.wrap_socket(s.socket, server_side=True, do_handshake_on_connect=False)
    s.serve_forever()
for port in (80, 443): threading.Thread(target=serve, args=('198.51.100.10', port)).start()
