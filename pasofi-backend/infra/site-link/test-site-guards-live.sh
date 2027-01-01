#!/usr/bin/env bash
# The speed question (TCP 8110), and a guard update while a tunnel is in use, with
# real packets. Both sites, each in network namespaces of its own. The host's
# firewall is never touched. Needs root, nft, iptables, ip, unshare and python3.
set -euo pipefail

if [[ $EUID -ne 0 ]]; then
  echo 'Run this isolated test as root (for example, sudo bash test-site-guards-live.sh).' >&2
  exit 2
fi
here=$(cd -- "$(dirname -- "$0")" && pwd)
tmp=$(mktemp -d "${TMPDIR:-/tmp}/pamofi-guards-live-test.XXXXXXXX")
trap 'rm -rf -- "$tmp"' EXIT

cat > "$tmp/talk.py" <<'PY'
import socket, sys, time
what, *rest = sys.argv[1:]
def tcp(source, to, port, timeout=1.5):
    try:
        with socket.create_connection((to, int(port)), timeout, (source, 0)) as c: return c.recv(9).decode()
    except OSError as e: return type(e).__name__
if what == 'listen':                                   # server side: says hello on each TCP port, echoes UDP 1812
    import selectors
    doors = selectors.DefaultSelector()
    for port in map(int, rest):
        s = socket.socket(); s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1); s.bind(('0.0.0.0', port)); s.listen(8); doors.register(s, 1)
    u = socket.socket(socket.AF_INET, socket.SOCK_DGRAM); u.bind(('0.0.0.0', 1812)); doors.register(u, 1)
    print('ready', flush=True); kept = []
    while True:
        for key, _ in doors.select():
            if key.fileobj is u: data, who = u.recvfrom(99); u.sendto(data, who)
            else: c, _ = key.fileobj.accept(); c.sendall(b'hello'); kept.append(c)
elif what == 'tcp': print(tcp(*rest))
elif what == 'udp':                                    # RADIUS: one question, one answer
    with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as u:
        u.settimeout(1.5); u.bind((rest[0], 0)); u.sendto(b'radius', (rest[1], 1812))
        try: print(u.recv(99).decode())
        except OSError as e: print(type(e).__name__)
elif what == 'router':                                 # router side: HTTPS management that stays open and echoes
    s = socket.socket(); s.bind(('0.0.0.0', 443)); s.listen(); print('ready', flush=True); c, _ = s.accept()
    while data := c.recv(99): c.sendall(data)
elif what == 'hold':                                   # one HTTPS connection to the router for the whole update
    with socket.create_connection((rest[0], 443), 2) as c:
        c.settimeout(3); count = 0; end = time.time() + 300
        import os
        while time.time() < end and not os.path.exists(rest[1]):
            c.sendall(b'%d' % count); assert c.recv(99) == b'%d' % count; count += 1
            if count == 1: print('up', flush=True)
            time.sleep(0.005)
        assert count > 20; print('same connection, %d answers, longest wait under 3 s' % count)
PY

