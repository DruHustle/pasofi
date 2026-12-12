"""Keep installed-observer taps out of app chrome without Android dependencies."""
import importlib.util
from pathlib import Path
import sys
import unittest
from unittest.mock import patch
import xml.etree.ElementTree as ET

sys.dont_write_bytecode = True
spec = importlib.util.spec_from_file_location("observer", Path(__file__).with_name("installed-checkout-status.py"))
observer = importlib.util.module_from_spec(spec)
spec.loader.exec_module(observer)


def snapshot(bounds, *, enabled=True, navigation="Main navigation"):
    def node(text, frame, **attributes):
        return ET.Element("node", {"text": text, "bounds": frame, **attributes})
    return [
        node("", "[0,24][320,616]", **{"class": "android.webkit.WebView"}),
        node("PasoFi home", "[16,37][197,80]"),
        node("Help", "[211,36][255,81]"),
        node("My PasoFi", "[260,36][304,81]"),
        node(navigation, "[0,536][320,616]"),
        node("Buy 5 GB for 7 days", bounds, enabled=str(enabled).lower(), clickable="true"),
    ]


class InstalledTapTests(unittest.TestCase):
    def test_bundles_tab_ignores_the_webview_title_and_marketing_links(self):
        nodes = [
            ET.Element("node", {"text": "PasoFi Wi-Fi | Hotspot Bundles and Vouchers",
                                "bounds": "[0,24][320,616]"}),
            ET.Element("node", {"text": "Explore Bundles", "bounds": "[40,200][260,250]"}),
            ET.Element("node", {"content-desc": "Bundles", "bounds": "[80,540][160,600]"}),
        ]
        with patch.object(observer, "screen", return_value=nodes), patch.object(observer, "adb") as adb:
            observer.open_bundles()
            adb.assert_called_once_with("shell", "input", "tap", "120", "570")

    def run_tap(self, frames):
        calls = []
        with patch.object(observer, "screen", side_effect=frames), \
             patch.object(observer, "adb", side_effect=lambda *args: calls.append(args)), \
             patch.object(observer, "capture_payment_view"):
            observer.tap_content("Buy 5 GB for 7 days")
        return calls

    def test_buy_under_account_is_scrolled_before_using_fresh_safe_bounds(self):
        calls = self.run_tap([snapshot("[226,550][292,594]"), snapshot("[226,400][292,444]")])
        self.assertEqual([call[2] for call in calls], ["swipe", "tap"])
        self.assertEqual(calls[-1], ("shell", "input", "tap", "259", "422"))
        self.assertLess(int(calls[0][6]), int(calls[0][4]))

    def test_control_under_header_is_scrolled_down_before_tapping(self):
        calls = self.run_tap([snapshot("[226,60][292,104]"), snapshot("[226,210][292,254]")])
        self.assertEqual([call[2] for call in calls], ["swipe", "tap"])
        self.assertGreater(int(calls[0][6]), int(calls[0][4]))

    def test_persistent_occlusion_never_taps_account_or_reports_selection(self):
        calls = []
        with patch.object(observer, "screen", return_value=snapshot("[226,550][292,594]")), \
             patch.object(observer, "adb", side_effect=lambda *args: calls.append(args)), \
             patch.object(observer, "capture_payment_view"):
            with self.assertRaisesRegex(RuntimeError, "remains behind fixed app chrome"):
                observer.tap_content("Buy 5 GB for 7 days")
        self.assertEqual([call[2] for call in calls], ["swipe", "swipe", "swipe"])

    def test_missing_navigation_or_disabled_control_never_sends_input(self):
        for frames in [snapshot("[226,400][292,444]", navigation="Unknown navigation"),
                       snapshot("[226,400][292,444]", enabled=False)]:
            with self.subTest(frames=frames), patch.object(observer, "screen", return_value=frames), \
                 patch.object(observer, "adb") as adb:
                with self.assertRaisesRegex(RuntimeError, "No verified content control"):
                    observer.tap_content("Buy 5 GB for 7 days")
                adb.assert_not_called()

    def test_account_review_still_requires_account_navigation(self):
        self.assertIsNone(observer.review_viewport(snapshot("[226,400][292,444]")))
        self.assertEqual(observer.review_viewport(snapshot("[226,400][292,444]", navigation="Account navigation")), (0, 98, 320, 534))


if __name__ == "__main__":
    unittest.main()
