"""Regression tests for the installed-client and distribution boundaries."""
import json
from pathlib import Path
import unittest

ROOT = Path(__file__).resolve().parents[2]
WORKFLOWS = ROOT / ".github/workflows"


class PipelineTests(unittest.TestCase):
    def test_default_manual_run_cannot_enter_either_signing_job(self):
        workflow = (WORKFLOWS / "mobile-internal-release.yml").read_text()
        self.assertIn("options: [validate, both, android, ios]\n        default: validate", workflow)
        self.assertEqual(workflow.count("environment: mobile-internal"), 2)
        for platform in ("ios", "android"):
            job = workflow.split(f"\n  {platform}:\n", 1)[1]
            condition = job.split("    if: ", 1)[1].splitlines()[0]
            self.assertEqual(condition, "github.event_name == 'workflow_dispatch' && "
                "github.repository == 'DruHustle/pasofi' && github.ref == 'refs/heads/main' && "
                f"(inputs.platform == 'both' || inputs.platform == '{platform}')")
        validate = workflow.split("\n  validation:\n", 1)[1].split("\n  android:", 1)[0]
        self.assertIn("needs: [qualify, ios-toolchain]", validate)
        self.assertNotIn("secrets.", validate)
        self.assertNotIn("environment:", validate)

    def test_every_main_revision_can_obtain_both_installed_checks(self):
        checks = json.loads((ROOT / ".github/mobile-release.json").read_text())["requiredChecks"]
        self.assertIn("Verify Android release packaging", checks)
        self.assertIn("verify-configured-ios / installed-ios-account", checks)
        for name in ("mobile", "android-release-package", "ui-preview"):
            workflow = (WORKFLOWS / (name + ".yml")).read_text()
            self.assertIn("  push:\n    branches: [main]", workflow)
            self.assertNotIn("    paths:", workflow)
        mobile = (WORKFLOWS / "mobile.yml").read_text()
        self.assertIn("  verify-configured-ios:\n    needs: ios", mobile)

    def test_both_platforms_recheck_reviewed_main_immediately_before_signing(self):
        workflow = (WORKFLOWS / "mobile-internal-release.yml").read_text()
        for platform, last_input in (("android", "build.sh android android"),
                                     ("ios", "ios/netum/prepare-sdk.py")):
            with self.subTest(platform=platform):
                job = workflow.split(f"\n  {platform}:\n", 1)[1]
                steps = job.split("\n      - ")
                signing = next(i for i, step in enumerate(steps) if f"release.py sign --platform {platform}" in step)
                self.assertIn(last_input, steps[signing - 2])
                gate = steps[signing - 1]
                self.assertNotIn("if:", gate)
                self.assertNotIn("continue-on-error:", gate)
                self.assertNotIn("secrets.", gate)
                self.assertIn("GITHUB_TOKEN: ${{ github.token }}", gate)
                self.assertIn('run: python3 scripts/mobile_release/release.py source --source-sha "$RELEASE_SOURCE_SHA" '
                              '--build-number "$RELEASE_BUILD_NUMBER" --work "$RUNNER_TEMP/onesa-mobile-release"', gate)

    def test_android_removes_signing_before_the_dsl_locks(self):
        build = (ROOT / "scripts/mobile_release/build.sh").read_text()
        hook = build.split("<<'GRADLE'", 1)[1].split("\nGRADLE", 1)[0]
        self.assertIn("if (gradle.parent == null)", hook)
        self.assertLess(hook.index("finalizeDsl"), hook.index("signingConfig = null"))
        self.assertLess(hook.index("signingConfig = null"), hook.index("gradle.projectsEvaluated"))
        self.assertIn("throw new GradleException", hook)
