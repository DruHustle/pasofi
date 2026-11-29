#!/usr/bin/env python3
"""Inspect or maintain only PasoFi's reviewed direct-invoice IPv4 egress boundary.

No credentials, provider calls, network creation, container start, or global rule
replacement. Mutating modes require --apply; inspect is the default. See the
adjacent INVOICE_EGRESS.md for notification-only startup and rollback ordering.
"""
from __future__ import annotations

import argparse
import fcntl
import ipaddress
import json
import os
import shlex
import shutil
import stat
import subprocess
import sys
from datetime import datetime, timezone
from pathlib import Path

NETWORK = "pamofi-production_invoice_egress"
SUBNET = ipaddress.IPv4Network("10.245.245.0/28")
GATEWAY = "10.245.245.1"
BRIDGE = "pf-invoice0"
HOST = "api.resend.com"
TAG = "pasofi-invoice-egress-v1"
LABEL = "eu.onesa.pasofi.invoice-egress"
OUT = "PFI-RESEND"
HOST_DENY = "PFI-HOST-DENY"
BOOT = "PFI-BOOT-DENY"
V6 = "PFI6-DENY"
OWNED = {OUT, HOST_DENY, BOOT, V6}
LOCK = Path("/run/lock/pasofi-invoice-egress.lock")


class Blocked(RuntimeError):
    """Fixed operational reasons only; no subprocess output is disclosed."""


def command(args: list[str], *, data: str | None = None) -> str:
    executable = shutil.which(args[0], path="/usr/sbin:/usr/bin:/sbin:/bin")
    if not executable:
        raise Blocked("required_tool_missing:" + args[0])
    try:
        result = subprocess.run([executable, *args[1:]], input=data, text=True,
                                capture_output=True, timeout=20, check=False,
                                env={"PATH": "/usr/sbin:/usr/bin:/sbin:/bin", "LC_ALL": "C"})
    except (OSError, subprocess.TimeoutExpired):
        raise Blocked("tool_unavailable:" + args[0]) from None
    if result.returncode or len(result.stdout) > 2_000_000:
        raise Blocked("tool_failed:" + args[0])
    return result.stdout


def public_addresses(values: list[str]) -> list[str]:
    try:
        addresses = {ipaddress.IPv4Address(value) for value in values}
    except ipaddress.AddressValueError:
        raise Blocked("invalid_provider_address") from None
    if not addresses or len(addresses) > 8 or any(not value.is_global or value.is_multicast or value.is_reserved for value in addresses):
        raise Blocked("invalid_provider_address")
    return [str(value) for value in sorted(addresses)]


def resolve() -> list[str]:
    # A-only lookup on the host. No DNS port is opened for the egress bridge.
    lines = command(["getent", "ahostsv4", HOST]).splitlines()
    return public_addresses([line.split()[0] for line in lines if line.split()])


def jumps(family: int, table: str) -> list[list[str]]:
    suffix = ["-m", "comment", "--comment", TAG, "-j"]
    if table == "raw":
        return [["-A", "PREROUTING", "-i", BRIDGE, *suffix, BOOT]]
    if family == 6:
        return [["-A", chain, "-i", BRIDGE, *suffix, V6] for chain in ("INPUT", "FORWARD")]
    return [["-A", "FORWARD", "-i", BRIDGE, *suffix, OUT],
            ["-A", "DOCKER-USER", "-i", BRIDGE, *suffix, OUT],
            ["-A", "INPUT", "-i", BRIDGE, *suffix, HOST_DENY]]


def body(chain: str, addresses: list[str]) -> list[list[str]]:
    if chain != OUT:
        return [["-A", chain, "-j", "DROP"]]
    rules = [["-A", OUT, "!", "-s", str(SUBNET), "-j", "DROP"]]
    for address in addresses:
        # RETURN keeps all subsequent existing host and Docker policy active.
        rules.append(["-A", OUT, "-d", address + "/32", "-p", "tcp", "-m", "tcp",
                      "--dport", "443", "-m", "conntrack", "--ctstate", "ESTABLISHED,NEW",
                      "-j", "RETURN"])
    rules.append(["-A", OUT, "-j", "REJECT", "--reject-with", "icmp-admin-prohibited"])
    return rules


def parse_rules(raw: str) -> list[list[str]]:
    rows = [shlex.split(line) for line in raw.splitlines()
            if line and not line.startswith("#") and line not in {"*filter", "*raw", "COMMIT"}]
    # xtables serializes state masks in its own order. Normalize only that
    # order; extra/duplicate states still fail the exact owned-rule comparison.
    for row in rows:
        if "--ctstate" in row:
            index = row.index("--ctstate") + 1
            row[index] = ",".join(sorted(row[index].split(",")))
    return rows


