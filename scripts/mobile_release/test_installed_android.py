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


if __name__ == "__main__":
    unittest.main()
