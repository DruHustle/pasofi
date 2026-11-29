import XCTest

final class ConfiguredAccessTests: XCTestCase {
    @MainActor private func button(_ app: XCUIApplication, _ label: String) -> XCUIElement {
        app.buttons.matching(NSPredicate(format: "label ==[c] %@", label)).firstMatch
    }

    @MainActor private func text(_ app: XCUIApplication, _ value: String, exact: Bool = false) -> XCUIElement {
        app.descendants(matching: .any).matching(NSPredicate(
            format: exact ? "label ==[c] %@ OR value ==[c] %@" : "label CONTAINS[c] %@ OR value CONTAINS[c] %@",
            value, value
        )).firstMatch
    }

    @MainActor private func reveal(_ target: XCUIElement, in app: XCUIApplication, step: inout Int) {
        if target.exists {
            if target.frame.midY < app.frame.midY { app.swipeDown() } else { app.swipeUp() }
        } else if (step / 4) % 2 == 0 { app.swipeUp() } else { app.swipeDown() }
        step += 1
    }

    @MainActor private func observePurchaseChoices(_ app: XCUIApplication) {
        let bundles = button(app, "Bundles")
        guard bundles.waitForExistence(timeout: 15) else { XCTFail("Home did not offer Bundles"); return }
        bundles.tap()
        var deadline = Date().addingTimeInterval(55)
        var retried = false, opened = false, selectedOnline = false
        var scrollStep = 0
        observation: while Date() < deadline {
            if !opened {
                for label in ["Retry availability", "Retry bundles"] {
                    let retry = button(app, label)
                    if !retried && retry.exists && retry.isEnabled && retry.isHittable {
                        print("PASOFI_CATALOGUE_READ_RECOVERY offered=" + label + "; using the read-only control once")
                        retry.tap(); retried = true
                        deadline = Date().addingTimeInterval(55)
                        continue observation
                    }
                }
                if text(app, "Purchases paused").exists {
                    print("PASOFI_NATIVE_CATALOGUE_PAUSED; no purchase eligibility was established")
                    return
                }
                let buy = button(app, "Buy flex bundle")
                if buy.exists && buy.isEnabled && buy.isHittable {
                    buy.tap(); opened = true; scrollStep = 0
                    deadline = Date().addingTimeInterval(55)
                    print("PASOFI_NATIVE_FLEX_SELECTED; no checkout was submitted")
                    continue
                }
                reveal(buy, in: app, step: &scrollStep)
            } else {
                let online = button(app, "Online payment")
                if !selectedOnline && online.exists {
                    if online.isEnabled && online.isHittable {
                        if button(app, "Cash with an agent").exists {
                            print("PASOFI_NATIVE_CASH_AND_ONLINE_CHOICES_CONFIRMED")
                        }
                        online.tap(); selectedOnline = true; scrollStep = 0
                    } else {
                        reveal(online, in: app, step: &scrollStep)
                        Thread.sleep(forTimeInterval: 0.5)
                    }
                    continue
                }
                if text(app, "Online checkout is not enabled here").exists {
                    print("PASOFI_NATIVE_ONLINE_CHECKOUT_DISABLED; no card eligibility was established")
                    return
                }
                if !selectedOnline && !online.exists && text(app, "Cash location").exists {
                    print("PASOFI_NATIVE_CASH_CHOICES_ONLY; no card eligibility was established")
                    return
                }
                if text(app, "Loading available bundles and locations").exists || text(app, "Checking payment methods").exists {
                    Thread.sleep(forTimeInterval: 0.5)
                    continue
                }
                let card = text(app, "Card or mobile wallet", exact: true)
                let limits = app.staticTexts.matching(NSPredicate(format: "label BEGINSWITH[c] %@", "Provider limits:")).firstMatch
                if card.exists && card.isHittable && limits.exists && limits.isHittable {
                    print("PASOFI_NATIVE_FLEX_CARD_ELIGIBILITY_CONFIRMED; the offered card method and provider limits are visible; no order, pairing, payment or wallet authorization was attempted.")
                    return
                }
                // The empty-method message also occurs before catalogue/method
                // reads settle. Only the real offered method can qualify here.
                reveal(card, in: app, step: &scrollStep)
            }
            Thread.sleep(forTimeInterval: 0.5)
        }
        let attachment = XCTAttachment(screenshot: app.screenshot())
        attachment.name = "PasoFi read-only purchase entry"
        attachment.lifetime = .keepAlways
        add(attachment)
        XCTFail("The installed app did not expose the published Flex card choice after at most one offered catalogue retry")
    }

