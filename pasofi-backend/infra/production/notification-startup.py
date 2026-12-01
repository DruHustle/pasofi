#!/usr/bin/env python3
"""Start only a provenance-bound, already-created PasoFi notification container.

Default inspect is read-only. Mutations require --apply and the owning systemd
invocation. No create, Compose up, build, pull, network or credential operations.
Private inputs and command output are never printed. See NOTIFICATION_STARTUP.md.
"""
from __future__ import annotations

import argparse
from contextlib import contextmanager
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import signal
import stat
import subprocess
import sys
import time

ROOT = Path("/var/lib/onesa/pasofi-invoice-delivery/notification")
ROOT_UID = 0
PROJECT = "pasofi-production"
SERVICE = "notification"
LABEL = "com.docker.compose."
NETWORKS = {PROJECT + "_database", PROJECT + "_services", PROJECT + "_invoice_egress"}
EGRESS = Path("/usr/local/sbin/pasofi-invoice-egress")
EGRESS_SHA256 = "5a4f7f5cbe7e572849a927d92430a15cb91f671b3d2bfe232b593d7bbe687cf7"
HEX = re.compile(r"[0-9a-f]{64}\Z")
INVOCATION = re.compile(r"[0-9a-f]{32}\Z")
DOCKER = ["docker", "--host", "unix:///var/run/docker.sock"]
MAX_BYTES = 2_000_000


class Blocked(RuntimeError):
    """Only fixed reason codes may leave this process."""


def require(condition, code):
    if not condition:
        raise Blocked(code)


def digest(value):
    return hashlib.sha256(json.dumps(value, sort_keys=True, separators=(",", ":"),
                                     ensure_ascii=True).encode()).hexdigest()


def exact_keys(value, keys, code):
    require(type(value) is dict and set(value) == set(keys), code)


def absolute_path(value):
    require(type(value) is str and len(value) < 4096 and value.startswith("/")
            and all(c.isprintable() for c in value) and "," not in value
            and not {"", ".", ".."}.intersection(value.split("/")[1:]), "invalid_input_path")
    return Path(value)


def check_parents(path):
    # No symlink traversal. Existing operator-owned home directories are allowed;
    # manifest and operational files themselves remain root-private and hashed.
    for parent in reversed(path.parents):
        info = parent.lstat()
        require(stat.S_ISDIR(info.st_mode) and not info.st_mode & 0o022,
                "unsafe_input_parent")


def read_file(path, *, private=False, executable=False):
    check_parents(path)
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    try:
        info = os.fstat(fd)
        require(stat.S_ISREG(info.st_mode) and info.st_nlink == 1
                and info.st_size <= MAX_BYTES and not info.st_mode & 0o022,
                "unsafe_input_file")
        if private:
            require(info.st_uid == ROOT_UID and stat.S_IMODE(info.st_mode) == 0o600,
                    "private_input_permissions")
        if executable:
            require(info.st_uid == ROOT_UID and stat.S_IMODE(info.st_mode) == 0o755,
                    "helper_permissions")
        data = os.read(fd, MAX_BYTES + 1)
        require(len(data) <= MAX_BYTES, "input_too_large")
        after = os.fstat(fd)
        require((info.st_size, info.st_mtime_ns, info.st_ctime_ns) ==
                (after.st_size, after.st_mtime_ns, after.st_ctime_ns), "input_changed")
        return data, info
    finally:
        os.close(fd)


def decode(data):
    def no_duplicates(pairs):
        result = {}
        for key, value in pairs:
            require(key not in result, "duplicate_json_key")
            result[key] = value
        return result
    try:
        return json.loads(data, object_pairs_hook=no_duplicates)
    except (ValueError, UnicodeError):
        raise Blocked("invalid_json") from None


def check_root():
    check_parents(ROOT / "manifest.json")
    info = ROOT.lstat()
    require(stat.S_ISDIR(info.st_mode) and info.st_uid == ROOT_UID
            and stat.S_IMODE(info.st_mode) == 0o700, "private_directory_permissions")


