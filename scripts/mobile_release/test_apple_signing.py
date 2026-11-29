import io
import os
from pathlib import Path
import plistlib
import subprocess
import tempfile
import unittest
from unittest.mock import Mock, patch

import release
import verify_macos_pkcs12


class AppleSigningFailureTests(unittest.TestCase):
    def test_signing_tool_failures_expose_only_fixed_phase_and_exit(self):
        secret = "synthetic-password-must-not-appear"
        failures = [
            (subprocess.CompletedProcess([secret], 1, secret.encode(), secret.encode()), None,
             "Apple signing [pkcs12-import] failed (exit 1)"),
            (None, subprocess.TimeoutExpired([secret], 180, secret.encode(), secret.encode()),
             "Apple signing [pkcs12-import] timed out"),
            (None, OSError(secret), "Apple signing [pkcs12-import] could not start"),
        ]
        for phase in ("pkcs12-import", "signature-verify", "entitlements-read", "signer-extract"):
            for result, error, expected in failures:
                expected = expected.replace("pkcs12-import", phase)
                with self.subTest(phase=phase, expected=expected), patch("release.subprocess.run", return_value=result,
                                                                       side_effect=error), self.assertRaises(ValueError) as caught:
                    release.command("security" if phase == "pkcs12-import" else "codesign", secret,
                                    signing_phase=phase)
                self.assertEqual(str(caught.exception), expected)
                self.assertNotIn(secret, str(caught.exception))

    def test_unknown_signing_phase_is_refused_without_echoing_it(self):
        with patch("release.subprocess.run") as run, self.assertRaises(ValueError) as caught:
            release.command("security", "import", signing_phase="synthetic-untrusted-phase")
        self.assertEqual(str(caught.exception), "Unknown Apple signing phase")
        run.assert_not_called()

    def test_cleanup_attempts_every_owned_action_and_reports_only_fixed_names(self):
        profile = Mock()
        profile.unlink.side_effect = OSError("synthetic-private-path")
        with patch("release.command", side_effect=[ValueError("synthetic-private-output"), b""]) as run:
            with self.assertRaises(ValueError) as caught:
                release.cleanup_apple_signing(profile, Path("owned.keychain-db"), ["original.keychain-db"], True)
        self.assertEqual(str(caught.exception),
                         "Apple signing cleanup failed: profile-remove, keychain-search-restore")
        self.assertEqual([call.kwargs["signing_phase"] for call in run.call_args_list],
                         ["keychain-search-restore", "keychain-delete"])

    def test_primary_import_failure_survives_both_cleanup_failures(self):
        phases = []
        primary = "Apple signing [pkcs12-import] failed (exit 1)"

        def command(*args, **kwargs):
            phase = kwargs.get("signing_phase")
            phases.append(phase)
            if phase == "keychains-read":
                return b'"original.keychain-db"'
            if phase == "profile-decode":
                return plistlib.dumps({"UUID": "fixture-profile"})
            if phase == "pkcs12-import":
                raise ValueError(primary)
            if phase in {"keychain-search-restore", "keychain-delete"}:
                raise ValueError("synthetic-cleanup-detail")
            return b""

        env = {"APPLE_TEAM_ID": "ABCDEFGHIJ", "APPLE_DISTRIBUTION_CERT_SHA256": "ab" * 32,
               "APPLE_DISTRIBUTION_P12_PASSWORD": "synthetic-password"}
        config = {"repository": "DruHustle/fixture", "mobilePath": "mobile", "appId": "eu.onesa.fixture"}
        with tempfile.TemporaryDirectory() as directory, patch.dict(os.environ, env, clear=True), \
                patch("release.source_guard.verify"), patch("release.decode_secret"), \
                patch("release.validate_profile", return_value="ABCDEFGHIJ.eu.onesa.fixture"), \
                patch("release.command", side_effect=command), patch("sys.stderr", new_callable=io.StringIO) as stderr:
            with self.assertRaises(ValueError) as caught:
                release.sign_ios(config, {"pasofiApplePay": None}, Path(directory))
        self.assertEqual(str(caught.exception), primary)
        self.assertEqual(phases[-2:], ["keychain-search-restore", "keychain-delete"])
        self.assertEqual(stderr.getvalue(), "Apple signing cleanup failed; primary error preserved.\n")

    def test_generated_macos_fixture_refuses_release_credentials_before_any_tool(self):
        with patch("verify_macos_pkcs12.sys.platform", "darwin"), \
                patch.dict(os.environ, {"CI": "true", "APPLE_DISTRIBUTION_P12_PASSWORD": "synthetic"}, clear=True), \
                patch("verify_macos_pkcs12.release.command") as run, self.assertRaises(ValueError) as caught:
            verify_macos_pkcs12.main()
        self.assertEqual(str(caught.exception), "Generated PKCS12 fixture refuses release credentials")
        run.assert_not_called()

    def test_certificate_fixture_rejects_unexpected_split_success_missing_leaf_and_wrong_leaf(self):
        cases = [
            (0, b"control-leaf", "Split-prefix fixture did not expose the operand defect"),
            (1, None, "Attached-prefix fixture did not create the requested leaf"),
            (1, b"different-leaf", "Extracted leaf differs from the no-prefix control"),
        ]
        for old_exit, attached_bytes, message in cases:
            with self.subTest(message=message), tempfile.TemporaryDirectory() as directory:
                def command(*args, **kwargs):
                    if args[:3] == ("codesign", "-d", "--extract-certificates"):
                        (kwargs["cwd"] / "codesign0").write_bytes(b"control-leaf")
                    return b""

                def extract(app, prefix):
                    self.assertIn("attached certs", str(prefix))
                    if attached_bytes is not None:
                        Path(str(prefix) + "0").write_bytes(attached_bytes)

                with patch("verify_macos_pkcs12.release.command", side_effect=command), \
                        patch("verify_macos_pkcs12.release.extract_apple_certificates", side_effect=extract), \
                        patch("verify_macos_pkcs12.observed_command",
                              return_value=subprocess.CompletedProcess([], old_exit, b"", b"")), \
                        patch("sys.stdout", new_callable=io.StringIO), self.assertRaises(ValueError) as caught:
                    verify_macos_pkcs12.check_certificate_extraction("openssl", Path(directory))
                self.assertEqual(str(caught.exception), message)


if __name__ == "__main__":
    unittest.main()
