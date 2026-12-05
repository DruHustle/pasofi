import importlib.util
from pathlib import Path
import tempfile
import unittest


SOURCE = Path(__file__).with_name("migrate-health-alert-name.py")
SPEC = importlib.util.spec_from_file_location("health_alert_name", SOURCE)
MODULE = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(MODULE)

SERVICE = """[Unit]
Description=pasofi service and public HTTPS health check
OnFailure=pamofi-alert@%n.service
[Service]
ExecStart=/usr/local/sbin/pamofi-health-check
"""
TIMER = """[Unit]
Description=pasofi recurring service health check
[Timer]
OnBootSec=5m
OnUnitActiveSec=5m
RandomizedDelaySec=30s
Unit=pamofi-health.service
[Install]
WantedBy=timers.target
"""
SENDER = """#!/bin/bash
""" + MODULE.OLD_STAMP + """
fixture --title 'pasofi operational alert' --body "pasofi service $unit failed" --topic-id fixture --auth instance_principal
"""


class RootMigrationFixture(unittest.TestCase):
    def setUp(self):
        fixture = tempfile.TemporaryDirectory()
        self.addCleanup(fixture.cleanup)
        self.root = Path(fixture.name)
        self.sender = self.root / "sender"
        self.sender.write_text(SENDER)
        self.checker = self.root / "checker"
        self.checker.write_text("#!/bin/bash\nexit 0\n")
        (self.root / MODULE.OLD_SERVICE).write_text(SERVICE)
        (self.root / MODULE.OLD_TIMER).write_text(TIMER)
        self.active = {MODULE.OLD_TIMER}
        self.failed = set()
        self.calls = []
        self.fail_activation = False
        self.checker_fails = False
        self.dropins = {}

    def runner(self, *args):
        self.calls.append(args)
        if args == (str(self.checker),) and self.checker_fails:
            raise RuntimeError("Checker failure")
        if args[:2] == ("systemctl", "show"):
            unit = args[-1]
            active = unit in self.active
            state = "active" if active else "failed" if unit in self.failed else "inactive"
            return f"FragmentPath={self.root / unit}\nDropInPaths={self.dropins.get(unit, '')}\nActiveState={state}\nUnitFileState={'enabled' if active else 'disabled'}\n"
        if args[:3] == ("systemctl", "disable", "--now"):
            self.active.discard(args[-1])
        if args[:3] == ("systemctl", "enable", "--now"):
            self.active.add(args[-1])
            if self.fail_activation and args[-1] == MODULE.NEW_TIMER:
                raise RuntimeError("Activation failure")
        return ""

    def migrate(self, apply=False):
        return MODULE.migrate(self.root, self.sender, apply, self.runner, self.checker)

    def test_exact_transformation_preserves_alert_route_and_deduplication(self):
        units, sender = MODULE.render(SERVICE, TIMER, SENDER)
        self.assertIn("OnFailure=pamofi-alert@%n.service", units[MODULE.NEW_SERVICE])
        self.assertIn(f"ExecStart={MODULE.CHECKER}", units[MODULE.NEW_SERVICE])
        self.assertIn(f"Unit={MODULE.NEW_SERVICE}", units[MODULE.NEW_TIMER])
        self.assertIn("OnUnitActiveSec=5m\nRandomizedDelaySec=30s", units[MODULE.NEW_TIMER])
        self.assertIn("--title 'PasoFi operational alert' --body \"PasoFi service $unit failed\"", sender)
        self.assertIn("--topic-id fixture --auth instance_principal", sender)
        self.assertIn('[[ "$unit" != pasofi-health.service ]] || alert_key=pamofi-health.service', sender)

    def test_root_preflight_is_read_only_and_refuses_unreviewed_drop_ins(self):
        self.assertIn("preflight passed", self.migrate())
        self.assertEqual(self.active, {MODULE.OLD_TIMER})
        self.assertEqual(self.sender.read_text(), SENDER)
        self.assertFalse((self.root / MODULE.NEW_TIMER).exists())
        self.assertTrue(any(args[0] == "systemd-analyze" for args in self.calls))
        self.dropins[MODULE.OLD_TIMER] = "/etc/systemd/system/override.conf"
        with self.assertRaisesRegex(ValueError, "drop-ins"):
            self.migrate(True)

    def label_override(self, unit, text):
        path = self.root / f"{unit}.d" / MODULE.LABEL_DROP_IN
        path.parent.mkdir(exist_ok=True)
        path.write_text(text)
        self.dropins[unit] = str(path)
        return path

    def test_reviewed_live_label_overrides_become_canonical_descriptions(self):
        overrides = {}
        for unit, name in ((MODULE.OLD_SERVICE, "service"), (MODULE.OLD_TIMER, "timer")):
            source = f"# Existing brand label\n\n[Unit]\nDescription=pasofi health {name}\n"
            overrides[self.label_override(unit, source)] = source
        already_branded = SENDER.replace("'pasofi operational alert'", "'PasoFi operational alert'").replace(
            '"pasofi service ', '"PasoFi service ',
        ) + "echo 'PasoFi operational alert accepted'\n"
        self.sender.write_text(already_branded)
        self.migrate(True)
        for unit, name in ((MODULE.NEW_SERVICE, "service"), (MODULE.NEW_TIMER, "timer")):
            self.assertIn(f"Description=PasoFi health {name}\n", (self.root / unit).read_text())
        for path, source in overrides.items():
            self.assertEqual(path.read_text(), source)
        self.assertEqual(self.sender.read_text(), already_branded.replace(MODULE.OLD_STAMP, MODULE.HEALTH_STAMP))

    def test_reviewed_filename_cannot_hide_a_different_description_or_directive(self):
        prefix = "[Unit]\nDescription=pasofi health timer\n"
        for text in (prefix + "OnFailure=custom-alert.service\n", prefix + "[Timer]\nUnit=other.service\n",
                     prefix.replace("health timer", "health service"), prefix + "Description=another\n"):
            self.label_override(MODULE.OLD_TIMER, text)
            with self.subTest(text=text), self.assertRaisesRegex(ValueError, "only a PasoFi unit description"):
                self.migrate(True)

    def test_an_already_canonical_sender_and_dedupe_mapping_stays_exact(self):
        _, canonical = MODULE.render(SERVICE, TIMER, SENDER)
        self.sender.write_text(canonical)
        sender_inode = self.sender.stat().st_ino
        self.migrate(True)
        self.assertEqual(self.sender.read_text(), canonical)
        self.assertEqual(self.sender.stat().st_ino, sender_inode)

    def test_root_apply_probes_then_switches_only_the_health_timer(self):
        self.assertIn("active", self.migrate(True))
        self.assertEqual(self.active, {MODULE.NEW_TIMER})
        self.assertIn("PasoFi operational alert", self.sender.read_text())
        self.assertEqual((self.root / MODULE.OLD_TIMER).read_text(), TIMER)
        self.assertEqual((self.root / MODULE.OLD_SERVICE).read_text(), SERVICE)
        steps = [args for args in self.calls if args[0] == str(self.checker) or (args[0] == "systemctl" and args[1] != "show")]
        self.assertEqual(steps, [
            (str(self.checker),), ("systemctl", "disable", "--now", MODULE.OLD_TIMER),
            ("systemctl", "daemon-reload"), ("systemctl", "enable", "--now", MODULE.NEW_TIMER),
        ])

    def test_root_activation_failure_restores_old_sender_and_schedule(self):
        self.fail_activation = True
        with self.assertRaisesRegex(RuntimeError, "Activation failure"):
            self.migrate(True)
        self.assertEqual(self.active, {MODULE.OLD_TIMER})
        self.assertEqual(self.sender.read_text(), SENDER)
        self.assertFalse((self.root / MODULE.NEW_TIMER).exists())
        self.assertFalse((self.root / MODULE.NEW_SERVICE).exists())

    def test_completed_incumbent_failure_can_switch_after_a_healthy_probe(self):
        self.failed.add(MODULE.OLD_SERVICE)
        self.migrate(True)
        self.assertEqual(self.active, {MODULE.NEW_TIMER})

    def test_failed_health_check_leaves_incumbent_intact(self):
        self.checker_fails = True
        with self.assertRaisesRegex(RuntimeError, "Checker failure"):
            self.migrate(True)
        self.assertEqual(self.active, {MODULE.OLD_TIMER})
        self.assertFalse(any(args[:2] == ("systemctl", "disable") for args in self.calls))
        self.assertEqual(self.sender.read_text(), SENDER)

    def test_rejects_candidate_alias_and_unreviewed_sender(self):
        alias = self.root / MODULE.NEW_TIMER
        alias.symlink_to(self.root / "missing")
        with self.assertRaisesRegex(ValueError, "already exists"):
            self.migrate(True)
        alias.unlink()
        self.sender.write_text(SENDER.replace("pasofi operational alert", "unreviewed title"))
        with self.assertRaisesRegex(ValueError, "differs from the reviewed form"):
            self.migrate(True)
