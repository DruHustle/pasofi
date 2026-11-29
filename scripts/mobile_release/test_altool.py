import io
import json
import os
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import patch

import upload
import verify_macos_altool as fixture


class AltoolCapabilityTests(unittest.TestCase):
    def test_explicit_path_on_stderr_is_accepted_and_lookalike_flags_are_refused(self):
        with patch("upload.subprocess.run", return_value=subprocess.CompletedProcess(
                ["xcrun"], 0, b"altool help", b"--apiKey --apiIssuer --p8-file-path <path>")):
            streams = upload.altool_help()
        upload.require_altool_key_path(streams)
        self.assertFalse(fixture.capabilities(streams[0])["explicitP8Path"])
        self.assertTrue(fixture.capabilities(streams[1])["explicitP8Path"])
        for invalid in (b"--p8-file-path-unsupported", b"--apiKeyPath API_PRIVATE_KEYS_DIR", b""):
            with self.subTest(invalid=invalid), self.assertRaisesRegex(ValueError, "either help stream"):
                upload.require_altool_key_path((invalid, b""))

    def test_help_failures_are_bounded_redacted_and_have_no_private_environment(self):
        secret = "synthetic-private-value"
        cases = [
            (subprocess.CompletedProcess([secret], 7, secret.encode(), secret.encode()), None,
             "Apple upload tool help failed (exit 7)"),
            (None, subprocess.TimeoutExpired(secret, 60, secret.encode(), secret.encode()),
             "Apple upload tool help timed out"),
            (None, OSError(secret), "Apple upload tool help could not start"),
            (subprocess.CompletedProcess(["xcrun"], 0, b"x" * (256 * 1024), b"x"), None,
             "Apple upload tool help exceeds bounds"),
        ]
        for result, error, expected in cases:
            with self.subTest(expected=expected), patch.dict(os.environ, {
                    "APP_STORE_CONNECT_PRIVATE_KEY": secret, "GITHUB_TOKEN": secret}), \
                    patch("upload.subprocess.run", return_value=result, side_effect=error) as run, \
                    self.assertRaises(ValueError) as caught:
                upload.altool_help()
            self.assertEqual(str(caught.exception), expected)
            self.assertNotIn(secret, str(caught.exception))
            self.assertNotIn("APP_STORE_CONNECT_PRIVATE_KEY", run.call_args.kwargs["env"])
            self.assertNotIn("GITHUB_TOKEN", run.call_args.kwargs["env"])

    def test_missing_explicit_path_stops_before_validation_or_upload(self):
        with tempfile.TemporaryDirectory() as directory, patch.dict(os.environ, {
                "APP_STORE_CONNECT_APP_ID": "123"}, clear=True), \
                patch("upload.apple_token", return_value=("synthetic", Path(directory) / "key.p8")), \
                patch("upload.verify_apple_destination"), patch("upload.request", return_value={"data": []}), \
                patch("upload.altool_help", return_value=(b"--apiKey", b"API_PRIVATE_KEYS_DIR")), \
                patch("upload.command") as command, self.assertRaisesRegex(ValueError, "either help stream"):
            upload.upload_apple({"appId": "eu.onesa.fixture", "version": "1.2.3", "buildNumber": "17"},
                                Path(directory) / "fixture.ipa", Path(directory))
        command.assert_not_called()

    def test_capability_check_refuses_credentials_before_any_tool_or_provider_call(self):
        with patch.object(fixture.sys, "platform", "darwin"), patch.dict(os.environ, {
                "CI": "true", "APP_STORE_CONNECT_PRIVATE_KEY": "synthetic"}, clear=True), \
                patch("upload.altool_help") as help_reader, patch("upload.request") as provider, \
                self.assertRaisesRegex(ValueError, "refuses release credentials"):
            fixture.main()
        help_reader.assert_not_called()
        provider.assert_not_called()

    def test_preflight_requires_every_actual_release_option_without_authenticating(self):
        supported = b" ".join(fixture.CAPABILITIES.values())
        for missing in (None, *fixture.CAPABILITIES):
            with self.subTest(missing=missing):
                stderr = supported if missing is None else supported.replace(fixture.CAPABILITIES[missing], b"")
                with patch.object(fixture.sys, "platform", "darwin"), \
                        patch.dict(os.environ, {"CI": "1"}, clear=True), \
                        patch("upload.altool_help", return_value=(b"", stderr)) as help_reader, \
                        patch("upload.request") as provider, patch("upload.command") as command, \
                        patch("sys.stdout", new_callable=io.StringIO) as output:
                    if missing is None:
                        fixture.main()
                    else:
                        with self.assertRaises(ValueError):
                            fixture.main()
                help_reader.assert_called_once_with()
                provider.assert_not_called()
                command.assert_not_called()
                lines = output.getvalue().splitlines()
                self.assertFalse(any(json.loads(lines[0].split(" ", 1)[1]).values()))
                self.assertEqual(json.loads(lines[2].split(" ", 1)[1]),
                                 {"exercised": False, "reason": "requires-actual-release-validation"})
                self.assertEqual("ALTOOL_RELEASE_CAPABILITIES_ADVERTISED" in output.getvalue(), missing is None)


if __name__ == "__main__":
    unittest.main()