def command(args, *, timeout=20):
    executable = shutil.which(args[0], path="/usr/sbin:/usr/bin:/sbin:/bin")
    require(executable is not None, "required_tool_missing")
    try:
        process = subprocess.Popen([executable, *args[1:]], stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                                   start_new_session=True, cwd=ROOT,
                                   env={"PATH": "/usr/sbin:/usr/bin:/sbin:/bin", "LC_ALL": "C",
                                        "DOCKER_CONFIG": str(ROOT / "docker-config")})
        try:
            stdout, stderr = process.communicate(timeout=timeout)
        except subprocess.TimeoutExpired:
            # An egress helper may have an xtables child. Do not leave that
            # child applying a late rule while the failure path installs deny.
            try:
                os.killpg(process.pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
            process.communicate(timeout=5)
            raise Blocked("command_timeout") from None
    except (OSError, subprocess.TimeoutExpired):
        raise Blocked("command_unavailable") from None
    require(process.returncode == 0 and len(stdout) <= MAX_BYTES
            and len(stderr) <= MAX_BYTES, "command_failed")
    return stdout


def inspect_container(container_id):
    require(type(container_id) is str and HEX.fullmatch(container_id), "invalid_container_id")
    items = decode(command([*DOCKER, "container", "inspect", container_id]))
    require(type(items) is list and len(items) == 1 and type(items[0]) is dict,
            "container_inspection_invalid")
    return items[0]


def owned_container(item, manifest):
    labels = item.get("Config", {}).get("Labels", {}) or {}
    require(item.get("Id") == manifest["containerId"] and item.get("Image") == manifest["imageId"]
            and labels.get(LABEL + "project") == PROJECT
            and labels.get(LABEL + "service") == SERVICE
            and str(labels.get(LABEL + "oneoff")).lower() == "false",
            "container_identity_changed")


def stable_container(item):
    mounts = item.get("Mounts")
    require(type(mounts) is list and all(type(x) is dict and type(x.get("Destination")) is str
                                       for x in mounts), "mounts_invalid")
    require(len({x["Destination"] for x in mounts}) == len(mounts), "mounts_invalid")
    network = item.get("NetworkSettings", {}).get("Networks")
    require(type(network) is dict and set(network) == NETWORKS, "network_set_changed")
    # EndpointID, IPAddress, Gateway, SandboxID and DNSNames change at start.
    # Bind configured endpoint properties, not that transient runtime state.
    configured = {name: {key: value.get(key) for key in
                        ("IPAMConfig", "Links", "Aliases", "DriverOpts", "GwPriority")}
                  for name, value in network.items()}
    host = item.get("HostConfig")
    require(type(host) is dict, "host_config_invalid")
    host = dict(host)
    # Docker can initialize an explicit false to null on first start. Both
    # retain default OOM killing; do not coerce true, numeric zero or strings,
    # and do not invent a value when the field is absent.
    if "OomKillDisable" in host and (host["OomKillDisable"] is None or host["OomKillDisable"] is False):
        host["OomKillDisable"] = False
    return {**{key: item.get(key) for key in ("Id", "Image", "Config")}, "HostConfig": host,
            "Mounts": sorted(mounts, key=lambda x: x["Destination"]), "Networks": configured}


def network_projection(item):
    return {key: item.get(key) for key in
            ("Id", "Name", "Driver", "Scope", "Internal", "EnableIPv6", "IPAM", "Options", "Labels")}


def input_record(path):
    """Private preparation convenience; no output or mutation. Hash actual bytes."""
    data, info = read_file(absolute_path(str(path)))
    return {"path": str(path), "sha256": hashlib.sha256(data).hexdigest(),
            "uid": info.st_uid, "gid": info.st_gid, "mode": stat.S_IMODE(info.st_mode)}


def validate_origin_evidence(data, manifest):
    evidence = decode(data)
    exact_keys(evidence, ("before", "prepared"), "origin_evidence_schema")
    fields = ("service", "container_id", "image_id", "config_hash", "runtime_sha256",
              "working_directory", "compose_files", "environment_files", "environment_mode")
    for record in evidence.values():
        exact_keys(record, fields, "origin_record_schema")
        require(record["service"] == SERVICE and type(record["container_id"]) is str
                and HEX.fullmatch(record["container_id"]) and type(record["image_id"]) is str
                and re.fullmatch(r"sha256:[0-9a-f]{64}", record["image_id"])
                and all(type(record[key]) is str and HEX.fullmatch(record[key])
                        for key in ("config_hash", "runtime_sha256")), "origin_record_identity")
        absolute_path(record["working_directory"])
        require(record["environment_mode"] in {"explicit-empty-device", "recorded-files", "self-contained-json"},
                "origin_environment_invalid")
        for key in ("compose_files", "environment_files"):
            require(type(record[key]) is list and len(record[key]) <= 32, "origin_record_inputs")
            for item in record[key]:
                exact_keys(item, ("path", "sha256"), "origin_record_input_schema")
                absolute_path(item["path"])
                require(type(item["sha256"]) is str and HEX.fullmatch(item["sha256"]), "origin_record_input_hash")
        require(bool(record["compose_files"]), "origin_compose_missing")
    prepared = evidence["prepared"]
    require(prepared["container_id"] == manifest["containerId"]
            and prepared["image_id"] == manifest["imageId"]
            and evidence["before"]["image_id"] == manifest["imageId"]
            and prepared["config_hash"] == manifest["compose"]["configHash"]
            and prepared["working_directory"] == str(ROOT)
            and prepared["compose_files"] == manifest["compose"]["files"]
            and prepared["environment_files"] == []
            and prepared["environment_mode"] == "explicit-empty-device", "origin_prepared_mismatch")


def validate_manifest():
    raw, _ = read_file(ROOT / "manifest.json", private=True)
    manifest = decode(raw)
    exact_keys(manifest, ("version", "project", "service", "containerId", "imageId", "compose",
                          "staticSha256", "networks", "inputs", "originEvidence"), "manifest_schema")
    require(type(manifest["version"]) is int and manifest["version"] == 1
            and manifest["project"] == PROJECT and manifest["service"] == SERVICE,
            "manifest_scope")
    require(type(manifest["containerId"]) is str and HEX.fullmatch(manifest["containerId"])
            and type(manifest["imageId"]) is str and re.fullmatch(r"sha256:[0-9a-f]{64}", manifest["imageId"])
            and type(manifest["staticSha256"]) is str and HEX.fullmatch(manifest["staticSha256"]), "manifest_identity")
    origin = manifest["originEvidence"]
    exact_keys(origin, ("path", "sha256"), "origin_schema")
    require(absolute_path(origin["path"]).parent == ROOT, "origin_path")
    origin_data, _ = read_file(Path(origin["path"]), private=True)
    require(hashlib.sha256(origin_data).hexdigest() == origin["sha256"], "origin_evidence_changed")
    compose = manifest["compose"]
    exact_keys(compose, ("workingDirectory", "environmentFile", "files", "configHash", "resolvedSha256"),
               "compose_schema")
    require(compose["workingDirectory"] == str(ROOT) and compose["environmentFile"] == "/dev/null"
            and all(type(compose[key]) is str and HEX.fullmatch(compose[key])
                    for key in ("configHash", "resolvedSha256")), "compose_origin_invalid")
    files = compose["files"]
    require(type(files) is list and 1 <= len(files) <= 8, "compose_inputs_invalid")
    paths = []
    for record in files:
        exact_keys(record, ("path", "sha256"), "compose_input_schema")
        path = absolute_path(record["path"])
        require(path.parent == ROOT and path.name.endswith(".compose.json"), "compose_input_path")
        data, _ = read_file(path, private=True)
        require(hashlib.sha256(data).hexdigest() == record["sha256"], "compose_input_changed")
        model = decode(data)
        require(type(model) is dict and type(model.get("services")) is dict
                and not any(key in model for key in ("include", "extends"))
                and all(type(service) is dict and not any(key in service for key in ("env_file", "extends"))
                        for service in model["services"].values()), "compose_input_not_self_contained")
        paths.append(str(path))
    require(len(set(paths)) == len(paths), "duplicate_compose_input")
    validate_origin_evidence(origin_data, manifest)
    require(type(manifest["inputs"]) is list and len(manifest["inputs"]) <= 64, "inputs_invalid")
    seen = set()
    for record in manifest["inputs"]:
        exact_keys(record, ("path", "sha256", "uid", "gid", "mode"), "input_schema")
        path = absolute_path(record["path"])
        require(str(path) not in seen and input_record(path) == record, "bound_input_changed")
        seen.add(str(path))
    networks = manifest["networks"]
    require(type(networks) is dict and set(networks) == NETWORKS, "manifest_networks_invalid")
    for record in networks.values():
        exact_keys(record, ("id", "sha256"), "network_schema")
        require(all(type(record[key]) is str and HEX.fullmatch(record[key]) for key in record),
                "network_identity_invalid")
    return manifest, hashlib.sha256(raw).hexdigest()


def verify_egress():
    data, _ = read_file(EGRESS, executable=True)
    require(hashlib.sha256(data).hexdigest() == EGRESS_SHA256, "egress_helper_changed")


def verify_refresh_ordering():
    # Prevent a separately triggered refresh from reopening the cleanup deny.
    # Read resolved dependencies, not merely an installed drop-in on disk.
    raw = command(["systemctl", "show", "pasofi-invoice-egress-refresh.service",
                   "--property=Requisite", "--property=After", "--property=PartOf", "--property=ActiveState"])
    fields = {}
    for line in raw.decode().splitlines():
        key, separator, value = line.partition("=")
        require(separator and key not in fields, "refresh_ordering_invalid")
        fields[key] = value
    require(set(fields) == {"Requisite", "After", "PartOf", "ActiveState"}
            and all("pasofi-notification-startup.service" in fields[key].split()
                    for key in ("Requisite", "After", "PartOf"))
            and fields["ActiveState"] in {"inactive", "failed"}, "refresh_lifecycle_not_bound")


def egress(mode):
    require(mode in {"guard", "refresh"}, "egress_mode_invalid")
    verify_egress()
    command([str(EGRESS), mode, "--apply"], timeout=480)


def verify(manifest, *, running):
    item = inspect_container(manifest["containerId"])
    owned_container(item, manifest)
    state = item.get("State", {})
    require(state.get("Running") is running and state.get("Paused") is False
            and state.get("Restarting") is False and not state.get("Dead", False), "container_state_invalid")
    require(item.get("HostConfig", {}).get("RestartPolicy") == {"Name": "no", "MaximumRetryCount": 0},
            "container_restart_policy")
    require(type(item.get("Config", {}).get("Healthcheck")) is dict
            and item["Config"]["Healthcheck"].get("Test", ["NONE"])[0] != "NONE", "healthcheck_missing")
    require(digest(stable_container(item)) == manifest["staticSha256"], "container_static_changed")
    labels = item["Config"]["Labels"]
    compose = manifest["compose"]
    files = [x["path"] for x in compose["files"]]
    require(labels.get(LABEL + "project.working_dir") == str(ROOT)
            and labels.get(LABEL + "project.config_files") == ",".join(files)
            and labels.get(LABEL + "project.environment_file") == "/dev/null"
            and labels.get(LABEL + "config-hash") == compose["configHash"], "container_origin_changed")
    bound = {x["path"] for x in manifest["inputs"]}
    mounts = item["Mounts"]
    require(all(x.get("Type") == "bind" and x.get("RW") is False and x.get("Source") in bound
                for x in mounts), "mount_input_not_bound")
    require({x["Source"] for x in mounts} == bound, "input_set_differs_from_mounts")
    prefix = [*DOCKER, "compose", "--project-name", PROJECT, "--project-directory", str(ROOT),
              "--env-file", "/dev/null"]
    for path in files:
        prefix += ["-f", path]
    model = decode(command([*prefix, "config", "--format", "json"]))
    require(digest(model) == compose["resolvedSha256"] and model.get("name") == PROJECT
            and SERVICE in model.get("services", {}), "compose_model_changed")
    require(command([*prefix, "config", "--hash", SERVICE]).decode().strip() ==
            SERVICE + " " + compose["configHash"], "compose_hash_changed")
    service = model["services"][SERVICE]
    require(service.get("restart") == "no" and service.get("image") == manifest["imageId"],
            "compose_service_not_pinned")
    require(command([*DOCKER, "image", "inspect", "--format", "{{.Id}}", manifest["imageId"]]).decode().strip()
            == manifest["imageId"], "image_changed")
    networks = decode(command([*DOCKER, "network", "inspect", *sorted(NETWORKS)]))
    require(type(networks) is list and len(networks) == len(NETWORKS)
            and {x.get("Name") for x in networks} == NETWORKS, "network_inventory_invalid")
    for network in networks:
        name = network["Name"]
        expected = manifest["networks"][name]
        require(network.get("Id") == expected["id"] and digest(network_projection(network)) == expected["sha256"]
                and network.get("Driver") == "bridge" and network.get("Scope") == "local",
                "network_identity_changed")
        actual_id = item["NetworkSettings"]["Networks"][name].get("NetworkID")
        require(actual_id == expected["id"] or (not running and actual_id in (None, "")),
                "container_network_identity_changed")
        if name.endswith("_invoice_egress"):
            require(set((network.get("Containers") or {}).keys()) <= {manifest["containerId"]},
                    "invoice_network_has_other_endpoint")
        else:
            require(network.get("Internal") is True, "internal_network_not_internal")
    return item


@contextmanager
def lifecycle_lock():
    check_root()
    path = ROOT / (".pasofi-release-" + PROJECT + ".lock")
    fd = os.open(path, os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW, 0o600)
    try:
        info = os.fstat(fd)
        require(stat.S_ISREG(info.st_mode) and info.st_nlink == 1 and info.st_uid == ROOT_UID
                and stat.S_IMODE(info.st_mode) == 0o600, "unsafe_lifecycle_lock")
        # Same origin lock used by release-deploy; no parallel lifecycle mutation.
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise Blocked("notification_lifecycle_busy") from None
        yield
    finally:
        os.close(fd)


def sync_directory():
    fd = os.open(ROOT, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def read_marker():
    path = ROOT / "startup-attempt.json"
    try:
        data, _ = read_file(path, private=True)
    except FileNotFoundError:
        return None
    marker = decode(data)
    exact_keys(marker, ("version", "invocation", "manifestSha256", "containerId", "imageId"), "marker_schema")
    require(type(marker["version"]) is int and marker["version"] == 1
            and type(marker["invocation"]) is str and INVOCATION.fullmatch(marker["invocation"])
            and type(marker["containerId"]) is str and HEX.fullmatch(marker["containerId"])
            and type(marker["manifestSha256"]) is str and HEX.fullmatch(marker["manifestSha256"])
            and type(marker["imageId"]) is str and re.fullmatch(r"sha256:[0-9a-f]{64}", marker["imageId"]),
            "marker_invalid")
    return marker


def write_marker(marker):
    path = ROOT / "startup-attempt.tmp"
    # A stale partial write is evidence, not an input to silently overwrite.
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
    try:
        data = json.dumps(marker, sort_keys=True).encode() + b"\n"
        with os.fdopen(fd, "wb", closefd=False) as handle:
            handle.write(data)
            handle.flush()
        os.fsync(fd)
    finally:
        os.close(fd)
    os.replace(path, ROOT / "startup-attempt.json")
    sync_directory()


def invocation_id():
    value = os.environ.get("INVOCATION_ID", "")
    require(INVOCATION.fullmatch(value) is not None, "systemd_invocation_required")
    return value


def cleanup(marker):
    """Contain only a recorded attempt, even if current Compose files changed."""
    stopped = denied = False
    try:
        item = inspect_container(marker["containerId"])
        owned_container(item, marker)
        if item.get("State", {}).get("Running") is not False:
            try:
                command([*DOCKER, "container", "stop", "--time", "30", marker["containerId"]], timeout=45)
            except Exception:
                pass  # A lost response is resolved only by the bounded readback.
        item = inspect_container(marker["containerId"])
        owned_container(item, marker)
        state = item.get("State", {})
        stopped = (state.get("Running") is False and state.get("Restarting") is False
                   and item.get("HostConfig", {}).get("RestartPolicy") == {"Name": "no", "MaximumRetryCount": 0})
    except Exception:
        pass
    try:
        egress("guard")
        denied = True
    except Exception:
        pass
    require(stopped and denied, "cleanup_unconfirmed")
    (ROOT / "startup-attempt.json").unlink()
    sync_directory()


def health_ready(manifest):
    deadline = time.monotonic() + 60
    while time.monotonic() < deadline:
        item = inspect_container(manifest["containerId"])
        owned_container(item, manifest)
        require(item.get("State", {}).get("Running") is True, "container_exited_before_ready")
        status = item["State"].get("Health", {}).get("Status")
        if status == "healthy":
            return
        require(status in {"starting", "unhealthy"}, "health_status_invalid")
        time.sleep(2)
    raise Blocked("health_deadline")


def operate(action):
    check_root()
    if action == "inspect":
        manifest, _ = validate_manifest()
        verify_egress()
        verify_refresh_ordering()
        verify(manifest, running=False)
        return "prepared_stopped_container_verified"
    invocation = invocation_id()
    with lifecycle_lock():
        marker = read_marker()
        if action in {"stop", "cleanup"}:
            if marker is None:
                require(action == "cleanup", "owned_attempt_missing")
                return "no_owned_start_attempt"
            require(marker["invocation"] == invocation, "different_start_invocation")
            cleanup(marker)
            return "owned_container_stopped_and_deny_confirmed"
        manifest, manifest_sha = validate_manifest()
        verify_egress()
        verify_refresh_ordering()
        verify(manifest, running=False)
        if marker:
            require(marker["containerId"] == manifest["containerId"] and marker["imageId"] == manifest["imageId"]
                    and marker["manifestSha256"] == manifest_sha, "previous_attempt_requires_review")
        marker = {"version": 1, "invocation": invocation, "manifestSha256": manifest_sha,
                  "containerId": manifest["containerId"], "imageId": manifest["imageId"]}
        # Durable authorization precedes every possible runtime mutation, so
        # ExecStopPost can contain a timeout or signal between these operations.
        write_marker(marker)
        try:
            egress("guard")
            egress("refresh")
            fresh, fresh_sha = validate_manifest()
            require(fresh_sha == manifest_sha, "manifest_changed_during_start")
            verify_refresh_ordering()
            verify(fresh, running=False)
            command([*DOCKER, "container", "start", manifest["containerId"]], timeout=30)
            health_ready(manifest)
            fresh, fresh_sha = validate_manifest()
            require(fresh_sha == manifest_sha, "manifest_changed_during_start")
            verify(fresh, running=True)
        except Exception:
            cleanup(marker)
            raise Blocked("start_failed_owned_container_contained") from None
        return "owned_notification_ready"


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", nargs="?", choices=("inspect", "start", "stop", "cleanup"), default="inspect")
    parser.add_argument("--apply", action="store_true")
    args = parser.parse_args(argv)
    try:
        require(os.geteuid() == ROOT_UID, "root_required")
        require(args.action == "inspect" or args.apply, "explicit_apply_required")
        result = operate(args.action)
        print(json.dumps({"status": "ok", "result": result}))
        return 0
    except Blocked as error:
        print(json.dumps({"status": "blocked", "reason": str(error)}))
    except Exception:
        print(json.dumps({"status": "blocked", "reason": "private_input_or_runtime_unavailable"}))
    return 1


if __name__ == "__main__":
    raise SystemExit(main())
