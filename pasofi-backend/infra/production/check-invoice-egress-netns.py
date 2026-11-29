#!/usr/bin/env python3
"""Credential-free real xtables parser/readback check in an owned net namespace.

Run as root with: unshare --net -- python3 check-invoice-egress-netns.py
This refuses the host/PID-1 network namespace before any firewall operation.
It does not create interfaces, routes, DNS requests, sockets to a provider, or
Docker resources. Namespace teardown removes the temporary rules on exit.
"""
import importlib.util
import json
import os
from pathlib import Path
import sys

if (sys.platform != "linux" or os.geteuid() != 0
        or os.readlink("/proc/self/ns/net") == os.readlink("/proc/1/ns/net")):
    raise SystemExit("NETNS_FIXTURE_REFUSED: root in a separate network namespace is required")

spec = importlib.util.spec_from_file_location("invoice_egress", Path(__file__).with_name("invoice-egress.py"))
egress = importlib.util.module_from_spec(spec)
spec.loader.exec_module(egress)

baseline = """*filter
:INPUT ACCEPT [0:0]
:FORWARD DROP [0:0]
:OUTPUT ACCEPT [0:0]
:DOCKER-USER - [0:0]
:KUBE-ROUTER-FORWARD - [0:0]
-A DOCKER-USER -i example0 -d 192.0.2.1/32 -p tcp -m tcp --dport 443 -j ACCEPT
-A DOCKER-USER -i example0 -p tcp -m tcp --dport 8883 -j ACCEPT
-A DOCKER-USER -i example0 -m conntrack --ctstate NEW -j DROP
-A FORWARD -i kube-example0 -j KUBE-ROUTER-FORWARD
-A FORWARD -i owner-hub0 -o tailscale0 -j ACCEPT
-A FORWARD -i tailscale0 -o owner-hub0 -j ACCEPT
-A FORWARD -j DOCKER-USER
-A KUBE-ROUTER-FORWARD -j RETURN
COMMIT
"""
try:
    links = json.loads(egress.command(["ip", "-j", "link", "show"]))
    if len(links) != 1 or links[0].get("ifname") != "lo" or "UP" in links[0].get("flags", []):
        raise egress.Blocked("fixture_namespace_not_fresh")
    for family, table in [(4, "raw"), (4, "filter"), (6, "filter")]:
        if any(row[0] == "-A" for row in egress.parse_rules(egress.save(family, table))):
            raise egress.Blocked("fixture_namespace_has_existing_rules")
    egress.command(["iptables-restore", "--wait", "10", "--noflush"], data=baseline)
    before = {key: egress.save(*key) for key in [(4, "raw"), (4, "filter"), (6, "filter")]}
    egress.apply_table(4, "raw", [])
    egress.apply_table(6, "filter", [])
    egress.apply_table(4, "filter", ["104.20.29.242", "172.66.165.132"])
    egress.apply_table(4, "raw", [], release_guard=True)
    print("INVOICE_NETNS_REAL_PARSER_AND_OWNED_READBACK_CONFIRMED")

    current = egress.save(4, "filter")
    invalid = egress.transaction(current, 4, "filter", ["1.1.1.1"]).replace("--dport 443", "--dport 70000")
    try:
        egress.command(["iptables-restore", "--wait", "10", "--noflush"], data=invalid)
    except egress.Blocked:
        pass
    else:
        raise egress.Blocked("invalid_transaction_was_accepted")
    if egress.parse_rules(current) != egress.parse_rules(egress.save(4, "filter")):
        raise egress.Blocked("failed_transaction_changed_rules")
    print("INVOICE_NETNS_INVALID_TRANSACTION_LEFT_RULES_UNCHANGED")

    egress.apply_table(4, "filter", ["1.1.1.1"])
    egress.apply_table(4, "raw", [])
    for key, original in before.items():
        if egress.unrelated(original, *key) != egress.unrelated(egress.save(*key), *key):
            raise egress.Blocked("fixture_unrelated_rule_changed")
    for key in [(4, "filter"), (6, "filter"), (4, "raw")]:
        egress.apply_table(*key, [], remove=True)
        if egress.parse_rules(before[key]) != egress.parse_rules(egress.save(*key)):
            raise egress.Blocked("fixture_cleanup_mismatch")
    print("INVOICE_NETNS_UNRELATED_RULES_AND_OWNED_CLEANUP_CONFIRMED")
    print("INVOICE_NETNS_SCOPE: parser/readback only; no packet or provider qualification")
except egress.Blocked as error:
    raise SystemExit("NETNS_FIXTURE_BLOCKED: " + str(error)) from None
