import importlib.util
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

here = Path(__file__).resolve().parent
spec = importlib.util.spec_from_file_location(
    "offline", here.parents[1] / "local-tools" / "manual deployment" / "onesa" / "copy-offline-volume.py"
)
copy = importlib.util.module_from_spec(spec)
spec.loader.exec_module(copy)


@unittest.skipUnless(sys.platform == "linux", "Oracle deployment uses GNU/Linux")
class OfflineCopy(unittest.TestCase):
    def setUp(self):
        temp = self.enterContext(tempfile.TemporaryDirectory())
        root = Path(temp)
        self.old = root / "old"
        self.new = root / "new"
        self.old.mkdir()
        self.new.mkdir()
        self.pg = self.old / "pgdata"
        self.pg.mkdir()
        (self.pg / "PG_VERSION").write_text("17\n")
        (self.pg / "base").mkdir()
        (self.pg / "base/1234").write_bytes(b"customer ledger\0" * 400)
        os.link(self.pg / "base/1234", self.pg / "base/5678")
        os.chmod(self.pg / "base/1234", 0o640)
        self.journal = root / "journal.json"
        self.record = {"operation": "a" * 32, "phase": "created"}
        self.state = {
            "system_id": "1234567890123456",
            "checkpoint_lsn": "1/ABC",
            "timeline": "1",
        }

    def run_copy(self, control=None, observe=None):
        copy.copy_tree(
            self.old,
            self.new,
            self.record,
            self.journal,
            observe or (lambda: None),
            control or (lambda name: self.state),
        )

    def test_copy_metadata_hardlinks_and_safe_repeat(self):
        self.run_copy()
        self.run_copy()
        self.assertEqual(
            copy.tree_identity(self.pg), copy.tree_identity(self.new / "pgdata")
        )
        self.assertEqual(self.record["phase"], "verified")
        self.assertEqual(
            (self.new / "pgdata/base/1234").stat().st_ino,
            (self.new / "pgdata/base/5678").stat().st_ino,
        )

    def test_partial_copy_recovers_in_own_journal(self):
        real = copy.command

        def fail(args, timeout=120):
            if args[0] == "cp":
                Path(args[-1]).mkdir()
                (Path(args[-1]) / "partial").write_text("incomplete")
                raise ValueError("injected")
            return real(args, timeout)

        with (
            patch.object(copy, "command", side_effect=fail),
            self.assertRaises(ValueError),
        ):
            self.run_copy()
        self.assertFalse((self.new / "pgdata").exists())
        self.run_copy()
        self.assertEqual(self.record["phase"], "verified")

    def test_verified_target_never_overwritten_if_writes_occur(self):
        self.run_copy()
        (self.new / "pgdata" / "newcustomer").write_text("post-cutover")
        with self.assertRaises(ValueError):
            self.run_copy()
        self.assertEqual(
            (self.new / "pgdata" / "newcustomer").read_text(), "post-cutover"
        )

    def test_interruption_after_publish_requires_full_recheck(self):
        def interrupted(name):
            if name == copy.TARGET:
                raise RuntimeError("operator interruption")
            return self.state

        with self.assertRaises(RuntimeError):
            self.run_copy(control=interrupted)
        self.assertEqual(self.record["phase"], "ready_to_publish")
        self.run_copy()
        self.assertEqual(self.record["phase"], "verified")

    def test_external_tablespaces_and_live_pid_block(self):
        (self.pg / "pg_tblspc").symlink_to(self.old.parent)
        before = list(self.new.iterdir())
        with self.assertRaisesRegex(ValueError, "symlink"):
            self.run_copy()
        (self.pg / "pg_tblspc").unlink()
        (self.pg / "postmaster.pid").write_text("1")
        with self.assertRaisesRegex(ValueError, "postmaster.pid"):
            self.run_copy()
        self.assertEqual(list(self.new.iterdir()), before)

    def test_host_writer_fence_or_mismatched_checkpoint_blocks(self):
        def busy():
            raise ValueError("active writer")

        with self.assertRaisesRegex(ValueError, "writer"):
            self.run_copy(observe=busy)
        with self.assertRaisesRegex(ValueError, "checkpoint"):
            self.run_copy(
                control=lambda name: (
                    self.state
                    if name == copy.SOURCE
                    else dict(self.state, checkpoint_lsn="1/FFF")
                )
            )
        self.assertNotEqual(self.record["phase"], "verified")

    def test_existing_unowned_target_and_aliased_mount_are_refused(self):
        (self.new / "unexpected").write_text("foreign")
        with self.assertRaisesRegex(ValueError, "unowned"):
            self.run_copy()
        for row in [
            '[{"Type":"volume","Name":"' + copy.SOURCE + '"}]\tthird',
            '[{"Type":"bind","Source":"' + str(self.old.parent) + '"}]\tthird',
            "[]\tpamofi-production",
        ]:
            with (
                patch.object(copy, "docker", side_effect=["0" * 64, row]),
                self.assertRaises(ValueError),
            ):
                copy.attachment_guard({copy.SOURCE: self.old})

    def test_private_journal_is_outside_both_data_volumes(self):
        for location in (self.old, self.pg, self.new, self.old.parent):
            with (
                self.subTest(location=location),
                self.assertRaisesRegex(ValueError, "outside"),
            ):
                copy.protect_journal_location(location, (self.old, self.new))
        copy.protect_journal_location(self.old.parent / "journal", (self.old, self.new))


