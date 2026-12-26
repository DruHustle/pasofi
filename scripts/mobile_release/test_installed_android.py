from pathlib import Path
import copy
import re
import runpy
import unittest
from unittest.mock import Mock, call, patch
import xml.etree.ElementTree as ET


ROOT = Path(__file__).resolve().parents[2]
HELPER = runpy.run_path(str(ROOT / "pasofi-frontend/mobile/scripts/installed-checkout-status.py"))
FIXTURE = Path(__file__).with_name("fixtures") / "installed-android-guest-fragments.xml"



class EmulatorLauncherAnrTests(unittest.TestCase):
    def dialog(self, title="Pixel Launcher isn't responding", package="android"):
        return [ET.Element("node", {"text": title, "package": package, "bounds": "[1,1][30,10]"}),
                ET.Element("node", {"text": "Close app", "package": package, "bounds": "[5,10][25,30]",
                                    "resource-id": "android:id/aerr_close", "enabled": "true", "clickable": "true"})]

    def test_only_hosted_android_framework_launcher_dialog_is_dismissed(self):
        adb = Mock(return_value="emulator-5554\n")
        dismiss = HELPER["dismiss_emulator_launcher_anr"]
        with patch.dict(dismiss.__globals__, {"adb": adb}):
            with patch.dict("os.environ", {"GITHUB_ACTIONS": "false"}):
                self.assertFalse(dismiss(self.dialog()))
            with patch.dict("os.environ", {"GITHUB_ACTIONS": "true"}):
                self.assertFalse(dismiss(self.dialog("PasoFi isn't responding")))
                self.assertFalse(dismiss(self.dialog(package="onesa.pasofi")))
                nodes = self.dialog()
                nodes[1].set("resource-id", "android:id/aerr_wait")
                self.assertFalse(dismiss(nodes))
                adb.assert_not_called()
                adb.return_value = "R52T12345\n"
                self.assertFalse(dismiss(self.dialog()))
                adb.assert_called_once_with("get-serialno")
                adb.reset_mock()
                adb.return_value = "emulator-5554\n"
                self.assertTrue(dismiss(self.dialog()))
                self.assertEqual(adb.call_args_list, [call("get-serialno"), call("shell", "input", "tap", "15", "20")])

    def test_repeated_launcher_overlay_does_not_pass_or_extend_account_check(self):
        observe = HELPER["account_return_state"]
        recovery = Mock(return_value=True)
        clock = Mock()
        clock.monotonic.side_effect = [0, 1, 2, 60]
        with patch.dict(observe.__globals__, {"time": clock, "dismiss_emulator_launcher_anr": recovery,
                        "adb": Mock(return_value="topResumedActivity=onesa.pasofi/.MainActivity"),
                        "screen": Mock(return_value=self.dialog())}):
            with self.assertRaisesRegex(RuntimeError, "did not expose the account handoff"):
                observe()
        recovery.assert_called_once()

    def test_dismissal_must_be_followed_by_a_real_handoff(self):
        observe = HELPER["account_return_state"]
        recovery = Mock(side_effect=[True])
        handoff = [ET.Element("node", {"text": "Enter a sign-in code", "bounds": "[1,1][30,10]"})]
        with patch.dict(observe.__globals__, {"dismiss_emulator_launcher_anr": recovery,
                        "adb": Mock(return_value="topResumedActivity=onesa.pasofi/.MainActivity"),
                        "screen": Mock(side_effect=[self.dialog(), handoff])}):
            observe()
        recovery.assert_called_once()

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

    def native_sign_in_nodes(self):
        chrome = "com.android.chrome"
        return [ET.Element("node", {"package": chrome, "resource-id": chrome + ":id/url_bar",
                                    "text": "auth.onesa.eu/u/login?state=synthetic", "bounds": "[1,1][100,20]"}),
                ET.Element("node", {"package": chrome, "password": "true", "enabled": "true",
                                    "bounds": "[5,60][80,85]"})]

    def test_native_issuer_requires_a_chrome_host_and_visible_login_form(self):
        ready = HELPER["hosted_onesa_form_ready"]
        nodes = self.native_sign_in_nodes()
        self.assertTrue(ready(nodes))
        self.assertFalse(ready(nodes[:1]))
        self.assertFalse(ready(nodes[1:]))
        nodes[1].set("bounds", "[0,0][0,0]")
        self.assertFalse(ready(nodes))
        nodes[1].set("bounds", "[5,60][80,85]")
        nodes[1].set("enabled", "false")
        self.assertFalse(ready(nodes))
        nodes[1].set("enabled", "true")
        nodes[0].set("package", "onesa.pasofi")
        self.assertFalse(ready(nodes))

    def test_native_issuer_rejects_an_address_with_a_different_origin(self):
        ready = HELPER["hosted_onesa_form_ready"]
        for address in ("http://auth.onesa.eu", "auth.onesa.eu.example.invalid",
                        "auth.onesa.eu@example.invalid", "https://example.invalid/auth.onesa.eu",
                        "auth.onesa.eu:1234", "[malformed"):
            with self.subTest(address=address):
                nodes = self.native_sign_in_nodes()
                nodes[0].set("text", address)
                self.assertFalse(ready(nodes))

    def test_chrome_setup_requires_an_enabled_native_guest_control(self):
        choice = HELPER["chrome_guest_setup"]
        node = ET.Element("node", {"package": "com.android.chrome", "text": "Use without an account",
                                   "resource-id": "com.android.chrome:id/signin_fre_dismiss_button",
                                   "enabled": "true", "clickable": "true", "bounds": "[20,10][80,30]"})
        self.assertEqual(choice([node]), (50, 20))
        self.assertIsNone(choice([node, node]))
        node.set("enabled", "false")
        self.assertIsNone(choice([node]))
        node.set("enabled", "true")
        node.set("resource-id", "guest-action-in-example-page")
        self.assertIsNone(choice([node]))
        node.set("resource-id", "com.android.chrome:id/signin_fre_dismiss_button")
        node.set("text", "Continue as another user")
        self.assertIsNone(choice([node]))

    def test_installed_sign_in_web_fallback_fails_without_following_it(self):
        verify = HELPER["verify_onesa_sign_in_launch"]
        tap_content = Mock()
        fallback = ET.Element("node", {"package": "onesa.pasofi", "text": "Open PasoFi on the web",
                                       "bounds": "[1,1][130,30]"})
        with patch.dict(verify.__globals__, {"screen": Mock(return_value=[fallback]), "tap_content": tap_content}):
            with self.assertRaisesRegex(RuntimeError, "web sign-in fallback"):
                verify()
        tap_content.assert_called_once_with("Sign in")

    def test_one_tap_opens_the_hosted_form_and_back_returns_to_the_signed_out_account(self):
        verify = HELPER["verify_onesa_sign_in_launch"]

        def app(*labels):
            return [ET.Element("node", {"package": "onesa.pasofi", "text": label, "bounds": "[1,1][130,30]"}) for label in labels]
        # The app's own screen shows the same words behind the browser. They are never tapped again.
        waiting = app("Sign in", "PasoFi will reopen this screen when you sign in.", "Opening sign-in…")
        returned = app("Close sign-in", "No account is active in this app. Sign in to open your PasoFi account.")
        actions = Mock()
        with patch.dict(verify.__globals__, {"screen": Mock(side_effect=[waiting, waiting, self.native_sign_in_nodes(), returned, returned]),
                        "tap_content": actions.tap_content, "adb": actions.adb, "time": Mock(monotonic=Mock(return_value=0))}):
            verify()
        self.assertEqual(actions.mock_calls, [call.tap_content("Sign in"), call.adb("shell", "input", "keyevent", "KEYCODE_BACK"),
                                              call.tap_content("Close sign-in")])

    def test_a_sign_in_page_that_cannot_open_fails_at_once(self):
        verify = HELPER["verify_onesa_sign_in_launch"]
        failed = ET.Element("node", {"package": "onesa.pasofi", "text": "The sign-in page could not be opened.", "bounds": "[1,1][130,30]"})
        with patch.dict(verify.__globals__, {"screen": Mock(return_value=[failed]), "tap_content": Mock()}):
            with self.assertRaisesRegex(RuntimeError, "sign-in could not open"):
                verify()

    def test_retained_catalogue_error_offers_a_read_only_retry(self):
        nodes = list(ET.parse(FIXTURE.with_name("installed-android-catalogue-retry.xml")).getroot().iter("node"))
        self.assertEqual(HELPER["offered_catalogue_retry"](nodes), "Retry bundles")
        self.assertFalse(HELPER["card_eligibility_ready"](nodes))

    def test_form_labels_alone_do_not_establish_card_eligibility(self):
        nodes = [ET.Element("node", {"text": label, "bounds": "[1,1][20,20]"})
                 for label in ("Purchase site", "Payment method", "Card")]
        self.assertFalse(HELPER["card_eligibility_ready"](nodes))
        pay = ET.Element("node", {"text": "Continue to pay $1.00", "bounds": "[1,21][20,40]", "clickable": "true", "enabled": "false"})
        nodes.append(pay)
        self.assertFalse(HELPER["card_eligibility_ready"](nodes))
        pay.set("enabled", "true")
        self.assertTrue(HELPER["card_eligibility_ready"](nodes))
        nodes[2].set("text", "Card unavailable")
        self.assertFalse(HELPER["card_eligibility_ready"](nodes))

    def payment_nodes(self):
        return list(ET.parse(FIXTURE.with_name("installed-android-payment-selector.xml")).getroot().iter("node"))

    def chrome_nodes(self):
        return list(ET.parse(FIXTURE.with_name("installed-android-fixed-chrome.xml")).getroot().iter("node"))

    def test_catalogue_search_reverses_at_terms_and_reaches_the_weekly_filter(self):
        chrome = self.chrome_nodes()
        next(node for node in chrome if node.get("text") == "Account navigation").set("text", "Main navigation")
        # At the end of the installed catalogue WebView reported no Buy control
        # descendants under the Fixed Bundles panel, but exposed the terms control.
        end = chrome + [ET.Element("node", {"text": "Service terms, refunds & privacy", "bounds": "[17,448][303,494]"})]
        start = chrome + [ET.Element("node", {"text": "Weekly", "bounds": "[158,272][216,317]"})]
        scan = HELPER["scan_catalogue"]
        adb = Mock()
        with patch.dict(scan.__globals__, {"adb": adb}):
            toward_start = scan(end, False)
            self.assertTrue(toward_start)
            self.assertTrue(scan(chrome, toward_start))
            self.assertFalse(scan(start, toward_start))
        self.assertEqual(adb.call_args_list, [
            call("shell", "input", "swipe", "4", "316", "4", "425", "600"),
            call("shell", "input", "swipe", "4", "316", "4", "425", "600"),
            call("shell", "input", "swipe", "4", "316", "4", "207", "600"),
        ])

    def test_catalogue_search_waits_without_a_verified_viewport(self):
        adb, sleep = Mock(), Mock()
        scan = HELPER["scan_catalogue"]
        with patch.dict(scan.__globals__, {"adb": adb, "time": Mock(sleep=sleep)}):
            self.assertTrue(scan([], True))
        adb.assert_not_called()
        sleep.assert_called_once_with(1)

    def test_catalogue_search_recovers_when_webview_exposes_no_panel_children_or_end_markers(self):
        nodes = self.chrome_nodes()
        next(node for node in nodes if node.get("text") == "Account navigation").set("text", "Main navigation")
        nodes.extend([
            ET.Element("node", {"text": "Weekly", "bounds": "[0,0][0,0]"}),
            ET.Element("node", {"text": "Service terms, refunds & privacy", "bounds": "[0,0][0,0]"}),
            ET.Element("node", {"text": "Fixed Bundles", "clickable": "false", "bounds": "[16,24][304,616]"}),
        ])
        adb = Mock()
        scan = HELPER["scan_catalogue"]
        with patch.dict(scan.__globals__, {"adb": adb}):
            self.assertTrue(scan(nodes, False, seek_weekly=True))
        adb.assert_called_once_with("shell", "input", "swipe", "20", "316", "20", "425", "600")

    def test_weekly_filter_requires_an_enabled_action_within_catalogue_chrome(self):
        nodes = self.chrome_nodes()
        next(node for node in nodes if node.get("text") == "Account navigation").set("text", "Main navigation")
        action = ET.Element("node", {"text": "Weekly", "class": "android.widget.ToggleButton",
                                    "enabled": "true", "clickable": "true", "bounds": "[158,272][216,317]"})
        nodes.append(action)
        weekly_filter = HELPER["visible_weekly_filter"]
        self.assertEqual(weekly_filter(nodes), (187, 294))
        action.set("enabled", "false")
        self.assertIsNone(weekly_filter(nodes))
        action.set("enabled", "true")
        action.set("bounds", "[158,506][216,557]")
        self.assertIsNone(weekly_filter(nodes))

    def collapsed_catalogue_nodes(self):
        chrome = self.chrome_nodes()
        next(node for node in chrome if node.get("text") == "Account navigation").set("text", "Main navigation")
        web = ET.Element("node", {"class": "android.webkit.WebView", "package": "onesa.pasofi",
                                  "bounds": "[0,25][320,616]", "scrollable": "true"})
        # The failed emulator rendered Flex visually but the positively bounded
        # Fixed Bundles panel had no accessibility children. Its off-screen
        # summary and footer were retained with zero bounds.
        ET.SubElement(web, "node", {"text": "Showing 6 of 6 bundles", "bounds": "[0,0][0,0]"})
        ET.SubElement(web, "node", {"text": "Service terms, refunds & privacy", "bounds": "[0,0][0,0]"})
        panel = ET.SubElement(web, "node", {"text": "Fixed Bundles", "class": "android.view.View",
                                            "package": "onesa.pasofi", "clickable": "false",
                                            "bounds": "[16,24][304,616]"})
        return chrome + list(web.iter("node")), panel

    def test_collapsed_catalogue_advances_focus_without_a_buy_tap(self):
        nodes, _ = self.collapsed_catalogue_nodes()
        advance, adb = HELPER["advance_collapsed_catalogue_focus"], Mock()
        self.assertIsNone(HELPER["locate"]("Buy 5 GB for 7 days", exact=True, nodes=nodes))
        with patch.dict(advance.__globals__, {"adb": adb}):
            self.assertTrue(advance(nodes))
        adb.assert_called_once_with("shell", "input", "keyevent", "KEYCODE_TAB")

    def test_focus_recovery_requires_the_verified_empty_catalogue_panel(self):
        advance, adb = HELPER["advance_collapsed_catalogue_focus"], Mock()
        nodes, panel = self.collapsed_catalogue_nodes()
        with patch.dict(advance.__globals__, {"adb": adb}):
            self.assertFalse(advance([node for node in nodes if node.get("text") != "Main navigation"]))
            panel.set("bounds", "[0,0][0,0]")
            self.assertFalse(advance(nodes))
            panel.set("bounds", "[16,24][304,616]")
            ET.SubElement(panel, "node", {"text": "Buy 5 GB for 7 days"})
            self.assertFalse(advance(nodes))
        adb.assert_not_called()

    def positioned_review(self, offset=40):
        # Positioning model combines the historical checkout controls with the
        # newly retained chrome. It is not a claimed pre-tap device snapshot.
        nodes = self.payment_nodes()
        for node in nodes:
            x1, y1, x2, y2 = map(int, re.findall(r"\d+", node.get("bounds")))
            node.set("bounds", f"[{x1},{y1 + offset}][{x2},{y2 + offset}]")
        return self.chrome_nodes() + nodes

    def native_options(self, label="Card"):
        view = ET.Element("node", {"class": "android.widget.ListView", "package": "onesa.pasofi",
                                   "bounds": "[20,230][300,390]"})
        ET.SubElement(view, "node", {"text": label, "class": "android.widget.CheckedTextView",
                                    "package": "onesa.pasofi", "enabled": "true", "checked": "true",
                                    "bounds": "[30,280][290,340]"})
        return list(view.iter("node"))

    def test_retained_collapsed_selector_exposes_only_its_accessible_name(self):
        nodes = self.payment_nodes()
        self.assertFalse(HELPER["card_eligibility_ready"](nodes))
        self.assertEqual(HELPER["payment_method_control"](nodes), (160, 84))
        self.assertTrue(HELPER["checkout_review_untouched"](nodes))
        labels = [node for node in nodes if node.get("clickable") != "true"]
        self.assertIsNone(HELPER["payment_method_control"](labels))

    def test_selector_reads_exact_offered_option_and_closes_without_selection(self):
        nodes, popup = self.positioned_review(), self.native_options()
        adb, capture = Mock(), Mock()
        with patch.dict(HELPER["inspect_payment_method"].__globals__,
                        {"adb": adb, "capture_payment_view": capture,
                         "screen": Mock(side_effect=[nodes, popup, popup, nodes])}):
            self.assertTrue(HELPER["inspect_payment_method"](nodes))
        self.assertEqual(adb.call_args_list, [call("shell", "input", "tap", "160", "124"),
                                             call("shell", "input", "keyevent", "4")])
        self.assertEqual(capture.call_args_list, [call("payment-method-before-position"), call("payment-method-before-tap"),
                                                 call("payment-method-after-tap"), call("payment-method-after-close")])

    def test_missing_card_closes_only_the_recognized_native_popup(self):
        adb = Mock()
        nodes, popup = self.positioned_review(), self.native_options("Different method")
        with patch.dict(HELPER["inspect_payment_method"].__globals__,
                        {"adb": adb, "capture_payment_view": Mock(), "screen": Mock(side_effect=[nodes, popup, popup]),
                         "time": Mock(monotonic=Mock(side_effect=[0, 0, 10]))}):
            with self.assertRaisesRegex(RuntimeError, "native payment options did not expose"):
                HELPER["inspect_payment_method"](nodes)
        self.assertEqual(adb.call_args_list[-1], call("shell", "input", "keyevent", "4"))

    def test_no_popup_failure_preserves_the_page_without_back(self):
        adb = Mock()
        nodes = self.positioned_review()
        with patch.dict(HELPER["inspect_payment_method"].__globals__,
                        {"adb": adb, "capture_payment_view": Mock(), "screen": Mock(return_value=nodes),
                         "time": Mock(monotonic=Mock(side_effect=[0, 0, 10]))}):
            with self.assertRaisesRegex(RuntimeError, "native payment options did not expose"):
                HELPER["inspect_payment_method"](nodes)
        self.assertEqual(adb.call_args_list, [call("shell", "input", "tap", "160", "124")])

    def test_retained_header_makes_the_old_selector_center_untappable(self):
        nodes = self.positioned_review(0)
        self.assertEqual(HELPER["payment_method_control"](nodes), (160, 84))
        self.assertEqual(HELPER["review_viewport"](nodes), (0, 98, 320, 534))
        self.assertEqual(HELPER["review_adjustment"](nodes), 78)
        self.assertEqual(HELPER["review_adjustment"](self.positioned_review()), 0)

    def test_one_small_background_drag_precedes_the_only_safe_selector_tap(self):
        old, positioned, popup = self.positioned_review(0), self.positioned_review(), self.native_options()
        adb = Mock()
        with patch.dict(HELPER["inspect_payment_method"].__globals__,
                        {"adb": adb, "capture_payment_view": Mock(),
                         "screen": Mock(side_effect=[old, positioned, popup, popup, positioned])}):
            self.assertTrue(HELPER["inspect_payment_method"](old))
        self.assertEqual(adb.call_args_list, [call("shell", "input", "swipe", "17", "316", "17", "394", "600"),
                                             call("shell", "input", "tap", "160", "124"),
                                             call("shell", "input", "keyevent", "4")])

    def test_retained_positioning_undershoot_targets_interior_clearance(self):
        retained = ET.parse(FIXTURE.with_name("installed-android-positioning-observations.xml")).getroot()
        before, after = [list(retained.find(state).iter("node")) for state in ("before", "after")]
        self.assertEqual(HELPER["review_viewport"](before), (0, 98, 320, 534))
        self.assertEqual(HELPER["review_frames"](before)[0], (35, 58, 285, 110))
        self.assertEqual(HELPER["review_adjustment"](before), 78)
        self.assertEqual(HELPER["review_viewport"](after), (0, 99, 320, 535))
        self.assertEqual(HELPER["review_frames"](after)[0], (35, 92, 285, 144))
        self.assertEqual(HELPER["review_adjustment"](after), 45)
        # The actual undershoot remains unqualified; clearance does not lower
        # the unchanged full-control viewport acceptance boundary.
        self.assertTrue(HELPER["checkout_review_untouched"](after))
        self.assertNotEqual(HELPER["review_adjustment"](after), 0)

    def test_retained_undershoot_can_recover_within_the_existing_two_swipe_bound(self):
        retained = ET.parse(FIXTURE.with_name("installed-android-positioning-observations.xml")).getroot()
        before, after = [list(retained.find(state).iter("node")) for state in ("before", "after")]
        positioned = copy.deepcopy(after)
        # A positioning model, not a claimed new device observation: reuse the
        # retained undershoot as intermediate feedback, then move only content.
        for node in positioned:
            if node.get("text", "") == "Payment method" or node.get("text", "").startswith(("Provider limits:", "Continue to pay ")):
                x1, y1, x2, y2 = HELPER["node_bounds"](node)
                node.set("bounds", f"[{x1},{y1 + 45}][{x2},{y2 + 45}]")
        popup, adb = self.native_options(), Mock()
        with patch.dict(HELPER["inspect_payment_method"].__globals__,
                        {"adb": adb, "capture_payment_view": Mock(),
                         "screen": Mock(side_effect=[before, after, positioned, popup, popup, positioned])}):
            self.assertTrue(HELPER["inspect_payment_method"](before))
        self.assertEqual(adb.call_args_list, [call("shell", "input", "swipe", "17", "316", "17", "394", "600"),
                                             call("shell", "input", "swipe", "17", "317", "17", "362", "600"),
                                             call("shell", "input", "tap", "160", "163"),
                                             call("shell", "input", "keyevent", "4")])

    def test_positioning_is_bounded_and_never_taps_an_occluded_selector(self):
        nodes, adb = self.positioned_review(0), Mock()
        with patch.dict(HELPER["inspect_payment_method"].__globals__,
                        {"adb": adb, "capture_payment_view": Mock(), "screen": Mock(return_value=nodes)}):
            with self.assertRaisesRegex(RuntimeError, "remains behind fixed app chrome"):
                HELPER["inspect_payment_method"](nodes)
        self.assertEqual(len(adb.call_args_list), 2)
        self.assertTrue(all(args.args[2] == "swipe" for args in adb.call_args_list))

    def test_missing_chrome_or_review_under_bottom_navigation_cannot_qualify(self):
        self.assertIsNone(HELPER["review_adjustment"](self.payment_nodes()))
        home = self.positioned_review()
        next(node for node in home if node.get("text") == "Account navigation").set("text", "Main navigation")
        self.assertIsNone(HELPER["review_adjustment"](home))
        nodes = self.positioned_review(140)
        self.assertLess(HELPER["review_adjustment"](nodes), 0)
        method = next(node for node in nodes if node.get("text") == "Payment method" and node.get("clickable") == "true")
        method.set("bounds", "[-1,198][285,250]")
        self.assertIsNone(HELPER["review_adjustment"](nodes))

    def test_webview_list_and_radio_nodes_are_not_a_native_popup(self):
        web = ET.Element("node", {"class": "android.webkit.WebView", "bounds": "[0,24][320,616]"})
        web.append(copy.deepcopy(self.native_options()[0]))
        self.assertEqual(HELPER["native_payment_options"](list(web.iter("node"))), [])
        self.assertEqual(len(HELPER["native_payment_options"](self.native_options())), 1)

    def test_a_created_order_after_native_popup_close_fails(self):
        nodes, popup = self.positioned_review(), self.native_options()
        changed = copy.deepcopy(nodes)
        next(node for node in changed if node.get("text", "").startswith("Continue to pay ")).set("text", "Continue saved checkout")
        adb = Mock()
        with patch.dict(HELPER["inspect_payment_method"].__globals__,
                        {"adb": adb, "capture_payment_view": Mock(), "screen": Mock(side_effect=[nodes, popup, popup, changed]),
                         "time": Mock(monotonic=Mock(side_effect=[0, 0, 0, 0, 10]))}):
            with self.assertRaisesRegex(RuntimeError, "did not return to the unchanged checkout review"):
                HELPER["inspect_payment_method"](nodes)
        self.assertEqual(len([args for args in adb.call_args_list if args.args[2] == "tap"]), 1)

    def test_inspection_waits_for_the_complete_review_viewport(self):
        for change in ({"bounds": "[0,0][0,0]"}, {"enabled": "false"}):
            nodes = self.payment_nodes()
            pay = next(node for node in nodes if node.get("text", "").startswith("Continue to pay "))
            for name, value in change.items():
                pay.set(name, value)
            adb = Mock()
            with patch.dict(HELPER["inspect_payment_method"].__globals__, {"adb": adb}):
                self.assertFalse(HELPER["inspect_payment_method"](nodes))
            adb.assert_not_called()

    def test_a_created_order_does_not_pass_close_readback(self):
        self.assertTrue(HELPER["checkout_review_untouched"](self.payment_nodes()))
        for label in ("Continue saved checkout", "Check payment now", "Cancel this unpaid checkout"):
            nodes = self.payment_nodes()
            submitted = copy.deepcopy(nodes[-1])
            submitted.set("text", label)
            self.assertFalse(HELPER["checkout_review_untouched"](nodes + [submitted]))


if __name__ == "__main__":
    unittest.main()
