import io
import json
from pathlib import Path
import tempfile
import unittest
import zipfile

from download_android_handoff import WORKFLOW, handoff
from release import sha256

CONFIG = {"repository": "DruHustle/pasofi", "appId": "com.onesa.pasofi"}
SOURCE = "1" * 40
VERSION = "1.0.3"
BUILD = "13"
RUN = 4100
REPO = 51
BASE = "repos/DruHustle/pasofi/actions"
RAW = f"{BASE}/artifacts/6100/zip"
RECEIPT = f"{BASE}/artifacts/6101/zip"


def zip_bytes(entries):
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w") as archive:
        for name, body in entries.items():
            archive.writestr(name, body)
    return buffer.getvalue()


class AndroidHandoffTests(unittest.TestCase):
    def setUp(self):
        private = tempfile.TemporaryDirectory()
        self.addCleanup(private.cleanup)
        self.root = Path(private.name)
        self.output = self.root / "pasofi-1.0.3-13.aab"
        repository = {"id": REPO, "full_name": CONFIG["repository"]}
        self.run = {
            "id": RUN, "path": WORKFLOW, "event": "workflow_dispatch", "head_sha": SOURCE,
            "head_branch": "main", "repository": repository, "head_repository": dict(repository),
            "status": "completed", "conclusion": "success",
        }
        self.receipt = {
            "schema": 1, **CONFIG, "sourceSha": SOURCE, "version": VERSION, "buildNumber": BUILD,
            "platform": "android", "distribution": "signed-not-uploaded",
            "signerSha256": "2" * 64, "preparedSourceSha256": "3" * 64,
        }
        self.downloads = {
            RAW: zip_bytes({"BundleConfig.pb": b"config", "base/manifest/AndroidManifest.xml": b"manifest"}),
        }
        self.calls = []
        self.update_metadata()

    def update_metadata(self):
        def artifact(id_, url, name):
            payload = self.downloads[url]
            local = self.root / f"{id_}.fixture"
            local.write_bytes(payload)
            metadata = {
                "id": id_, "name": name, "size_in_bytes": len(payload), "expired": False,
                "digest": "sha256:" + sha256(local),
                "workflow_run": {
                    "id": RUN, "repository_id": REPO, "head_repository_id": REPO,
                    "head_branch": "main", "head_sha": SOURCE,
                },
            }
            return metadata

        self.bundle_metadata = artifact(6100, RAW, "upload.aab")
        self.receipt["artifactSha256"] = self.bundle_metadata["digest"].removeprefix("sha256:")
        self.downloads[RECEIPT] = zip_bytes({"receipt.json": json.dumps(self.receipt)})
        self.receipt_metadata = artifact(6101, RECEIPT, f"internal-android-{SOURCE}-{BUILD}")
        self.listed = {"total_count": 2, "artifacts": [self.bundle_metadata, self.receipt_metadata]}

    def github(self, endpoint, output=None):
        self.calls.append(endpoint)
        if endpoint == f"{BASE}/runs/{RUN}":
            return json.dumps(self.run)
        if endpoint == f"{BASE}/runs/{RUN}/artifacts?per_page=100":
            return json.dumps(self.listed)
        output.write(self.downloads[endpoint])

    def download(self):
        return handoff(CONFIG, RUN, SOURCE, VERSION, BUILD, self.output, call=self.github)

    def test_exact_raw_bundle_is_installed(self):
        self.assertEqual(self.download(), self.receipt["artifactSha256"])
        self.assertEqual(self.output.read_bytes(), self.downloads[RAW])
        self.assertEqual(self.calls[-2:], [RECEIPT, RAW])

    def test_fork_run_and_expired_or_unbound_artifact_are_rejected(self):
        self.run["head_repository"]["full_name"] = "stranger/pasofi"
        with self.assertRaisesRegex(ValueError, "protected release dispatch"):
            self.download()
        self.run["head_repository"]["full_name"] = CONFIG["repository"]
        self.bundle_metadata["expired"] = True
        with self.assertRaisesRegex(ValueError, "expired or belongs"):
            self.download()
        self.bundle_metadata["expired"] = False
        self.bundle_metadata["workflow_run"]["head_sha"] = "9" * 40
        with self.assertRaisesRegex(ValueError, "expired or belongs"):
            self.download()
        self.assertNotIn(RECEIPT, self.calls)
        self.assertFalse(self.output.exists())

    def test_malformed_transfer_leaves_no_output(self):
        self.downloads[RAW] = self.downloads[RAW][:-1] + b"\xff"
        with self.assertRaisesRegex(ValueError, "size or digest differs"):
            self.download()
        self.assertFalse(self.output.exists())

    def test_wrapper_zip_is_rejected_even_when_its_digest_matches(self):
        self.downloads[RAW] = zip_bytes({"upload.aab": self.downloads[RAW]})
        self.update_metadata()
        with self.assertRaisesRegex(ValueError, "raw Android bundle"):
            self.download()
        self.assertFalse(self.output.exists())

    def test_already_uploaded_receipt_and_output_collision_do_not_download(self):
        self.receipt["distribution"] = "internal-track-committed"
        self.update_metadata()
        with self.assertRaisesRegex(ValueError, "receipt does not match"):
            self.download()
        self.assertNotIn(RAW, self.calls)
        self.output.write_bytes(b"earlier bundle")
        with self.assertRaisesRegex(ValueError, "output already exists"):
            self.download()
        self.assertEqual(self.output.read_bytes(), b"earlier bundle")