@unittest.skipUnless(
    os.environ.get("PASOFI_TEST_PG17_BINDIR") and sys.platform == "linux",
    "set PASOFI_TEST_PG17_BINDIR for the offline database rehearsal",
)
class DisposableCluster(unittest.TestCase):
    def test_committed_rows_survive_copy_and_latest_volume_rollback(self):
        self.assertNotEqual(os.geteuid(), 0, "initdb requires an unprivileged user")
        bindir = Path(os.environ["PASOFI_TEST_PG17_BINDIR"])
        sharedir = os.environ.get("PASOFI_TEST_PG17_SHAREDIR")

        def postgres(*args):
            return subprocess.check_output(
                [str(bindir / args[0]), *map(str, args[1:])],
                stderr=subprocess.STDOUT,
                text=True,
                timeout=60,
            )

        self.assertRegex(postgres("postgres", "--version"), r"PostgreSQL\) 17\.")
        with tempfile.TemporaryDirectory() as name:
            root = Path(name)
            old = root / "old"
            new = root / "new"
            old.mkdir()
            new.mkdir()
            postgres(
                "initdb",
                "-D",
                old / "pgdata",
                *(["-L", sharedir] if sharedir else []),
                "--locale=C",
                "--encoding=UTF8",
                "-A",
                "trust",
                "-U",
                "pasofi_operator",
            )

            def sql(volume, statement):
                result = subprocess.run(
                    [
                        str(bindir / "postgres"),
                        "--single",
                        "-D",
                        str(volume / "pgdata"),
                        "postgres",
                    ],
                    input=statement + "\n",
                    text=True,
                    stdout=subprocess.PIPE,
                    stderr=subprocess.STDOUT,
                    check=True,
                    timeout=60,
                )
                self.assertNotRegex(result.stdout, "ERROR:|FATAL:")
                return result.stdout

            sql(
                old,
                "CREATE TABLE copy_test(id integer primary key); INSERT INTO copy_test VALUES (1);",
            )
            identity = next(
                line.split(":", 1)[1].strip()
                for line in postgres("pg_controldata", old / "pgdata").splitlines()
                if line.startswith("Database system identifier:")
            )

            def local_control_image(*args):
                self.assertEqual(
                    args[:5],
                    ("run", "--rm", "--pull=never", "--network=none", "--read-only"),
                )
                self.assertIn("pg_controldata", args)
                mount = next(a for a in args if a.startswith("type=volume,source="))
                self.assertIn("readonly,volume-nocopy", mount)
                volume = old if "source=" + copy.SOURCE + "," in mount else new
                return postgres("pg_controldata", volume / "pgdata")

            with patch.object(copy, "docker", side_effect=local_control_image):
                copy.copy_tree(
                    old,
                    new,
                    {"operation": "a" * 32, "phase": "created"},
                    root / "journal.json",
                    lambda: None,
                    lambda n: copy.pg_control(n, "sha256:" + "1" * 64, identity),
                )
            self.assertIn(
                'row_count = "1"',
                sql(new, "SELECT count(*) AS row_count FROM copy_test;"),
            )
            sql(new, "INSERT INTO copy_test VALUES (2);")
            self.assertIn(
                'ids = "{1,2}"',
                sql(new, "SELECT array_agg(id ORDER BY id) AS ids FROM copy_test;"),
            )


if __name__ == "__main__":
    unittest.main()
