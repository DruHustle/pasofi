"""Operate the installed qualification APK via Android's accessibility tree."""
import re
import os
from pathlib import Path
import subprocess
import time
from urllib.parse import urlsplit
import xml.etree.ElementTree as ET

PACKAGE = "onesa.pasofi"
CHROME = "com.android.chrome"
ONESA_HOST = "auth.onesa.eu"
REQUIRE_CONNECTION = os.environ.get("PASOFI_REQUIRE_NATIVE_CONNECTION") == "true"


def unavailable(message):
    if REQUIRE_CONNECTION:
        raise RuntimeError("Strict native connection check failed: " + message)
    print(message + " No payment was attempted.", flush=True)
    raise SystemExit(0)


def adb(*args):
    return subprocess.check_output(["adb", *args], text=True, timeout=20)


def scroll_forward():
    sizes = re.findall(r"(\d+)x(\d+)", adb("shell", "wm", "size"))
    if not sizes:
        raise RuntimeError("The installed-device viewport could not be determined")
    width, height = map(int, sizes[-1])
    adb("shell", "input", "swipe", str(width // 2), str(height * 4 // 5),
        str(width // 2), str(height // 3), "360")


def screen():
    try:
        adb("shell", "uiautomator", "dump", "/sdcard/onesa-qualification.xml")
        tree = ET.fromstring(adb("shell", "cat", "/sdcard/onesa-qualification.xml").strip())
    except (subprocess.CalledProcessError, subprocess.TimeoutExpired, ET.ParseError):
        # Accessibility can be temporarily unavailable while the stock system
        # and embedded WebView finish their initial layout.
        return []
    return list(tree.iter("node"))


def locate(label, exact=False, nodes=None):
    for node in screen() if nodes is None else nodes:
        labels = [node.get(attr) or "" for attr in ("text", "content-desc")]
        if not any((label == value if exact else label in value) for value in labels):
            continue
        values = [int(x) for x in re.findall(r"\d+", node.get("bounds", ""))]
        if len(values) == 4 and values[2] > values[0] and values[3] > values[1]:
            return (values[0] + values[2]) // 2, (values[1] + values[3]) // 2
    return None


def guest_account_ready(nodes):
    # React can expose the platform word ("app") as a separate node.
    # Require the stable guest text and the native-only sign-in control.
    return (locate("No account is active in this", nodes=nodes) is not None
            and locate("Sign in", exact=True, nodes=nodes) is not None)


def offered_catalogue_retry(nodes):
    return next((label for label in ("Retry availability", "Retry bundles")
                 if locate(label, exact=True, nodes=nodes) is not None), None)


# The button names the exact price. Pressing it creates an order, which replaces
# the form with these controls; the observer never presses it.
PAY_BUTTON = "Continue to pay "
SUBMITTED_CONTROLS = ("Continue saved checkout", "Check payment now", "Cancel this unpaid checkout")


def pay_button_ready(nodes):
    # The app enables this button only after the service has offered a payment
    # method that accepts this bundle's price. It is present but disabled before.
    return any(node.get("enabled") == "true" and node.get("clickable") == "true"
               and locate(PAY_BUTTON, nodes=[node]) is not None for node in nodes)


def card_eligibility_ready(nodes):
    return locate("Card", exact=True, nodes=nodes) is not None and pay_button_ready(nodes)


def payment_method_control(nodes):
    for node in nodes:
        if node.get("enabled") == "true" and node.get("clickable") == "true":
            point = locate("Payment method", exact=True, nodes=[node])
            if point is not None:
                return point
    return None


def node_bounds(node):
    values = [int(value) for value in re.findall(r"-?\d+", node.get("bounds", ""))]
    return tuple(values) if len(values) == 4 and values[2] > values[0] and values[3] > values[1] else None


def labelled_node(label, nodes, exact=True):
    return next((node for node in nodes if node_bounds(node) and any(
        label == (node.get(key) or "") if exact else label in (node.get(key) or "")
        for key in ("text", "content-desc"))), None)


def chrome_issuer_address(node):
    # Chrome's Custom Tab toolbar can omit the HTTPS prefix. Never log the
    # toolbar value, which can include OAuth transaction parameters.
    if node.get("resource-id") != CHROME + ":id/url_bar" or not node_bounds(node):
        return False
    for key in ("text", "content-desc"):
        address = (node.get(key) or "").strip()
        try:
            parsed = urlsplit(address if "://" in address else "https://" + address)
        except ValueError:
            continue
        if parsed.scheme == "https" and parsed.netloc == ONESA_HOST:
            return True
    return False


def visible_password_field(node):
    return node.get("password") == "true" and node.get("enabled") == "true" and node_bounds(node) is not None


def hosted_onesa_form_ready(nodes):
    chrome_nodes = [node for node in nodes if node.get("package") == CHROME]
    # The installed Chrome exposed the provider's password field without a
    # separate email label. Require the exact issuer and a usable password
    # control to distinguish the hosted form from browser setup and errors.
    return any(chrome_issuer_address(node) for node in chrome_nodes) and any(
        visible_password_field(node) for node in chrome_nodes)


def chrome_guest_setup(nodes):
    # A clean emulator can stop in Chrome setup before displaying the Custom
    # Tab. Use only its native, explicit guest control. A hosted page cannot
    # supply a Chrome resource id to the Android view hierarchy.
    guest_actions = [node for node in nodes if node.get("package") == CHROME
                     and (node.get("resource-id") or "").startswith(CHROME + ":id/")
                     and node.get("enabled") == "true" and node.get("clickable") == "true"
                     and (node.get("text") or node.get("content-desc")) in
                     ("Use without an account", "Stay signed out")]
    if len(guest_actions) != 1:
        return None
    frame = node_bounds(guest_actions[0])
    if frame is None:
        return None
    left, top, right, bottom = frame
    return (left + right) // 2, (top + bottom) // 2


def report_browser_observation(nodes):
    # Keep only package/component names and fixed booleans. Browser text and
    # activity intents may contain the authorization URL or transaction data.
    packages = sorted({node.get("package") for node in nodes
                       if re.fullmatch(r"[a-zA-Z0-9._]+", node.get("package") or "")})
    chrome_nodes = [node for node in nodes if node.get("package") == CHROME]
    print("Onesa browser observations:", {
        "packages": packages,
        "chrome_toolbar": any(node.get("resource-id") == CHROME + ":id/url_bar" for node in chrome_nodes),
        "onesa_address": any(chrome_issuer_address(node) for node in chrome_nodes),
        "visible_password_control": any(visible_password_field(node) for node in chrome_nodes),
        "welcome_to_chrome": bool(locate("Welcome to Chrome", exact=True, nodes=chrome_nodes)),
        "chrome_privacy_screen": bool(locate("Enhanced ad privacy in Chrome", exact=True, nodes=chrome_nodes)),
    }, flush=True)
    try:
        windows = adb("shell", "dumpsys", "window", "windows")
    except (subprocess.CalledProcessError, subprocess.TimeoutExpired):
        return
    focused = next((line for line in windows.splitlines() if "mCurrentFocus" in line), "")
    component = re.search(r"\bu\d+\s+([a-zA-Z0-9._]+/[a-zA-Z0-9._$]+)", focused)
    if component:
        print("Android focused component:", component[1], flush=True)


def content_viewport(nodes, navigation_labels=("Main navigation", "Account navigation")):
    web = next((node_bounds(node) for node in nodes if node.get("class") == "android.webkit.WebView" and node_bounds(node)), None)
    header = [labelled_node(label, nodes) for label in ("PasoFi home", "Help", "My PasoFi")]
    navigation = next((node for label in navigation_labels
                       if (node := labelled_node(label, nodes)) is not None), None)
    if web is None or any(node is None for node in header) or navigation is None:
        return None
    frames = [node_bounds(node) for node in header]
    # Include the header's bottom padding/border, scaled from its actual controls.
    inset = max(frame[3] - frame[1] for frame in frames) // 3 + 2
    top = max(web[1], max(frame[3] for frame in frames) + inset)
    bottom = min(web[3], node_bounds(navigation)[1]) - 2
    return (web[0], top, web[2], bottom) if bottom > top else None


def review_viewport(nodes):
    return content_viewport(nodes, ("Account navigation",))


def advance_collapsed_catalogue_focus(nodes):
    viewport = content_viewport(nodes, ("Main navigation",))
    panel = labelled_node("Fixed Bundles", [node for node in nodes
                          if node.get("package") == PACKAGE and node.get("clickable") == "false"])
    if viewport is None or panel is None or len(panel) != 0:
        return False
    _, top, _, bottom = node_bounds(panel)
    if top >= viewport[3] or bottom <= viewport[1]:
        return False
    web = next((node for node in nodes if node.get("package") == PACKAGE
                and node.get("class") == "android.webkit.WebView" and node.get("scrollable") == "true"
                and panel in node.iter("node")), None)
    if web is None or not any(re.fullmatch(r"Showing [1-9]\d* of [1-9]\d* bundles",
                                          node.get("text") or node.get("content-desc") or "")
                              for node in web.iter("node")):
        return False
    # WebView can retain the panel and catalogue count while omitting its
    # card descendants. Move keyboard focus without activating a control,
    # then take a fresh tree before attempting to select any bundle.
    adb("shell", "input", "keyevent", "KEYCODE_TAB")
    return True


def visible_weekly_filter(nodes):
    viewport = content_viewport(nodes, ("Main navigation",))
    weekly = labelled_node("Weekly", nodes)
    if viewport is None or weekly is None or weekly.get("class") != "android.widget.ToggleButton":
        return None
    if weekly.get("enabled") != "true" or weekly.get("clickable") != "true":
        return None
    left, top, right, bottom = node_bounds(weekly)
    if left < viewport[0] or top < viewport[1] or right > viewport[2] or bottom > viewport[3]:
        return None
    return (left + right) // 2, (top + bottom) // 2


def collapsed_fixed_panel(nodes):
    return next((node for node in nodes if node.get("clickable") == "false"
                 and labelled_node("Fixed Bundles", [node]) is not None and len(node) == 0), None)


def scan_catalogue(nodes, toward_start, seek_weekly=False):
    viewport = content_viewport(nodes, ("Main navigation",))
    if viewport is None:
        time.sleep(1)
        return toward_start
    # Keep adjacent observations overlapping. Reverse the search at a visible
    # end marker so an initial fast render or scroll cannot skip Flex forever.
    weekly = labelled_node("Weekly", nodes)
    collapsed = collapsed_fixed_panel(nodes)
    if seek_weekly and weekly is not None:
        toward_start = node_bounds(weekly)[1] < viewport[1]
    elif seek_weekly and collapsed is not None and node_bounds(collapsed)[1] <= viewport[1]:
        # An installed WebView can omit all card children and give both the
        # filter and footer empty bounds. Return to the known read-only filter
        # instead of scrolling repeatedly through an invisible subtree.
        toward_start = True
    elif weekly is not None:
        toward_start = False
    elif locate("Service terms, refunds & privacy", exact=True, nodes=nodes):
        toward_start = True
    left, top, _, bottom = viewport
    x = max(left, node_bounds(collapsed)[0]) + 4 if collapsed is not None else left + 4
    y = (top + bottom) // 2
    distance = (bottom - top) // 4
    if distance:
        end_y = y + distance if toward_start else y - distance
        adb("shell", "input", "swipe", str(x), str(y), str(x), str(end_y), "600")
    return toward_start


def tap_content(label):
    # Android exposes WebView nodes underneath fixed chrome. Their raw midpoint
    # can hit Account instead of Buy even though the requested label is present.
    # Position the observed control within the actual content viewport first.
    for attempt in range(4):
        nodes = screen()
        target = next((node for node in nodes if node.get("enabled") == "true"
                       and node.get("clickable") == "true"
                       and labelled_node(label, [node]) is not None), None)
        viewport = content_viewport(nodes)
        if target is None or viewport is None:
            raise RuntimeError("No verified content control and viewport for " + label)
        frame = node_bounds(target)
        if frame[0] < viewport[0] or frame[2] > viewport[2]:
            raise RuntimeError("The content control extends outside the horizontal viewport: " + label)
        capture_payment_view("content-" + re.sub(r"[^a-z0-9]+", "-", label.lower()) + "-" + str(attempt))
        if frame[1] >= viewport[1] and frame[3] <= viewport[3]:
            print("Tapping visible content control:", label, "bounds", frame, "viewport", viewport, flush=True)
            adb("shell", "input", "tap", str((frame[0] + frame[2]) // 2), str((frame[1] + frame[3]) // 2))
            return
        if attempt == 3:
            raise RuntimeError("The content control remains behind fixed app chrome after bounded positioning: " + label)
        # A real swipe in the outer page gutter keeps the gesture clear of the
        # card actions. Fresh accessibility bounds decide the eventual tap.
        x = viewport[0] + 4
        y = (viewport[1] + viewport[3]) // 2
        shift = y - (frame[1] + frame[3]) // 2
        distance = (1 if shift > 0 else -1) * min(abs(shift), (viewport[3] - viewport[1]) // 3)
        adb("shell", "input", "swipe", str(x), str(y), str(x), str(y + distance), "600")


def review_frames(nodes):
    method = next((node for node in nodes if node.get("enabled") == "true" and node.get("clickable") == "true"
                   and labelled_node("Payment method", [node]) is not None), None)
    controls = [method, labelled_node(PAY_BUTTON, nodes, exact=False)]
    return [node_bounds(node) for node in controls] if all(node is not None for node in controls) else None


def review_adjustment(nodes):
    viewport, frames = review_viewport(nodes), review_frames(nodes)
    if viewport is None or frames is None or any(frame[0] < viewport[0] or frame[2] > viewport[2] for frame in frames):
        return None
    lower = viewport[1] - min(frame[1] for frame in frames)
    upper = viewport[3] - max(frame[3] for frame in frames)
    if lower > upper:
        return None
    if lower <= 0 <= upper:
        return 0
    # Gesture travel is not guaranteed to equal content translation. Aim inside
    # the allowed interval so small scrolling losses cannot leave a control
    # against the chrome edge; fresh bounds still decide whether any tap is safe.
    return (lower + upper) // 2


def capture_payment_view(name):
    evidence = os.environ.get("PASOFI_ANDROID_EVIDENCE_DIR")
    if not evidence:
        return
    directory = Path(evidence)
    directory.mkdir(parents=True, exist_ok=True)
    (directory / (name + ".xml")).write_text(adb("shell", "cat", "/sdcard/onesa-qualification.xml"))
    with (directory / (name + ".png")).open("wb") as output:
        subprocess.run(["adb", "exec-out", "screencap", "-p"], stdout=output, check=True, timeout=20)


def native_payment_options(nodes):
    # Web content can also expose ListView/RadioButton nodes. Only an actual
    # native popup outside the WebView permits the observer's Back dismissal.
    web_nodes = {id(child) for node in nodes if node.get("class") == "android.webkit.WebView" for child in node.iter()}
    native = [node for node in nodes if id(node) not in web_nodes and node.get("package") == PACKAGE and node_bounds(node)]
    if not any(node.get("class") == "android.widget.ListView" for node in native):
        return []
    return [node for node in native if node.get("enabled") == "true"
            and node.get("class") in ("android.widget.CheckedTextView", "android.widget.RadioButton")]


def checkout_review_untouched(nodes):
    return (payment_method_control(nodes) is not None
            and pay_button_ready(nodes)
            and all(locate(label, exact=True, nodes=nodes) is None for label in SUBMITTED_CONTROLS))


def inspect_payment_method(nodes):
    # Android's collapsed HTML select exposes its accessible name, but can omit
    # its selected value. Read the real option list once, without selecting it.
    if not checkout_review_untouched(nodes):
        return False
    nodes = screen()
    if not nodes:
        raise RuntimeError("A fresh checkout accessibility snapshot was unavailable before positioning")
    capture_payment_view("payment-method-before-position")
    for attempt in range(3):
        shift = review_adjustment(nodes)
        if not checkout_review_untouched(nodes) or shift is None:
            raise RuntimeError("The complete untouched checkout review has no verified usable viewport")
        if shift == 0:
            break
        if attempt == 2:
            raise RuntimeError("The payment selector remains behind fixed app chrome after bounded positioning")
        viewport, frames = review_viewport(nodes), review_frames(nodes)
        # Drag only the blank side gutter, away from the action controls.
        x = (viewport[0] + min(frame[0] for frame in frames)) // 2
        y = (viewport[1] + viewport[3]) // 2
        distance = (1 if shift > 0 else -1) * max(8, min(abs(shift), (viewport[3] - viewport[1]) // 4))
        if x <= viewport[0]:
            raise RuntimeError("The checkout has no safe background drag for selector positioning")
        adb("shell", "input", "swipe", str(x), str(y), str(x), str(y + distance), "600")
        nodes = screen()
    point = payment_method_control(nodes)
    capture_payment_view("payment-method-before-tap")
    print("Inspecting the offered payment method options once without changing the selection", flush=True)
    offered = False
    try:
        adb("shell", "input", "tap", str(point[0]), str(point[1]))
        end = time.monotonic() + 8
        while time.monotonic() < end:
            options = native_payment_options(screen())
            if locate("Card", exact=True, nodes=options) is not None:
                offered = True
                break
            time.sleep(0.5)
    finally:
        current = screen()
        if not current:
            raise RuntimeError("A fresh accessibility snapshot was unavailable after the selector tap")
        capture_payment_view("payment-method-after-tap")
        if native_payment_options(current):
            adb("shell", "input", "keyevent", "4")
    if not offered:
        raise RuntimeError("The native payment options did not expose the offered Card method")
    end = time.monotonic() + 8
    while time.monotonic() < end:
        current = screen()
        if checkout_review_untouched(current) and review_adjustment(current) == 0:
            capture_payment_view("payment-method-after-close")
            return True
        time.sleep(1)
    raise RuntimeError("The payment selector did not return to the unchanged checkout review")


def visible(label, allow_scroll=False, exact=False, timeout=55):
    end = time.monotonic() + timeout
    while time.monotonic() < end:
        point = locate(label, exact=exact)
        if point is not None:
            return point
        if allow_scroll:
            scroll_forward()
        time.sleep(1)
    raise RuntimeError("The installed app never displayed " + label)


def tap(label, allow_scroll=False, exact=False):
    x, y = visible(label, allow_scroll, exact)
    adb("shell", "input", "tap", str(x), str(y))


def open_bundles():
    # The WebView title can also contain "Bundles". Only tap the named tab.
    tap("Bundles", exact=True)


def verify_onesa_sign_in_launch():
    tap_content("Sign in")
    end = time.monotonic() + 40
    while time.monotonic() < end:
        nodes = [node for node in screen() if node.get("package") == PACKAGE]
        if locate("Open PasoFi on the web", exact=True, nodes=nodes):
            raise RuntimeError("Installed PasoFi offered only the web sign-in fallback")
        if locate("PasoFi will reopen this screen when you sign in.", exact=True, nodes=nodes):
            tap_content("Sign in")
            break
        time.sleep(1)
    else:
        raise RuntimeError("The installed native Onesa sign-in control did not become ready")

    end = time.monotonic() + 60
    guest_setup_steps = 0
    nodes = []
    while time.monotonic() < end:
        nodes = screen()
        if hosted_onesa_form_ready(nodes):
            adb("shell", "input", "keyevent", "KEYCODE_BACK")
            visible("Close sign-in", exact=True)
            tap_content("Close sign-in")
            visible("No account is active in this")
            print("PASOFI_ANDROID_ONESA_BROWSER_CONFIRMED; Chrome displayed the auth.onesa.eu sign-in form and returned to guest PasoFi after dismissal. No credentials were entered.", flush=True)
            return
        guest_setup = chrome_guest_setup(nodes)
        if guest_setup is not None and guest_setup_steps < 2:
            guest_setup_steps += 1
            print("Continuing Chrome setup on the emulator without a Google account.", flush=True)
            adb("shell", "input", "tap", str(guest_setup[0]), str(guest_setup[1]))
            time.sleep(2)
            continue
        app_nodes = [node for node in nodes if node.get("package") == PACKAGE]
        if locate("The sign-in page could not be opened.", exact=True, nodes=app_nodes):
            raise RuntimeError("Installed PasoFi reported that native Onesa sign-in could not open")
        time.sleep(1)
    report_browser_observation(nodes)
    raise RuntimeError("Chrome did not display the hosted Onesa sign-in form from installed PasoFi")


def account_return_diagnostics(retain_public_ui=True):
    # This qualification run is a fresh install with no account, credentials,
    # or payment input. Retain only public PasoFi UI, never an external sign-in
    # screen or address that could contain OAuth transaction parameters.
    nodes = screen()
    app_nodes = [node for node in nodes if node.get("package") == PACKAGE]
    labels = list(dict.fromkeys(node.get(key) for node in app_nodes
                               for key in ("text", "content-desc") if node.get(key)))
    print("Observed public first-run accessibility labels:", labels[:40], flush=True)
    evidence = os.environ.get("PASOFI_ANDROID_EVIDENCE_DIR")
    if retain_public_ui and evidence and app_nodes and not any(node.get("package") == CHROME for node in nodes):
        try:
            directory = Path(evidence)
            directory.mkdir(parents=True, exist_ok=True)
            (directory / "first-run.xml").write_text(adb("shell", "cat", "/sdcard/onesa-qualification.xml"))
            with (directory / "first-run.png").open("wb") as output:
                subprocess.run(["adb", "exec-out", "screencap", "-p"], stdout=output, check=True, timeout=20)
        except Exception as error:
            print("Could not retain first-run UI: " + type(error).__name__, flush=True)
    try:
        activity = adb("shell", "dumpsys", "activity", "activities")
        relevant = [line.strip() for line in activity.splitlines()
                    if PACKAGE in line and any(word in line for word in ("Resumed", "resumed", "topResumed", "mResumed"))]
        print("PasoFi activity state: " + (" | ".join(relevant[-8:]) if relevant else "not reported as resumed"), flush=True)
    except Exception as error:
        print("Could not inspect activity state: " + type(error).__name__, flush=True)
    try:
        logs = adb("logcat", "-d", "-t", "250", "AndroidRuntime:E", "*:S")
        if logs.strip():
            print("Android runtime errors:\\n" + logs[-8000:], flush=True)
    except Exception as error:
        print("Could not inspect Android runtime errors: " + type(error).__name__, flush=True)


def dismiss_emulator_launcher_anr(nodes):
    # The disposable Android runner can surface a Pixel Launcher dialog over
    # a resumed PasoFi activity. Never dismiss a PasoFi ANR or a real device's
    # dialog, and never treat closing the overlay as app acceptance.
    if os.environ.get("GITHUB_ACTIONS") != "true":
        return False
    framework_nodes = [node for node in nodes if node.get("package") == "android"]
    if not locate("Pixel Launcher isn't responding", exact=True, nodes=framework_nodes):
        return False
    buttons = [node for node in framework_nodes
               if node.get("resource-id") == "android:id/aerr_close"
               and node.get("clickable") == "true" and node.get("enabled") == "true"]
    if len(buttons) != 1:
        return False
    point = locate("Close app", exact=True, nodes=buttons)
    if point is None or re.fullmatch(r"emulator-\d+", adb("get-serialno").strip()) is None:
        return False
    print("Clearing the Android runner's Pixel Launcher ANR once; PasoFi handoff must still pass.", flush=True)
    adb("shell", "input", "tap", str(point[0]), str(point[1]))
    return True


def account_return_state():
    # A cold-start custom-scheme intent can arrive before the WebView has an
    # accessibility root. Wait for the exact activity and its rendered UI,
    # rather than treating a transient null UIAutomator root as a product bug.
    end = time.monotonic() + 60
    launcher_dismissed = False
    while time.monotonic() < end:
        try:
            activity = adb("shell", "dumpsys", "activity", "activities")
            resumed = any(PACKAGE in line and ("mResumedActivity" in line or "topResumedActivity" in line)
                          for line in activity.splitlines())
        except Exception:
            resumed = False
        nodes = screen() if resumed else []
        if not launcher_dismissed and dismiss_emulator_launcher_anr(nodes):
            launcher_dismissed = True
            continue  # Inspect a fresh tree; do not extend the existing deadline.
        if any(locate(heading, exact=True, nodes=nodes) for heading in ("Enter a sign-in code", "Accept an account handoff")):
            print("Installed app opened the account handoff form from the OS return intent.", flush=True)
            return
        for gate in (
            "Mobile account access is not enabled by this deployment yet",
            "The configured PasoFi service did not respond in time",
            "The configured PasoFi service could not be reached",
        ):
            if locate(gate, nodes=nodes):
                print("Installed app opened the account surface and preserved the fail-closed service gate: " + gate, flush=True)
                return
        time.sleep(1)
    raise RuntimeError("The installed PasoFi activity did not expose the account handoff form or a recognized fail-closed service gate after cold-start; see activity and AndroidRuntime diagnostics")



if __name__ == "__main__":
    checking_sign_in = False
    try:
        # A fresh process launched from the fixed browser return must enter the
        # account surface. Production can still withhold private account access.
        adb("shell", "am", "force-stop", PACKAGE)
        adb("shell", "am", "start", "-W", "-n", PACKAGE + "/.MainActivity",
            "-a", "android.intent.action.VIEW", "-c", "android.intent.category.BROWSABLE",
            "-d", "com.onesa.pasofi://account/handoff")
        account_return_state()
        tap("PasoFi home", exact=True)
        visible("Browse bundles", exact=True)
        print("The system return opened the installed account surface; the shared header returned to the Home-specific bundle entry.", flush=True)
        adb("shell", "am", "start", "-W", "-n", PACKAGE + "/.MainActivity")
        tap("My PasoFi", exact=True)
        print("Entered My PasoFi from the installed application", flush=True)
        end = time.monotonic() + 65
        last_labels = []
        while time.monotonic() < end:
            nodes = screen()
            labels = [node.get(key) for node in nodes for key in ("text", "content-desc") if node.get(key)]
            if labels:
                last_labels = list(dict.fromkeys(labels))
            if locate("Mobile account access is not enabled by this deployment yet", nodes=nodes):
                unavailable("Installed configured app reports mobile account access disabled before checkout.")
            if locate("Account access is paused for this app", nodes=nodes):
                unavailable("Installed configured app reports account access paused before checkout.")
            for gate in (
                "The configured PasoFi service could not be reached.",
                "The configured PasoFi service did not respond in time.",
            ):
                if locate(gate, nodes=nodes):
                    unavailable("Installed configured app reports the service unavailable and keeps account access and checkout closed.")
            if guest_account_ready(nodes):
                break
            time.sleep(1)
        else:
            # This disposable fresh install has no test identity, account or payment inputs.
            print("Observed public first-run accessibility labels:", last_labels[:36], flush=True)
            raise RuntimeError("The installed app did not show a recognized hosted access state")
        print("Installed app reached the configured customer service as a guest", flush=True)
        if REQUIRE_CONNECTION:
            visible("Sign in", exact=True)
            print("PASOFI_NATIVE_GUEST_CONNECTION_CONFIRMED", flush=True)
            checking_sign_in = True
            verify_onesa_sign_in_launch()
            checking_sign_in = False
        # Bundles returns to the app's live catalogue, as on the website. A paused
        # catalogue ends here; otherwise Buy opens checkout for that bundle.
        open_bundles()
        end = time.monotonic() + 55
        opened_checkout = False
        selected_online = False
        retried_catalogue = False
        selected_weekly = False
        inspected_method_options = False
        toward_catalogue_start = False
        catalogue_focus_steps = 0
        while time.monotonic() < end:
            nodes = screen()
            retry = offered_catalogue_retry(nodes) if not opened_checkout else None
            if retry and not retried_catalogue:
                print("Installed catalogue offered " + retry + "; using that read-only recovery once", flush=True)
                tap_content(retry)
                retried_catalogue = True
                end = time.monotonic() + 55
                continue
            if not opened_checkout and locate("Purchases paused", nodes=nodes):
                print("Installed app displayed the live catalogue with purchases paused; no payment was attempted", flush=True)
                break
            if not opened_checkout and locate("Buy 5 GB for 7 days", exact=True, nodes=nodes):
                tap_content("Buy 5 GB for 7 days")
                opened_checkout = True
                print("Installed app selected the published Flex bundle; no checkout was submitted", flush=True)
                continue
            if not opened_checkout:
                if locate("Checking 5 GB for 7 days purchase availability", exact=True, nodes=nodes):
                    time.sleep(1)
                else:
                    weekly = visible_weekly_filter(nodes) if not selected_weekly else None
                    if weekly is not None:
                        print("Filtering the installed catalogue to weekly bundles before looking for Flex.", flush=True)
                        adb("shell", "input", "tap", str(weekly[0]), str(weekly[1]))
                        selected_weekly = True
                        toward_catalogue_start = False
                    elif catalogue_focus_steps < 16 and advance_collapsed_catalogue_focus(nodes):
                        catalogue_focus_steps += 1
                        if catalogue_focus_steps == 1:
                            print("The installed catalogue panel omitted its cards from accessibility. Checking its keyboard focus.", flush=True)
                    else:
                        toward_catalogue_start = scan_catalogue(nodes, toward_catalogue_start,
                                                                seek_weekly=not selected_weekly)
                continue
            # The live cash+card deployment opens the agent receipt screen first.
            # Switching the displayed method is read-only; never submit a quote
            # or create a pairing code from this anonymous qualification run.
            if opened_checkout and not selected_online and locate("Online payment", exact=True, nodes=nodes):
                if locate("Cash with an agent", exact=True, nodes=nodes):
                    print("PASOFI_NATIVE_CASH_AND_ONLINE_CHOICES_CONFIRMED", flush=True)
                tap_content("Online payment")
                selected_online = True
                continue
            if locate("Online checkout is not enabled here", nodes=nodes):
                print("Installed app displayed the live disabled-checkout state; no payment was attempted", flush=True)
                break
            if (locate("Loading purchase options", nodes=nodes)
                    or locate("Loading available bundles and locations", nodes=nodes)
                    or locate("Checking payment methods", nodes=nodes)):
                time.sleep(1)
                continue
            card_ready = card_eligibility_ready(nodes)
            if (opened_checkout and not card_ready and not inspected_method_options
                    and checkout_review_untouched(nodes)):
                inspected_method_options = True
                card_ready = inspect_payment_method(nodes)
            if opened_checkout and card_ready:
                print("PASOFI_NATIVE_FLEX_CARD_ELIGIBILITY_CONFIRMED; the offered card method accepts this bundle and the pay button is ready; no order, pairing, payment or wallet authorization was attempted.", flush=True)
                break
            if not selected_online and (locate("Cash location", nodes=nodes) or locate("Cash bundle", nodes=nodes)):
                print("Installed app displayed the configured cash purchase choices; no pairing or payment was created", flush=True)
                break
            scroll_forward()
        else:
            raise RuntimeError("Configured checkout state did not appear")
    except Exception:
        account_return_diagnostics(retain_public_ui=not checking_sign_in)
        raise
    finally:
        adb("shell", "rm", "-f", "/sdcard/onesa-qualification.xml")
