"""Offline boundary tests; no host commands, resolver, firewall or provider use."""
import contextlib
import importlib.util
import io
from pathlib import Path
import shlex
import stat
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch

SPEC = importlib.util.spec_from_file_location("invoice_egress", Path(__file__).with_name("invoice-egress.py"))
egress = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(egress)

FILTER = """*filter
:INPUT ACCEPT [14:900]
:FORWARD DROP [0:0]
:OUTPUT ACCEPT [0:0]
:DOCKER-USER - [0:0]
:KUBE-ROUTER-FORWARD - [0:0]
-A DOCKER-USER -i enp0s6 -d 10.245.242.10/32 -p tcp -m tcp --dport 443 -j ACCEPT
-A DOCKER-USER -i enp0s6 -p tcp -m tcp --dport 8883 -j ACCEPT
-A DOCKER-USER -i enp0s6 -m conntrack --ctstate NEW -j DROP
-A FORWARD -i kube-example0 -j KUBE-ROUTER-FORWARD
-A FORWARD -i owner-hub0 -o tailscale0 -j ACCEPT
-A FORWARD -i tailscale0 -o owner-hub0 -j ACCEPT
-A FORWARD -j DOCKER-USER
-A KUBE-ROUTER-FORWARD -j RETURN
COMMIT
"""
RAW = "*raw\n:PREROUTING ACCEPT [0:0]\n:OUTPUT ACCEPT [0:0]\nCOMMIT\n"
IPV6 = "*filter\n:INPUT DROP [0:0]\n:FORWARD DROP [0:0]\n:OUTPUT ACCEPT [0:0]\nCOMMIT\n"
IPS = ["104.20.29.242", "172.66.165.132"]


def owned_network():
    return {"Name": egress.NETWORK, "Driver": "bridge", "Scope": "local", "Internal": False,
            "EnableIPv6": False, "Containers": {}, "Labels": {egress.LABEL: "v1"},
            "Options": {"com.docker.network.bridge.name": egress.BRIDGE,
                        "com.docker.network.bridge.enable_icc": "false",
                        "com.docker.network.bridge.enable_ip_masquerade": "true"},
            "IPAM": {"Config": [{"Subnet": str(egress.SUBNET), "Gateway": egress.GATEWAY}]}}


def apply_fixture(raw, patch_text):
    """Small rule-store model, deliberately separate from the production reader.

    It checks transaction preservation/order. It does not claim kernel parsing or
    packet delivery; the host operator must perform those distinct checks.
    """
    declarations, rules = {}, []
    for line in raw.splitlines():
        if line.startswith(":"):
            declarations[line.split()[0][1:]] = line
        elif line.startswith("-A "):
            rules.append(shlex.split(line))
    for line in patch_text.splitlines():
        if not line.startswith("-"):
            continue
        op, chain, *rest = shlex.split(line)
        if op == "-N":
            if chain in declarations:
                raise AssertionError("duplicate chain creation")
            declarations[chain] = ":" + chain + " - [0:0]"
        elif op == "-F":
            rules = [rule for rule in rules if rule[1] != chain]
        elif op == "-X":
            del declarations[chain]
        elif op == "-D":
            rules.remove(["-A", chain, *rest])
        elif op == "-A":
            rules.append(["-A", chain, *rest])
        elif op == "-I":
            assert rest.pop(0) == "1"
            first = next((i for i, rule in enumerate(rules) if rule[1] == chain), len(rules))
            rules.insert(first, ["-A", chain, *rest])
        else:
            raise AssertionError("unsupported mutation " + op)
    return raw.splitlines()[0] + "\n" + "\n".join(declarations.values()) + "\n" + "\n".join(
        shlex.join(rule) for rule in rules) + "\nCOMMIT\n"


