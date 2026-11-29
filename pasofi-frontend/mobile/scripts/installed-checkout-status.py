"""Operate the installed qualification APK via Android's accessibility tree."""
import re
import os
from pathlib import Path
import subprocess
import time
import xml.etree.ElementTree as ET

PACKAGE = "com.onesa.pasofi"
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


def card_eligibility_ready(nodes):
    return (locate("Card or mobile wallet", exact=True, nodes=nodes) is not None
            and locate("Provider limits:", nodes=nodes) is not None)


def payment_method_control(nodes):
    for node in nodes:
        if node.get("enabled") == "true" and node.get("clickable") == "true":
            point = locate("Payment method", exact=True, nodes=[node])
            if point is not None:
                return point
    return None


def checkout_review_untouched(nodes):
    return (payment_method_control(nodes) is not None
            and locate("Provider limits:", nodes=nodes) is not None
            and any(node.get("class") == "android.widget.CheckBox" and node.get("checked") == "false"
                    and locate("I have reviewed the price", nodes=[node]) is not None for node in nodes)
            and any(node.get("enabled") == "false"
                    and locate("Prepare checkout", exact=True, nodes=[node]) is not None for node in nodes))


def inspect_payment_method(nodes):
    # Android's collapsed HTML select exposes its accessible name, but can omit
    # its selected value. Read the real option list once, without selecting it.
    point = payment_method_control(nodes)
    if point is None or not checkout_review_untouched(nodes):
        return False
    print("Inspecting the offered payment method options once without changing selection or consent", flush=True)
    try:
        adb("shell", "input", "tap", str(point[0]), str(point[1]))
        visible("Card or mobile wallet", exact=True, timeout=8)
    finally:
        adb("shell", "input", "keyevent", "4")
    end = time.monotonic() + 8
    while time.monotonic() < end:
        if checkout_review_untouched(screen()):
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


def account_return_diagnostics():
    # This qualification run is a fresh install with no account, credentials,
    # or payment input. Retain its public first-run UI when acceptance fails.
    nodes = screen()
    labels = list(dict.fromkeys(node.get(key) for node in nodes
                               for key in ("text", "content-desc") if node.get(key)))
    print("Observed public first-run accessibility labels:", labels[:40], flush=True)
    evidence = os.environ.get("PASOFI_ANDROID_EVIDENCE_DIR")
    if evidence:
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


def account_return_state():
    # A cold-start custom-scheme intent can arrive before the WebView has an
    # accessibility root. Wait for the exact activity and its rendered UI,
    # rather than treating a transient null UIAutomator root as a product bug.
    end = time.monotonic() + 60
    while time.monotonic() < end:
        try:
            activity = adb("shell", "dumpsys", "activity", "activities")
            resumed = any(PACKAGE in line and ("mResumedActivity" in line or "topResumedActivity" in line)
                          for line in activity.splitlines())
        except Exception:
            resumed = False
        nodes = screen() if resumed else []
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
    try:
        # A fresh process launched from the fixed browser return must enter the
        # account surface. Production can still withhold private account access.
        adb("shell", "am", "force-stop", PACKAGE)
        adb("shell", "am", "start", "-W", "-n", PACKAGE + "/.MainActivity",
            "-a", "android.intent.action.VIEW", "-c", "android.intent.category.BROWSABLE",
            "-d", "com.onesa.pasofi://account/handoff")
        account_return_state()
        tap("Back to PasoFi")
        visible("My PasoFi", exact=True)
        print("The system return opened the installed account surface; its Back to PasoFi control returned home.", flush=True)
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
            print("PASOFI_NATIVE_GUEST_CONNECTION_CONFIRMED; authentication, session persistence and wallet acceptance were not exercised.", flush=True)
        # Bundles returns to the app's live catalogue, as on the website. A paused
        # catalogue ends here; otherwise Buy opens checkout for that bundle.
        tap("Bundles")
        end = time.monotonic() + 55
        opened_checkout = False
        selected_online = False
        retried_catalogue = False
        inspected_method_options = False
        while time.monotonic() < end:
            nodes = screen()
            retry = offered_catalogue_retry(nodes) if not opened_checkout else None
            if retry and not retried_catalogue:
                print("Installed catalogue offered " + retry + "; using that read-only recovery once", flush=True)
                tap(retry, exact=True)
                retried_catalogue = True
                end = time.monotonic() + 55
                continue
            if not opened_checkout and locate("Purchases paused", nodes=nodes):
                print("Installed app displayed the live catalogue with purchases paused; no payment was attempted", flush=True)
                break
            if not opened_checkout and locate("Buy flex bundle", exact=True, nodes=nodes):
                tap("Buy flex bundle", exact=True)
                opened_checkout = True
                print("Installed app selected the published Flex bundle; no checkout was submitted", flush=True)
                continue
            # The live cash+card deployment opens the agent receipt screen first.
            # Switching the displayed method is read-only; never submit a quote
            # or create a pairing code from this anonymous qualification run.
            if opened_checkout and not selected_online and locate("Online payment", exact=True, nodes=nodes):
                if locate("Cash with an agent", exact=True, nodes=nodes):
                    print("PASOFI_NATIVE_CASH_AND_ONLINE_CHOICES_CONFIRMED", flush=True)
                tap("Online payment", exact=True)
                selected_online = True
                continue
            if locate("Online checkout is not enabled here", nodes=nodes):
                print("Installed app displayed the live disabled-checkout state; no payment was attempted", flush=True)
                break
            if (locate("Loading available bundles and locations", nodes=nodes)
                    or locate("Checking payment methods", nodes=nodes)):
                time.sleep(1)
                continue
            card_ready = card_eligibility_ready(nodes)
            if (opened_checkout and not card_ready and not inspected_method_options
                    and checkout_review_untouched(nodes)):
                inspected_method_options = True
                card_ready = inspect_payment_method(nodes)
            if opened_checkout and card_ready:
                print("PASOFI_NATIVE_FLEX_CARD_ELIGIBILITY_CONFIRMED; the offered card method and provider limits are visible; no order, pairing, payment or wallet authorization was attempted.", flush=True)
                break
            if not selected_online and (locate("Cash location", nodes=nodes) or locate("Cash bundle", nodes=nodes)):
                print("Installed app displayed the configured cash purchase choices; no pairing or payment was created", flush=True)
                break
            scroll_forward()
        else:
            raise RuntimeError("Configured checkout state did not appear")
    except Exception:
        account_return_diagnostics()
        raise
    finally:
        adb("shell", "rm", "-f", "/sdcard/onesa-qualification.xml")
