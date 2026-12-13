import hashlib
import json
import os
from pathlib import Path
import shutil
import tempfile
import unittest
from unittest.mock import patch
from urllib.parse import urlsplit

import play_listing
import upload


class ApprovedListingTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.work = Path(temporary.name)
        self.bundle = self.work / "fixture.aab"
        self.bundle.write_bytes(b"synthetic AAB")
        self.config = {"repository": play_listing.REPOSITORY, "appId": play_listing.PACKAGE}
        self.record = {"appId": play_listing.PACKAGE, "version": "1.0.3", "buildNumber": "14"}
        self.approved = play_listing.approved_listing(self.config)
        self.current = {"language": "en-US", "title": "PasoFi"}
        self.images = {kind: [] for kind in self.approved[1]}
        self.calls = []
        self.wrong_digest = False
        self.wrong_text = False
        reviewed = patch.dict(os.environ, {"PLAY_CONSOLE_REVIEWED": "true", "GITHUB_RUN_ATTEMPT": "1"})
        reviewed.start()
        self.addCleanup(reviewed.stop)

    def call(self, method, address, token, body=None, content_type=None):
        url = urlsplit(address)
        path = url.path
        self.calls.append((method, path, url.query))
        if path.endswith("/edits"):
            return {"id": "owned-edit"}
        if path.endswith("/tracks"):
            return {"tracks": [{"track": "internal", "releases": [{"versionCodes": ["12"]}]}]}
        if path.endswith("/listings"):
            return {"listings": [self.current]}
        if path.endswith("/listings/en-US"):
            if method == "PUT":
                self.current = body.copy()
            if self.wrong_text and method == "GET":
                return {**self.current, "shortDescription": "Different text"}
            return self.current
        image_type = path.rsplit("/", 1)[-1]
        if image_type in self.images:
            if method == "GET":
                return {"images": self.images[image_type]}
            self.assertEqual((method, url.query, content_type), ("POST", "uploadType=media", "image/png"))
            self.assertTrue(path.startswith("/upload/androidpublisher/v3/applications/com.onesa.pasofi/edits/"))
            digest = hashlib.sha256(body).hexdigest()
            image = {"id": "provider-image", "sha256": digest}
            self.images[image_type].append(image)
            return {"image": {**image, "sha256": "0" * 64} if self.wrong_digest else image}
        if path.endswith("/bundles"):
            return {"versionCode": 14, "sha256": hashlib.sha256(body).hexdigest()}
        if path.endswith("/tracks/internal"):
            return body
        if path.endswith(":commit"):
            return {"id": "owned-edit"}
        return {}

    def publish(self):
        return upload.upload_google(self.record, self.bundle, "synthetic", call=self.call,
                                    approved_listing=self.approved)

    def test_native_names_and_play_listing_preserve_the_registered_app(self):
        import plistlib
        import xml.etree.ElementTree as ET
        mobile = Path(__file__).resolve().parents[2] / "pasofi-frontend/mobile"
        ios = plistlib.loads((mobile / "ios/App/App/Info.plist").read_bytes())
        android = ET.parse(mobile / "android/app/src/main/res/values/strings.xml")
        title = self.approved[0]["title"]
        self.assertEqual(title, "PasoFi")
        self.assertEqual(ios["CFBundleDisplayName"], title)
        for name in ("app_name", "title_activity_main"):
            self.assertEqual(android.findtext(f"string[@name='{name}']"), title)
        self.assertIn("appName: 'PasoFi'", (mobile / "capacitor.config.ts").read_text())
        self.assertEqual(play_listing.PACKAGE, "com.onesa.pasofi")

    def test_payment_sheets_match_the_approved_display_name(self):
        mobile = Path(__file__).resolve().parents[2] / "pasofi-frontend/mobile"
        title = self.approved[0]["title"]
        swift = mobile / "ios/App/App/PasoFiStripePlugin.swift"
        java = mobile / "android/app/src/main/java/com/onesa/pasofi/PasoFiStripePlugin.java"
        self.assertIn(f'configuration.merchantDisplayName = "{title}"', swift.read_text())
        self.assertIn(f'new PaymentSheet.Configuration.Builder("{title}")', java.read_text())

    def test_publishing_twice_keeps_the_standalone_name(self):
        self.publish()
        self.assertEqual(self.current["title"], "PasoFi")
        self.calls.clear()
        self.publish()
        self.assertEqual(self.current["title"], "PasoFi")
        self.assertFalse(any(method == "PUT" and "/listings" in path for method, path, _ in self.calls))

    def test_unrelated_draft_title_cannot_be_renamed(self):
        self.current = {"language": "en-US", "title": "Other title"}
        with self.assertRaisesRegex(ValueError, "listing differs"):
            self.publish()
        self.assertFalse(any(m == "PUT" for m, _, _ in self.calls))

    def test_exact_listing_and_four_assets_share_the_guarded_internal_commit(self):
        result = self.publish()
        self.assertEqual(result["approvedListing"]["copySha256"], play_listing.COPY_DIGEST)
        self.assertEqual(result["approvedListing"]["locale"], "en-US")
        self.assertEqual(len([call for call in self.calls if call[1].startswith("/upload/")]), 5)
        self.assertEqual(self.calls[-2][1].rsplit("/", 1)[-1], "owned-edit:validate")
        self.assertEqual(self.calls[-1], ("POST",
                         "/androidpublisher/v3/applications/com.onesa.pasofi/edits/owned-edit:commit",
                         "changesInReviewBehavior=ERROR_IF_IN_REVIEW"))
        listing_read = next(i for i, call in enumerate(self.calls)
                            if call[:2] == ("GET", "/androidpublisher/v3/applications/com.onesa.pasofi/edits/owned-edit/listings/en-US"))
        bundle_upload = next(i for i, call in enumerate(self.calls) if call[1].endswith("/bundles"))
        self.assertLess(listing_read, bundle_upload)

    def test_already_approved_listing_does_not_duplicate_images_or_copy(self):
        self.current = self.approved[0].copy()
        self.images = {kind: [{"sha256": digest} for digest, _ in values] for kind, values in self.approved[1].items()}
        self.publish()
        self.assertFalse(any(method != "GET" and "/listings" in path for method, path, _ in self.calls))

    def test_unrecognized_existing_copy_or_asset_refuses_writes(self):
        for case in ("copy", "image"):
            with self.subTest(case=case):
                self.calls.clear()
                self.current = {"language": "en-US", "title": "PasoFi"}
                self.images["icon"] = []
                if case == "copy":
                    self.current["shortDescription"] = "Other draft"
                else:
                    self.images["icon"] = [{"sha256": "a" * 64}]
                with self.assertRaisesRegex(ValueError, "Play English listing"):
                    self.publish()
                self.assertFalse(any(":commit" in path or "/upload/" in path for _, path, _ in self.calls))
                self.assertFalse(any(method == "PUT" for method, _, _ in self.calls))
                self.assertEqual(self.calls[-1][0], "DELETE")  # Only the uncommitted edit.

    def test_provider_readback_mismatch_never_uploads_aab_or_commits(self):
        for attribute in ("wrong_digest", "wrong_text"):
            with self.subTest(attribute=attribute):
                self.calls.clear()
                self.current = {"language": "en-US", "title": "PasoFi"}
                self.images = {kind: [] for kind in self.images}
                with patch.object(self, attribute, True), self.assertRaisesRegex(ValueError, "Play"):
                    self.publish()
                self.assertFalse(any(":commit" in path or path.endswith("/bundles") for _, path, _ in self.calls))
                self.assertEqual(self.calls[-1][0], "DELETE")

    def test_wrong_package_or_tampered_asset_is_refused(self):
        with self.assertRaisesRegex(ValueError, "existing PasoFi app"):
            play_listing.approved_listing({**self.config, "appId": "com.example.other"})
        target = self.work / "copy"
        shutil.copytree(play_listing.SOURCE, target)
        (target / play_listing.ASSETS["icon"][0][0]).write_bytes(b"unexpected pixels")
        with patch.object(play_listing, "SOURCE", target), self.assertRaisesRegex(ValueError, "digest differs"):
            play_listing.approved_listing(self.config)

    def test_opt_in_keeps_the_existing_fresh_operator_gate(self):
        with patch.dict(os.environ, {"APPLY_APPROVED_PLAY_LISTING": "true"}, clear=True), \
                patch("upload.google_token") as token, patch("play_listing.approved_listing") as listing:
            with self.assertRaisesRegex(ValueError, "play_console_reviewed"):
                upload.upload(self.config, self.record, "android", self.work, source_digest="f" * 64)
            token.assert_not_called()
            listing.assert_not_called()