def audit_rules(raw: str, family: int, table: str) -> tuple[list[list[str]], set[str]]:
    rows = parse_rules(raw)
    chains = {row[0][1:] for row in rows if row[0].startswith(":")}
    allowed_jumps = jumps(family, table)
    seen: set[tuple[str, ...]] = set()
    chain_rules = {chain: [row for row in rows if row[:2] == ["-A", chain]] for chain in OWNED}
    expected_chains = {BOOT} if table == "raw" else ({V6} if family == 6 else {OUT, HOST_DENY})
    if (chains & OWNED) - expected_chains:
        raise Blocked("unexpected_owned_chain")
    for chain in expected_chains & chains:
        values: list[str] = []
        if chain == OUT:
            for row in chain_rules[chain]:
                if "-d" in row:
                    value = row[row.index("-d") + 1]
                    if not value.endswith("/32"):
                        raise Blocked("unexpected_owned_rule")
                    values.append(value[:-3])
            if values:
                values = public_addresses(values)
        if chain_rules[chain] != body(chain, values):
            raise Blocked("unexpected_owned_rule")
    for row in rows:
        if row[0].startswith(":") or row[:1] != ["-A"] or row[1] in OWNED:
            continue
        touches_owned = TAG in row or any(value in OWNED for value in row)
        if touches_owned:
            key = tuple(row)
            if row not in allowed_jumps or key in seen:
                raise Blocked("unexpected_owned_reference")
            seen.add(key)
    return rows, chains


def unrelated(raw: str, family: int, table: str) -> list[list[str]]:
    rows, _ = audit_rules(raw, family, table)
    result = []
    for row in rows:
        if row[0].startswith(":"):
            if row[0][1:] not in OWNED:
                result.append(row[:2])  # Ignore traffic counters, retain chain policy.
        elif row[1] not in OWNED and TAG not in row:
            result.append(row)
    return result


def transaction(raw: str, family: int, table: str, addresses: list[str], *, remove=False,
                release_guard=False) -> str:
    rows, chains = audit_rules(raw, family, table)
    expected = {BOOT} if table == "raw" else ({V6} if family == 6 else {OUT, HOST_DENY})
    if not remove and table == "filter" and family == 4:
        if "DOCKER-USER" not in chains:
            raise Blocked("docker_user_chain_missing")
    operations: list[list[str]] = []
    for rule in jumps(family, table):
        if rule in rows:
            operations.append(["-D", *rule[1:]])
    if remove:
        for chain in sorted(expected & chains):
            operations.extend([["-F", chain], ["-X", chain]])
    else:
        for chain in sorted(expected):
            operations.append(["-F", chain] if chain in chains else ["-N", chain])
            operations.extend(body(chain, addresses))
        if not release_guard:
            # Reverse insertion preserves the declared order at the top without
            # flushing/recreating any unowned chain or moving its existing rules.
            for rule in reversed(jumps(family, table)):
                operations.append(["-I", rule[1], "1", *rule[2:]])
    # These tokens are fixed or validated IPv4 literals, never shell arguments.
    # Preserve iptables' literal inversion token instead of shell-quoting it.
    return "*" + table + "\n" + "\n".join(" ".join(row) for row in operations) + "\nCOMMIT\n"


def save(family: int, table: str) -> str:
    return command(["ip6tables-save" if family == 6 else "iptables-save", "-t", table])


def apply_table(family: int, table: str, addresses: list[str], **options) -> None:
    before = save(family, table)
    patch = transaction(before, family, table, addresses, **options)
    restore = "ip6tables-restore" if family == 6 else "iptables-restore"
    command([restore, "--wait", "10", "--noflush", "--test"], data=patch)
    command([restore, "--wait", "10", "--noflush"], data=patch)
    after = save(family, table)
    rows, chains = audit_rules(after, family, table)
    if unrelated(before, family, table) != unrelated(after, family, table):
        raise Blocked("unrelated_firewall_state_changed")
    want_jumps = not options.get("remove") and not options.get("release_guard")
    if any((rule in rows) != want_jumps for rule in jumps(family, table)):
        raise Blocked("firewall_readback_mismatch")
    if want_jumps:
        for parent in {rule[1] for rule in jumps(family, table)}:
            expected = [rule for rule in jumps(family, table) if rule[1] == parent]
            actual = [row for row in rows if row[:2] == ["-A", parent]]
            if actual[:len(expected)] != expected:
                raise Blocked("firewall_hook_not_first")
    if options.get("remove") and chains & OWNED:
        raise Blocked("firewall_readback_mismatch")
    if family == 4 and table == "filter" and not options.get("remove"):
        if [row for row in rows if row[:2] == ["-A", OUT]] != body(OUT, addresses):
            raise Blocked("firewall_readback_mismatch")


