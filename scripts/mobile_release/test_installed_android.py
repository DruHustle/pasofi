from pathlib import Path
import runpy
import unittest
from unittest.mock import Mock, call, patch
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
        nodes[2].set("text", "Card or mobile wallet unavailable")
        self.assertFalse(HELPER["card_eligibility_ready"](nodes))

    def payment_nodes(self):
        return list(ET.parse(FIXTURE.with_name("installed-android-payment-selector.xml")).getroot().iter("node"))

    def test_retained_collapsed_selector_exposes_only_its_accessible_name(self):
        nodes = self.payment_nodes()
        self.assertFalse(HELPER["card_eligibility_ready"](nodes))
        self.assertEqual(HELPER["payment_method_control"](nodes), (160, 84))
        self.assertTrue(HELPER["checkout_review_untouched"](nodes))
        labels = [node for node in nodes if node.get("clickable") != "true"]
        self.assertIsNone(HELPER["payment_method_control"](labels))

    def test_selector_reads_exact_offered_option_and_closes_without_selection(self):
        nodes = self.payment_nodes()
        adb, visible = Mock(), Mock()
        with patch.dict(HELPER["inspect_payment_method"].__globals__,
                        {"adb": adb, "visible": visible, "screen": Mock(return_value=nodes)}):
            self.assertTrue(HELPER["inspect_payment_method"](nodes))
        visible.assert_called_once_with("Card or mobile wallet", exact=True, timeout=8)
        self.assertEqual(adb.call_args_list, [call("shell", "input", "tap", "160", "84"),
                                             call("shell", "input", "keyevent", "4")])

    def test_missing_offered_card_fails_and_still_closes_selector(self):
        adb = Mock()
        with patch.dict(HELPER["inspect_payment_method"].__globals__,
                        {"adb": adb, "visible": Mock(side_effect=RuntimeError("option absent"))}):
            with self.assertRaisesRegex(RuntimeError, "option absent"):
                HELPER["inspect_payment_method"](self.payment_nodes())
        self.assertEqual(adb.call_args_list[-1], call("shell", "input", "keyevent", "4"))

    def test_inspection_waits_for_the_complete_review_viewport(self):
        for label in ("I have reviewed the price", "Prepare checkout"):
            nodes = self.payment_nodes()
            next(node for node in nodes if node.get("text", "").startswith(label)).set("bounds", "[0,0][0,0]")
            adb = Mock()
            with patch.dict(HELPER["inspect_payment_method"].__globals__, {"adb": adb}):
                self.assertFalse(HELPER["inspect_payment_method"](nodes))
            adb.assert_not_called()

    def test_changed_consent_or_enabled_checkout_does_not_pass_close_readback(self):
        for label, attribute, value in [("I have reviewed the price", "checked", "true"),
                                        ("Prepare checkout", "enabled", "true")]:
            nodes = self.payment_nodes()
            next(node for node in nodes if node.get("text", "").startswith(label)).set(attribute, value)
            self.assertFalse(HELPER["checkout_review_untouched"](nodes))


if __name__ == "__main__":
    unittest.main()
