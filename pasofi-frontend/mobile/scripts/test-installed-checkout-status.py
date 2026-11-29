"""Offline adversarial geometry checks for the single Online payment tap."""
import importlib.util
import json
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch
import xml.etree.ElementTree as ET

spec = importlib.util.spec_from_file_location("checkout_observer", Path(__file__).with_name("installed-checkout-status.py"))
observer = importlib.util.module_from_spec(spec)
spec.loader.exec_module(observer)


def snapshot(frame="[176,180][304,226]", enabled="true", clickable="true", duplicate=False, gutter=True):
    root = ET.Element("hierarchy")
    web = ET.SubElement(root, "node", {"class": "android.webkit.WebView", "bounds": "[0,24][320,610]"})
    def node(label, bounds, **attributes):
        return ET.SubElement(web, "node", {"text": label, "bounds": bounds, "package": observer.PACKAGE,
                             "class": "android.widget.Button", "enabled": "true", "clickable": "true", **attributes})
    # Header geometry comes from the retained failed-run AX tree.
    node("PasoFi home", "[16,37][197,80]")
    node("Help", "[211,36][255,81]")
    node("My PasoFi", "[260,36][304,81]")
    node("Account navigation", "[0,537][320,610]", clickable="false")
    node("Untouched purchase control", "[16,300][304,344]" if gutter else "[0,300][320,344]")
    node("Online payment", frame, enabled=enabled, clickable=clickable)
    if duplicate:
        node("Online payment", frame)
    return list(root.iter("node"))


class OnlinePaymentTapTests(unittest.TestCase):
    def test_signed_crossing_bounds_are_not_mirrored_into_help(self):
        nodes = snapshot("[211,-20][255,80]")
        frame, viewport = observer.online_payment_control(nodes)
        self.assertEqual(frame, (211, -20, 255, 80))
        self.assertLess(frame[1], viewport[1])
        # The old unsigned parser would manufacture y=50, within Help's frame.
        self.assertGreater(viewport[1], frame[3])

    def test_disabled_nonclickable_duplicate_and_oversized_targets_are_rejected(self):
        for options in [{"enabled": "false"}, {"clickable": "false"}, {"duplicate": True},
                        {"frame": "[-1,180][304,226]"}, {"frame": "[176,-200][304,600]"}]:
            with self.subTest(options=options), self.assertRaises(RuntimeError):
                observer.online_payment_control(snapshot(**options))

    def test_occluded_target_is_positioned_then_tapped_once(self):
        hidden, ready = snapshot("[211,-20][255,80]"), snapshot()
        with patch.object(observer, "screen", side_effect=[hidden, ready, ready, ready]), \
             patch.object(observer, "adb", return_value="") as adb, \
             patch.object(observer, "capture_payment_view") as capture, \
             patch.dict(os.environ, {"PASOFI_ANDROID_EVIDENCE_DIR": ""}):
            observer.tap_online_payment()
        swipes = [call.args for call in adb.call_args_list if call.args[:3] == ("shell", "input", "swipe")]
        taps = [call.args for call in adb.call_args_list if call.args[:3] == ("shell", "input", "tap")]
        self.assertEqual(len(swipes), 1)
        self.assertEqual(swipes[0][3], "8")  # Outside every content control.
        self.assertEqual(taps, [("shell", "input", "tap", "240", "203")])
        self.assertEqual([call.args[0] for call in capture.call_args_list],
                         ["online-payment-before-position", "online-payment-before-tap", "online-payment-after-tap"])

    def test_geometry_change_before_input_fails_without_tap(self):
        with patch.object(observer, "screen", side_effect=[snapshot(), snapshot("[176,190][304,236]")]), \
             patch.object(observer, "adb") as adb, patch.object(observer, "capture_payment_view"):
            with self.assertRaisesRegex(RuntimeError, "geometry changed"):
                observer.tap_online_payment()
        adb.assert_not_called()

    def test_no_safe_gutter_fails_without_input(self):
        with patch.object(observer, "screen", return_value=snapshot("[211,-20][255,80]", gutter=False)), \
             patch.object(observer, "adb") as adb, patch.object(observer, "capture_payment_view"):
            with self.assertRaisesRegex(RuntimeError, "safe background gutter"):
                observer.tap_online_payment()
        adb.assert_not_called()

    def test_positioning_is_bounded_and_never_repeats_a_tap(self):
        with patch.object(observer, "screen", return_value=snapshot("[211,-20][255,80]")), \
             patch.object(observer, "adb") as adb, patch.object(observer, "capture_payment_view"):
            with self.assertRaisesRegex(RuntimeError, "bounded positioning"):
                observer.tap_online_payment()
        self.assertEqual(len(adb.call_args_list), 2)
        self.assertTrue(all(call.args[:3] == ("shell", "input", "swipe") for call in adb.call_args_list))

    def test_retains_chosen_geometry_and_does_not_retry_after_unexpected_screen(self):
        ready, unexpected = snapshot(), [ET.Element("node", {"text": "Here to help."})]
        xml = '<hierarchy><node text="Online payment" bounds="[176,180][304,226]"/></hierarchy>'
        with tempfile.TemporaryDirectory() as directory, \
             patch.dict(os.environ, {"PASOFI_ANDROID_EVIDENCE_DIR": directory}), \
             patch.object(observer, "screen", side_effect=[ready, ready, unexpected]), \
             patch.object(observer, "adb", return_value=xml) as adb, \
             patch.object(observer, "capture_payment_view"):
            observer.tap_online_payment()
            record = json.loads((Path(directory) / "online-payment-tap.json").read_text())
            self.assertEqual(record["bounds"], [176, 180, 304, 226])
            self.assertEqual(record["point"], [240, 203])
            self.assertTrue(record["geometryRechecked"])
            self.assertEqual((Path(directory) / "online-payment-tap.xml").read_text(), xml)
        self.assertEqual(len([call for call in adb.call_args_list if call.args[:3] == ("shell", "input", "tap")]), 1)


if __name__ == "__main__":
    unittest.main()