one_site() { # number server-address router-address
  local site=$1 server=$2 router=$3 batch="$tmp/site$1.nft" given="PAMOFI_SITE$1_TEST_NFT_FILE"
  if [[ -n ${!given:-} ]]; then cp -- "${!given}" "$batch"; else
    node "$here/guard-batch.mjs" "$site" > "$batch"
  fi
  chmod 600 "$batch"
  unshare --net --mount -- bash -s -- "$here/site$site-firewall.sh" "$tmp" "$site" "$server" "$router" <<'TEST'
set -euo pipefail
guard=$1 tmp=$2 site=$3 server=$4 router=$5
link=pfi-site$site table=pfi_site$site batch=$tmp/site$site.nft
export "PAMOFI_SITE${site}_NFT_FILE=$batch"
fail() { echo "Site-$site: $*" >&2; exit 1; }
want() { [[ $2 == "$3" ]] || fail "$1: expected '$2', got '$3'"; }
pids=()
trap 'kill "${pids[@]}" 2>/dev/null || true' EXIT
ready() { for _ in $(seq 100); do [[ -s $1 ]] && return; sleep 0.1; done; fail "no answer from $1"; }

# The shared chain as the host has it: known connections, ping, then nothing else.
shared_chain() {
  iptables -F ONESA_WORKER_INPUT
  iptables -A ONESA_WORKER_INPUT -i lo -j ACCEPT
  iptables -A ONESA_WORKER_INPUT -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT
  iptables -A ONESA_WORKER_INPUT -p icmp -j ACCEPT
  iptables -A ONESA_WORKER_INPUT -j DROP
}
iptables -N ONESA_WORKER_INPUT; shared_chain; iptables -A INPUT -j ONESA_WORKER_INPUT
# In this test RADIUS listens on the host; in production Docker forwards it.
iptables -A INPUT -j ACCEPT; radius() { iptables -I ONESA_WORKER_INPUT 1 -i "$link" -p udp --dport 1812 -j ACCEPT; }
nft add table ip somebody_else

# A tunnel from before this release: its own table without a word about TCP 8110.
grep -v 8110 "$batch" > "$tmp/before$site.nft"
nft -f "$tmp/before$site.nft"
iptables -I ONESA_WORKER_INPUT 1 -i enp0s6 -p udp --dport "$((51819 + 2 * 10#$site))" -m comment --comment "pamofi-site$site-wireguard" -j ACCEPT
radius
unshare --net sleep 600 & far=$!; pids+=("$far")
other() { nsenter --net="/proc/$far/ns/net" -- "$@"; }
for _ in $(seq 50); do [[ $(readlink "/proc/$far/ns/net") != "$(readlink /proc/self/ns/net)" ]] && break; sleep 0.1; done
ip link set lo up
ip link add "$link" type veth peer name tunnel; ip link set tunnel netns "$far"
ip link add wan type veth peer name outside; ip link set outside netns "$far"
ip addr add "$server/32" dev "$link"; ip link set "$link" up; ip route add "$router/32" dev "$link"
ip addr add 203.0.113.1/24 dev wan; ip link set wan up
other ip link set lo up
other ip addr add "$router/32" dev tunnel; other ip addr add 10.77.254.9/32 dev tunnel
other ip link set tunnel up; other ip route add "$server/32" dev tunnel; ip route add 10.77.254.9/32 dev "$link"
other ip addr add 203.0.113.2/24 dev outside; other ip link set outside up
python3 "$tmp/talk.py" listen 8110 8111 > "$tmp/listen$site" & pids+=($!); ready "$tmp/listen$site"
other python3 "$tmp/talk.py" router > "$tmp/router$site" & pids+=($!); ready "$tmp/router$site"
ask() { other python3 "$tmp/talk.py" "$@"; }

want 'RADIUS before' radius "$(ask udp "$router" "$server")"
want 'the question before' TimeoutError "$(ask tcp "$router" "$server" 8110)"

# The update while an HTTPS connection to the router is in use.
python3 "$tmp/talk.py" hold "$router" "$tmp/end$site" > "$tmp/hold$site" 2>&1 & hold=$!; pids+=("$hold"); ready "$tmp/hold$site"
nft list table inet "$table" > "$tmp/saved$site.nft"
cp "$batch" "$tmp/altered$site.nft"; echo '# changed' >> "$tmp/altered$site.nft"; chmod 600 "$tmp/altered$site.nft"
if env "PAMOFI_SITE${site}_NFT_FILE=$tmp/altered$site.nft" bash "$guard" update >/dev/null 2>&1; then fail 'an altered batch was accepted'; fi
want 'table after a refused update' "$(cat "$tmp/saved$site.nft")" "$(nft list table inet "$table")"
bash "$guard" update >/dev/null
bash "$guard" update >/dev/null
unshare --net sh -c "nft -f '$batch' && nft list table inet $table" > "$tmp/fresh$site.nft"
want 'table after the update' "$(cat "$tmp/fresh$site.nft")" "$(nft list table inet "$table")"
want 'rules for the question' 1 "$(iptables -S ONESA_WORKER_INPUT | grep -c "pamofi-site$site-speed-question")"
want 'rules for the tunnel' 1 "$(iptables -S ONESA_WORKER_INPUT | grep -c "pamofi-site$site-wireguard")"

only_the_question() {
  want 'RADIUS' radius "$(ask udp "$router" "$server")"
  want 'the question' hello "$(ask tcp "$router" "$server" 8110)"
  want 'another port' TimeoutError "$(ask tcp "$router" "$server" 8111)"
  want 'another address in the tunnel' TimeoutError "$(ask tcp 10.77.254.9 "$server" 8110)"
  other ip route replace "$server/32" via 203.0.113.1 dev outside
  want 'from outside the tunnel' TimeoutError "$(ask tcp 203.0.113.2 "$server" 8110)"
  want 'from outside to the public side' TimeoutError "$(ask tcp 203.0.113.2 203.0.113.1 8110)"
  other ip route replace "$server/32" dev tunnel
  want 'from the server itself' TimeoutError "$(python3 "$tmp/talk.py" tcp "$server" "$server" 8110)"
}
only_the_question

# The shared chain is rebuilt whenever Docker starts.
shared_chain; radius
want 'the question after a rebuild' TimeoutError "$(ask tcp "$router" "$server" 8110)"
bash "$guard" reconcile >/dev/null
bash "$guard" reconcile >/dev/null
only_the_question
want 'rules after reconcile' 2 "$(iptables -S ONESA_WORKER_INPUT | grep -c "pamofi-site$site-")"

# The way back in README.md: also in one step.
{ echo "delete table inet $table"; cat "$tmp/saved$site.nft"; } | nft -f -
iptables -D ONESA_WORKER_INPUT -i "$link" -s "$router/32" -d "$server/32" -p tcp --dport 8110 -m comment --comment "pamofi-site$site-speed-question" -j ACCEPT
want 'table after going back' "$(cat "$tmp/saved$site.nft")" "$(nft list table inet "$table")"
want 'RADIUS after going back' radius "$(ask udp "$router" "$server")"
want 'the question after going back' TimeoutError "$(ask tcp "$router" "$server" 8110)"

touch "$tmp/end$site"
wait "$hold" || fail "the HTTPS connection was cut: $(tail -3 "$tmp/hold$site")"
nft list table ip somebody_else >/dev/null
nft delete table inet "$table"
if bash "$guard" update >/dev/null 2>&1; then fail 'update accepted a missing table'; fi
if nft list table inet "$table" >/dev/null 2>&1; then fail 'a refused update made a table'; fi
echo "Site-$site: only the speed question came through; update and way back kept the connection ($(tail -1 "$tmp/hold$site"))."
TEST
}
one_site 01 10.77.254.1 10.77.254.2
one_site 02 10.77.254.4 10.77.254.5
