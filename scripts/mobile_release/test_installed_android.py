from pathlib import Path
import runpy
import unittest
import xml.etree.ElementTree as ET


ROOT = Path(__file__).resolve().parents[2]
HELPER = runpy.run_path(str(ROOT / "pasofi-frontend/mobile/scripts/installed-checkout-status.py"))
FIXTURE = Path(__file__).with_name("fixtures") / "installed-android-guest-fragments.xml"


class InstalledAndroidGuestTests(unittest.TestCase):
    def setUp(self):
        self.nodes = list(ET.parse(FIXTURE).getroot().iter("node"))

    def test_retained_guest_tree_splits_the_platform_word(self):
        self.assertIsNone(HELPER["locate"]("No account is active in this app", nodes=self.nodes))
        self.assertTrue(HELPER["guest_account_ready"](self.nodes))

    def test_guest_message_without_native_sign_in_does_not_qualify(self):
        nodes = [node for node in self.nodes if node.get("text") != "Sign in"]
        self.assertFalse(HELPER["guest_account_ready"](nodes))

    def test_sign_in_control_without_guest_message_does_not_qualify(self):
        nodes = [node for node in self.nodes if not node.get("text", "").startswith("No account is active")]
        self.assertFalse(HELPER["guest_account_ready"](nodes))

    def test_retained_catalogue_error_offers_a_read_only_retry(self):
        nodes = list(ET.parse(FIXTURE.with_name("installed-android-catalogue-retry.xml")).getroot().iter("node"))
        self.assertEqual(HELPER["offered_catalogue_retry"](nodes), "Retry bundles")
        self.assertFalse(HELPER["card_eligibility_ready"](nodes))

    def test_form_labels_alone_do_not_establish_card_eligibility(self):
        nodes = [ET.Element("node", {"text": label, "bounds": "[1,1][20,20]"})
                 for label in ("Purchase site", "Payment method", "Card or mobile wallet")]
        self.assertFalse(HELPER["card_eligibility_ready"](nodes))
        nodes.append(ET.Element("node", {"text": "Provider limits: ", "bounds": "[1,21][20,40]"}))
        self.assertTrue(HELPER["card_eligibility_ready"](nodes))


if __name__ == "__main__":
    unittest.main()
