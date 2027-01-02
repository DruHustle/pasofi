#!/usr/bin/env python3
"""A guest without a browser: what PasoFi's Wi-Fi page does, as plain requests from inside a phone.
guest.py N redeem CODE   new guest in this phone (or the one it has), redeems the voucher
guest.py N connect       asks PasoFi for sign-in details and signs in at the router
guest.py N join CODE     both
guest.py N state         what PasoFi says about this guest: bundle and session
guest.py N disconnect    Disconnect, as on the page
guest.py N forget        a browser that has lost its cookie (private window, other browser)
guest.py N api METHOD PATH [JSON]"""
import base64, http.client, json, os, re, ssl, subprocess, sys, time, urllib.parse, uuid
n, what, rest = sys.argv[1], sys.argv[2], sys.argv[3:]
if os.environ.get('IN_PHONE') != n:
    os.environ['IN_PHONE'] = n; os.execvp('ip', ['ip', 'netns', 'exec', 'p' + n, 'python3', *sys.argv])
SITE = os.environ.get('SITE', 'K0'); last = {'K0': ('1', 'a'), 'G0': ('2', 'b')}[SITE]
site, nas = '00000000-0000-4000-8000-00000000000' + last[0], '00000000-0000-4000-8000-00000000000' + last[1]
PORTAL, LOGIN = 'hotspot.pasofi.mobile.onesa.eu', 'login.pasofi.mobile.onesa.eu'; FILE = f'/run/guest-p{n}.json'
tls = ssl.create_default_context(cafile=f'/lab/state/router/{SITE}/ca.crt')
me = json.load(open(FILE)) if os.path.exists(FILE) else {}
def keep(): json.dump(me, open(FILE, 'w'))
def call(host, method, path, body=None, headers={}):
    # A phone that has joined a second ago may have no name service yet. Only the connection is tried again, never a question.
    for left in (2, 1, 0):
        c = http.client.HTTPSConnection(host, timeout=25, context=tls)
        try: c.connect(); break
        except OSError as e:
            if not left: sys.exit(f'phone {n}: no connection to {host.split(".")[0]}, {type(e).__name__} {e}')
            time.sleep(2)
    c.request(method, path, body, {'user-agent': 'Mozilla/5.0 (Linux; Android 14)', **headers}); r = c.getresponse(); return r.status, r.headers, r.read().decode('utf8', 'replace')
def api(method, path, body=None, extra={}):
    h = {'origin': 'https://' + PORTAL, 'accept': 'application/json', **extra}
    if me.get('cookie'): h['cookie'] = me['cookie']
    if body is not None: h['content-type'] = 'application/json'; body = json.dumps(body)
    s, h2, t = call(PORTAL, method, '/portal-api' + path, body, h)
    for c in h2.get_all('set-cookie') or []:
        if c.startswith('__Host-pamofi_session='): me['cookie'] = c.split(';')[0]; keep()
    try: return s, json.loads(t or '{}')
    except ValueError: return s, {'text': t[:200]}
def session():
    if me.get('cookie') and api('GET', '/session')[0] == 200: return
    s, a = api('POST', '/session', {}, {'idempotency-key': base64.urlsafe_b64encode(os.urandom(32)).decode().rstrip('=')})
    if s not in (200, 201): sys.exit(f'phone {n}: no guest session, {s} {a}')
    me['customer'] = a.get('customerId'); me.pop('key', None); keep()
def redeem(code):
    session(); s, a = api('POST', '/v2/vouchers/redeem', {'code': code}); print(f'phone {n}: voucher {"redeemed" if s == 200 else f"refused, {s} {a}"}'); return s == 200
def reopen(code):
    # As the website does when a code is typed in: it opens the guest who holds the bundle, or redeems it.
    session(); s, a = api('POST', '/v2/vouchers/redeem', {'code': code, 'reopen': True})
    if s == 200: me['customer'] = a.get('customerId') or me.get('customer'); keep()
    print(f'phone {n}: code {"opened" if s == 200 else f"refused, {s} {a}"}'); return s == 200
def connect():
    session(); start = time.time(); s, a = api('POST', '/v2/network/credentials', {'siteId': site, 'nasId': nas, 'requestKey': str(uuid.uuid4())})
    if s != 200: print(f'phone {n}: no sign-in details, {s} {a.get("error", a)}'); return False
    s, h, t = call(LOGIN, 'POST', '/login', urllib.parse.urlencode({'username': a['username'], 'password': a['password']}), {'content-type': 'application/x-www-form-urlencoded', 'origin': 'https://' + PORTAL})
    e = re.search(r'data-error="([^"]*)"', t); ok = 'Connected</title>' in t or 'status' in h.get('location', '')
    print(f'phone {n}: {"signed in" if ok else "the router said: " + (e.group(1) if e else re.sub("<[^>]+>", " ", t)[:160])} in {time.time() - start:.1f} s'); return ok
def state():
    u, s = api('GET', '/v2/usage')[1], api('GET', '/network/session')[1]; print(json.dumps({'session': s.get('session', s), 'usage': u.get('totals', u), 'active': u.get('active'), 'queued': u.get('queued')}))
ok = True
if what == 'redeem': ok = redeem(rest[0])
elif what == 'connect': ok = connect()
elif what == 'open': ok = reopen(rest[0])
elif what == 'enter': ok = reopen(rest[0]) and connect()
elif what == 'others':
    s, a = api('GET', '/network/session'); g = (a.get('session') or {}).get('grantId') or (a.get('session') or {}).get('id')
    print(f'phone {n}:', api('POST', '/network/disconnect', {'grantId': g, 'others': True}) if g else 'no own connection')
elif what == 'join': ok = redeem(rest[0]) and connect()
elif what == 'state': state()
elif what == 'forget': os.path.exists(FILE) and os.remove(FILE); print(f'phone {n}: guest session forgotten')
elif what == 'disconnect':
    s, a = api('GET', '/network/session'); g = (a.get('session') or {}).get('grantId') or (a.get('session') or {}).get('id')
    print(f'phone {n}:', api('POST', '/network/disconnect', {'grantId': g}) if g else 'nothing to disconnect')
elif what == 'api': print(*api(rest[0], rest[1], json.loads(rest[2]) if len(rest) > 2 else None))
else: sys.exit(__doc__)
sys.exit(0 if ok else 1)