def guard() -> None:
    # A failed overlap check must never drop an unrelated interface's traffic.
    # Existing bridge ownership is rechecked independently of routes/provider DNS.
    owned = owned_network(read_networks(), required=False)
    interfaces = json.loads(command(["ip", "-j", "-d", "link", "show"]))
    for interface in interfaces:
        if interface.get("ifname") == BRIDGE:
            if owned is None or interface.get("linkinfo", {}).get("info_kind") != "bridge":
                raise Blocked("unowned_bridge_guard_refused")
    # An absent bridge is reserved only for the exact reviewed initial creation.
    # Raw PREROUTING denies before Docker's forwarding ACCEPTs; no source-only
    # rule can affect an overlapping unrelated network.
    apply_table(4, "raw", [])
    apply_table(6, "filter", [])


def prefix(value: str) -> ipaddress.IPv4Network | None:
    try:
        result = ipaddress.ip_network(value, strict=False)
    except ValueError:
        raise Blocked("invalid_network_inventory") from None
    return result if result.version == 4 and result.prefixlen else None


def assert_no_overlap(value: str, *, own=False) -> None:
    item = prefix(value)
    if item and item.overlaps(SUBNET) and not (own and item.subnet_of(SUBNET)):
        raise Blocked("egress_subnet_overlap")


def tailnet_prefixes(value) -> list[str]:
    found: list[str] = []
    if isinstance(value, dict):
        for key, item in value.items():
            if key in {"AllowedIPs", "PrimaryRoutes", "AdvertiseRoutes", "TailscaleIPs"}:
                if item is not None and (not isinstance(item, list) or any(not isinstance(x, str) for x in item)):
                    raise Blocked("invalid_tailnet_inventory")
                found.extend(item or [])
            else:
                found.extend(tailnet_prefixes(item))
    elif isinstance(value, list):
        for item in value:
            found.extend(tailnet_prefixes(item))
    return found


def owned_network(networks: list[dict], *, required: bool) -> dict | None:
    target = [item for item in networks if item.get("Name") == NETWORK]
    if len(target) > 1 or (required and not target):
        raise Blocked("owned_network_missing_or_duplicate")
    owned = target[0] if target else None
    if owned:
        options = owned.get("Options") or {}
        configs = owned.get("IPAM", {}).get("Config")
        # Docker may serialize the unused allocation range as an empty string.
        # No other IPAM configuration or extra key is part of this network.
        exact_ipam = (type(configs) is list and len(configs) == 1 and type(configs[0]) is dict
                      and set(configs[0]) <= {"Subnet", "Gateway", "IPRange"}
                      and configs[0].get("Subnet") == str(SUBNET)
                      and configs[0].get("Gateway") == GATEWAY
                      and configs[0].get("IPRange", "") == "")
        if (owned.get("Driver") != "bridge" or owned.get("Scope") != "local"
                or owned.get("EnableIPv6") is not False or owned.get("Internal") is not False
                or options.get("com.docker.network.bridge.name") != BRIDGE
                or options.get("com.docker.network.bridge.enable_icc") != "false"
                or options.get("com.docker.network.bridge.enable_ip_masquerade", "true") != "true"
                or set(options) - {"com.docker.network.bridge.name", "com.docker.network.bridge.enable_icc",
                                   "com.docker.network.bridge.enable_ip_masquerade"}
                or (owned.get("Labels") or {}).get(LABEL) != "v1"
                or not exact_ipam):
            raise Blocked("owned_network_contract_mismatch")
    for network in networks:
        if network is not owned and (network.get("Options") or {}).get("com.docker.network.bridge.name") == BRIDGE:
            raise Blocked("bridge_name_collision")
    return owned


def check_inventory(networks: list[dict], routes: list[dict], interfaces: list[dict],
                    tailnet: list[str], *, required: bool) -> dict | None:
    owned = owned_network(networks, required=required)
    for network in networks:
        for item in network.get("IPAM", {}).get("Config") or []:
            if item.get("Subnet"):
                assert_no_overlap(item["Subnet"], own=network is owned)
    for route in routes:
        value = route.get("dst", "default")
        if value != "default":
            assert_no_overlap(value, own=owned is not None and route.get("dev") == BRIDGE)
    for interface in interfaces:
        own = owned is not None and interface.get("ifname") == BRIDGE
        if interface.get("ifname") == BRIDGE and not own:
            raise Blocked("bridge_name_collision")
        for address in interface.get("addr_info", []):
            if address.get("family") == "inet":
                value = f"{address['local']}/{address['prefixlen']}"
                assert_no_overlap(value, own=own and address["local"] == GATEWAY and address["prefixlen"] == 28)
    for value in tailnet:
        assert_no_overlap(value)
    return owned


