import io
import json
import os
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import patch

import release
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

    def test_fixture_refuses_credentials_before_any_tool_or_provider_call(self):
        with patch.object(fixture.sys, "platform", "darwin"), patch.dict(os.environ, {
                "CI": "true", "APP_STORE_CONNECT_PRIVATE_KEY": "synthetic"}, clear=True), \
                patch("upload.altool_help") as help_reader, patch("upload.request") as provider, \
                self.assertRaisesRegex(ValueError, "refuses release credentials"):
            fixture.main()
        help_reader.assert_not_called()
        provider.assert_not_called()

    def test_fixture_reports_stream_capabilities_and_fails_closed_without_p8(self):
        with patch.object(fixture.sys, "platform", "darwin"), patch.dict(os.environ, {"CI": "1"}, clear=True), \
                patch("upload.altool_help", return_value=(b"", b"API_PRIVATE_KEYS_DIR --generate-jwt")), \
                patch.object(fixture, "prove_key_selection") as proof, patch("upload.request") as provider, \
                patch("sys.stdout", new_callable=io.StringIO) as output, \
                self.assertRaisesRegex(ValueError, "either help stream"):
            fixture.main()
        lines = output.getvalue().splitlines()
        self.assertFalse(json.loads(lines[0].split(" ", 1)[1])["privateKeysDirectory"])
        self.assertTrue(json.loads(lines[1].split(" ", 1)[1])["privateKeysDirectory"])
        self.assertEqual(json.loads(lines[3].split(" ", 1)[1]),
                         {"exercised": False, "reason": "required-options-not-advertised"})
        proof.assert_not_called()
        provider.assert_not_called()

    def test_generated_key_proof_is_network_denied_verified_and_cleaned_without_token_output(self):
        original_run = subprocess.run
        observed = {}

        def run(args, **kwargs):
            if args[0] != "/usr/bin/sandbox-exec":
                return original_run(args, **kwargs)
            if args[-1] == "/usr/bin/true":
                self.assertEqual(args, ["/usr/bin/sandbox-exec", "-p", fixture.NO_NETWORK, "/usr/bin/true"])
                return subprocess.CompletedProcess(args, 0, b"", b"")
            self.assertEqual(args[:5], ["/usr/bin/sandbox-exec", "-p", fixture.NO_NETWORK, "xcrun", "altool"])
            self.assertIn("--generate-jwt", args)
            self.assertIn("--verbose", args)
            self.assertNotIn("API_PRIVATE_KEYS_DIR", kwargs["env"])
            key = Path(args[args.index("--p8-file-path") + 1])
            observed["directory"] = key.parent
            self.assertEqual(key.stat().st_mode & 0o777, 0o600)
            self.assertEqual(key.parent.stat().st_mode & 0o777, 0o700)
            token = upload.jwt({"alg": "ES256", "kid": args[args.index("--apiKey") + 1]},
                               {"iss": fixture.SYNTHETIC_ISSUER, "aud": "appstoreconnect-v1"}, key, ec=True)
            observed["token"] = token
            return subprocess.CompletedProcess(args, 0, b"altool version 1.2.3\n" + token.encode(), b"")

        supported = b"--p8-file-path --apiKey --apiIssuer --generate-jwt --verbose"
        with patch.object(fixture.sys, "platform", "darwin"), patch.dict(os.environ, {"CI": "1"}), \
                patch("upload.altool_help", return_value=(b"", supported)), \
                patch.object(fixture, "resource_context", return_value={"fixture": "synthetic"}), \
                patch.object(fixture.Path, "is_file", return_value=True), \
                patch("subprocess.run", side_effect=run), patch("upload.request") as provider, \
                patch("sys.stdout", new_callable=io.StringIO) as output:
            fixture.main()
        self.assertFalse(observed["directory"].exists())
        self.assertNotIn(observed["token"], output.getvalue())
        self.assertIn('"signatureVerified": true', output.getvalue())
        self.assertIn("ALTOOL_SYNTHETIC_KEY_CLEANUP_CONFIRMED", output.getvalue())
        provider.assert_not_called()

    def test_resource_context_only_inspects_fixed_public_config_locations_under_same_sandbox(self):
        with tempfile.TemporaryDirectory() as directory:
            private = Path(directory)
            tool = private / "tool" / "altool"
            tool.parent.mkdir()
            tool.write_bytes(b"#!/bin/sh\n")
            (tool.parent / "Defaults.properties").write_text("public.fixture=true\n")
            cache = private / "home/Library/Caches/com.apple.amp.itmstransporter/Defaults.properties"
            cache.parent.mkdir(parents=True)
            cache.write_text("public.fixture=true\n")
            sandbox = ["/usr/bin/sandbox-exec", "-p", fixture.NO_NETWORK]
            def run(args, **kwargs):
                self.assertEqual(args[:3], sandbox)
                self.assertEqual(args[3:5], ["/bin/test", "-r"])
                self.assertEqual(Path(args[5]).name, "Defaults.properties")
                return subprocess.CompletedProcess(args, 0, b"", b"")
            with patch.object(fixture.release, "command", return_value=str(tool).encode()), \
                    patch.object(fixture.Path, "home", return_value=private / "home"), \
                    patch("subprocess.run", side_effect=run):
                result = fixture.resource_context(private, sandbox, {})
            self.assertEqual(result["toolKind"], "script")
            self.assertNotIn(str(private), json.dumps(result))
            self.assertLessEqual(len(result["resources"]), 15)
            for label in ("tool-parent-0", "macos-transporter-cache"):
                observed = next(item for item in result["resources"] if item["location"] == label)
                self.assertTrue(observed["exists"] and observed["readable"] and observed["sandboxReadable"])

    def test_synthetic_failure_classification_never_echoes_private_output(self):
        cases = {
            "sandbox-not-applied": b"sandbox-exec: sandbox_apply: Operation not permitted",
            "sandbox-launch-failed": b"sandbox-exec: execvp: No such file or directory",
            "unsupported-option": b"Error: Unknown argument '--synthetic-private-option'",
            "missing-option": b"Missing required argument synthetic-private-value",
            "key-read-or-parse": b"Failed to read private key /synthetic-private-path",
            "network-denied": b"Network operation denied: synthetic-private-value",
            "unclassified": b"synthetic-private-value",
        }
        for expected, output in cases.items():
            with self.subTest(reason=expected):
                self.assertEqual(fixture.failure_reason(subprocess.CompletedProcess([], 1, b"", output)), expected)
        self.assertEqual(fixture.failure_reason(subprocess.CompletedProcess([], 0, b"", b"")), "none")

    def test_public_help_excerpt_is_bounded_and_contains_actual_usage_context(self):
        usage = "altool --generate-jwt --api-key <id> --api-issuer <uuid> --p8-file-path <path>"
        help_text = (usage + "\n" + "long public help line " * 1000).encode()
        result = fixture.public_jwt_help((b"", help_text))
        self.assertIn(usage, result["excerpt"])
        self.assertLessEqual(len(result["excerpt"]), 4096)
        self.assertTrue(result["truncated"])
        self.assertTrue(fixture.capabilities(help_text)["canonicalApiKey"])
        self.assertTrue(fixture.capabilities(help_text)["canonicalApiIssuer"])

    def test_generated_failure_excerpt_redacts_key_identifiers_paths_and_jwt_before_bounding(self):
        private = Path("/synthetic-owned-directory")
        key_id = "SYNTHETIC1"
        body = "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789+/abcdefghijklmnopqrstuvwxABCD"
        pem = "-----BEGIN PRIVATE KEY-----\n" + body + "\n-----END PRIVATE KEY-----\n"
        token = "eyJhbGciOiJFUzI1NiJ9.eyJpc3MiOiJmaXh0dXJlIn0.c3ludGhldGljLXNpZ25hdHVyZQ"
        diagnostic = "xcrun: error: fixture operation failed\n" + "\n".join((
            pem, body, key_id, fixture.SYNTHETIC_ISSUER, str(private / "key.p8"), token))
        for stderr in (True, False):
            result = subprocess.CompletedProcess([], 1, b"ignored stdout" if stderr else diagnostic.encode(),
                                                 diagnostic.encode() if stderr else b"")
            excerpt = fixture.synthetic_failure_excerpt(result, private, key_id, pem)
            self.assertEqual(excerpt["stream"], "stderr" if stderr else "stdout")
            self.assertIn("xcrun: error: fixture operation failed", excerpt["excerpt"])
            for value in (pem, body, key_id, fixture.SYNTHETIC_ISSUER, str(private), token, "ignored stdout"):
                self.assertNotIn(value, excerpt["excerpt"])
        bounded = fixture.synthetic_failure_excerpt(subprocess.CompletedProcess([], 1, b"", b"public error " * 1000),
                                                     private, key_id, pem)
        self.assertEqual(len(bounded["excerpt"]), 2048)
        self.assertTrue(bounded["truncated"])

    def test_failed_sandbox_control_never_runs_jwt_and_cleans_generated_key(self):
        original_run = subprocess.run
        observed = {}

        def run(args, **kwargs):
            if args[0] != "/usr/bin/sandbox-exec":
                return original_run(args, **kwargs)
            self.assertEqual(args[-1], "/usr/bin/true")
            observed["directory"] = kwargs["cwd"]
            return subprocess.CompletedProcess(args, 1, b"", b"sandbox_apply: Operation not permitted")

        with patch.object(fixture.sys, "platform", "darwin"), patch.dict(os.environ, {"CI": "1"}), \
                patch("upload.altool_help", return_value=(b"--p8-file-path --apiKey --apiIssuer --generate-jwt", b"")), \
                patch.object(fixture.Path, "is_file", return_value=True), patch("subprocess.run", side_effect=run), \
                patch("sys.stdout", new_callable=io.StringIO) as output, \
                self.assertRaisesRegex(ValueError, "network sandbox control failed"):
            fixture.main()
        self.assertFalse(observed["directory"].exists())
        self.assertIn('"failureReason": "sandbox-not-applied"', output.getvalue())
        self.assertIn("ALTOOL_SYNTHETIC_KEY_CLEANUP_CONFIRMED", output.getvalue())
        self.assertNotIn("ALTOOL_SYNTHETIC_JWT_COMMAND", output.getvalue())

    def test_jwt_parser_rejects_wrong_identity_malformed_and_ambiguous_tokens(self):
        header = upload.b64url(json.dumps({"alg": "ES256", "kid": "SYNTHETIC1"}).encode())
        claims = upload.b64url(json.dumps({"iss": fixture.SYNTHETIC_ISSUER, "aud": "appstoreconnect-v1"}).encode())
        signature = upload.b64url(b"\x80" * 64)
        token = ".".join((header, claims, signature)).encode()
        unsigned, der = fixture.jwt_signature(token, "SYNTHETIC1")
        self.assertEqual(unsigned, (header + "." + claims).encode())
        self.assertEqual(der[:4], b"\x30\x46\x02\x21")
        for output, key_id in ((token, "DIFFERENT1"), (b"not a token", "SYNTHETIC1"),
                               (token + b"\n" + token[:-1] + b"Q", "SYNTHETIC1")):
            with self.subTest(key_id=key_id), self.assertRaises(ValueError):
                fixture.jwt_signature(output, key_id)


if __name__ == "__main__":
    unittest.main()
