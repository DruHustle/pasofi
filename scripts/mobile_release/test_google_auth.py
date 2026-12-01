import contextlib
import io
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest
from unittest.mock import patch

import release
import upload


class GooglePlayAuthenticationTests(unittest.TestCase):
    def setUp(self):
        self.signing = {
            "ANDROID_PLAY_UPLOAD_KEYSTORE_BASE64": "synthetic-keystore",
            "ANDROID_PLAY_UPLOAD_STORE_PASSWORD": "synthetic-store-password",
            "ANDROID_PLAY_UPLOAD_KEY_PASSWORD": "synthetic-key-password",
            "ANDROID_PLAY_UPLOAD_ALIAS": "fixture-upload",
            "ANDROID_PLAY_UPLOAD_CERT_SHA256": "ab" * 32,
        }
        self.wif = {
            "GOOGLE_PLAY_WORKLOAD_IDENTITY_PROVIDER":
                "projects/123456789/locations/global/workloadIdentityPools/fixture-pool/providers/github",
            "GOOGLE_PLAY_SERVICE_ACCOUNT_EMAIL": "publisher@fixture.iam.gserviceaccount.com",
        }
        self.account = {
            "type": "service_account",
            "token_uri": "https://oauth2.googleapis.com/token",
            "client_email": "publisher@fixture.iam.gserviceaccount.com",
            "private_key": "synthetic-private-key",
        }

    def test_preflight_accepts_either_auth_mode_without_tokens_or_provider_calls(self):
        for auth in (self.wif, {"GOOGLE_PLAY_SERVICE_ACCOUNT_JSON": json.dumps(self.account)}):
            with self.subTest(mode=list(auth)), patch("upload.request") as provider:
                release.preflight("android", {**self.signing, **auth})
                provider.assert_not_called()

    def test_artifact_only_preflight_validates_the_signing_identity_without_google_auth(self):
        with patch("release.google_play_auth_mode", side_effect=AssertionError("unexpected publisher preflight")):
            release.preflight("android", self.signing, sign_only=True)
            for name in self.signing:
                with self.subTest(name=name), self.assertRaisesRegex(ValueError, name):
                    release.preflight("android", {**self.signing, name: ""}, sign_only=True)
            with self.assertRaisesRegex(ValueError, "fingerprint"):
                release.preflight("android", {**self.signing, "ANDROID_PLAY_UPLOAD_CERT_SHA256": "bad"}, sign_only=True)
            with self.assertRaisesRegex(ValueError, "Android"):
                release.preflight("ios", {}, sign_only=True)

    def test_partial_wif_never_downgrades_to_existing_json(self):
        for missing in self.wif:
            env = {**self.signing, **self.wif, "GOOGLE_PLAY_SERVICE_ACCOUNT_JSON": json.dumps(self.account)}
            del env[missing]
            with self.subTest(missing=missing), self.assertRaisesRegex(ValueError, missing):
                release.preflight("android", env)

    def test_missing_or_invalid_auth_reports_names_without_values(self):
        cases = [({}, "GOOGLE_PLAY_SERVICE_ACCOUNT_JSON"),
                 ({**self.wif, "GOOGLE_PLAY_WORKLOAD_IDENTITY_PROVIDER": "synthetic-invalid-provider"},
                  "GOOGLE_PLAY_WORKLOAD_IDENTITY_PROVIDER"),
                 ({**self.wif, "GOOGLE_PLAY_SERVICE_ACCOUNT_EMAIL": "synthetic-invalid-account"},
                  "GOOGLE_PLAY_SERVICE_ACCOUNT_EMAIL")]
        for auth, name in cases:
            with self.subTest(name=name), self.assertRaises(ValueError) as caught:
                release.preflight("android", {**self.signing, **auth})
            self.assertIn(name, str(caught.exception))
            self.assertNotIn("synthetic-", str(caught.exception))

    def test_wif_uses_only_ephemeral_token_without_files_requests_or_output(self):
        env = {**self.wif, "GOOGLE_PLAY_ACCESS_TOKEN": "synthetic.access-token_1",
               "GOOGLE_PLAY_SERVICE_ACCOUNT_JSON": "malformed-unused-json"}
        output = io.StringIO()
        with tempfile.TemporaryDirectory() as directory, patch.dict(os.environ, env, clear=True), \
                patch("upload.request") as provider, contextlib.redirect_stdout(output):
            self.assertEqual(upload.google_token(Path(directory)), env["GOOGLE_PLAY_ACCESS_TOKEN"])
            self.assertEqual(list(Path(directory).iterdir()), [])
            provider.assert_not_called()
        self.assertEqual(output.getvalue(), "")

    def test_wif_rejects_missing_or_malformed_token_without_json_fallback(self):
        for token in ("", "two tokens", "token\r\nAuthorization: injected", "token\x01", "x" * 8193):
            env = {**self.wif, "GOOGLE_PLAY_ACCESS_TOKEN": token,
                   "GOOGLE_PLAY_SERVICE_ACCOUNT_JSON": json.dumps(self.account)}
            with self.subTest(length=len(token)), tempfile.TemporaryDirectory() as directory, \
                    patch.dict(os.environ, env, clear=True), patch("upload.request") as provider, \
                    self.assertRaisesRegex(ValueError, "workload-identity access token"):
                upload.google_token(Path(directory))
            provider.assert_not_called()

    def test_unconfigured_ephemeral_token_is_not_accepted_as_json_fallback(self):
        env = {"GOOGLE_PLAY_ACCESS_TOKEN": "synthetic-token",
               "GOOGLE_PLAY_SERVICE_ACCOUNT_JSON": json.dumps(self.account)}
        with tempfile.TemporaryDirectory() as directory, patch.dict(os.environ, env, clear=True), \
                patch("upload.request") as provider, self.assertRaisesRegex(ValueError, "configured workload identity"):
            upload.google_token(Path(directory))
        provider.assert_not_called()

    def test_existing_service_account_json_exchange_is_preserved(self):
        env = {"GOOGLE_PLAY_SERVICE_ACCOUNT_JSON": json.dumps(self.account)}
        with tempfile.TemporaryDirectory() as directory, patch.dict(os.environ, env, clear=True), \
                patch("upload.jwt", return_value="synthetic-jwt") as jwt, \
                patch("upload.request", return_value={"access_token": "synthetic-oauth-token", "token_type": "Bearer"}) as provider:
            self.assertEqual(upload.google_token(Path(directory)), "synthetic-oauth-token")
            private = Path(directory) / "google.pem"
            self.assertEqual(private.read_text(), self.account["private_key"])
            self.assertEqual(private.stat().st_mode & 0o777, 0o600)
            claims = jwt.call_args.args[1]
            self.assertEqual(claims["iss"], self.account["client_email"])
            self.assertEqual(claims["scope"], "https://www.googleapis.com/auth/androidpublisher")
            self.assertEqual(claims["exp"] - claims["iat"], 900)
            self.assertEqual(provider.call_args.args[:2], ("POST", "https://oauth2.googleapis.com/token"))

    def test_python_build_children_strip_ephemeral_and_oidc_credentials(self):
        env = {name: "synthetic" for name in release.EPHEMERAL_CREDENTIAL_NAMES}
        with patch.dict(os.environ, {**env, "CI": "1"}, clear=True):
            child = release.public_environment()
        self.assertEqual(child, {"CI": "1"})

    def test_shell_build_dependencies_do_not_inherit_oidc_or_access_token(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            scripts = root / "scripts/mobile_release"
            scripts.mkdir(parents=True)
            shutil.copyfile(Path(__file__).with_name("build.sh"), scripts / "build.sh")
            (scripts / "release.py").write_text("# Synthetic contract check: no provider operations.\n")
            (root / ".github").mkdir()
            (root / ".github/mobile-release.json").write_text(json.dumps({"mobilePath": "mobile", "framework": "capacitor"}))
            (root / "mobile").mkdir()
            binaries = root / "bin"
            binaries.mkdir()
            stub = ('#!/usr/bin/env python3\n'
                    'import json, os, pathlib, sys\n'
                    f'assert not set({list(release.EPHEMERAL_CREDENTIAL_NAMES)!r}) & set(os.environ)\n'
                    'name = pathlib.Path(sys.argv[0]).name\n'
                    'with open(os.environ["SYNTHETIC_CAPTURE"], "a") as target: target.write(name + "\\n")\n'
                    'sys.exit(0)\n')
            for name in ("npm", "npx"):
                executable = binaries / name
                executable.write_text(stub)
                executable.chmod(0o755)
            captured = root / "children.txt"
            env = {**os.environ, **{name: "synthetic" for name in release.EPHEMERAL_CREDENTIAL_NAMES},
                   "PATH": str(binaries) + os.pathsep + os.environ.get("PATH", "/usr/bin:/bin"),
                   "SYNTHETIC_CAPTURE": str(captured), "RELEASE_BUILD_NUMBER": "17"}
            result = subprocess.run(["bash", str(scripts / "build.sh"), "prepare", "android", str(root / "work")], cwd=root, env=env,
                                    stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=30)
            self.assertEqual(result.returncode, 0, result.stderr.decode())
            self.assertEqual(captured.read_text().splitlines(), ["npm", "npm", "npx"])


if __name__ == "__main__":
    unittest.main()