def read_networks() -> list[dict]:
    identifiers = command(["docker", "network", "ls", "--quiet"]).split()
    if len(identifiers) > 128 or any(not value.isalnum() for value in identifiers):
        raise Blocked("invalid_docker_inventory")
    return json.loads(command(["docker", "network", "inspect", *identifiers])) if identifiers else []


def inventory(*, required: bool) -> dict | None:
    networks = read_networks()
    routes = json.loads(command(["ip", "-j", "-4", "route", "show", "table", "all"]))
    interfaces = json.loads(command(["ip", "-j", "-4", "address", "show"]))
    tailnet = json.loads(command(["tailscale", "status", "--json"]))
    if tailnet.get("BackendState") != "Running":
        raise Blocked("tailnet_inventory_unavailable")
    prefs = json.loads(command(["tailscale", "debug", "prefs"]))
    return check_inventory(networks, routes, interfaces, tailnet_prefixes([tailnet, prefs]), required=required)


def refresh() -> list[str]:
    try:
        inventory(required=True)
        addresses = resolve()
        apply_table(6, "filter", [])
        apply_table(4, "filter", addresses)
        apply_table(4, "raw", [], release_guard=True)
        return addresses
    except Exception:
        # Do not retain a stale provider allowance after a failed refresh. The
        # previous failure remains primary if installing the emergency deny fails.
        try:
            guard()
        except Exception:
            print("INVOICE_EGRESS_DENY_INSTALL_FAILED", file=sys.stderr)
        raise


def remove() -> None:
    owned = inventory(required=False)
    if owned and owned.get("Containers"):
        raise Blocked("disconnect_owned_network_before_removal")
    # Removal never stops/disconnects containers, removes networks, or edits units.
    apply_table(4, "filter", [], remove=True)
    apply_table(6, "filter", [], remove=True)
    apply_table(4, "raw", [], remove=True)


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("mode", choices=["inspect", "guard", "refresh", "remove", "service-stop"], nargs="?", default="inspect")
    parser.add_argument("--apply", action="store_true")
    args = parser.parse_args()
    if (args.mode == "inspect") == args.apply:
        parser.error("use --apply only with a mutating mode")
    if os.geteuid() != 0:
        raise Blocked("root_required_for_host_inventory")
    if args.mode == "service-stop" and tuple(os.environ.get(key) for key in (
            "SERVICE_RESULT", "EXIT_CODE", "EXIT_STATUS")) == ("success", "exited", "0"):
        # ExecStopPost also runs after successful oneshots. Only a confirmed
        # clean exit keeps their allowance; timeout/signal/unknown results deny.
        print("INVOICE_EGRESS_REFRESH_CLEAN_EXIT")
        return 0
    if args.mode == "inspect":
        inventory(required=False)
        addresses = resolve()
        for family, table in [(4, "raw"), (4, "filter"), (6, "filter")]:
            rows, chains = audit_rules(save(family, table), family, table)
            if (family, table) == (4, "filter"):
                if "DOCKER-USER" not in chains:
                    raise Blocked("docker_user_chain_missing")
        print(json.dumps({"mode": "inspect", "network": NETWORK, "bridge": BRIDGE,
                          "subnet": str(SUBNET), "providerHost": HOST, "publicIpv4": addresses,
                          "recordedAt": datetime.now(timezone.utc).isoformat(), "hostWrites": False,
                          "providerAuthenticated": False, "customerDeliveryQualified": False}, sort_keys=True))
        return 0
    os.umask(0o077)
    # A root-owned no-follow lock serializes only this helper; xtables has its
    # own bounded lock, and each partial restore commits one table atomically.
    fd = os.open(LOCK, os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600)
    with os.fdopen(fd, "w") as lock:
        metadata = os.fstat(lock.fileno())
        if metadata.st_uid != 0 or not stat.S_ISREG(metadata.st_mode) or metadata.st_mode & 0o077:
            raise Blocked("unsafe_helper_lock")
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise Blocked("helper_already_running") from None
        addresses: list[str] = []
        if args.mode in {"guard", "service-stop"}:
            guard()
        elif args.mode == "refresh":
            addresses = refresh()
        else:
            remove()
        print(json.dumps({"mode": args.mode, "network": NETWORK, "bridge": BRIDGE,
                          "subnet": str(SUBNET), "providerHost": HOST, "publicIpv4": addresses,
                          "recordedAt": datetime.now(timezone.utc).isoformat(),
                          "providerAuthenticated": False, "customerDeliveryQualified": False}, sort_keys=True))
    return 0


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except Blocked as error:
        print("Invoice egress blocked: " + str(error), file=sys.stderr)
        raise SystemExit(1)
    except Exception:
        print("Invoice egress blocked: unexpected_host_state", file=sys.stderr)
        raise SystemExit(1)