class EgressTests(unittest.TestCase):
    def test_provider_addresses_are_bounded_public_unicast_only(self):
        self.assertEqual(egress.public_addresses([IPS[1], IPS[0], IPS[0]]), IPS)
        for values in ([], ["127.0.0.1"], ["10.245.245.2"], ["169.254.169.254"],
                       ["224.0.0.1"], ["240.0.0.1"], ["::1"], ["1.1.1.1/32"],
                       [IPS[0], "192.168.1.1"], [f"1.1.1.{i}" for i in range(1, 10)]):
            with self.subTest(values=values), self.assertRaises(egress.Blocked):
                egress.public_addresses(values)

    def test_overlap_inventory_includes_docker_all_routes_interfaces_and_tailnet(self):
        own = owned_network()
        own_routes = [{"dst": "default", "dev": "enp0s6"}, {"dst": str(egress.SUBNET), "dev": egress.BRIDGE},
                      {"dst": egress.GATEWAY, "dev": egress.BRIDGE, "table": "local"}]
        own_interface = [{"ifname": egress.BRIDGE, "addr_info": [{"family": "inet", "local": egress.GATEWAY, "prefixlen": 28}]}]
        self.assertIs(egress.check_inventory([own], own_routes, own_interface, ["100.80.225.21/32", "0.0.0.0/0"], required=True), own)
        cases = [([own, {"Name": "other", "IPAM": {"Config": [{"Subnet": "10.245.245.0/24"}]}}], [], [], []),
                 ([own], [{"dst": "10.245.0.0/16", "dev": "tailscale0", "table": 52}], [], []),
                 ([own], [], [{"ifname": "eth1", "addr_info": [{"family": "inet", "local": "10.245.245.3", "prefixlen": 32}]}], []),
                 ([own], [], [], ["10.245.245.4/32"]),
                 ([], [], [{"ifname": egress.BRIDGE}], [])]
        for args in cases:
            with self.subTest(args=args), self.assertRaises(egress.Blocked):
                egress.check_inventory(*args, required=False)

    def test_existing_network_cannot_broaden_its_contract(self):
        mutations = [lambda x: x.update(EnableIPv6=True), lambda x: x.update(Internal=True),
                     lambda x: x["Labels"].clear(), lambda x: x["Options"].update({"com.docker.network.bridge.enable_icc": "true"}),
                     lambda x: x["Options"].update({"com.docker.network.bridge.trusted_host_interfaces": "eth0"}),
                     lambda x: x["IPAM"]["Config"].append({"Subnet": "10.0.0.0/8"})]
        for mutate in mutations:
            item = owned_network()
            mutate(item)
            with self.assertRaises(egress.Blocked):
                egress.check_inventory([item], [], [], [], required=True)

    def test_docker_empty_default_iprange_preserves_the_exact_owned_network(self):
        item = owned_network()
        item.update(Id="f" * 64, Attachable=False)
        item["IPAM"] = {"Driver": "default", "Options": {}, "Config": [
            {"Subnet": "10.245.245.0/28", "IPRange": "", "Gateway": "10.245.245.1"}]}
        self.assertIs(egress.check_inventory([item], [], [], [], required=True), item)
        self.assertEqual(item["Containers"], {})

    def test_ipam_config_accepts_only_the_exact_subnet_gateway_and_optional_empty_range(self):
        expected = {"Subnet": str(egress.SUBNET), "Gateway": egress.GATEWAY}
        for config in ([expected], [{**expected, "IPRange": ""}]):
            item = owned_network()
            item["IPAM"]["Config"] = config
            self.assertIs(egress.owned_network([item], required=True), item)
        invalid = ([{**expected, "IPRange": value}] for value in
                   ("10.245.245.8/29", "10.0.0.0/8", None, False, 0))
        cases = [*invalid, [{**expected, "AuxiliaryAddresses": {}}],
                 [{**expected, "Subnet": "10.245.245.0/24"}],
                 [{**expected, "Gateway": "10.245.245.2"}],
                 [{"Subnet": str(egress.SUBNET)}], [expected, expected], [], None, expected, [None]]
        for config in cases:
            item = owned_network()
            item["IPAM"]["Config"] = config
            with self.subTest(config=config), self.assertRaisesRegex(egress.Blocked, "owned_network_contract_mismatch"):
                egress.owned_network([item], required=True)

    def test_tailnet_private_and_advertised_routes_are_all_considered(self):
        data = {"Self": {"AllowedIPs": ["100.80.225.21/32"]}, "Peer": {"peer": {"PrimaryRoutes": ["10.245.245.0/28"]}},
                "prefs": {"AdvertiseRoutes": ["10.12.0.0/16"]}, "TailscaleIPs": ["fd7a:115c:a1e0::1"]}
        self.assertEqual(len(egress.tailnet_prefixes(data)), 4)
        with self.assertRaises(egress.Blocked):
            egress.check_inventory([], [], [], egress.tailnet_prefixes(data), required=False)

    def test_partial_transaction_preserves_all_existing_rules_and_policy(self):
        first = apply_fixture(FILTER, egress.transaction(FILTER, 4, "filter", IPS))
        second = apply_fixture(first, egress.transaction(first, 4, "filter", ["1.1.1.1"]))
        for output in (first, second):
            self.assertEqual(egress.unrelated(output, 4, "filter"), egress.unrelated(FILTER, 4, "filter"))
            rows, _ = egress.audit_rules(output, 4, "filter")
            for parent in ("FORWARD", "DOCKER-USER", "INPUT"):
                self.assertEqual([x for x in rows if x[:2] == ["-A", parent]][:1],
                                 [x for x in egress.jumps(4, "filter") if x[1] == parent])
        self.assertNotIn(IPS[0], second)
        self.assertNotIn(IPS[1], second)

    def test_own_bridge_hook_precedes_existing_shared_chains_without_reordering_them(self):
        delegate = "-A FORWARD -j DOCKER-USER"
        cases = [FILTER.replace(delegate, ""),
                 FILTER.replace(delegate, "-A FORWARD -i pf-invoice0 -j ACCEPT\n" + delegate),
                 FILTER.replace(delegate, "-A FORWARD -i another0 -j DOCKER-USER")]
        for raw in cases:
            with self.subTest(raw=raw):
                patched = apply_fixture(raw, egress.transaction(raw, 4, "filter", IPS))
                rows, _ = egress.audit_rules(patched, 4, "filter")
                self.assertEqual([row for row in rows if row[:2] == ["-A", "FORWARD"]][0],
                                 egress.jumps(4, "filter")[0])
                self.assertEqual(egress.unrelated(raw, 4, "filter"), egress.unrelated(patched, 4, "filter"))
                self.assertEqual(egress.body(egress.OUT, IPS)[-1][-3:],
                                 ["REJECT", "--reject-with", "icmp-admin-prohibited"])

    def test_owned_forward_hook_must_be_first_on_readback_and_keeps_refresh_guarded(self):
        valid = apply_fixture(FILTER, egress.transaction(FILTER, 4, "filter", IPS))
        hook = shlex.join(egress.jumps(4, "filter")[0])
        early = "-A FORWARD -i kube-example0 -j KUBE-ROUTER-FORWARD"
        # Only the owned hook moves; every unowned rule retains its relative order.
        unsafe = valid.replace(hook + "\n", "").replace(early, early + "\n" + hook)
        self.assertEqual(egress.unrelated(valid, 4, "filter"), egress.unrelated(unsafe, 4, "filter"))
        with patch.object(egress, "save", side_effect=[FILTER, unsafe]), patch.object(egress, "command"):
            with self.assertRaisesRegex(egress.Blocked, "firewall_hook_not_first"):
                egress.apply_table(4, "filter", IPS)
        with patch.object(egress, "inventory"), patch.object(egress, "resolve", return_value=IPS), \
                patch.object(egress, "apply_table", side_effect=[None, egress.Blocked("firewall_hook_not_first")]) as apply, \
                patch.object(egress, "guard") as guard:
            with self.assertRaisesRegex(egress.Blocked, "firewall_hook_not_first"):
                egress.refresh()
            self.assertEqual([call.args[:2] for call in apply.call_args_list], [(6, "filter"), (4, "filter")])
            self.assertFalse(any(call.kwargs.get("release_guard") for call in apply.call_args_list))
            guard.assert_called_once_with()

    def test_every_return_is_exact_provider_tcp_443_and_unknown_traffic_is_rejected(self):
        rules = egress.body(egress.OUT, IPS)
        self.assertEqual(rules[0], ["-A", egress.OUT, "!", "-s", str(egress.SUBNET), "-j", "DROP"])
        self.assertEqual(len([x for x in rules if x[-1] == "RETURN"]), 2)
        for rule in rules[1:-1]:
            self.assertIn(rule[rule.index("-d") + 1], [value + "/32" for value in IPS])
            self.assertEqual(rule[rule.index("--dport") + 1], "443")
            self.assertEqual(rule[rule.index("-p") + 1], "tcp")
        self.assertEqual(rules[-1][-3:], ["REJECT", "--reject-with", "icmp-admin-prohibited"])

    def test_guard_transaction_is_bridge_scoped_and_only_deny(self):
        guarded = apply_fixture(RAW, egress.transaction(RAW, 4, "raw", []))
        self.assertNotIn("ACCEPT\n", guarded.replace(":PREROUTING ACCEPT", "").replace(":OUTPUT ACCEPT", ""))
        self.assertIn("-j PFI-BOOT-DENY", guarded)
        released = apply_fixture(guarded, egress.transaction(guarded, 4, "raw", [], release_guard=True))
        self.assertNotIn("-j PFI-BOOT-DENY", released)
        self.assertEqual(egress.unrelated(guarded, 4, "raw"), egress.unrelated(RAW, 4, "raw"))
        for family, table in ((4, "raw"), (4, "filter"), (6, "filter")):
            for rule in egress.jumps(family, table):
                self.assertIn("-i", rule)
                self.assertEqual(rule[rule.index("-i") + 1], egress.BRIDGE)
                self.assertNotIn("-s", rule)

    def test_guard_never_adopts_an_unowned_existing_bridge(self):
        bridge = '[{"ifname":"pf-invoice0","linkinfo":{"info_kind":"bridge"}}]'
        with patch.object(egress, "read_networks", return_value=[]), patch.object(egress, "command", return_value=bridge), \
                patch.object(egress, "apply_table") as apply:
            with self.assertRaisesRegex(egress.Blocked, "unowned_bridge"):
                egress.guard()
            apply.assert_not_called()
        # An overlapping unrelated route does not become an additional source
        # drop: only the proven owned bridge can be denied after that failure.
        with patch.object(egress, "read_networks", return_value=[owned_network()]), \
                patch.object(egress, "command", return_value=bridge), patch.object(egress, "apply_table") as apply:
            egress.guard()
            self.assertEqual([(x.args, x.kwargs) for x in apply.call_args_list], [((4, "raw", []), {}), ((6, "filter", []), {})])

    def test_unknown_owned_chain_rule_and_reference_are_never_adopted(self):
        valid = apply_fixture(FILTER, egress.transaction(FILTER, 4, "filter", IPS))
        examples = [valid.replace("-j REJECT --reject-with icmp-admin-prohibited", "-j ACCEPT"),
                    valid.replace("COMMIT", "-A FORWARD -j PFI-RESEND\nCOMMIT"),
                    valid.replace("COMMIT", "-A INPUT -m comment --comment pasofi-invoice-egress-v1 -j ACCEPT\nCOMMIT")]
        for raw in examples:
            with self.assertRaises(egress.Blocked):
                egress.transaction(raw, 4, "filter", IPS)

    def test_xtables_state_order_is_equivalent_but_extra_states_are_not(self):
        valid = apply_fixture(FILTER, egress.transaction(FILTER, 4, "filter", IPS))
        serialized = valid.replace("ESTABLISHED,NEW", "NEW,ESTABLISHED")
        self.assertEqual(egress.audit_rules(valid, 4, "filter"), egress.audit_rules(serialized, 4, "filter"))
        for states in ("NEW,ESTABLISHED,RELATED", "NEW,ESTABLISHED,NEW"):
            with self.assertRaises(egress.Blocked):
                egress.audit_rules(valid.replace("ESTABLISHED,NEW", states), 4, "filter")

    def test_dns_failure_denies_without_installing_an_allowance(self):
        with patch.object(egress, "inventory"), patch.object(egress, "resolve", side_effect=egress.Blocked("dns_failure")), \
                patch.object(egress, "guard") as guard, patch.object(egress, "apply_table") as apply:
            with self.assertRaisesRegex(egress.Blocked, "dns_failure"):
                egress.refresh()
            guard.assert_called_once_with()
            apply.assert_not_called()

    def test_primary_failure_is_preserved_when_emergency_deny_fails(self):
        with patch.object(egress, "inventory", side_effect=egress.Blocked("network_drift")), \
                patch.object(egress, "guard", side_effect=egress.Blocked("iptables_failure")), \
                contextlib.redirect_stderr(io.StringIO()) as errors:
            with self.assertRaisesRegex(egress.Blocked, "network_drift"):
                egress.refresh()
            self.assertEqual(errors.getvalue().strip(), "INVOICE_EGRESS_DENY_INSTALL_FAILED")

    def test_refresh_releases_guard_only_after_both_policies_succeed(self):
        with patch.object(egress, "inventory"), patch.object(egress, "resolve", return_value=IPS), \
                patch.object(egress, "apply_table") as apply, patch.object(egress, "guard") as guard:
            self.assertEqual(egress.refresh(), IPS)
            self.assertEqual([(x.args, x.kwargs) for x in apply.call_args_list],
                             [((6, "filter", []), {}), ((4, "filter", IPS), {}), ((4, "raw", []), {"release_guard": True})])
            guard.assert_not_called()
        with patch.object(egress, "inventory"), patch.object(egress, "resolve", return_value=IPS), \
                patch.object(egress, "apply_table", side_effect=egress.Blocked("readback_failure")) as apply, \
                patch.object(egress, "guard") as guard:
            with self.assertRaises(egress.Blocked):
                egress.refresh()
            self.assertEqual(apply.call_count, 1)
            guard.assert_called_once_with()

    def test_rollback_refuses_attached_endpoints_and_removes_only_owned_rules(self):
        own = owned_network()
        own["Containers"] = {"test-id": {"Name": "notification"}}
        with patch.object(egress, "inventory", return_value=own), patch.object(egress, "apply_table") as apply:
            with self.assertRaisesRegex(egress.Blocked, "disconnect"):
                egress.remove()
            apply.assert_not_called()
        first = apply_fixture(FILTER, egress.transaction(FILTER, 4, "filter", IPS))
        restored = apply_fixture(first, egress.transaction(first, 4, "filter", [], remove=True))
        self.assertEqual(egress.parse_rules(restored), egress.parse_rules(FILTER))

    def test_inspect_creates_no_lock_and_does_not_mutate(self):
        with patch("sys.argv", ["invoice-egress.py", "inspect"]), patch.object(egress.os, "geteuid", return_value=0), \
                patch.object(egress.os, "open", side_effect=AssertionError("inspect wrote a file")), \
                patch.object(egress, "inventory"), patch.object(egress, "resolve", return_value=IPS), \
                patch.object(egress, "save", side_effect=[RAW, FILTER, IPV6]), patch.object(egress, "apply_table") as apply, \
                contextlib.redirect_stdout(io.StringIO()) as output:
            self.assertEqual(egress.main(), 0)
            self.assertIn('"hostWrites": false', output.getvalue())
            apply.assert_not_called()

    def test_service_stop_keeps_only_a_confirmed_clean_refresh_and_guards_other_exits(self):
        env_names = ("SERVICE_RESULT", "EXIT_CODE", "EXIT_STATUS")
        with patch.dict(egress.os.environ, dict(zip(env_names, ("success", "exited", "0")))), \
                patch("sys.argv", ["invoice-egress.py", "service-stop", "--apply"]), \
                patch.object(egress.os, "geteuid", return_value=0), \
                patch.object(egress.os, "open", side_effect=AssertionError("successful refresh was changed")), \
                patch.object(egress, "guard") as guard, contextlib.redirect_stdout(io.StringIO()):
            self.assertEqual(egress.main(), 0)
            guard.assert_not_called()
        outcomes = [("timeout", "killed", "TERM"), ("exit-code", "exited", "1"),
                    ("signal", "killed", "KILL"), ("success", "killed", "TERM"), ("", "", "")]
        with tempfile.TemporaryDirectory() as directory:
            for outcome in outcomes:
                with self.subTest(outcome=outcome), patch.dict(egress.os.environ, dict(zip(env_names, outcome))), \
                        patch("sys.argv", ["invoice-egress.py", "service-stop", "--apply"]), \
                        patch.object(egress.os, "geteuid", return_value=0), patch.object(egress.os, "umask"), \
                        patch.object(egress.os, "fstat", return_value=SimpleNamespace(st_uid=0, st_mode=stat.S_IFREG | 0o600)), \
                        patch.object(egress, "LOCK", Path(directory) / "owned.lock"), \
                        patch.object(egress, "guard") as guard, contextlib.redirect_stdout(io.StringIO()):
                    self.assertEqual(egress.main(), 0)
                    guard.assert_called_once_with()

    def test_restore_is_partial_and_verified_without_whole_table_flush(self):
        patched = apply_fixture(FILTER, egress.transaction(FILTER, 4, "filter", IPS))
        with patch.object(egress, "save", side_effect=[FILTER, patched]), patch.object(egress, "command") as command:
            egress.apply_table(4, "filter", IPS)
            self.assertEqual(command.call_count, 2)
            self.assertIn("--test", command.call_args_list[0].args[0])
            for call in command.call_args_list:
                self.assertIn("--noflush", call.args[0])
                self.assertIn("--wait", call.args[0])
                self.assertNotIn("-F DOCKER-USER", call.kwargs["data"])
                self.assertNotIn("-F FORWARD", call.kwargs["data"])


if __name__ == "__main__":
    unittest.main()
