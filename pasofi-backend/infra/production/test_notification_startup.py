"""Offline lifecycle regressions. All Docker/egress/health operations are fakes."""
from copy import deepcopy
import importlib.util
import hashlib
import io
import json
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import Mock, patch
from contextlib import redirect_stdout

SPEC = importlib.util.spec_from_file_location("notification_startup", Path(__file__).with_name("notification-startup.py"))
startup = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(startup)

CID = "a" * 64
IMAGE = "sha256:" + "b" * 64
INVOCATION = "c" * 32


def private_fixture_directory(candidates=None):
    # Hosted /tmp is normally mode1777. Production correctly rejects that
    # ancestor even when mkdtemp's child is0700; choose a safe existing parent
    # instead of patching the production check or changing a shared directory.
    parents = candidates if candidates is not None else (Path.home(), Path.cwd(), Path(tempfile.gettempdir()))
    for parent in parents:
        try:
            startup.check_parents(parent / "fixture-parent-check")
            return tempfile.TemporaryDirectory(prefix="pasofi-startup-test-", dir=parent)
        except (startup.Blocked, OSError):
            continue
    raise AssertionError("No writable fixture parent satisfies the production path contract")


class LifecycleTests(unittest.TestCase):
    def setUp(self):
        self.directory = private_fixture_directory()
        self.root = Path(self.directory.name)
        self.patches = [patch.object(startup, "ROOT", self.root),
                        patch.object(startup, "ROOT_UID", os.getuid()),
                        patch.dict(os.environ, {"INVOCATION_ID": INVOCATION})]
        for item in self.patches:
            item.start()
        self.addCleanup(self.directory.cleanup)
        for item in self.patches:
            self.addCleanup(item.stop)
        self.calls = []
        self.fault = None
        self.running = False
        self.readiness = "healthy"
        self.refresh_dependencies = ("Requisite=pasofi-notification-startup.service docker.service\n"
                                     "After=pasofi-notification-startup.service docker.service\n"
                                     "PartOf=pasofi-notification-startup.service\nActiveState=inactive\n")
        self.compose_path = self.root / "upgrade.compose.json"
        self.secret_path = self.root / "protected-key"
        self.write(self.secret_path, b"synthetic-not-a-provider-key")
        self.model = {"name": startup.PROJECT, "services": {"notification": {
            "image": IMAGE, "restart": "no", "environment": {"RESEND_API_KEY_FILE": "/run/secrets/resend_api_key"}}}}
        self.write(self.compose_path, self.model)
        labels = {startup.LABEL + key: value for key, value in {
            "project": startup.PROJECT, "service": "notification", "oneoff": "False",
            "project.working_dir": str(self.root), "project.config_files": str(self.compose_path),
            "project.environment_file": "/dev/null", "config-hash": "d" * 64}.items()}
        self.networks = [{"Id": str(index) * 64, "Name": name, "Driver": "bridge", "Scope": "local",
                          "Internal": not name.endswith("_invoice_egress"), "EnableIPv6": False,
                          "IPAM": {}, "Labels": {}, "Options": {}, "Containers": {}}
                         for index, name in enumerate(sorted(startup.NETWORKS), 1)]
        self.container = {"Id": CID, "Image": IMAGE,
                          "Config": {"Labels": labels, "Env": ["PRIVATE_VALUE=never-log-this"],
                                     "Healthcheck": {"Test": ["CMD", "node", "health.js"]}},
                          "HostConfig": {"RestartPolicy": {"Name": "no", "MaximumRetryCount": 0},
                                         "CapDrop": ["ALL"], "SecurityOpt": ["no-new-privileges:true"]},
                          "Mounts": [{"Type": "bind", "Source": str(self.secret_path),
                                      "Destination": "/run/secrets/resend_api_key", "RW": False}],
                          "NetworkSettings": {"Networks": {x["Name"]: {"NetworkID": x["Id"], "Aliases": ["notification"],
                                                                       "EndpointID": "", "IPAddress": ""}
                                                              for x in self.networks}},
                          "State": {"Running": False, "Paused": False, "Restarting": False}}
        self.manifest = {"version": 1, "project": startup.PROJECT, "service": "notification", "containerId": CID,
                         "imageId": IMAGE, "staticSha256": startup.digest(startup.stable_container(self.container)),
                         "compose": {"workingDirectory": str(self.root), "environmentFile": "/dev/null",
                                     "files": [{"path": str(self.compose_path), "sha256": startup.input_record(self.compose_path)["sha256"]}],
                                     "configHash": "d" * 64, "resolvedSha256": startup.digest(self.model)},
                         "inputs": [startup.input_record(self.secret_path)],
                         "networks": {x["Name"]: {"id": x["Id"], "sha256": startup.digest(startup.network_projection(x))}
                                      for x in self.networks}}
        record = {"service": "notification", "container_id": CID, "image_id": IMAGE, "config_hash": "d" * 64,
                  "runtime_sha256": "e" * 64, "working_directory": str(self.root),
                  "compose_files": self.manifest["compose"]["files"], "environment_files": [],
                  "environment_mode": "explicit-empty-device"}
        self.origin_path = self.root / "origin.json"
        self.write(self.origin_path, {"before": record, "prepared": record})
        self.manifest["originEvidence"] = {"path": str(self.origin_path), "sha256": startup.input_record(self.origin_path)["sha256"]}
        self.save_manifest()
        self.command_patch = patch.object(startup, "command", side_effect=self.command)
        self.egress_patch = patch.object(startup, "verify_egress")
        self.command_patch.start()
        self.egress_patch.start()
        self.addCleanup(self.command_patch.stop)
        self.addCleanup(self.egress_patch.stop)

    def write(self, path, value):
        path.write_bytes(value if isinstance(value, bytes) else json.dumps(value, sort_keys=True).encode())
        path.chmod(0o600)

    def save_manifest(self):
        self.write(self.root / "manifest.json", self.manifest)

    def command(self, args, **kwargs):
        self.calls.append(args)
        if args[0] == "systemctl":
            self.assertEqual(args[1:3], ["show", "pasofi-invoice-egress-refresh.service"])
            return self.refresh_dependencies.encode()
        if args[0] == str(startup.EGRESS):
            if self.fault == args[1]:
                raise startup.Blocked("synthetic_egress_failure")
            return b"{}"
        self.assertEqual(args[:3], startup.DOCKER)
        tail = args[3:]
        if tail == ["container", "inspect", CID]:
            value = deepcopy(self.container)
            value["State"].update(Running=self.running, Health={"Status": self.readiness})
            if self.running:
                for endpoint in value["NetworkSettings"]["Networks"].values():
                    endpoint.update(EndpointID="dynamic-endpoint", IPAddress="10.245.245.2")
            return json.dumps([value]).encode()
        if tail == ["container", "start", CID]:
            self.assertTrue((self.root / "startup-attempt.json").exists())
            self.running = True
            if self.fault == "lost-start":
                raise startup.Blocked("synthetic_lost_start")
            return CID.encode()
        if tail == ["container", "stop", "--time", "30", CID]:
            if self.fault != "stop":
                self.running = False
            if self.fault in {"stop", "lost-stop"}:
                raise startup.Blocked("synthetic_lost_stop")
            return CID.encode()
        if tail[:1] == ["compose"]:
            if tail[-3:] == ["config", "--format", "json"]:
                return json.dumps(self.model).encode()
            self.assertEqual(tail[-3:], ["config", "--hash", "notification"])
            return ("notification " + "d" * 64).encode()
        if tail == ["image", "inspect", "--format", "{{.Id}}", IMAGE]:
            return IMAGE.encode()
        if tail == ["network", "inspect", *sorted(startup.NETWORKS)]:
            return json.dumps(self.networks).encode()
        self.fail("Unexpected command; no other runtime operation is authorized")

    def mutations(self):
        return [args for args in self.calls if args[0] == str(startup.EGRESS)
                or args[3:5] in (["container", "start"], ["container", "stop"])]

    def marker(self):
        return startup.read_marker()

    def test_inspect_is_read_only_and_start_runs_guard_refresh_then_exact_id(self):
        self.assertEqual(startup.operate("inspect"), "prepared_stopped_container_verified")
        self.assertEqual(self.mutations(), [])
        self.assertEqual(startup.operate("start"), "owned_notification_ready")
        self.assertEqual(self.mutations(), [[str(startup.EGRESS), "guard", "--apply"],
                                           [str(startup.EGRESS), "refresh", "--apply"],
                                           [*startup.DOCKER, "container", "start", CID]])
        self.assertEqual(self.marker()["invocation"], INVOCATION)
        self.assertTrue(self.running)

    def test_dynamic_endpoint_changes_do_not_fake_static_configuration_drift(self):
        self.assertEqual(startup.operate("start"), "owned_notification_ready")
        self.assertEqual(startup.operate("stop"), "owned_container_stopped_and_deny_confirmed")
        self.assertIsNone(self.marker())
        self.assertFalse(self.running)
        self.assertEqual(startup.operate("cleanup"), "no_owned_start_attempt")

    def test_explicit_false_and_null_oom_setting_share_a_nonmutating_normal_form(self):
        created = deepcopy(self.container)
        created["HostConfig"]["OomKillDisable"] = False
        running = deepcopy(created)
        running["HostConfig"]["OomKillDisable"] = None
        original_created, original_running = deepcopy(created), deepcopy(running)
        prepared = startup.stable_container(created)
        initialized = startup.stable_container(running)
        self.assertEqual(startup.digest(prepared), startup.digest(initialized))
        self.assertIs(initialized["HostConfig"]["OomKillDisable"], False)
        self.assertEqual(created, original_created)
        self.assertEqual(running, original_running)
        self.assertEqual(initialized["HostConfig"], original_created["HostConfig"])

    def test_first_start_oom_normalization_keeps_the_original_manifest_and_readiness_gate(self):
        self.container["HostConfig"]["OomKillDisable"] = False
        self.manifest["staticSha256"] = startup.digest(startup.stable_container(self.container))
        self.save_manifest()
        original_manifest = (self.root / "manifest.json").read_bytes()

        def initialize_on_start(args, **kwargs):
            result = self.command(args, **kwargs)
            if args[3:] == ["container", "start", CID]:
                self.container["HostConfig"]["OomKillDisable"] = None
            return result

        with patch.object(startup, "command", side_effect=initialize_on_start):
            self.assertEqual(startup.operate("start"), "owned_notification_ready")
            self.assertTrue(self.running)
            self.assertIs(self.container["HostConfig"]["OomKillDisable"], None)
            self.assertEqual(startup.operate("stop"), "owned_container_stopped_and_deny_confirmed")
            self.assertEqual(startup.operate("inspect"), "prepared_stopped_container_verified")
        self.assertEqual((self.root / "manifest.json").read_bytes(), original_manifest)

    def test_true_zero_strings_and_missing_oom_setting_remain_distinct(self):
        self.container["HostConfig"]["OomKillDisable"] = False
        original = deepcopy(self.container)
        self.manifest["staticSha256"] = startup.digest(startup.stable_container(original))
        self.save_manifest()
        for value in (True, 0, "false", "null", "", [], {}, "missing"):
            self.container = deepcopy(original)
            self.calls.clear()
            if value == "missing":
                del self.container["HostConfig"]["OomKillDisable"]
            else:
                self.container["HostConfig"]["OomKillDisable"] = value
            before = deepcopy(self.container)
            with self.subTest(value=value), self.assertRaisesRegex(startup.Blocked, "container_static_changed"):
                startup.operate("start")
            self.assertEqual(self.mutations(), [])
            self.assertIsNone(self.marker())
            self.assertEqual(self.container, before)

    def test_null_oom_setting_does_not_hide_any_other_host_configuration_change(self):
        self.container["HostConfig"].update(OomKillDisable=False, ReadonlyRootfs=True, Privileged=False, Runtime="runc")
        original = deepcopy(self.container)
        self.manifest["staticSha256"] = startup.digest(startup.stable_container(original))
        self.save_manifest()
        for key, value in (("ReadonlyRootfs", False), ("Privileged", True), ("Runtime", "other"),
                           ("CapDrop", []), ("SecurityOpt", [])):
            self.container = deepcopy(original)
            self.container["HostConfig"].update(OomKillDisable=None, **{key: value})
            self.calls.clear()
            with self.subTest(field=key), self.assertRaisesRegex(startup.Blocked, "container_static_changed"):
                startup.operate("start")
            self.assertEqual(self.mutations(), [])
            self.assertIsNone(self.marker())

    def test_running_wrong_id_image_labels_and_restart_policy_fail_before_mutation(self):
        mutations = [lambda: setattr(self, "running", True),
                     lambda: self.container.update(Id="f" * 64),
                     lambda: self.container.update(Image="sha256:" + "f" * 64),
                     lambda: self.container["Config"]["Labels"].update({startup.LABEL + "service": "prepaid-access"}),
                     lambda: self.container["HostConfig"]["RestartPolicy"].update(Name="unless-stopped")]
        original = deepcopy(self.container)
        for mutate in mutations:
            self.container = deepcopy(original)
            self.running = False
            self.calls.clear()
            mutate()
            with self.subTest(mutate=mutate), self.assertRaises(startup.Blocked):
                startup.operate("start")
            self.assertEqual(self.mutations(), [])
            self.assertIsNone(self.marker())

    def test_config_mount_origin_network_and_input_drift_cannot_start(self):
        changes = [lambda: self.container["Config"]["Env"].append("INJECTED=1"),
                   lambda: self.container["Mounts"][0].update(RW=True),
                   lambda: self.container["Config"]["Labels"].update({startup.LABEL + "project.config_files": "/tmp/other.json"}),
                   lambda: self.networks[0].update(Id="f" * 64),
                   lambda: next(x for x in self.networks if x["Name"].endswith("_invoice_egress")).update(Containers={"f" * 64: {}}),
                   lambda: self.model["services"]["notification"].update(restart="always"),
                   lambda: self.secret_path.write_bytes(b"changed")]
        original_container, original_networks, original_model = deepcopy(self.container), deepcopy(self.networks), deepcopy(self.model)
        for change in changes:
            self.container, self.networks, self.model = deepcopy(original_container), deepcopy(original_networks), deepcopy(original_model)
            self.write(self.secret_path, b"synthetic-not-a-provider-key")
            self.calls.clear()
            change()
            with self.subTest(change=change), self.assertRaises(startup.Blocked):
                startup.operate("start")
            self.assertEqual(self.mutations(), [])

    def test_refresh_failure_never_starts_and_reinstalls_deny(self):
        self.fault = "refresh"
        with self.assertRaisesRegex(startup.Blocked, "start_failed_owned_container_contained"):
            startup.operate("start")
        self.assertEqual(self.mutations(), [[str(startup.EGRESS), "guard", "--apply"],
                                           [str(startup.EGRESS), "refresh", "--apply"],
                                           [str(startup.EGRESS), "guard", "--apply"]])
        self.assertIsNone(self.marker())

    def test_lost_start_response_stops_only_owned_container_and_denies(self):
        self.fault = "lost-start"
        with self.assertRaisesRegex(startup.Blocked, "start_failed_owned_container_contained"):
            startup.operate("start")
        self.assertFalse(self.running)
        self.assertIsNone(self.marker())
        self.assertEqual(self.mutations()[-2:], [[*startup.DOCKER, "container", "stop", "--time", "30", CID],
                                                [str(startup.EGRESS), "guard", "--apply"]])

    def test_health_failure_and_unexpected_exception_are_contained_without_details(self):
        with patch.object(startup, "health_ready", side_effect=RuntimeError("private-key-value")):
            output = io.StringIO()
            with redirect_stdout(output):
                self.assertEqual(startup.main(["start", "--apply"]), 1)
        self.assertFalse(self.running)
        self.assertIsNone(self.marker())
        self.assertNotIn("private-key", output.getvalue())
        self.assertNotIn("never-log", output.getvalue())
        self.assertIn("start_failed_owned_container_contained", output.getvalue())

    def test_cleanup_survives_changed_compose_and_lost_stop_response(self):
        startup.operate("start")
        self.compose_path.write_bytes(b"changed after startup")
        self.fault = "lost-stop"
        self.assertEqual(startup.operate("cleanup"), "owned_container_stopped_and_deny_confirmed")
        self.assertFalse(self.running)
        self.assertIsNone(self.marker())

    def test_stop_failure_still_attempts_deny_and_preserves_marker(self):
        startup.operate("start")
        self.fault = "stop"
        with self.assertRaisesRegex(startup.Blocked, "cleanup_unconfirmed"):
            startup.operate("cleanup")
        self.assertTrue(self.running)
        self.assertIsNotNone(self.marker())
        self.assertEqual(self.mutations()[-1], [str(startup.EGRESS), "guard", "--apply"])

    def test_replacement_is_not_stopped_and_deny_failure_is_not_success(self):
        startup.operate("start")
        self.container["Image"] = "sha256:" + "f" * 64
        self.calls.clear()
        with self.assertRaisesRegex(startup.Blocked, "cleanup_unconfirmed"):
            startup.operate("cleanup")
        self.assertEqual(self.mutations(), [[str(startup.EGRESS), "guard", "--apply"]])
        self.assertIsNotNone(self.marker())
        self.container["Image"] = IMAGE
        self.fault = "guard"
        with self.assertRaisesRegex(startup.Blocked, "cleanup_unconfirmed"):
            startup.operate("cleanup")
        self.assertIsNotNone(self.marker())

    def test_preflight_failure_has_no_cleanup_authority_over_existing_running_container(self):
        self.running = True
        with self.assertRaises(startup.Blocked):
            startup.operate("start")
        self.assertEqual(startup.operate("cleanup"), "no_owned_start_attempt")
        self.assertTrue(self.running)
        self.assertEqual(self.mutations(), [])

    def test_another_invocation_marker_cannot_stop_or_deny(self):
        startup.operate("start")
        self.calls.clear()
        with patch.dict(os.environ, {"INVOCATION_ID": "d" * 32}):
            with self.assertRaisesRegex(startup.Blocked, "different_start_invocation"):
                startup.operate("cleanup")
        self.assertEqual(self.mutations(), [])

    def test_private_files_symlinks_and_incomplete_provenance_refuse(self):
        manifest_path = self.root / "manifest.json"
        manifest_path.chmod(0o644)
        with self.assertRaisesRegex(startup.Blocked, "private_input_permissions"):
            startup.operate("start")
        manifest_path.chmod(0o600)
        self.origin_path.unlink()
        self.origin_path.symlink_to(self.compose_path)
        with self.assertRaises(OSError):
            startup.operate("start")
        self.origin_path.unlink()
        self.write(self.origin_path, {})
        self.manifest["originEvidence"]["sha256"] = startup.input_record(self.origin_path)["sha256"]
        self.save_manifest()
        with self.assertRaisesRegex(startup.Blocked, "origin_evidence_schema"):
            startup.operate("start")
        self.assertEqual(self.mutations(), [])

    def test_apply_and_invocation_are_required(self):
        with redirect_stdout(io.StringIO()):
            self.assertEqual(startup.main(["start"]), 1)
            with patch.dict(os.environ, {"INVOCATION_ID": ""}):
                self.assertEqual(startup.main(["start", "--apply"]), 1)
        self.assertEqual(self.mutations(), [])

    def test_refresh_timer_dependency_or_active_refresh_refuses_before_mutation(self):
        original = self.refresh_dependencies
        for altered in (original.replace("PartOf=pasofi-notification-startup.service", "PartOf="),
                        original.replace("After=pasofi-notification-startup.service", "After="),
                        original.replace("ActiveState=inactive", "ActiveState=activating")):
            self.refresh_dependencies = altered
            with self.assertRaisesRegex(startup.Blocked, "refresh_lifecycle_not_bound"):
                startup.operate("start")
            self.assertEqual(self.mutations(), [])
            self.assertIsNone(self.marker())
        dropin = Path(__file__).with_name("notification-refresh-ordering.conf").read_text()
        for key in ("Requisite", "After", "PartOf"):
            self.assertIn(key + "=pasofi-notification-startup.service", dropin)

    def test_manifest_boolean_version_is_not_a_schema_version(self):
        self.manifest["version"] = True
        self.save_manifest()
        with self.assertRaisesRegex(startup.Blocked, "manifest_scope"):
            startup.operate("start")
        self.assertEqual(self.mutations(), [])

    def test_helper_digest_and_permissions_are_checked(self):
        self.assertEqual(hashlib.sha256(Path(__file__).with_name("invoice-egress.py").read_bytes()).hexdigest(),
                         startup.EGRESS_SHA256)
        path = self.root / "egress-helper"
        self.write(path, b"unrecognized helper")
        path.chmod(0o755)
        self.egress_patch.stop()
        with patch.object(startup, "EGRESS", path):
            with self.assertRaisesRegex(startup.Blocked, "egress_helper_changed"):
                startup.verify_egress()
            path.chmod(0o777)
            with self.assertRaises(startup.Blocked):
                startup.verify_egress()

    def test_unit_binds_cleanup_to_notification_without_starting_docker(self):
        text = Path(__file__).with_name("pasofi-notification-startup.service").read_text()
        for value in ("Requisite=docker.service", "PartOf=docker.service", "RemainAfterExit=yes",
                      "ExecStopPost=/usr/local/sbin/pasofi-notification-startup cleanup --apply",
                      "ProtectHome=read-only", "TimeoutStartSec=25min", "TimeoutStopSec=10min"):
            self.assertIn(value, text)
        self.assertNotIn("Requires=docker.service", text)
        self.assertNotIn("Restart=", text)
        self.assertNotIn("OnFailure=", text)  # No unverified alert/send dependency.

    def test_command_timeout_terminates_owned_process_group_before_cleanup(self):
        self.command_patch.stop()
        process = Mock(pid=43210)
        process.communicate.side_effect = [startup.subprocess.TimeoutExpired("owned-child", 20), (b"", b"")]
        with patch.object(startup.shutil, "which", return_value="/usr/bin/owned-tool"), \
                patch.object(startup.subprocess, "Popen", return_value=process) as popen, \
                patch.object(startup.os, "killpg") as killpg:
            with self.assertRaisesRegex(startup.Blocked, "command_timeout"):
                startup.command(["owned-tool"])
            self.assertTrue(popen.call_args.kwargs["start_new_session"])
            killpg.assert_called_once_with(43210, startup.signal.SIGKILL)
            self.assertEqual(process.communicate.call_count, 2)


class FixtureParentTests(unittest.TestCase):
    def test_shared_temp_parent_is_rejected_and_private_fallback_is_unchanged(self):
        with private_fixture_directory() as directory:
            root = Path(directory)
            shared, private = root / "shared", root / "private"
            shared.mkdir(mode=0o700)
            shared.chmod(0o1777)  # Only this owned disposable fixture is changed.
            private.mkdir(mode=0o700)
            with self.assertRaisesRegex(startup.Blocked, "unsafe_input_parent"):
                startup.check_parents(shared / "candidate")
            with private_fixture_directory([shared, private]) as selected:
                self.assertEqual(Path(selected).parent, private)
                startup.check_parents(Path(selected) / "manifest.json")
            self.assertEqual(shared.stat().st_mode & 0o7777, 0o1777)
            self.assertEqual(private.stat().st_mode & 0o7777, 0o700)


if __name__ == "__main__":
    unittest.main()
