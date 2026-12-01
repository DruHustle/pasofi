"""Mixed installed origins must retain the existing release and data boundaries."""
import argparse
import contextlib
import copy
import importlib.util
import io
import json
from pathlib import Path
import stat
from types import SimpleNamespace
import unittest
from unittest.mock import patch


class ServiceBaselineTests(unittest.TestCase):
    def setUp(self):
        specification = importlib.util.spec_from_file_location(
            "baseline_release_fixture", Path(__file__).with_name("test_release_deploy.py"))
        fixture_module = importlib.util.module_from_spec(specification)
        specification.loader.exec_module(fixture_module)
        self.fixture = fixture_module.ReleaseSafetyTests("runTest")
        self.fixture.setUp()
        self.addCleanup(self.fixture.doCleanups)
        self.engine = fixture_module.DEPLOY
        self.old_image, self.new_image = fixture_module.OLD_IMAGE, fixture_module.NEW_IMAGE
        f = self.fixture
        f.commands = []
        self.models = {}
        self.expected_hashes = {}
        self.supplemental_inputs = {}
        self.role_result = "matched"
        f.model["services"]["postgres"]["environment"]["POSTGRES_USER"] = "pasofi_bootstrap"
        f.containers["postgres"]["Config"]["Env"].append("POSTGRES_USER=pasofi_bootstrap")
        for name in f.manifest["migrations"]:
            migration = f.model["services"][name + "-migrate"]
            migration["command"] = ["migrate"]
            migration["entrypoint"] = ["node", "/opt/pasofi/entrypoint.mjs"]
            for target in ("/opt/pasofi/entrypoint.mjs", "/opt/pasofi/apply-grants.mjs", "/opt/pasofi/role-policies.json"):
                if not any(item["target"] == target for item in migration.get("volumes", [])):
                    migration.setdefault("volumes", []).append({"type": "bind", "source": str(f.production / Path(target).name),
                                                               "target": target, "read_only": True})
            migration["environment"].update(APP_ENV="production", NODE_ENV="production", PASOFI_SERVICE=name)
            service = f.model["services"][name]
            runtime = f.containers[name]
            service["environment"].update(APP_ENV="production", NODE_ENV="production", PASOFI_SERVICE=name)
            for role in ("runtime", "migrate"):
                logical = name.replace("-", "_") + "_" + role + "_url"
                secret = f.production / (logical + ".secret")
                suffix = name.replace("-", "_")
                secret.write_text("postgresql://pasofi_" + suffix + "_" + role + ":synthetic-password@postgres:5432/pasofi_" + suffix)
                f.model["secrets"][logical] = {"file": str(secret)}
                target = "/run/secrets/" + logical
                if role == "runtime":
                    service["environment"]["DATABASE_URL_FILE"] = target
                    service["secrets"] = [{"source": logical}]
                    runtime["Mounts"].append({"Type": "bind", "Source": str(secret), "Destination": target, "RW": False})
                else:
                    migration["environment"]["MIGRATION_DATABASE_URL_FILE"] = target
                    migration["secrets"] = [{"source": logical}]
            runtime["Config"]["Env"] = ["PATH=/image/bin"] + [key + "=" + value for key, value in service["environment"].items()]
        for index, (name, container) in enumerate(f.containers.items()):
            directory = f.root / ("origin-" + name)
            directory.mkdir(mode=0o700)
            staged = name in ("prepaid-access", "gateway")
            source = directory / ("staged.json" if staged else "compose.yaml")
            model = copy.deepcopy(f.model)
            if staged:
                model["services"] = {key: value for key, value in model["services"].items()
                                     if not key.endswith("-migrate")}
                source.write_text(json.dumps(model))
            else:
                source.write_text("# synthetic recorded YAML origin\nservices: {}\n")
            labels = container["Config"]["Labels"]
            labels[self.engine.LABEL + "project.working_dir"] = str(directory)
            labels[self.engine.LABEL + "project.config_files"] = str(source)
            if staged:
                labels.pop(self.engine.LABEL + "project.environment_file")
            else:
                environment = directory / "existing.env"
                environment.write_text("EXAMPLE=not-a-secret\n")
                labels[self.engine.LABEL + "project.environment_file"] = str(environment)
            digest = format(index + 1, "064x")
            labels[self.engine.LABEL + "config-hash"] = digest
            self.expected_hashes[str(source)] = {name: digest}
            self.models[str(source)] = model
        self.directory = f.root / "private-baseline"
        self.directory.mkdir(mode=0o700)
        self.path = self.directory / "baseline.json"
        self.args = copy.copy(f.args)
        self.args.expected_database_id = None
        self.args.env_file = []
        self.args.capture_baseline = str(self.path)
        self.args.baseline = None
        self.args.migration_origin = ["prepaid-access=network"]
        self.args.origin_env = []
        self.output = io.StringIO()
        self.backup = None
        self.build = None

    def compose_result(self, argv):
        def decode(value):
            if isinstance(value, str):
                return value.replace("$$", "$")
            if isinstance(value, list):
                return [decode(item) for item in value]
            if isinstance(value, dict):
                return {key: decode(item) for key, item in value.items()}
            return value
        files = [argv[i + 1] for i, value in enumerate(argv) if value == "-f"]
        first = files[0]
        if first in self.models:
            model = copy.deepcopy(self.models[first])
        else:
            # Simulate Compose JSON interpolation for the retained literal model.
            model = decode(json.loads(Path(first).read_text()))
        for index, argument in enumerate(argv):
            supplemental = self.supplemental_inputs.get(argv[index + 1]) if argument == "--env-file" else None
            if (supplemental and supplemental["source"] == first
                    and Path(argv[index + 1]).read_text() == supplemental["content"]):
                model["services"][supplemental["service"]]["environment"].update(supplemental["environment"])
                for name, environment in supplemental.get("other_service_environments", {}).items():
                    model["services"][name]["environment"].update(environment)
        for filename in files[1:]:
            overlay = decode(json.loads(Path(filename).read_text()))
            for name, change in overlay["services"].items():
                service = model["services"][name]
                if "image" in change:
                    service["image"] = change["image"]
                if "environment" in change:
                    service.setdefault("environment", {}).update(change["environment"])
                if "volumes" in change:
                    replacements = {item["target"]: item for item in change["volumes"]}
                    service["volumes"] = [replacements.get(item["target"], item)
                                          for item in service.get("volumes", [])]
        # Docker Compose 2.40.3 escapes all dollars after JSON serialization.
        return json.dumps(model).replace("$", "$$")

    def run_command(self, argv, **kwargs):
        f = self.fixture
        if "psql" in argv:
            f.commands.append(argv)
            return self.role_result + "\n"
        if argv[:3] == ["docker", "image", "inspect"] and "{{.Id}}" in argv:
            f.commands.append(argv)
            return self.old_image + "\n"
        if "--hash" in argv:
            f.commands.append(argv)
            origin = argv[argv.index("-f") + 1]
            name = argv[-1]
            digest = self.expected_hashes[origin][name]
            for index, argument in enumerate(argv):
                supplemental = self.supplemental_inputs.get(argv[index + 1]) if argument == "--env-file" else None
                if (supplemental and supplemental["source"] == origin and supplemental["service"] == name
                        and Path(argv[index + 1]).read_text() == supplemental["content"]):
                    digest = supplemental["label_hash"]
            return name + " " + digest + "\n"
        if argv[-3:] == ["config", "--format", "json"]:
            f.commands.append(argv)
            return self.compose_result(argv)
        return f.fake_run(argv, **kwargs)

    @contextlib.contextmanager
    def operations(self, *, backup_effect=None, build_effect=None):
        f = self.fixture
        with patch.object(self.engine, "run", side_effect=self.run_command), \
                patch.object(self.engine, "inspect_project", side_effect=lambda project=None: ("existing", copy.deepcopy(f.containers))), \
                patch.object(self.engine, "RETAINED_ID", f.retained_id), \
                patch.object(self.engine, "prepare_automatic_backup", return_value={"status": "passed"},
                             side_effect=backup_effect) as backup, \
                patch.object(self.engine, "build_release", return_value={name: self.new_image for name in f.manifest["services"]},
                             side_effect=build_effect) as build, contextlib.redirect_stdout(self.output):
            self.backup, self.build = backup, build
            yield

    def capture(self):
        with self.operations():
            self.engine.deploy(self.args)
        self.args.capture_baseline = None
        self.args.baseline = str(self.path)
        self.args.migration_origin = []
        self.args.origin_env = []

    def mutating_commands(self):
        return [command for command in self.fixture.commands if "up" in command or "run" in command]

    def origin(self, name):
        path = self.fixture.containers[name]["Config"]["Labels"][self.engine.LABEL + "project.config_files"]
        return path, self.models[path]

    def layered_json_origin(self, name="network", *, count=3, empty_label=False):
        container = self.fixture.containers[name]
        labels = container["Config"]["Labels"]
        directory = Path(labels[self.engine.LABEL + "project.working_dir"])
        # Deliberately not filename-sorted: later values must win in label order.
        paths = [directory / filename for filename in
                 ("20-baseline.json", "90-upgrade.json", "10-router.json", "05-operations.json")[:count]]
        model = copy.deepcopy(self.fixture.model)
        model["services"][name]["environment"]["LAYERED_SETTING"] = "original"
        paths[0].write_text(json.dumps(model))
        for index, path in enumerate(paths[1:], 1):
            value = "retained" if index == count - 1 else "intermediate"
            path.write_text(json.dumps({"services": {name: {"environment": {"LAYERED_SETTING": value}}}}))
        labels[self.engine.LABEL + "project.config_files"] = ",".join(map(str, paths))
        if empty_label:
            labels[self.engine.LABEL + "project.environment_file"] = ""
        else:
            labels.pop(self.engine.LABEL + "project.environment_file", None)
        container["Config"]["Env"].append("LAYERED_SETTING=retained")
        self.expected_hashes[str(paths[0])] = {name: labels[self.engine.LABEL + "config-hash"]}
        return paths

    def historical_origin_fixture(self):
        source, model = self.origin("network")
        model["services"]["network"]["environment"]["PUBLIC_ORIGIN"] = "https://current.example.test"
        self.fixture.containers["network"]["Config"]["Env"].append("PUBLIC_ORIGIN=https://retained.example.test")
        path = self.directory / "historical-network.env"
        content = "PASOFI_PUBLIC_ORIGIN=https://retained.example.test\n"
        path.write_text(content)
        path.chmod(0o600)
        self.supplemental_inputs[str(path)] = {
            "source": source, "service": "network", "content": content,
            "environment": {"PUBLIC_ORIGIN": "https://retained.example.test"},
            "label_hash": self.expected_hashes[source]["network"],
        }
        self.expected_hashes[source]["network"] = "f" * 64
        return path, content

    def test_capture_and_preflight_reconstruct_each_actual_origin_without_runtime_writes(self):
        self.capture()
        with self.operations():
            self.engine.deploy(self.args)
        self.assertFalse(self.mutating_commands())
        self.backup.assert_not_called()
        self.build.assert_not_called()
        record = json.loads(self.path.read_text())
        model = json.loads(Path(str(self.path) + ".compose.json").read_text())
        self.assertEqual(set(record["origins"]), set(self.fixture.containers))
        self.assertEqual(record["migration_origins"]["prepaid-access"], "network")
        self.assertEqual(record["origins"]["prepaid-access"]["environment_mode"], "self-contained-json")
        self.assertEqual(model["services"]["radius"], self.fixture.model["services"]["radius"])
        self.assertTrue(model["volumes"]["database"]["external"])
        self.assertNotIn("EXISTING_GATE", self.path.read_text())
        self.assertNotIn("EXISTING_GATE", self.output.getvalue())
        for path in self.directory.iterdir():
            self.assertEqual(path.stat().st_mode & 0o777, 0o600)
        self.assertFalse(Path(self.args.release_root).exists())

    def test_layered_json_origins_capture_and_preflight_keep_order_hashes_and_empty_interpolation(self):
        origins = {"network": self.layered_json_origin(),
                   "radius-api": self.layered_json_origin("radius-api", count=4, empty_label=True)}
        original = copy.deepcopy(self.fixture.containers)
        self.capture()
        with self.operations():
            self.engine.deploy(self.args)
        record = json.loads(self.path.read_text())
        model = json.loads(Path(str(self.path) + ".compose.json").read_text())
        for name, paths in origins.items():
            with self.subTest(service=name):
                origin = record["origins"][name]
                self.assertEqual(origin["environment_mode"], "self-contained-json")
                self.assertEqual(origin["environment_files"], [])
                self.assertEqual(origin["compose_files"], [
                    {"path": str(path), "sha256": self.engine.file_digest(path)} for path in paths])
                self.assertEqual(model["services"][name]["environment"]["LAYERED_SETTING"], "retained")
                commands = [command for command in self.fixture.commands
                            if "-f" in command and command[command.index("-f") + 1] == str(paths[0])]
                self.assertTrue(any("--hash" in command for command in commands))
                for command in commands:
                    self.assertEqual([command[index + 1] for index, value in enumerate(command) if value == "-f"],
                                     list(map(str, paths)))
                    self.assertEqual([command[index + 1] for index, value in enumerate(command) if value == "--env-file"],
                                     ["/dev/null"])
        self.assertEqual(self.fixture.containers, original)
        self.assertTrue(model["volumes"]["database"]["external"])
        self.assertNotIn("LAYERED_SETTING", self.path.read_text())
        self.assertNotIn("LAYERED_SETTING", self.output.getvalue())
        self.assertFalse(self.mutating_commands())
        self.backup.assert_not_called()
        self.build.assert_not_called()

    def test_layered_origins_retain_hash_runtime_mount_and_database_checks(self):
        paths = self.layered_json_origin()
        runtime = self.fixture.containers["network"]
        digest = self.expected_hashes[str(paths[0])]["network"]
        self.expected_hashes[str(paths[0])]["network"] = "f" * 64
        with self.operations(), self.assertRaisesRegex(self.engine.Refusal, "rendered service hash"):
            self.engine.deploy(self.args)
        self.expected_hashes[str(paths[0])]["network"] = digest
        original = copy.deepcopy(runtime)
        cases = ((lambda c: c["Config"]["Env"].append("UNRECORDED_GATE=true"), "environment differs"),
                 (lambda c: c["Mounts"][0].update(Source="/unrecorded/source"), "bind mount"),
                 (lambda c: c["Config"]["Labels"].pop(self.engine.LABEL + "config-hash"), "configuration hash"))
        for mutate, message in cases:
            with self.subTest(guard=message):
                runtime.clear()
                runtime.update(copy.deepcopy(original))
                mutate(runtime)
                with self.operations(), self.assertRaisesRegex(self.engine.Refusal, message):
                    self.engine.deploy(self.args)
        runtime.clear()
        runtime.update(original)
        self.role_result = "mismatch"
        with self.operations(), self.assertRaisesRegex(self.engine.Refusal, "database authority"):
            self.engine.deploy(self.args)
        self.assertFalse(self.path.exists())
        self.assertFalse(self.mutating_commands())
        self.backup.assert_not_called()
        self.build.assert_not_called()

    def test_layered_origin_file_or_order_drift_stops_before_backup(self):
        paths = self.layered_json_origin()
        self.capture()
        self.args.apply = True
        for path in paths:
            with self.subTest(changed_layer=path.name):
                original = path.read_bytes()
                # Valid JSON, same rendered meaning: every input's bytes still matter.
                path.write_bytes(original + b"\n ")
                with self.operations(), self.assertRaisesRegex(self.engine.Refusal, "no longer matches"):
                    self.engine.deploy(self.args)
                self.backup.assert_not_called()
                self.build.assert_not_called()
                path.write_bytes(original)
        labels = self.fixture.containers["network"]["Config"]["Labels"]
        labels[self.engine.LABEL + "project.config_files"] = ",".join(map(str, [paths[0], paths[2], paths[1]]))
        with self.operations(), self.assertRaisesRegex(self.engine.Refusal, "environment differs"):
            self.engine.deploy(self.args)
        self.backup.assert_not_called()
        self.build.assert_not_called()
        self.assertFalse(self.mutating_commands())

    def test_layered_json_rejects_transitive_inputs_in_every_layer_before_render(self):
        paths = self.layered_json_origin("radius-api", count=4, empty_label=True)
        cases = (("include", lambda model: model.update(include=["/unrecorded.json"])),
                 ("top-level extends", lambda model: model.update(extends={"file": "/unrecorded.json"})),
                 ("service env_file", lambda model: model["services"]["radius-api"].update(env_file=["/unrecorded.env"])),
                 ("service extends", lambda model: model["services"]["radius-api"].update(extends={"file": "/unrecorded.json", "service": "radius-api"})))
        for path in paths:
            original = path.read_bytes()
            for kind, mutate in cases:
                with self.subTest(layer=path.name, input=kind):
                    model = json.loads(original)
                    mutate(model)
                    path.write_text(json.dumps(model))
                    with patch.object(self.engine, "run") as run, \
                            self.assertRaisesRegex(self.engine.Refusal, "unrecorded configuration files"):
                        self.engine.origin_record(self.fixture.containers["radius-api"])
                    run.assert_not_called()
            path.write_bytes(original)

    def test_layered_json_rejects_yaml_and_malformed_layers(self):
        paths = self.layered_json_origin()
        container = self.fixture.containers["network"]
        label = self.engine.LABEL + "project.config_files"
        yaml = paths[1].with_suffix(".yaml")
        yaml.write_text("services: {}\n")
        for order in ([yaml], [yaml, paths[1]], [paths[0], yaml], [paths[0], paths[1], yaml]):
            container["Config"]["Labels"][label] = ",".join(map(str, order))
            with self.subTest(files=[path.name for path in order]), \
                    self.assertRaisesRegex(self.engine.Refusal, "self-contained JSON"):
                self.engine.origin_record(container)
        container["Config"]["Labels"][label] = ",".join(map(str, paths))
        for path in paths:
            original = path.read_bytes()
            for invalid in ([], {}, {"services": []}, {"services": {"network": None}}):
                with self.subTest(layer=path.name, invalid=invalid):
                    path.write_text(json.dumps(invalid))
                    with self.assertRaises(self.engine.Refusal):
                        self.engine.origin_record(container)
            path.write_bytes(original)

    def test_layered_json_inputs_remain_regular_bounded_unlinked_files(self):
        paths = self.layered_json_origin()
        container = self.fixture.containers["network"]
        for path in paths:
            original = path.read_bytes()
            path.unlink()
            with self.subTest(layer=path.name, condition="missing"), \
                    self.assertRaisesRegex(self.engine.Refusal, "missing, linked or too large"):
                self.engine.origin_record(container)
            path.symlink_to(paths[0] if path != paths[0] else paths[-1])
            with self.subTest(layer=path.name, condition="symlink"), \
                    self.assertRaisesRegex(self.engine.Refusal, "missing, linked or too large"):
                self.engine.origin_record(container)
            path.unlink()
            path.mkdir()
            with self.subTest(layer=path.name, condition="directory"), \
                    self.assertRaisesRegex(self.engine.Refusal, "missing, linked or too large"):
                self.engine.origin_record(container)
            path.rmdir()
            with path.open("wb") as handle:
                handle.truncate(8 * 1024 * 1024 + 1)
            with self.subTest(layer=path.name, condition="oversized"), \
                    self.assertRaisesRegex(self.engine.Refusal, "missing, linked or too large"):
                self.engine.origin_record(container)
            path.write_bytes(original)

    def test_capture_and_preflight_accept_only_mount_enumeration_permutations(self):
        observations = 0
        def alternating_inspect(project=None):
            nonlocal observations
            observations += 1
            containers = copy.deepcopy(self.fixture.containers)
            if observations % 2:
                for container in containers.values():
                    container["Mounts"].reverse()
            return "existing", containers
        original = copy.deepcopy(self.fixture.containers)
        with self.operations(), patch.object(self.engine, "inspect_project", side_effect=alternating_inspect):
            self.engine.deploy(self.args)
            self.args.capture_baseline = None
            self.args.baseline = str(self.path)
            self.args.migration_origin = []
            self.engine.deploy(self.args)
        self.assertGreaterEqual(observations, 4)
        self.assertEqual(self.fixture.containers, original)
        self.assertTrue(self.path.is_file())
        self.assertFalse(self.mutating_commands())
        self.backup.assert_not_called()
        self.build.assert_not_called()

    def test_explicit_dev_null_origin_retains_full_capture_and_preflight_checks(self):
        labels = self.fixture.containers["network"]["Config"]["Labels"]
        labels[self.engine.LABEL + "project.environment_file"] = "/dev/null"
        # The synthetic host owns its standard device; the test runner may
        # itself be inside a user namespace with different device ownership.
        with patch.object(self.engine, "verify_explicit_empty_environment") as empty_device:
            self.capture()
            with self.operations():
                self.engine.deploy(self.args)
        self.assertTrue(empty_device.called)
        record = json.loads(self.path.read_text())["origins"]["network"]
        self.assertEqual(record["environment_mode"], "explicit-empty-device")
        self.assertEqual(record["environment_files"], [])
        source, _ = self.origin("network")
        commands = [command for command in self.fixture.commands
                    if "--hash" in command and command[command.index("-f") + 1] == source]
        self.assertTrue(commands)
        self.assertTrue(all(command[command.index("--env-file") + 1] == "/dev/null"
                            for command in commands))
        self.assertFalse(self.mutating_commands())
        self.backup.assert_not_called()
        self.build.assert_not_called()

    def test_explicit_dev_null_does_not_accept_unrecorded_runtime_environment(self):
        runtime = self.fixture.containers["network"]
        runtime["Config"]["Labels"][self.engine.LABEL + "project.environment_file"] = "/dev/null"
        runtime["Config"]["Env"].append("UNRECORDED_RUNTIME_SETTING=synthetic")
        with self.operations(), patch.object(self.engine, "verify_explicit_empty_environment"), \
                self.assertRaisesRegex(self.engine.Refusal, "environment differs"):
            self.engine.deploy(self.args)
        self.assertFalse(self.path.exists())
        self.assertFalse(self.mutating_commands())
        self.backup.assert_not_called()

    def test_explicit_empty_device_verifies_fixed_nofollow_empty_character_device(self):
        with patch.object(self.engine.os, "open", return_value=77) as opened, \
                patch.object(self.engine.os, "fstat", return_value=SimpleNamespace(st_mode=stat.S_IFCHR | 0o666, st_uid=0)), \
                patch.object(self.engine.os, "read", return_value=b"") as read, \
                patch.object(self.engine.os, "close") as close:
            self.engine.verify_explicit_empty_environment()
        opened.assert_called_once_with("/dev/null", self.engine.os.O_RDONLY | self.engine.os.O_NOFOLLOW | self.engine.os.O_NONBLOCK)
        read.assert_called_once_with(77, 1)
        close.assert_called_once_with(77)

    def test_explicit_empty_device_refuses_wrong_type_owner_or_nonempty_read(self):
        for mode, owner, body in ((stat.S_IFREG | 0o600, 0, b""),
                                  (stat.S_IFCHR | 0o666, 1001, b""),
                                  (stat.S_IFCHR | 0o666, 0, b"x")):
            with self.subTest(mode=mode, owner=owner, body_length=len(body)), \
                    patch.object(self.engine.os, "open", return_value=77), \
                    patch.object(self.engine.os, "fstat", return_value=SimpleNamespace(st_mode=mode, st_uid=owner)), \
                    patch.object(self.engine.os, "read", return_value=body), \
                    patch.object(self.engine.os, "close") as close, \
                    self.assertRaisesRegex(self.engine.Refusal, "expected empty device"):
                self.engine.verify_explicit_empty_environment()
            close.assert_called_once_with(77)

    def test_only_exact_single_dev_null_label_uses_empty_device_mode(self):
        labels = self.fixture.containers["network"]["Config"]["Labels"]
        for value in ("/dev/null,/unrecorded.env", "/dev/zero", "/dev/./null"):
            labels[self.engine.LABEL + "project.environment_file"] = value
            with self.subTest(label=value), self.assertRaises(self.engine.Refusal):
                self.engine.origin_record(self.fixture.containers["network"])

    def test_real_mount_drift_during_capture_cannot_create_a_baseline(self):
        for change in ({"Source": "/changed/source"}, {"RW": True}, {"Mode": "changed"},
                       {"Propagation": "shared"}, {"FutureAttribute": {"changed": True}}):
            with self.subTest(attribute=next(iter(change))):
                observations = 0
                def drifting_inspect(project=None):
                    nonlocal observations
                    observations += 1
                    containers = copy.deepcopy(self.fixture.containers)
                    if observations > 1:
                        containers["network"]["Mounts"][0].update(change)
                        containers["network"]["Mounts"].reverse()
                    return "existing", containers
                with self.operations(), patch.object(self.engine, "inspect_project", side_effect=drifting_inspect), \
                        self.assertRaisesRegex(self.engine.Refusal, "installation changed during baseline verification"):
                    self.engine.deploy(self.args)
                self.assertFalse(self.path.exists())
                self.backup.assert_not_called()
                self.build.assert_not_called()
        self.assertFalse(self.mutating_commands())

    def test_protected_mount_attribute_drift_after_capture_stops_before_backup(self):
        self.capture()
        self.args.apply = True
        self.fixture.containers["postgres"]["Mounts"][0]["Propagation"] = "shared"
        with self.operations(), self.assertRaisesRegex(self.engine.Refusal, "no longer matches"):
            self.engine.deploy(self.args)
        self.backup.assert_not_called()
        self.build.assert_not_called()
        self.assertFalse(self.mutating_commands())

    def test_compose_replay_accepts_only_the_recorded_empty_environment_companion(self):
        container = self.fixture.containers["prepaid-access"]
        labels = container["Config"]["Labels"]
        directory = self.fixture.root / "baseline-review"
        nested = directory / "release" / "runtime"
        nested.mkdir(parents=True)
        compose = directory / "baseline.json.compose.json"
        compose.write_text("{}")
        companion = directory / "baseline.json.empty.env"
        companion.touch(mode=0o600)
        label = self.engine.LABEL + "project.environment_file"
        labels[self.engine.LABEL + "project.config_files"] = str(compose)
        labels[label] = str(nested / ".." / ".." / companion.name)

        origin = self.engine.origin_record(container)
        self.assertEqual(origin["environment_files"], [
            {"path": str(companion), "sha256": self.engine.file_digest(companion)}
        ])
        self.assertEqual(origin["environment_mode"], "recorded-files")

        companion.write_text("SYNTHETIC_INPUT=unexpected")
        with self.assertRaisesRegex(self.engine.Refusal, "must be empty"):
            self.engine.origin_record(container)
        companion.write_text("")

        unrelated = directory / "unrelated.empty.env"
        unrelated.touch(mode=0o600)
        labels[label] = str(nested / ".." / ".." / unrelated.name)
        with self.assertRaisesRegex(self.engine.Refusal, "recorded baseline's empty companion"):
            self.engine.origin_record(container)
        labels[label] = str(nested / ".." / ".." / companion.name) + "," + str(unrelated)
        with self.assertRaisesRegex(self.engine.Refusal, "invalid ordered file labels"):
            self.engine.origin_record(container)
        companion.unlink()
        companion.symlink_to(unrelated)
        labels[label] = str(nested / ".." / ".." / companion.name)
        with self.assertRaisesRegex(self.engine.Refusal, "recorded baseline's empty companion"):
            self.engine.origin_record(container)

    def test_missing_env_labels_on_yaml_and_unrecorded_json_env_files_are_refused(self):
        labels = self.fixture.containers["network"]["Config"]["Labels"]
        environment = labels.pop(self.engine.LABEL + "project.environment_file")
        with self.operations(), self.assertRaisesRegex(self.engine.Refusal, "self-contained JSON"):
            self.engine.deploy(self.args)
        labels[self.engine.LABEL + "project.environment_file"] = environment
        path, model = self.origin("prepaid-access")
        model["services"]["prepaid-access"]["env_file"] = [{"path": "/unrecorded.env"}]
        Path(path).write_text(json.dumps(model))
        with self.operations(), self.assertRaisesRegex(self.engine.Refusal, "unrecorded"):
            self.engine.deploy(self.args)
        self.assertFalse(self.path.exists())

    def test_explicit_private_origin_environment_must_restore_original_hash_and_runtime(self):
        supplement, _ = self.historical_origin_fixture()
        with self.operations(), self.assertRaisesRegex(self.engine.Refusal, "rendered service hash"):
            self.engine.deploy(self.args)
        original = {item: Path(item).read_bytes() for item in self.models}
        self.args.origin_env = ["network=" + str(supplement)]
        self.capture()
        record = json.loads(self.path.read_text())
        self.assertEqual(set(record["origin_environments"]), {"network"})
        self.assertEqual(record["origin_environments"]["network"]["path"], str(supplement))
        self.assertEqual(record["origin_environments"]["network"]["sha256"], self.engine.file_digest(supplement))
        self.assertNotIn("https://retained.example.test", self.path.read_text())
        self.assertNotIn("https://retained.example.test", self.output.getvalue())
        with self.operations():
            self.engine.deploy(self.args)
        self.assertFalse(self.mutating_commands())
        self.assertEqual(original, {item: Path(item).read_bytes() for item in self.models})
        original_env = self.fixture.containers["network"]["Config"]["Labels"][self.engine.LABEL + "project.environment_file"]
        commands = [command for command in self.fixture.commands if "--hash" in command and command[-1] == "network"]
        self.assertTrue(any(command.index(original_env) < command.index(str(supplement)) for command in commands if str(supplement) in command))

    def test_origin_environments_cannot_bypass_hash_scope_privacy_or_capture_only_rules(self):
        supplement, content = self.historical_origin_fixture()
        self.args.origin_env = ["network=" + str(supplement)]
        supplement.write_text(content.replace("retained", "unreviewed"))
        with self.operations(), self.assertRaisesRegex(self.engine.Refusal, "rendered service hash"):
            self.engine.deploy(self.args)
        supplement.write_text(content)
        supplement.chmod(0o644)
        with self.operations(), self.assertRaisesRegex(self.engine.Refusal, "private regular file"):
            self.engine.deploy(self.args)
        supplement.chmod(0o600)
        for values in (["unobserved=" + str(supplement)], ["network=" + str(supplement)] * 2):
            self.args.origin_env = values
            with self.operations(), self.assertRaisesRegex(self.engine.Refusal, "Use each --origin-env once"):
                self.engine.deploy(self.args)
        self.args.origin_env = ["network=" + str(supplement)]
        self.args.capture_baseline = None
        self.args.baseline = str(self.path)
        with self.operations(), self.assertRaisesRegex(self.engine.Refusal, "selection belongs to baseline capture"):
            self.engine.deploy(self.args)
        self.assertFalse(self.path.exists())
        self.assertFalse(self.mutating_commands())

    def test_supplemental_environment_drift_stops_before_backup_or_migration(self):
        supplement, content = self.historical_origin_fixture()
        self.args.origin_env = ["network=" + str(supplement)]
        self.capture()
        self.args.apply = True
        supplement.write_text(content + "# changed after capture\n")
        with self.operations(), self.assertRaisesRegex(self.engine.Refusal, "rendered service hash"):
            self.engine.deploy(self.args)
        self.backup.assert_not_called()
        self.assertFalse(self.mutating_commands())
        supplement.write_text(content)
        def drift(*_args):
            supplement.write_text(content + "# changed while building\n")
            return {name: self.new_image for name in self.fixture.manifest["services"]}
        with self.operations(build_effect=drift), self.assertRaisesRegex(self.engine.Refusal, "files changed during build"):
            self.engine.deploy(self.args)
        self.backup.assert_called_once()
        self.assertFalse(self.mutating_commands())

    def test_protected_origin_qualification_never_changes_selected_application_origins(self):
        source, radius_model = self.origin("radius")
        radius_model["services"]["radius"]["environment"]["PASOFI_RADIUS_QUALIFIED"] = "false"
        self.fixture.containers["radius"]["Config"]["Env"].append("PASOFI_RADIUS_QUALIFIED=true")
        for name in ("network", "prepaid-access"):
            _, model = self.origin(name)
            model["services"][name]["environment"]["PASOFI_RADIUS_QUALIFIED"] = "false"
            self.fixture.containers[name]["Config"]["Env"].append("PASOFI_RADIUS_QUALIFIED=false")
        supplement = self.directory / "protected-radius.env"
        content = "PASOFI_RADIUS_QUALIFIED=true\n"
        supplement.write_text(content)
        supplement.chmod(0o600)
        self.supplemental_inputs[str(supplement)] = {
            "source": source, "service": "radius", "content": content,
            "environment": {"PASOFI_RADIUS_QUALIFIED": "true"},
            "other_service_environments": {name: {"PASOFI_RADIUS_QUALIFIED": "true"}
                                           for name in ("network", "prepaid-access")},
            "label_hash": self.expected_hashes[source]["radius"],
        }
        self.expected_hashes[source]["radius"] = "f" * 64
        self.args.origin_env = ["radius=" + str(supplement)]
        self.capture()
        model = json.loads(Path(str(self.path) + ".compose.json").read_text())
        self.assertEqual(model["services"]["radius"]["environment"]["PASOFI_RADIUS_QUALIFIED"], "true")
        for name in ("network", "prepaid-access"):
            self.assertEqual(model["services"][name]["environment"]["PASOFI_RADIUS_QUALIFIED"], "false")
        with self.operations():
            self.engine.deploy(self.args)
        self.assertFalse(self.mutating_commands())

    def test_mismatched_compose_hash_and_retagged_image_cannot_create_a_baseline(self):
        path, _ = self.origin("network")
        self.expected_hashes[path]["network"] = "f" * 64
        with self.operations(), self.assertRaisesRegex(self.engine.Refusal, "rendered service hash"):
            self.engine.deploy(self.args)
        self.assertFalse(self.path.exists())
        self.expected_hashes[path]["network"] = self.fixture.containers["network"]["Config"]["Labels"][self.engine.LABEL + "config-hash"]
        self.fixture.containers["network"]["Image"] = self.new_image
        with self.operations(), self.assertRaisesRegex(self.engine.Refusal, "image reference"):
            self.engine.deploy(self.args)
        self.assertFalse(self.mutating_commands())

    def test_each_service_keeps_environment_mount_network_and_port_drift_guards(self):
        cases = [
            ("network", lambda c: c["Config"]["Env"].append("UNRECORDED_GATE=true"), "environment"),
            ("prepaid-access", lambda c: c["Mounts"][0].update(Source="/different/source"), "bind mount"),
            ("radius", lambda c: c["NetworkSettings"]["Networks"].update(unrecorded={}), "networks"),
            ("gateway", lambda c: c["HostConfig"]["PortBindings"].clear(), "published ports"),
        ]
        for name, mutate, message in cases:
            with self.subTest(service=name):
                previous = copy.deepcopy(self.fixture.containers[name])
                mutate(self.fixture.containers[name])
                with self.operations(), self.assertRaisesRegex(self.engine.Refusal, message):
                    self.engine.deploy(self.args)
                self.fixture.containers[name] = previous
        self.assertFalse(self.path.exists())

    def test_conflicting_shared_resources_and_wrong_owned_migrations_are_refused(self):
        _, model = self.origin("network")
        model["networks"]["services"]["internal"] = True
        with self.operations(), self.assertRaisesRegex(self.engine.Refusal, "shared resource"):
            self.engine.deploy(self.args)
        model["networks"]["services"].pop("internal")
        model["services"]["prepaid-access-migrate"]["environment"]["PASOFI_SERVICE"] = "identity"
        with self.operations(), self.assertRaisesRegex(self.engine.Refusal, "service-owned"):
            self.engine.deploy(self.args)
        self.assertFalse(self.path.exists())

    def test_borrowed_migration_must_complete_the_same_namespace_cutover(self):
        _, model = self.origin("network")
        job = model["services"]["prepaid-access-migrate"]
        job["environment"][self.engine.PREVIOUS_NAMESPACE.upper() + "_SERVICE"] = job["environment"].pop("PASOFI_SERVICE")
        with self.operations(), self.assertRaisesRegex(self.engine.Refusal, "recapture the baseline"):
            self.engine.deploy(self.args)
        self.assertFalse(self.path.exists())
        self.assertFalse(self.mutating_commands())

    def test_borrowed_migration_requires_pinned_entrypoint_and_all_managed_binds(self):
        _, model = self.origin("network")
        original = copy.deepcopy(model["services"]["prepaid-access-migrate"])
        cases = [(lambda job: job.update(entrypoint=["/bin/true"]), "pinned production entrypoint")]
        for target in ("/opt/pasofi/entrypoint.mjs", "/opt/pasofi/apply-grants.mjs", "/opt/pasofi/role-policies.json"):
            cases.append((lambda job, target=target: job.update(volumes=[item for item in job["volumes"]
                                                                       if item["target"] != target]),
                          "required read-only pinned configuration bind"))
        cases.append((lambda job: job["volumes"][0].update(read_only=False), "required read-only pinned configuration bind"))
        for mutate, message in cases:
            with self.subTest(message=message):
                job = copy.deepcopy(original)
                mutate(job)
                model["services"]["prepaid-access-migrate"] = job
                with self.operations(), self.assertRaisesRegex(self.engine.Refusal, message):
                    self.engine.deploy(self.args)
                self.assertFalse(self.path.exists())
        model["services"]["prepaid-access-migrate"] = original
        self.assertFalse(self.mutating_commands())

    def test_borrowed_migration_cannot_redirect_retained_database_hostname(self):
        _, model = self.origin("network")
        original = copy.deepcopy(model["services"]["prepaid-access-migrate"])
        for key, value in (("extra_hosts", {"postgres": "203.0.113.10"}), ("network_mode", "host"),
                           ("dns", ["203.0.113.10"]), ("links", ["another-service:postgres"])):
            with self.subTest(override=key):
                job = copy.deepcopy(original)
                job[key] = value
                model["services"]["prepaid-access-migrate"] = job
                with self.operations(), self.assertRaisesRegex(self.engine.Refusal, "hostname resolution"):
                    self.engine.deploy(self.args)
                self.assertFalse(self.path.exists())
        for category, target in (("volumes", "/etc/hosts"), ("volumes", "/etc"),
                                 ("secrets", "/etc/resolv.conf"), ("configs", "/etc/nsswitch.conf")):
            with self.subTest(mount=category, target=target):
                job = copy.deepcopy(original)
                job.setdefault(category, []).append({"type": "bind", "source": "/reviewed/other-hosts", "target": target})
                model["services"]["prepaid-access-migrate"] = job
                with self.operations(), self.assertRaisesRegex(self.engine.Refusal, "hostname resolution"):
                    self.engine.deploy(self.args)
                self.assertFalse(self.path.exists())
        model["services"]["prepaid-access-migrate"] = original
        self.assertFalse(self.mutating_commands())

    def test_staged_origin_migration_omission_needs_an_explicit_verified_origin(self):
        self.args.migration_origin = []
        with self.operations(), self.assertRaisesRegex(self.engine.Refusal, "migration is absent"):
            self.engine.deploy(self.args)
        self.args.migration_origin = ["prepaid-access=unobserved"]
        with self.operations(), self.assertRaisesRegex(self.engine.Refusal, "observed-service"):
            self.engine.deploy(self.args)
        self.assertFalse(self.mutating_commands())

    def test_borrowed_migration_cannot_point_at_another_database_role_or_postgres(self):
        path = self.fixture.production / "prepaid_access_migrate_url.secret"
        original = path.read_text()
        for value in (original.replace("@postgres:", "@another-server:"),
                      original.replace("pasofi_prepaid_access", "pasofi_identity"),
                      original.replace("_migrate:", "_runtime:")):
            with self.subTest(value=value):
                path.write_text(value)
                with self.operations(), self.assertRaisesRegex(self.engine.Refusal, "database authority"):
                    self.engine.deploy(self.args)
                self.assertFalse(self.path.exists())
        path.write_text(original)
        self.role_result = "mismatch"
        with self.operations(), self.assertRaisesRegex(self.engine.Refusal, "database authority"):
            self.engine.deploy(self.args)
        self.assertFalse(self.mutating_commands())

    def test_borrowed_migration_preserves_runtime_prefix_production_context_and_secret_bytes(self):
        _, model = self.origin("network")
        migration = model["services"]["prepaid-access-migrate"]
        for key, value in (("PASOFI_ROLE_PREFIX", "oldprefix"), ("APP_ENV", "demo")):
            with self.subTest(key=key):
                previous = copy.deepcopy(migration["environment"])
                migration["environment"][key] = value
                with self.operations(), self.assertRaisesRegex(self.engine.Refusal, "database authority"):
                    self.engine.deploy(self.args)
                migration["environment"] = previous
        self.capture()
        secret = self.fixture.production / "prepaid_access_migrate_url.secret"
        secret.write_text(secret.read_text().replace("synthetic-password", "different-password"))
        with self.operations(), self.assertRaisesRegex(self.engine.Refusal, "no longer matches"):
            self.engine.deploy(self.args)
        self.backup.assert_not_called()
        self.assertNotIn("synthetic-password", self.path.read_text())

    def test_changed_source_runtime_and_empty_interpolation_file_stop_before_apply(self):
        self.capture()
        self.args.apply = True
        for kind in ("source", "runtime", "empty_env"):
            with self.subTest(kind=kind):
                path = Path(self.origin("network")[0]) if kind == "source" else Path(str(self.path) + ".empty.env")
                original = path.read_bytes()
                previous = copy.deepcopy(self.fixture.containers["network"])
                if kind == "runtime":
                    self.fixture.containers["network"]["HostConfig"]["Memory"] = 123456
                else:
                    path.write_bytes(original + b"UNREVIEWED=true\n")
                with self.operations(), self.assertRaises(self.engine.Refusal):
                    self.engine.deploy(self.args)
                self.backup.assert_not_called()
                self.build.assert_not_called()
                path.write_bytes(original)
                self.fixture.containers["network"] = previous
        self.assertFalse(self.mutating_commands())

    def test_model_and_release_identity_cannot_be_replaced(self):
        self.capture()
        model_path = Path(str(self.path) + ".compose.json")
        original = model_path.read_bytes()
        model_path.write_bytes(original + b" ")
        with self.operations(), self.assertRaisesRegex(self.engine.Refusal, "combined baseline model changed"):
            self.engine.deploy(self.args)
        model_path.write_bytes(original)
        record = json.loads(self.path.read_text())
        record["release_commit"] = "b" * 40
        self.path.write_text(json.dumps(record))
        with self.operations(), self.assertRaisesRegex(self.engine.Refusal, "different release"):
            self.engine.deploy(self.args)

    def test_apply_runs_backup_first_and_preserves_protected_services_and_rollout_order(self):
        self.capture()
        before = self.engine.protected_snapshot(self.fixture.containers)
        self.args.apply = True
        def backup_first(*args):
            self.build.assert_not_called()
            self.assertFalse(self.mutating_commands())
            self.assertEqual(args[1], "1234567890123456789")
            return {"status": "passed"}
        with self.operations(backup_effect=backup_first):
            self.engine.deploy(self.args)
        self.backup.assert_called_once()
        self.assertEqual(self.engine.protected_snapshot(self.fixture.containers), before)
        updates = [command for command in self.fixture.commands if "up" in command]
        targets = [command[command.index("--wait-timeout") + 2:] for command in updates]
        self.assertEqual(targets[:2], [["network"], ["prepaid-access"]])
        self.assertEqual(set(targets[-1]), {"notification", "web", "internal-gateway", "gateway"})
        self.assertFalse(set(self.engine.PROTECTED).intersection(name for phase in targets for name in phase))
        record_path = next(Path(self.args.release_root).glob("*/record.json"))
        record = json.loads(record_path.read_text())
        self.assertIn("service_baseline", record)
        self.assertEqual(record["protected"], before)
        self.assertTrue(record_path.with_name("completed.json").is_file())

    def test_failed_backup_and_build_time_origin_drift_cannot_start_migrations(self):
        self.capture()
        self.args.apply = True
        with self.operations(backup_effect=self.engine.Refusal("backup not qualified")), \
                self.assertRaisesRegex(self.engine.Refusal, "backup not qualified"):
            self.engine.deploy(self.args)
        self.build.assert_not_called()
        self.assertFalse(self.mutating_commands())
        def drift(*_args):
            path = Path(self.origin("notification")[0])
            path.write_text(path.read_text() + "# drift\n")
            return {name: self.new_image for name in self.fixture.manifest["services"]}
        with self.operations(build_effect=drift), self.assertRaisesRegex(self.engine.Refusal, "files changed during build"):
            self.engine.deploy(self.args)
        self.assertFalse(self.mutating_commands())

    def test_every_historical_working_directory_is_locked_before_backup(self):
        self.capture()
        self.args.apply = True
        directory = Path(self.fixture.containers["radius"]["Config"]["Labels"][self.engine.LABEL + "project.working_dir"])
        with self.engine.apply_lock(directory, "existing"), self.operations(), \
                self.assertRaisesRegex(self.engine.Refusal, "Another apply"):
            self.engine.deploy(self.args)
        self.backup.assert_not_called()
        self.assertFalse(self.mutating_commands())

    def test_literal_dollars_and_capture_output_do_not_change_runtime_values(self):
        path, model = self.origin("network")
        literal = "literal-$HOME-${TOKEN}-$$already"
        model["services"]["network"]["environment"]["LITERAL_FIXTURE"] = literal
        self.fixture.containers["network"]["Config"]["Env"].append("LITERAL_FIXTURE=" + literal)
        original_bind = self.fixture.production / "entry-$FIXTURE.mjs"
        original_bind.write_text("// retained synthetic entrypoint\n")
        target = "/opt/pasofi/entrypoint.mjs"
        for volume in model["services"]["network"]["volumes"]:
            if volume["target"] == target:
                volume["source"] = str(original_bind)
        for mount in self.fixture.containers["network"]["Mounts"]:
            if mount["Destination"] == target:
                mount["Source"] = str(original_bind)
        self.capture()
        stored = json.loads(Path(str(self.path) + ".compose.json").read_text())
        self.assertEqual(stored["services"]["network"]["environment"]["LITERAL_FIXTURE"], literal.replace("$", "$$"))
        self.assertNotIn(literal, self.output.getvalue())
        with self.operations():
            self.engine.deploy(self.args)
        self.args.apply = True
        self.args.release_root = str(self.fixture.root / "release-$FIXTURE")
        with self.operations():
            self.engine.deploy(self.args)
        record_path = next(Path(self.args.release_root).glob("*/record.json"))
        rollback = json.loads(record_path.with_name("rollback.compose.json").read_text())
        original = next(item for item in rollback["services"]["network"]["volumes"] if item["target"] == target)
        self.assertEqual(original["source"], str(original_bind).replace("$", "$$"))
        overlay = json.loads(record_path.with_name("upgrade.compose.json").read_text())
        replacement = next(item for item in overlay["services"]["network"]["volumes"] if item["target"] == target)
        self.assertIn("release-$$FIXTURE", replacement["source"])

    def test_serialized_nginx_filter_is_decoded_but_runtime_environment_equality_stays_strict(self):
        path, model = self.origin("gateway")
        key, value = "NGINX_ENVSUBST_FILTER", "^PASOFI_PUBLIC_HOST$"
        model["services"]["gateway"]["environment"][key] = value
        Path(path).write_text(json.dumps(self.engine.literal_compose(model)))
        environment = self.fixture.containers["gateway"]["Config"]["Env"]
        environment.append(key + "=" + value)
        self.capture()
        stored = json.loads(Path(str(self.path) + ".compose.json").read_text())
        self.assertEqual(stored["services"]["gateway"]["environment"][key], "^PASOFI_PUBLIC_HOST$$")
        with self.operations():
            self.engine.deploy(self.args)
        environment[-1] = key + "=" + value + "$"
        with self.operations(), self.assertRaisesRegex(self.engine.Refusal, "environment differs"):
            self.engine.deploy(self.args)
        self.assertFalse(self.mutating_commands())

    def test_compose_json_decoder_inverts_serialization_once_and_rejects_unpaired_dollars(self):
        model = {"services": {"fixture": {"environment": {
            "$LITERAL_KEY": "$HOME", "BRACED": "${TOKEN}", "TRAILING": "regex$", "PAIRS": "literal-$$-$$$",
        }}}}
        serialized = json.dumps(model).replace("$", "$$")
        with patch.object(self.engine, "run", return_value=serialized):
            self.assertEqual(self.engine.resolved_compose(["docker", "compose"]), model)
        for value in ("$", "$$$", "escaped-$$-then-$TOKEN"):
            with self.subTest(value=value), patch.object(self.engine, "run", return_value=json.dumps({"value": value})), \
                    self.assertRaisesRegex(self.engine.Refusal, "unexpected dollar escaping"):
                self.engine.resolved_compose(["docker", "compose"])
        encoded = self.engine.literal_compose(model)
        self.assertIn("$LITERAL_KEY", encoded["services"]["fixture"]["environment"])
        self.assertEqual(encoded["services"]["fixture"]["environment"]["$LITERAL_KEY"], "$$HOME")

    def test_capture_cannot_apply_or_mix_other_discovery_modes(self):
        for change in ({"apply": True}, {"discover_existing": True}, {"host": "existing-alias"},
                       {"env_file": [str(self.fixture.env_file)]}, {"expected_database_id": "1234567890123456789"}):
            with self.subTest(change=change):
                args = copy.copy(self.args)
                for key, value in change.items():
                    setattr(args, key, value)
                with self.operations(), self.assertRaises(self.engine.Refusal):
                    self.engine.deploy(args)
        self.assertFalse(self.mutating_commands())


if __name__ == "__main__":
    unittest.main()
