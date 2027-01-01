"""Offline safety tests: no Docker daemon, SSH connection or secrets are needed."""
import argparse
import contextlib
import copy
import hashlib
import importlib.util
import io
import json
import os
from pathlib import Path
import subprocess
import tarfile
import tempfile
import unittest
from unittest.mock import patch

SPEC = importlib.util.spec_from_file_location("release_deploy", Path(__file__).with_name("release-deploy.py"))
DEPLOY = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(DEPLOY)
COMMIT = "a" * 40
OLD_IMAGE = "sha256:" + "1" * 64
NEW_IMAGE = "sha256:" + "2" * 64
# The runtime steps of the fixture's release.
STEPS = [["network"], ["identity", "internal-gateway"], ["prepaid-access"], ["notification", "web", "gateway"]]


class ReleaseSafetyTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory(prefix="pasofi release test ")
        self.addCleanup(self.temporary.cleanup)
        # Docker reports canonical bind sources, including /private/var on macOS.
        self.root = Path(self.temporary.name).resolve()
        self.compose_file = self.root / "compose.yaml"
        self.compose_file.write_text("services: {}\n")
        self.env_file = self.root / "protected.env"
        self.env_file.write_text("EXAMPLE=not-a-secret\n")
        self.retained_id = self.root / "cluster-system-id"
        self.retained_id.write_text("1234567890123456789\n")
        self.retained_id.chmod(0o600)
        self.production = self.root / "existing-production"
        self.production.mkdir()
        self.source_files = ["compose.yaml", "entrypoint.mjs", "apply-grants.mjs", "role-policies.json",
                             "gateway/internal.conf", "gateway/internal-common.conf", "gateway/public.conf.template"]
        for relative in self.source_files:
            path = self.production / relative
            path.parent.mkdir(exist_ok=True)
            path.write_text("// fixture\n")
        self.model = {"name": "existing", "services": {}, "volumes": {"database": {"name": "existing-data", "external": True}},
                      "networks": {"services": {"name": "existing-services"}}, "secrets": {}}
        names = ["network", "identity", "prepaid-access", "notification", "web", "gateway", "internal-gateway", "postgres", "radius",
                 "radius-api", "network-migrate", "identity-migrate", "prepaid-access-migrate", "notification-migrate"]
        self.containers = {}
        for name in names:
            service = {"image": "original/" + name + ":qualified", "environment": {"EXISTING_GATE": "false"},
                       "networks": {"services": None}}
            if name in ("network", "identity", "prepaid-access", "notification", "gateway"):
                service["tmpfs"] = ["/tmp"]
            if name == "gateway":
                service["tmpfs"].append("/run/secrets:mode=0700")
            if name in ("network", "identity", "prepaid-access", "notification") or name.endswith("-migrate"):
                service["volumes"] = [{"type": "bind", "source": str(self.production / "entrypoint.mjs"),
                                       "target": "/opt/pamofi/entrypoint.mjs", "read_only": True}]
            if name.endswith("-migrate"):
                service["volumes"] += [{"type": "bind", "source": str(self.production / filename),
                                         "target": "/opt/pamofi/" + filename, "read_only": True}
                                        for filename in ("apply-grants.mjs", "role-policies.json")]
            if name == "postgres":
                service["environment"]["PGDATA"] = "/var/lib/postgresql/data/pgdata"
                service["volumes"] = [{"type": "volume", "source": "database", "target": "/var/lib/postgresql/data"}]
            if name == "gateway":
                service["volumes"] = [{"type": "bind", "source": str(self.production / "gateway/public.conf.template"),
                                       "target": "/etc/nginx/templates/default.conf.template", "read_only": True}]
                service["ports"] = [{"target": 443, "published": "8443", "host_ip": "127.0.0.1", "protocol": "tcp"}]
            if name == "internal-gateway":
                service["networks"]["services"] = {"aliases": ["identity.internal", "prepaid.internal", "network.internal",
                                                                "notification.internal", "assistant.internal"]}
                service["volumes"] = [{"type": "bind", "source": str(self.production / "gateway/internal.conf"),
                                       "target": "/etc/nginx/conf.d/default.conf", "read_only": True}]
            self.model["services"][name] = service
            if name.endswith("-migrate"):
                continue
            mounts = [{"Type": volume["type"], "Source": volume["source"], "Destination": volume["target"],
                       "Name": "existing-data" if volume["type"] == "volume" else "", "RW": not volume.get("read_only", False)}
                      for volume in service.get("volumes", [])]
            labels = {DEPLOY.LABEL + "project": "existing", DEPLOY.LABEL + "service": name,
                      DEPLOY.LABEL + "project.working_dir": str(self.root),
                      DEPLOY.LABEL + "project.environment_file": str(self.env_file),
                      DEPLOY.LABEL + "project.config_files": str(self.compose_file)}
            self.containers[name] = {"Id": name + "-old", "Image": OLD_IMAGE, "State": {"Running": True},
                                     "Config": {"Labels": labels, "Env": ["PATH=/image/bin"] + [k + "=" + v for k, v in service["environment"].items()]},
                                     "Mounts": mounts, "NetworkSettings": {"Networks": {"existing-services": {}}},
                                     "HostConfig": {"PortBindings": {}, "Tmpfs": {
                                         entry.partition(":")[0]: entry.partition(":")[2] for entry in service.get("tmpfs", [])}}}
            self.containers[name]["Name"] = "/existing-" + name + "-1"
            self.containers[name]["NetworkSettings"]["Networks"]["existing-services"]["Aliases"] = [
                "existing-" + name + "-1", name, *(service["networks"]["services"] or {}).get("aliases", [])]
        self.containers["gateway"]["HostConfig"]["PortBindings"] = {"443/tcp": [{"HostIp": "127.0.0.1", "HostPort": "8443"}]}
        self.archive = self.root / "source.tar.gz"
        self.write_archive()
        self.manifest = {"schema": 1, "commit": COMMIT,
                         "archive_sha256": hashlib.sha256(self.archive.read_bytes()).hexdigest(),
                         "services": ["prepaid-access", "notification", "web", "identity", "network"],
                         "migrations": ["prepaid-access", "notification", "identity", "network"]}
        self.manifest_file = self.root / "release.json"
        self.manifest_file.write_text(json.dumps(self.manifest))
        self.args = argparse.Namespace(manifest=str(self.manifest_file), archive=str(self.archive),
                                       expected_database_id="1234567890123456789", env_file=[str(self.env_file)],
                                       host=None, project=None, release_root=str(self.root / "records"), apply=False,
                                       discover_existing=False)

    def write_archive(self, commit=COMMIT, extra=None):
        with tarfile.open(self.archive, "w:gz", format=tarfile.PAX_FORMAT, pax_headers={"comment": commit}) as bundle:
            for relative in self.source_files:
                data = b"// pinned fixture\n"
                member = tarfile.TarInfo("pasofi/pasofi-backend/infra/production/" + relative)
                member.size = len(data)
                bundle.addfile(member, io.BytesIO(data))
            if extra:
                bundle.addfile(extra)

    def compose_result(self, argv):
        model = copy.deepcopy(self.model)
        # Simulate Compose's environment and volume-by-target merges.
        for index, argument in enumerate(argv):
            if argument == "-f" and argv[index + 1].endswith(".json"):
                overlay = json.loads(Path(argv[index + 1]).read_text())
                for name, change in overlay["services"].items():
                    service = model["services"][name]
                    if "image" in change:
                        service["image"] = change["image"]
                    if "environment" in change:
                        service.setdefault("environment", {}).update(change["environment"])
                    if "volumes" in change:
                        replacements = {v["target"]: v for v in change["volumes"]}
                        service["volumes"] = [replacements.get(v["target"], v) for v in service.get("volumes", [])]
        return json.dumps(model)

    def fake_run(self, argv, **kwargs):
        self.commands.append(argv)
        if argv[:3] == ["docker", "ps", "-aq"]:
            return " ".join(c["Id"] for c in self.containers.values())
        if argv[:2] == ["docker", "inspect"]:
            return json.dumps(self.containers)
        if argv[:3] == ["docker", "image", "inspect"]:
            return json.dumps(["PATH=/image/bin"])
        if "pg_controldata" in argv:
            return "Database system identifier: 1234567890123456789\n"
        if argv[-3:] == ["config", "--format", "json"]:
            return self.compose_result(argv)
        if "up" in argv:
            targets = argv[argv.index("--wait-timeout") + 2:]
            for name in targets:
                if name in self.manifest["services"]:
                    self.containers[name]["Image"] = NEW_IMAGE
                    self.containers[name]["State"]["Health"] = {"Status": "healthy"}
            return ""
        if argv[:2] == ["docker", "exec"] and ("/health/ready" in argv[-1] or "https://identity.internal/" in argv[-1]):
            return ""
        if "run" in argv:
            return ""
        self.fail("Unexpected command in fixture: " + repr(argv))

    def run_plan(self, apply=False, backup_effect=None, project_name="existing"):
        self.args.apply = apply
        self.commands = []
        self.plan_output = io.StringIO()
        with patch.object(DEPLOY, "run", side_effect=self.fake_run), \
                patch.object(DEPLOY, "inspect_project", side_effect=lambda project=None: (project_name, copy.deepcopy(self.containers))), \
                patch.object(DEPLOY, "RETAINED_ID", self.retained_id), \
                patch.object(DEPLOY, "build_release", return_value={name: NEW_IMAGE for name in self.manifest["services"]}) as build_mock, \
                patch.object(DEPLOY, "prepare_automatic_backup", return_value={"schema": 1, "status": "passed"},
                             side_effect=backup_effect) as backup_mock, \
                contextlib.redirect_stdout(self.plan_output):
            self.build_mock = build_mock
            self.backup_mock = backup_mock
            DEPLOY.deploy(self.args)

    def reviewed_links(self):
        return {"ios_app_id": "A1B2C3D4E5.onesa.pasofi",
                "android_sha256": [":".join([pair] * 32) for pair in ("AA", "BB")]}

    def test_hotspot_links_require_exact_public_inputs_and_web(self):
        links = self.reviewed_links()
        def read(value):
            self.manifest_file.write_text(json.dumps({**self.manifest, "hotspot_links": value}))
            return DEPLOY.load_manifest(self.manifest_file, self.archive)
        self.assertEqual(read(links)["hotspot_links"], links)
        documents = DEPLOY.hotspot_documents(links)
        self.assertEqual(documents["assetlinks.json"][0]["target"]["package_name"], "onesa.pasofi")
        with self.assertRaises(DEPLOY.Refusal):
            read({**links, "ios_app_id": "A1B2C3D4E5.com.onesa.pasofi"})
        for value in [None, {}, {**links, "other": "unapproved"}, {**links, "ios_app_id": "A1B2C3D4E5.com.other"},
                      {**links, "android_sha256": []}, {**links, "android_sha256": ["AA:BB"]},
                      {**links, "android_sha256": links["android_sha256"] * 2},
                      {**links, "android_sha256": [":".join([pair] * 32) for pair in ("AA","BB","CC","DD","EE","FF")]}]:
            with self.subTest(value=value), self.assertRaises(DEPLOY.Refusal):
                read(value)
        self.manifest["services"].remove("web")
        with self.assertRaisesRegex(DEPLOY.Refusal, "web release"):
            read(links)

    def test_hotspot_links_cannot_silently_disappear_or_lose_an_existing_signer(self):
        links = self.reviewed_links()
        with self.assertRaisesRegex(DEPLOY.Refusal, "existing dedicated portal"):
            DEPLOY.check_portal_mount(self.model, False, links)
        self.model["services"]["gateway"]["volumes"] = [
            {"source": str(self.root), "target": "/opt/pasofi/hotspot-web"}]
        DEPLOY.check_portal_mount(self.model, True, None)
        folder = self.root / ".well-known"
        folder.mkdir()
        for name, doc in DEPLOY.hotspot_documents(links).items():
            (folder / name).write_text(json.dumps(doc))
        DEPLOY.check_portal_mount(self.model, True, links)
        with self.assertRaises(DEPLOY.Refusal):
            DEPLOY.check_portal_mount(self.model, True, None)
        with self.assertRaises(DEPLOY.Refusal):
            DEPLOY.check_portal_mount(self.model, True, {**links, "android_sha256": links["android_sha256"][:1]})
        with self.assertRaises(DEPLOY.Refusal):
            DEPLOY.check_portal_mount(self.model, True, {**links, "ios_app_id": "A1B2C3D4E6.onesa.pasofi"})
        rotated = {**links, "android_sha256": [*links["android_sha256"], ":".join(["CC"] * 32)]}
        DEPLOY.check_portal_mount(self.model, True, rotated)
        with self.assertRaises(DEPLOY.Refusal):
            DEPLOY.verify_hotspot_links(self.root, rotated)
        (folder / "assetlinks.json").write_text("not JSON")
        with self.assertRaises(DEPLOY.Refusal):
            DEPLOY.check_portal_mount(self.model, True, links)

    def test_only_dedicated_web_build_gets_the_reviewed_values_and_checks_both_outputs(self):
        source = self.root / "new-source"
        directory = source / "pasofi-frontend/web"
        folder = directory / "dist/.well-known"
        folder.mkdir(parents=True)
        (directory / "package-lock.json").write_text("{}")
        links = self.reviewed_links()
        with patch.object(DEPLOY, "run", return_value=NEW_IMAGE) as commands:
            with self.assertRaises(DEPLOY.Refusal):
                DEPLOY.build_release(source, ["web"], COMMIT, True, None, links)
            self.assertFalse((self.root / "hotspot-dist").exists())
            for name, doc in DEPLOY.hotspot_documents(links).items():
                (folder / name).write_text(json.dumps(doc))
            commands.reset_mock()
            DEPLOY.build_release(source, ["web"], COMMIT, True, None, links)
            args = [call.args[0] for call in commands.call_args_list]
            self.assertFalse(any("PASOFI_ASSOCIATED_IOS_APP_ID" in str(row)
                                 or "PASOFI_ONESA_ANDROID_APP_LINK_CERT_SHA256" in str(row) for row in args[:-1]))
            self.assertIn("VITE_PASOFI_HOTSPOT_PORTAL=1", args[-1])
            self.assertIn("PASOFI_ASSOCIATED_IOS_APP_ID=" + links["ios_app_id"], args[-1])
            self.assertIn("PASOFI_ONESA_ANDROID_APP_LINK_CERT_SHA256=" + ",".join(links["android_sha256"]), args[-1])
            DEPLOY.verify_hotspot_links(self.root / "hotspot-dist", links)

    def test_manifest_rejects_hash_mismatch_and_unowned_migration(self):
        self.assertEqual(DEPLOY.load_manifest(self.manifest_file, self.archive)["commit"], COMMIT)
        self.manifest["migrations"].append("assistant")
        self.manifest_file.write_text(json.dumps(self.manifest))
        with self.assertRaises(DEPLOY.Refusal):
            DEPLOY.load_manifest(self.manifest_file, self.archive)
        self.manifest["migrations"].remove("assistant")
        self.manifest["archive_sha256"] = "0" * 64
        self.manifest_file.write_text(json.dumps(self.manifest))
        with self.assertRaises(DEPLOY.Refusal):
            DEPLOY.load_manifest(self.manifest_file, self.archive)

    def test_archive_pin_and_traversal_and_symlink_are_rejected(self):
        with self.assertRaises(DEPLOY.Refusal):
            DEPLOY.extract_source(self.archive, self.root / "bad-pin", "b" * 40)
        for member in (tarfile.TarInfo("pasofi/../../outside"), tarfile.TarInfo("pasofi/unsafe-link")):
            if "link" in member.name:
                member.type = tarfile.SYMTYPE
                member.linkname = "/etc"
            self.write_archive(extra=member)
            with self.assertRaises(DEPLOY.Refusal):
                DEPLOY.extract_source(self.archive, self.root / "unsafe", COMMIT)

    def test_discovery_preserves_ordered_radius_overlay_and_refuses_conflict(self):
        radius = self.root / "radius.yaml"
        radius.write_text("services: {}\n")
        label = DEPLOY.LABEL + "project.config_files"
        self.containers["radius"]["Config"]["Labels"][label] = str(self.compose_file) + "," + str(radius)
        _, files = DEPLOY.discover_stack(self.containers)
        self.assertEqual(files, [str(self.compose_file), str(radius)])
        self.containers["gateway"]["Config"]["Labels"][label] = str(radius) + "," + str(self.compose_file)
        with self.assertRaises(DEPLOY.Refusal):
            DEPLOY.discover_stack(self.containers)

    def test_preflight_has_no_mutating_docker_commands_or_private_release_record(self):
        self.run_plan()
        self.assertIn("Existing Compose project: existing.", self.plan_output.getvalue())
        self.assertFalse(Path(self.args.release_root).exists())
        self.assertTrue(self.commands)
        self.assertFalse(any("run" in cmd or "up" in cmd or "build" in cmd or "down" in cmd for cmd in self.commands))
        self.assertFalse(any(path.name.endswith(".lock") for path in self.root.iterdir()))

    def isolate_notification_guard(self):
        origin = self.root / "notification-origin"
        manager = self.root / "systemd-manager"
        units = self.root / "systemd-units"
        for directory in (origin, manager, units):
            directory.mkdir()
        patches = patch.multiple(DEPLOY, NOTIFICATION_ORIGIN=origin, SYSTEMD_MANAGER=manager, SYSTEMD_UNIT_DIRS=[units])
        patches.start()
        self.addCleanup(patches.stop)
        return origin, manager, units

    def test_startup_enrollment_or_mask_stops_preflight_and_apply_before_side_effects(self):
        origin, _, units = self.isolate_notification_guard()
        for project, marker in (("pasofi-production", origin / "manifest.json"),
                                (DEPLOY.PREVIOUS_NAMESPACE + "-production", units / DEPLOY.NOTIFICATION_UNIT)):
            # An unreadable/retired record or a broken unit symlink still signals ownership.
            marker.symlink_to(self.root / "missing")
            with self.subTest(project=project):
                for apply in (False, True):
                    with self.assertRaisesRegex(DEPLOY.Refusal, "protected startup workflow"):
                        self.run_plan(apply=apply, project_name=project)
                    self.backup_mock.assert_not_called()
                    self.build_mock.assert_not_called()
                    self.assertFalse(self.commands)
                    self.assertFalse(Path(self.args.release_root).exists())
            marker.unlink()

    def test_loaded_transient_and_unverifiable_units_stop_notification(self):
        self.isolate_notification_guard()
        unit = DEPLOY.NOTIFICATION_UNIT
        for load, active, status in (("loaded", "active", 0), ("loaded", "inactive", 0),
                                     ("masked", "inactive", 0), ("not-found", "failed", 0),
                                     ("", "", 1), ("not-found", "inactive", 1)):
            output = f"Id={unit}\nLoadState={load}\nActiveState={active}\n"
            with self.subTest(load=load, active=active, status=status), \
                    patch.object(subprocess, "run", return_value=subprocess.CompletedProcess([], status, output)) as query, \
                    self.assertRaises(DEPLOY.Refusal):
                DEPLOY.require_unmanaged_notification("pasofi-production", ["notification"], self.containers)
            self.assertIn("show", query.call_args.args[0])
            self.assertEqual(query.call_args.args[0][-1], unit)
        with patch.object(subprocess, "run", side_effect=subprocess.TimeoutExpired("systemctl", 8)), \
                self.assertRaisesRegex(DEPLOY.Refusal, "Could not verify"):
            DEPLOY.require_unmanaged_notification("pasofi-production", ["notification"], self.containers)

    def test_existing_unmanaged_installs_and_partial_releases_keep_working(self):
        origin, manager, _ = self.isolate_notification_guard()
        missing = f"Id={DEPLOY.NOTIFICATION_UNIT}\nLoadState=not-found\nActiveState=inactive\n"
        with patch.object(subprocess, "run", return_value=subprocess.CompletedProcess([], 4, missing)) as query:
            DEPLOY.require_unmanaged_notification("pasofi-production", ["notification"], self.containers)
            query.assert_called_once()
            manager.rmdir()
            DEPLOY.require_unmanaged_notification("pasofi-production", ["notification"], self.containers)
            (origin / "manifest.json").touch()
            DEPLOY.require_unmanaged_notification("unrelated", ["notification"], self.containers)
            self.containers["notification"]["Config"]["Labels"][DEPLOY.LABEL + "project.working_dir"] = str(origin)
            with self.assertRaisesRegex(DEPLOY.Refusal, "protected startup workflow"):
                DEPLOY.require_unmanaged_notification("unrelated", ["notification"], self.containers)
            DEPLOY.require_unmanaged_notification("pasofi-production", ["network"], self.containers)
            query.assert_called_once()

    def test_enrollment_during_build_stops_all_migrations_and_container_replacements(self):
        self.isolate_notification_guard()
        def query(*args, **kwargs):
            load, active = ("loaded", "active") if self.build_mock.called else ("not-found", "inactive")
            return subprocess.CompletedProcess([], 0, f"Id={DEPLOY.NOTIFICATION_UNIT}\nLoadState={load}\nActiveState={active}\n")
        with patch.object(subprocess, "run", side_effect=query), \
                self.assertRaisesRegex(DEPLOY.Refusal, "protected startup workflow"):
            self.run_plan(apply=True, project_name="pasofi-production")
        self.build_mock.assert_called_once()
        self.assertFalse(any("up" in cmd or "run" in cmd for cmd in self.commands))

    def test_unknown_existing_gate_cannot_disappear(self):
        self.containers["notification"]["Config"]["Env"].append("EXISTING_DELIVERY_QUALIFIED=true")
        with self.assertRaisesRegex(DEPLOY.Refusal, "environment"):
            self.run_plan()

    def test_mount_network_and_port_drift_stop_before_writes(self):
        original = copy.deepcopy(self.containers)
        for kind in ("mount", "network", "port"):
            self.containers = copy.deepcopy(original)
            if kind == "mount":
                self.containers["gateway"]["Mounts"].append({"Destination": "/extra-protected-bind"})
            elif kind == "network":
                self.containers["gateway"]["NetworkSettings"]["Networks"]["unknown-network"] = {}
            else:
                self.containers["gateway"]["HostConfig"]["PortBindings"]["443/tcp"][0]["HostPort"] = "9443"
            with self.subTest(kind=kind), self.assertRaises(DEPLOY.Refusal):
                self.run_plan()

    def test_private_tmpfs_permissions_and_internal_dns_aliases_cannot_disappear(self):
        self.model["services"]["gateway"]["tmpfs"] = ["/tmp"]
        with self.assertRaisesRegex(DEPLOY.Refusal, "tmpfs"):
            self.run_plan()
        self.model["services"]["gateway"]["tmpfs"].append("/run/secrets:mode=0700")
        self.model["services"]["internal-gateway"]["networks"]["services"]["aliases"].remove("prepaid.internal")
        with self.assertRaisesRegex(DEPLOY.Refusal, "DNS aliases"):
            self.run_plan()

    def test_delta_rejects_gate_or_radius_image_change(self):
        source = DEPLOY.extract_source(self.archive, self.root / "source", COMMIT)
        overlay, _ = DEPLOY.plan_overlay(self.model, source, self.manifest["services"], COMMIT, self.containers)
        path = self.root / "upgrade.json"
        path.write_text(json.dumps(overlay))
        after = json.loads(self.compose_result(["-f", str(path)]))
        DEPLOY.verify_delta(self.model, after, overlay)
        self.assertEqual(overlay["services"]["gateway"]["image"], OLD_IMAGE)
        self.assertNotIn("radius-api", overlay["services"])
        after["services"]["notification"]["environment"]["EXISTING_GATE"] = "true"
        with self.assertRaises(DEPLOY.Refusal):
            DEPLOY.verify_delta(self.model, after, overlay)
        after = json.loads(self.compose_result(["-f", str(path)]))
        after["services"]["radius-api"]["image"] = NEW_IMAGE
        with self.assertRaises(DEPLOY.Refusal):
            DEPLOY.verify_delta(self.model, after, overlay)

    def test_hosted_onesa_overlay_keeps_all_existing_gates_and_aliases(self):
        source = DEPLOY.extract_source(self.archive, self.root / "source", COMMIT)
        gateway = self.model["services"]["gateway"]
        gateway["environment"].update(PASOFI_HOTSPOT_PORTAL="true", PAMOFI_PUBLIC_HOST="oracle.example.com")
        gateway["volumes"].append({"type": "bind", "source": str(self.root / "old-hotspot-web"),
                                    "target": "/opt/pasofi/hotspot-web", "read_only": True})
        identity = copy.deepcopy(self.model["services"]["notification"])
        identity["environment"].update(PASOFI_ONESA_MODE="managed", PASOFI_ONESA_ISSUER="https://auth.onesa.eu/",
                                        PASOFI_ONESA_REDIRECT_URI="https://pasofi.mobile.onesa.eu/onesa-callback.html")
        identity["environment"]["PUBLIC_ORIGIN_ALIASES"] = '["https://existing.example.com"]'
        self.model["services"].update(identity=identity, **{"identity-migrate": copy.deepcopy(identity)})
        services = self.manifest["services"]
        overlay, hotspot = DEPLOY.plan_overlay(self.model, source, services, COMMIT, self.containers)
        self.assertTrue(hotspot)
        self.assertFalse(any("environment" in change for change in overlay["services"].values()))

        overlay, _ = DEPLOY.plan_overlay(self.model, source, services, COMMIT, self.containers,
                                         enable_hotspot_onesa=True)
        overrides = {name: change["environment"] for name, change in overlay["services"].items()
                     if "environment" in change}
        self.assertEqual(set(overrides), {"gateway", "identity", "prepaid-access"})
        self.assertEqual(overrides["gateway"]["PASOFI_HOTSPOT_PUBLIC_HOST"], DEPLOY.HOTSPOT_HOST)
        self.assertEqual(overrides["gateway"][DEPLOY.HOTSPOT_CALLBACK], DEPLOY.HOTSPOT_CALLBACK_URL)
        self.assertEqual(overrides["identity"][DEPLOY.HOTSPOT_CALLBACK], DEPLOY.HOTSPOT_CALLBACK_URL)
        self.assertEqual(json.loads(overrides["identity"]["PUBLIC_ORIGIN_ALIASES"]),
                         ["https://existing.example.com", DEPLOY.HOTSPOT_ORIGIN])
        self.assertEqual(json.loads(overrides["prepaid-access"]["PUBLIC_ORIGIN_ALIASES"]), [DEPLOY.HOTSPOT_ORIGIN])
        path = self.root / "hotspot-upgrade.json"
        path.write_text(json.dumps(overlay))
        after = json.loads(self.compose_result(["-f", str(path)]))
        DEPLOY.verify_delta(self.model, after, overlay)

        with self.subTest("Unrelated change even if encoded in the overlay"):
            overrides["identity"]["EXISTING_GATE"] = "true"
            after["services"]["identity"]["environment"]["EXISTING_GATE"] = "true"
            with self.assertRaisesRegex(DEPLOY.Refusal, "outside the dedicated Onesa callback"):
                DEPLOY.verify_delta(self.model, after, overlay)

        with self.subTest("Conflicting existing callback is preserved"):
            identity["environment"][DEPLOY.HOTSPOT_CALLBACK] = "https://elsewhere.example.com/onesa-callback.html"
            with self.assertRaisesRegex(DEPLOY.Refusal, "differs from the approved URL"):
                DEPLOY.plan_overlay(self.model, source, services, COMMIT, self.containers, enable_hotspot_onesa=True)
        with self.subTest("No activation on an ordinary gateway"):
            gateway["volumes"].pop()
            with self.assertRaisesRegex(DEPLOY.Refusal, "existing dedicated captive portal"):
                DEPLOY.plan_overlay(self.model, source, services, COMMIT, self.containers, enable_hotspot_onesa=True)

    def test_onesa_site_templates_move_to_the_pinned_source_and_the_certificates_stay(self):
        templates = {"/opt/pasofi/" + name: "gateway/" + name for name in ("onesa-app.conf.template", "onesa-site.conf.template")}
        self.source_files += templates.values()
        self.write_archive()
        source = DEPLOY.extract_source(self.archive, self.root / "source", COMMIT)
        gateway = self.model["services"]["gateway"]
        gateway["environment"]["PASOFI_HOTSPOT_ONESA_SITES"] = "true"
        gateway["volumes"] += [{"type": "bind", "source": str(self.root / "old" / relative), "target": target, "read_only": True}
                               for target, relative in templates.items()]
        gateway["volumes"].append({"type": "bind", "source": str(self.root / "onesa-sites"),
                                   "target": "/run/secrets/onesa-sites", "read_only": True})
        overlay, _ = DEPLOY.plan_overlay(self.model, source, self.manifest["services"], COMMIT, self.containers)
        moved = {volume["target"]: volume["source"] for volume in overlay["services"]["gateway"]["volumes"]}
        for target, relative in templates.items():
            self.assertEqual(moved[target], str(source / "pasofi-backend/infra/production" / relative))
        # Certificates and the switch belong to the installation, not to a release.
        self.assertNotIn("/run/secrets/onesa-sites", moved)
        self.assertNotIn("environment", overlay["services"]["gateway"])

    def test_every_managed_configuration_file_exists_in_the_repository(self):
        production = Path(__file__).resolve().parents[2] / "infra/production"
        for relative in DEPLOY.CONFIG_BINDS.values():
            self.assertTrue((production / relative).is_file(), relative)

    def test_hosted_onesa_requires_a_captured_baseline(self):
        self.args.enable_hotspot_onesa = True
        with self.assertRaisesRegex(DEPLOY.Refusal, "requires a verified per-service baseline"):
            self.run_plan()

    def updates(self):
        return [cmd[cmd.index("--wait-timeout") + 2:] for cmd in self.commands if "up" in cmd]

    def test_apply_only_migrates_owned_services_and_updates_explicit_unprotected_targets(self):
        self.run_plan(apply=True)
        migrations = [cmd[-1] for cmd in self.commands if "run" in cmd]
        self.assertEqual(migrations, ["prepaid-access-migrate", "notification-migrate", "identity-migrate", "network-migrate"])
        updates = [cmd for cmd in self.commands if "up" in cmd]
        phases = self.updates()
        self.assertEqual(phases, STEPS)
        probes = [cmd for cmd in self.commands if cmd[:2] == ["docker", "exec"]
                  and ("/health/ready" in cmd[-1] or "https://identity.internal/" in cmd[-1])]
        # Identity is asked twice: itself, and by prepaid-access through the new internal gateway.
        self.assertEqual([cmd[2] for cmd in probes], [self.containers[name]["Id"] for name in
                                                      ("network", "identity", "prepaid-access", "prepaid-access")])
        self.assertEqual(["https://identity.internal/" in cmd[-1] for cmd in probes], [False, False, True, False])
        order = [self.commands.index(cmd) for cmd in (updates[0], probes[0], updates[1], probes[1], probes[2],
                                                      updates[2], probes[3], updates[3])]
        self.assertEqual(order, sorted(order))
        for update in updates:
            self.assertIn("--no-deps", update)
            self.assertIn("--no-build", update)
            self.assertEqual(update[update.index("--wait-timeout") + 1], "180")
            self.assertNotIn("--remove-orphans", update)
        self.assertFalse(any("down" in cmd for cmd in self.commands))
        records = list(Path(self.args.release_root).glob("*/record.json"))
        self.assertEqual(len(records), 1)
        record = json.loads(records[0].read_text())
        self.assertEqual(set(record["protected"]), {"postgres", "radius", "radius-api"})
        self.assertEqual(record["rollout_phases"], phases)
        self.assertEqual(records[0].stat().st_mode & 0o777, 0o600)
        self.assertTrue(records[0].with_name("completed.json").is_file())

    def test_partial_manifests_cannot_skip_required_dependencies(self):
        for selected in (["prepaid-access"], ["notification", "web"], ["network", "web"], ["prepaid-access", "web"],
                         ["network", "prepaid-access"], ["identity", "prepaid-access"], ["network", "prepaid-access", "web"],
                         ["network", "prepaid-access", "assistant", "web"], ["identity", "network", "web"]):
            manifest = {**self.manifest, "services": selected,
                        "migrations": [name for name in selected if name in DEPLOY.APPS]}
            self.manifest_file.write_text(json.dumps(manifest))
            with self.subTest(selected=selected), self.assertRaisesRegex(DEPLOY.Refusal, "requires the selected"):
                DEPLOY.load_manifest(self.manifest_file, self.archive)
        for selected, steps in (
                (["identity"], [["identity", "internal-gateway"], ["gateway"]]),
                (["network"], [["network"], ["internal-gateway", "gateway"]]),
                (["notification"], [["notification", "internal-gateway", "gateway"]]),
                (["identity", "network", "prepaid-access"], [*STEPS[:3], ["gateway"]]),
                (["identity", "prepaid-access", "network", "notification", "assistant", "web"],
                 [*STEPS[:3], ["notification", "assistant", "web", "gateway"]])):
            manifest = {**self.manifest, "services": selected, "migrations": [name for name in selected if name != "web"]}
            self.manifest_file.write_text(json.dumps(manifest))
            with self.subTest(selected=selected):
                self.assertEqual(DEPLOY.load_manifest(self.manifest_file, self.archive)["services"], selected)
                self.assertEqual(DEPLOY.rollout_phases(selected), steps)

    def stopped_release(self, failed, failure, message):
        """One release that stops at `failed`. `failure` may change the answer of a command or raise."""
        original_run, original_containers = self.fake_run, copy.deepcopy(self.containers)
        self.args.release_root = str(self.root / ("records-" + str(len(list(self.root.glob("records-*"))))))
        def failing_run(argv, **kwargs):
            updating = "up" in argv and failed in argv[argv.index("--wait-timeout") + 2:]
            return failure(original_run, argv, kwargs, updating)
        self.fake_run = failing_run
        try:
            with self.assertRaisesRegex(DEPLOY.Refusal, message):
                self.run_plan(apply=True)
        finally:
            self.fake_run, self.containers = original_run, original_containers
        # Everything up to this step was replaced, nothing after it: prepaid-access never runs
        # new beside an old identity or an old internal gateway.
        reached = next(index for index, step in enumerate(STEPS) if failed in step) + 1
        self.assertEqual(self.updates(), STEPS[:reached])
        record_path, = Path(self.args.release_root).glob("*/record.json")
        self.assertFalse(record_path.with_name("completed.json").exists())
        # The saved way back names every target, so it undoes this step and the ones before it.
        command = json.loads(record_path.read_text())["rollback_command"]
        targets = [name for step in STEPS for name in step]
        self.assertEqual(set(command[command.index("never") + 1:]), set(targets))
        rollback = json.loads(record_path.with_name("rollback.compose.json").read_text())["services"]
        for name in targets:
            self.assertEqual(rollback[name], {"image": original_containers[name]["Image"],
                                              "volumes": self.model["services"][name].get("volumes", [])})

    def test_failed_health_wait_of_any_step_stops_all_later_updates(self):
        def failure(original_run, argv, kwargs, updating):
            if updating:
                self.commands.append(argv)
                raise DEPLOY.Refusal("Synthetic dependency health wait failure")
            return original_run(argv, **kwargs)
        for failed in (name for step in STEPS for name in step):
            with self.subTest(failed=failed):
                self.stopped_release(failed, failure, "health wait failure")

    def test_wrong_image_of_any_step_stops_all_later_updates(self):
        for failed in (name for step in STEPS for name in step):
            def failure(original_run, argv, kwargs, updating):
                result = original_run(argv, **kwargs)
                if updating:
                    self.containers[failed]["Image"] = "sha256:" + "3" * 64
                return result
            with self.subTest(failed=failed):
                self.stopped_release(failed, failure, "runtime image")

    def test_unhealthy_dependency_or_failed_ready_probe_cannot_activate_clients(self):
        for failed in ("network", "identity", "prepaid-access"):
            def unhealthy(original_run, argv, kwargs, updating):
                result = original_run(argv, **kwargs)
                if updating:
                    self.containers[failed]["State"]["Health"] = {"Status": "unhealthy"}
                return result
            def probe(original_run, argv, kwargs, updating):
                if argv[:3] == ["docker", "exec", self.containers[failed]["Id"]] and "/health/ready" in argv[-1]:
                    raise DEPLOY.Refusal("Synthetic readiness probe failure")
                return original_run(argv, **kwargs)
            with self.subTest(failed=failed, failure="unhealthy"):
                self.stopped_release(failed, unhealthy, "not healthy")
            with self.subTest(failed=failed, failure="probe"):
                self.stopped_release(failed, probe, "readiness probe failure")

    def test_internal_gateway_that_does_not_reach_the_new_identity_stops_before_payments_need_it(self):
        def stopped(original_run, argv, kwargs, updating):
            result = original_run(argv, **kwargs)
            if updating:
                self.containers["internal-gateway"]["State"]["Running"] = False
            return result
        def unknown_address(original_run, argv, kwargs, updating):
            if argv[:2] == ["docker", "exec"] and "https://identity.internal/" in argv[-1]:
                raise DEPLOY.Refusal("Synthetic gateway probe failure")
            return original_run(argv, **kwargs)
        self.stopped_release("internal-gateway", stopped, "runtime stopped")
        self.stopped_release("internal-gateway", unknown_address, "gateway probe failure")

    def test_dependency_probe_requires_exact_service_and_ready_payloads(self):
        self.run_plan(apply=True)
        probes = [cmd[-1] for cmd in self.commands if cmd[:2] == ["docker", "exec"] and "/health/ready" in cmd[-1]]
        probes += [cmd[-1] for cmd in self.commands if cmd[:2] == ["docker", "exec"] and "https://identity.internal/" in cmd[-1]]
        driver = r"""
import vm from 'node:vm';
let input='';for await(const chunk of process.stdin)input+=chunk;
const probes=JSON.parse(input),gateway=probes.pop(),services=['network','identity','prepaid-access'],results=[];
for(const [index,script] of probes.entries())for(const kind of ['valid','wrong-service','not-ready','bad-live-status','invalid-json','missing-ready-status','request-failed']){
  const service=services[index],urls=[];let code;
  await vm.runInNewContext(script,{Promise,AbortSignal,process:{exit(value){code=value;}},fetch:async(url,options)=>{
    urls.push(url);
    if(!['http://127.0.0.1:3000/health/live','http://127.0.0.1:3000/health/ready'].includes(url)||options.redirect!=='error'||!(options.signal instanceof AbortSignal))throw Error('unexpected request');
    if(kind==='request-failed')throw Error('synthetic transport failure');
    const live=url.endsWith('/live');
    return {status:kind==='not-ready'&&!live?503:200,json:async()=>{
      if(kind==='invalid-json')throw Error('synthetic JSON failure');
      if(live)return {status:kind==='bad-live-status'?'unexpected':'ok',service:kind==='wrong-service'?'other':service};
      return kind==='missing-ready-status'?{}:{status:'ready'};
    }};
  }});
  results.push({service,kind,code,requests:urls.length});
}
// Only identity answers a request without a token with 401; an older gateway does not know the address.
for(const answer of [401,200,404,502,503,null]){
  let code;
  await vm.runInNewContext(gateway,{AbortSignal,process:{exit(value){code=value;}},fetch:async(url,options)=>{
    if(url!=='https://identity.internal/internal/v1/guest-sessions/end-others'||options.method!=='POST'||options.headers||options.redirect!=='error'||!(options.signal instanceof AbortSignal))throw Error('unexpected request');
    if(answer===null)throw Error('synthetic transport failure');
    return {status:answer};
  }});
  results.push({service:'internal-gateway',kind:answer===401?'valid':String(answer),code});
}
process.stdout.write(JSON.stringify(results));
"""
        result = subprocess.run(["node", "--input-type=module", "-e", driver], input=json.dumps(probes),
                                text=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=20, check=True)
        cases = json.loads(result.stdout)
        self.assertEqual(len(cases), 3 * 7 + 6)
        for case in cases:
            with self.subTest(service=case["service"], kind=case["kind"]):
                self.assertEqual(case["code"], 0 if case["kind"] == "valid" else 1)
                self.assertEqual(case.get("requests", 2), 2)

    def test_apply_lock_prevents_overlapping_deployments(self):
        with DEPLOY.apply_lock(self.root, "existing"):
            with self.assertRaisesRegex(DEPLOY.Refusal, "deployment lock"):
                with DEPLOY.apply_lock(self.root, "existing"):
                    self.fail("Second writer acquired the same project lock")

    def test_wrong_final_application_image_cannot_report_success(self):
        original_run = self.fake_run
        def stale_runtime(argv, **kwargs):
            result = original_run(argv, **kwargs)
            if "up" in argv:
                self.containers["prepaid-access"]["Image"] = OLD_IMAGE
            return result
        self.fake_run = stale_runtime
        with self.assertRaisesRegex(DEPLOY.Refusal, "runtime image"):
            self.run_plan(apply=True)
        self.assertFalse(list(Path(self.args.release_root).glob("*/completed.json")))

    def automatic_args(self):
        self.args.discover_existing = True
        self.args.expected_database_id = None
        self.args.env_file = []

    def test_automatic_preflight_recovers_ordered_fields_without_runtime_writes(self):
        overlay = self.root / "qualified overlays.env"
        overlay.write_text("EXAMPLE=not-a-secret\n")
        ordered = [str(overlay), str(self.env_file)]
        for container in self.containers.values():
            container["Config"]["Labels"][DEPLOY.LABEL + "project.environment_file"] = ",".join(ordered)
        self.automatic_args()
        self.run_plan()
        compose_calls = [command for command in self.commands if command[:2] == ["docker", "compose"]]
        self.assertTrue(compose_calls)
        for command in compose_calls:
            self.assertEqual([command[index + 1] for index, value in enumerate(command) if value == "--env-file"], ordered)
        self.assertEqual(self.args.env_file, [])
        self.assertIsNone(self.args.expected_database_id)
        self.assertFalse(any("run" in cmd or "up" in cmd or "build" in cmd for cmd in self.commands))

    def test_automatic_discovery_refuses_missing_inconsistent_or_unsafe_env_labels(self):
        original = self.containers["radius"]["Config"]["Labels"][DEPLOY.LABEL + "project.environment_file"]
        invalid = [None, "", "protected.env", str(self.env_file) + "," + str(self.env_file),
                   str(self.root / "missing.env"), str(self.env_file) + "\n", "/tmp/../protected.env"]
        for value in invalid:
            with self.subTest(label=value):
                self.containers["radius"]["Config"]["Labels"][DEPLOY.LABEL + "project.environment_file"] = value
                with patch.object(DEPLOY, "RETAINED_ID", self.retained_id), self.assertRaisesRegex(DEPLOY.Refusal, "without guessing"):
                    DEPLOY.discover_existing_inputs(self.containers)
        self.containers["radius"]["Config"]["Labels"][DEPLOY.LABEL + "project.environment_file"] = original
        other = self.root / "other.env"
        other.write_text("EXAMPLE=not-a-secret\n")
        for container in self.containers.values():
            container["Config"]["Labels"][DEPLOY.LABEL + "project.environment_file"] = original + "," + str(other)
        self.containers["radius"]["Config"]["Labels"][DEPLOY.LABEL + "project.environment_file"] = str(other) + "," + original
        with self.assertRaisesRegex(DEPLOY.Refusal, "without guessing"):
            DEPLOY.discover_existing_inputs(self.containers)

    def test_missing_retained_id_is_never_replaced_with_live_database_identity(self):
        self.automatic_args()
        self.retained_id.unlink()
        with self.assertRaisesRegex(DEPLOY.Refusal, "cannot replace it with the live"):
            self.run_plan()
        self.assertFalse(any("pg_controldata" in command for command in self.commands))
        self.assertFalse(Path(self.args.release_root).exists())

    def test_unsafe_retained_record_is_rejected_without_reading_pipes(self):
        target = self.root / "valid-id"
        target.write_text("1234567890123456789\n")
        target.chmod(0o600)
        for kind in ("symlink", "fifo", "writable", "oversize", "invalid"):
            with self.subTest(kind=kind):
                self.retained_id.unlink(missing_ok=True)
                if kind == "symlink":
                    self.retained_id.symlink_to(target)
                elif kind == "fifo":
                    os.mkfifo(self.retained_id, 0o600)
                else:
                    self.retained_id.write_text("1" * 129 if kind == "oversize" else
                                                "not-a-database-id" if kind == "invalid" else target.read_text())
                    self.retained_id.chmod(0o666 if kind == "writable" else 0o600)
                with patch.object(DEPLOY, "RETAINED_ID", self.retained_id), self.assertRaises(DEPLOY.Refusal):
                    DEPLOY.retained_database_identity()

    def test_automatic_id_mismatch_stops_before_mutation(self):
        self.automatic_args()
        self.retained_id.write_text("2234567890123456789\n")
        with self.assertRaisesRegex(DEPLOY.Refusal, "does not match the retained"):
            self.run_plan(apply=True)
        self.assertFalse(any("run" in command or "up" in command for command in self.commands))

    def test_automatic_discovery_cannot_mix_stale_manual_inputs(self):
        self.args.discover_existing = True
        with self.assertRaisesRegex(DEPLOY.Refusal, "cannot be combined"):
            self.run_plan()
        self.assertEqual(self.commands, [])

    def test_retained_record_change_during_build_stops_before_migration(self):
        self.automatic_args()
        original_run = self.fake_run
        def change_retained_after_first_identity_check(argv, **kwargs):
            result = original_run(argv, **kwargs)
            if "pg_controldata" in argv:
                self.retained_id.write_text("2234567890123456789\n")
            return result
        self.fake_run = change_retained_after_first_identity_check
        with self.assertRaisesRegex(DEPLOY.Refusal, "installation inputs changed"):
            self.run_plan(apply=True)
        self.assertFalse(any("run" in command or "up" in command for command in self.commands))

    def test_project_discovery_ignores_oneoff_containers_from_other_projects(self):
        rows = copy.deepcopy(list(self.containers.values()))
        oneoff = copy.deepcopy(rows[0])
        oneoff["Config"]["Labels"].update({DEPLOY.LABEL + "project": "unrelated", DEPLOY.LABEL + "oneoff": "True"})
        rows.append(oneoff)
        with patch.object(DEPLOY, "run", side_effect=["fixture-container-ids", json.dumps(rows)]):
            project, containers = DEPLOY.inspect_project()
        self.assertEqual(project, "existing")
        self.assertEqual(set(containers), set(self.containers))

    def test_project_discovery_reads_again_when_a_short_lived_container_vanishes(self):
        rows, commands = json.dumps(list(self.containers.values())), []
        def vanishing(argv, **kwargs):
            commands.append(argv)
            if argv[:2] == ["docker", "ps"]:
                return "kept gone" if len(commands) == 1 else "kept"
            if "gone" in argv:
                raise DEPLOY.Refusal("A required command failed")
            return rows
        with patch.object(DEPLOY, "run", side_effect=vanishing), patch.object(DEPLOY.time, "sleep"):
            project, containers = DEPLOY.inspect_project()
        self.assertEqual((project, set(containers)), ("existing", set(self.containers)))
        self.assertEqual([command[1] for command in commands], ["ps", "inspect", "ps", "inspect"])

    def test_project_discovery_still_stops_when_docker_keeps_failing(self):
        commands = []
        def failing(argv, **kwargs):
            commands.append(argv[1])
            if argv[1] == "ps":
                return "kept"
            raise DEPLOY.Refusal("A required command failed")
        with patch.object(DEPLOY, "run", side_effect=failing), patch.object(DEPLOY.time, "sleep"), \
                self.assertRaisesRegex(DEPLOY.Refusal, "required command failed"):
            DEPLOY.inspect_project()
        self.assertEqual(commands, ["ps", "inspect"] * 5)

    def test_remote_discovery_uses_strict_ssh_and_no_manual_database_value(self):
        self.automatic_args()
        self.args.host = "existing-oracle"
        self.args.release_root = None
        commands = []
        def fake_remote_run(argv, **kwargs):
            commands.append(argv)
            return "/tmp/pasofi-release.fixture123\n" if "mktemp" in argv[-1] else ""
        with patch.object(DEPLOY, "run", side_effect=fake_remote_run), \
                patch.object(DEPLOY.subprocess, "run", return_value=type("Result", (), {"returncode": 0})()) as remote_run:
            DEPLOY.deploy(self.args)
        remote_command = remote_run.call_args.args[0]
        self.assertIn("--discover-existing", remote_command[-1])
        self.assertNotIn("--expected-database-id", remote_command[-1])
        self.assertNotIn("--env-file", remote_command[-1])
        self.assertIn("python3 -I -B -S", remote_command[-1])
        for command in commands + [remote_command]:
            self.assertIn("StrictHostKeyChecking=yes", command)
            self.assertIn("BatchMode=yes", command)
            self.assertIn("ForwardAgent=no", command)
            self.assertIn("ControlPath=none", command)

    def test_automatic_apply_qualifies_backup_before_build_or_migration(self):
        self.automatic_args()
        def backup_before_build(*args):
            self.build_mock.assert_not_called()
            self.assertFalse(any("run" in command or "up" in command for command in self.commands))
            self.assertEqual(args[1], "1234567890123456789")
            self.assertTrue((args[2] / "pasofi-backend/infra/production/compose.yaml").is_file())
            return {"schema": 1, "status": "passed"}
        self.run_plan(apply=True, backup_effect=backup_before_build)
        self.backup_mock.assert_called_once()
        self.build_mock.assert_called_once()
        self.assertEqual(len(list(Path(self.args.release_root).glob("*/completed.json"))), 1)

    def test_automatic_backup_refusal_prevents_builds_and_all_runtime_mutation(self):
        self.automatic_args()
        with self.assertRaisesRegex(DEPLOY.Refusal, "Backup fixture failed"):
            self.run_plan(apply=True, backup_effect=DEPLOY.Refusal("Backup fixture failed"))
        self.build_mock.assert_not_called()
        self.assertFalse(any("run" in command or "up" in command for command in self.commands))
        self.assertFalse(list(Path(self.args.release_root).glob("*/completed.json")))

    def test_missing_automatic_backup_helper_stops_before_any_ssh(self):
        self.automatic_args()
        self.args.apply = True
        self.args.host = "existing-oracle"
        self.args.release_root = None
        with patch.object(DEPLOY, "__file__", str(self.root / "release-deploy.py")), \
                patch.object(DEPLOY, "run") as run_mock, \
                self.assertRaisesRegex(DEPLOY.Refusal, "nothing was sent"):
            DEPLOY.deploy(self.args)
        run_mock.assert_not_called()

    def pin_backup_helpers(self):
        destination = self.root / 'pasofi-backend/local-tools/manual deployment'
        destination.mkdir(parents=True, exist_ok=True)
        (self.root / 'deployment-restore.py').write_text('# fixture restore driver, never executed\n')
        for filename in ('deployment-backup.py', 'deployment-restore.py'):
            (destination / filename).write_bytes((self.root / filename).read_bytes())

    def test_changed_backup_helper_is_rejected_before_import(self):
        helper = self.root / 'deployment-backup.py'
        helper.write_text('# original pinned fixture\n')
        self.pin_backup_helpers()
        helper.write_text('raise RuntimeError("must never import")\n')
        with patch.object(DEPLOY, '__file__', str(self.root / 'release-deploy.py')), \
                patch.object(DEPLOY.importlib.util, 'spec_from_file_location') as loader, \
                self.assertRaisesRegex(DEPLOY.Refusal, 'before loading'):
            DEPLOY.prepare_automatic_backup(self.containers['postgres'], '1234567890123456789', self.root, self.root)
        loader.assert_not_called()

    def test_invalid_backup_helper_result_cannot_authorize_builds(self):
        helper = self.root / "deployment-backup.py"
        for evidence in ({}, {"schema": 1, "status": "passed"}, None):
            with self.subTest(evidence=evidence):
                helper.write_text("class BackupError(Exception): pass\n"
                                  "def prepare_backup(*args): return " + repr(evidence) + "\n")
                self.pin_backup_helpers()
                with patch.object(DEPLOY, "__file__", str(self.root / "release-deploy.py")), \
                        self.assertRaisesRegex(DEPLOY.Refusal, "invalid evidence"):
                    DEPLOY.prepare_automatic_backup(self.containers["postgres"], "1234567890123456789", self.root, self.root)

    def test_backup_helper_must_prove_each_required_success_state(self):
        helper = self.root / "deployment-backup.py"
        expected = {"schema": 1, "status": "passed", "encrypted_backup": "passed", "fresh_backup": "passed",
                    "isolated_restore": "passed", "cluster_identity": "matched", "completed_at_utc": "2026-11-06T01:00:00+00:00",
                    "backup_label": "20261106-010000F", "backup_completed_at_unix": 1793926800,
                    "restored_backup_label": "20261106-010000F", "restore_image_id": "sha256:" + "a" * 64,
                    "migration_ledgers": "matched_all_five", "cleanup": "passed", "off_host_recovery_tested": False,
                    "restore_scope": "new_disposable_volume_on_existing_host"}
        self.containers['postgres']['Image'] = expected['restore_image_id']
        helper.write_text("import json\nfrom pathlib import Path\nclass BackupError(Exception): pass\n"
                          "def prepare_backup(*args):\n"
                          "    return json.loads(Path(__file__ + '.json').read_text())\n")
        self.pin_backup_helpers()
        with patch.object(DEPLOY, "__file__", str(self.root / "release-deploy.py")):
            for changed in (None, "encrypted_backup", "fresh_backup", "isolated_restore", "cluster_identity", "restore_scope",
                            "restored_backup_label", "restore_image_id", "migration_ledgers", "cleanup", "off_host_recovery_tested"):
                with self.subTest(changed=changed):
                    evidence = dict(expected)
                    if changed:
                        evidence[changed] = "not_verified"
                    helper.with_name(helper.name + ".json").write_text(json.dumps(evidence))
                    if changed:
                        with self.assertRaisesRegex(DEPLOY.Refusal, "invalid evidence"):
                            DEPLOY.prepare_automatic_backup(self.containers["postgres"], "1234567890123456789", self.root, self.root)
                    else:
                        self.assertEqual(DEPLOY.prepare_automatic_backup(
                            self.containers["postgres"], "1234567890123456789", self.root, self.root), expected)

    def test_remote_automatic_apply_uploads_and_cleans_required_backup_guard(self):
        self.automatic_args()
        self.args.apply = True
        self.args.host = "existing-oracle"
        self.args.release_root = None
        helper = self.root / "deployment-backup.py"
        helper.write_text("# fixture guard, never executed\n")
        restore = self.root / 'deployment-restore.py'
        restore.write_text('# fixture exact restore, never executed\n')
        commands = []
        def fake_remote_run(argv, **kwargs):
            commands.append(argv)
            return "/tmp/pasofi-release.fixture123\n" if "mktemp" in argv[-1] else ""
        with patch.object(DEPLOY, "__file__", str(self.root / "release-deploy.py")), \
                patch.object(DEPLOY, "run", side_effect=fake_remote_run), \
                patch.object(DEPLOY.subprocess, "run", return_value=type("Result", (), {"returncode": 0})()) as remote_run:
            DEPLOY.deploy(self.args)
        uploaded = [command for command in commands if command[0] == "scp"]
        self.assertEqual(len(uploaded), 5)
        self.assertEqual(uploaded[-2][-2], str(helper))
        self.assertEqual(uploaded[-1][-2], str(restore))
        self.assertIn("/tmp/pasofi-release.fixture123/deployment-backup.py", uploaded[-2][-1])
        self.assertIn("/tmp/pasofi-release.fixture123/deployment-restore.py", uploaded[-1][-1])
        self.assertIn("deployment-backup.py", commands[-1][-1])
        self.assertIn("deployment-restore.py", commands[-1][-1])
        self.assertIn("--discover-existing", remote_run.call_args.args[0][-1])
        self.assertIn("--apply", remote_run.call_args.args[0][-1])
        remote_run.assert_called_once()


if __name__ == "__main__":
    unittest.main()