    @MainActor func testConfiguredAccountEntry() throws {
        let app = XCUIApplication(bundleIdentifier: "com.onesa.pasofi")
        if app.state != .runningForeground { app.activate() }
        print("PASOFI_RELEASE_FOREGROUND")
        let openAccount = app.buttons.matching(NSPredicate(format: "label ==[c] %@", "My PasoFi")).firstMatch
        guard openAccount.waitForExistence(timeout: 40) else {
            XCTFail("The configured home did not offer My PasoFi")
            return
        }
        // Target the actual actionable button, not a similarly labelled static text
        // descendant of the WebView. An apparent tap must not count as account entry.
        openAccount.tap()
        print("PASOFI_OPENED_ACCOUNT")
        // A configured service may offer the real Onesa sign-in entry, or an
        // explicit unavailable state. Neither is allowed to remain on a spinner.
        let expectedGate = app.descendants(matching: .any).matching(NSPredicate(
            format: "label CONTAINS[c] %@ OR value CONTAINS[c] %@ OR label CONTAINS[c] %@ OR value CONTAINS[c] %@ OR label CONTAINS[c] %@ OR value CONTAINS[c] %@ OR label CONTAINS[c] %@ OR value CONTAINS[c] %@ OR label CONTAINS[c] %@ OR value CONTAINS[c] %@",
            "Sign in", "Sign in",
            "Continue to PasoFi account on the web", "Continue to PasoFi account on the web",
            "Mobile account access is not enabled", "Mobile account access is not enabled",
            "did not respond in time", "did not respond in time",
            "configured PasoFi service could not be reached", "configured PasoFi service could not be reached"
        )).firstMatch
        let matched = expectedGate.waitForExistence(timeout: 22)
        let signIn = app.buttons.matching(NSPredicate(format: "label ==[c] %@", "Sign in")).firstMatch
        if matched {
            let status = expectedGate.label.lowercased() + " " + String(describing: expectedGate.value).lowercased()
            if signIn.exists {
                print("PASOFI_NATIVE_SIGN_IN_AVAILABLE")
            } else if status.contains("mobile account access is not enabled") {
                print("PASOFI_PUBLISHED_ACCOUNT_GATE_CONFIRMED")
            } else if status.contains("did not respond in time") {
                print("PASOFI_GATEWAY_TIMED_OUT")
            } else if status.contains("continue to pasofi account on the web") {
                print("PASOFI_WEB_ACCOUNT_FALLBACK")
            } else {
                print("PASOFI_GATEWAY_UNREACHABLE")
            }
        } else {
            // Preserve a screenshot without walking a stale accessibility tree.
            // The previous per-element snapshot could throw before reporting the
            // actual account-gate assertion.
            let attachment = XCTAttachment(screenshot: app.screenshot())
            attachment.name = "PasoFi guest account gate"
            attachment.lifetime = .keepAlways
            add(attachment)
            print("PASOFI_EXPECTED_GATE_MISSING foreground=" + String(app.state == .runningForeground) + " webview=" + String(app.webViews.firstMatch.exists))
            XCTFail("The installed account view did not display a disabled or unavailable account state")
        }
        #if PASOFI_REQUIRE_NATIVE_CONNECTION
        guard signIn.exists else {
            XCTFail("Strict native connection check requires the real in-app Sign in control; a disabled, unavailable or web fallback gate cannot qualify the connection")
            return
        }
        print("PASOFI_NATIVE_GUEST_CONNECTION_CONFIRMED; authentication, session persistence and wallet acceptance were not exercised.")
        #endif
        let connected = signIn.exists
        let back = app.buttons.matching(NSPredicate(format: "label CONTAINS[c] %@", "Back to PasoFi")).firstMatch
        guard back.exists else { XCTFail("Missing Back to PasoFi return control"); return }
        back.tap()
        guard openAccount.waitForExistence(timeout: 15) else { XCTFail("Home did not resume"); return }
        print("PASOFI_RETURNED_HOME")
        if connected { observePurchaseChoices(app) }
    }
}
