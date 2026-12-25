import XCTest

final class ConfiguredAccessTests: XCTestCase {
    override func setUpWithError() throws {
        continueAfterFailure = false
    }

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

    @MainActor private func capture(_ app: XCUIApplication, _ name: String) {
        let attachment = XCTAttachment(screenshot: app.screenshot())
        attachment.name = name
        attachment.lifetime = .keepAlways
        add(attachment)
    }

    @MainActor private func visible(_ target: XCUIElement, in app: XCUIApplication,
                                    allowNavigation: Bool = false, minimumY: CGFloat? = nil) -> Bool {
        guard target.exists else { return false }
        // WebKit can expose a clipped popup link with an invalid activation
        // point. Validate geometry before asking XCTest to resolve hittability.
        let frame = target.frame, viewport = app.frame
        guard !frame.isNull, !frame.isInfinite, frame.width > 0, frame.height > 0,
              frame.minX >= viewport.minX - 1, frame.maxX <= viewport.maxX + 1,
              frame.minY >= (minimumY ?? viewport.minY), frame.maxY <= viewport.maxY else { return false }
        let home = button(app, "Home")
        var bottom = viewport.maxY
        if !allowNavigation && home.exists {
            let homeFrame = home.frame
            if !homeFrame.isEmpty && !homeFrame.isInfinite && viewport.contains(homeFrame) && home.isHittable {
                bottom = homeFrame.minY - 8
            }
        }
        return frame.maxY <= bottom && target.isHittable
    }

    @MainActor private func show(_ target: XCUIElement, in app: XCUIApplication,
                                 towardTop: Bool = false, allowNavigation: Bool = false,
                                 attempts: Int = 12, minimumY: CGFloat? = nil) -> Bool {
        // Short, screen-relative drags avoid skipping a compact section entirely.
        for _ in 0..<attempts {
            if visible(target, in: app, allowNavigation: allowNavigation, minimumY: minimumY) { return true }
            let moveTowardTop = towardTop || (target.exists && target.frame.minY < (minimumY ?? app.frame.minY))
            let upper = app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.4))
            let lower = app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.72))
            if moveTowardTop { upper.press(forDuration: 0.05, thenDragTo: lower) }
            else { lower.press(forDuration: 0.05, thenDragTo: upper) }
            Thread.sleep(forTimeInterval: 0.25)
        }
        return visible(target, in: app, allowNavigation: allowNavigation, minimumY: minimumY)
    }

    @MainActor private func header(_ app: XCUIApplication, screen: String,
                                   baseline: [String: CGRect]? = nil) -> [String: CGRect]? {
        var frames: [String: CGRect] = [:]
        for label in ["PasoFi home", "Help", "My PasoFi"] {
            let control = button(app, label)
            guard control.waitForExistence(timeout: 3), visible(control, in: app), control.isEnabled else {
                capture(app, "Missing or clipped header - " + screen)
                XCTFail("The installed " + screen + " header lost an enabled, visible " + label + " control")
                return nil
            }
            frames[label] = control.frame
            if let expected = baseline?[label] {
                let actual = control.frame
                guard abs(actual.minX - expected.minX) <= 3,
                      abs(actual.minY - expected.minY) <= 3,
                      abs(actual.width - expected.width) <= 3,
                      abs(actual.height - expected.height) <= 3 else {
                    capture(app, "Changed header geometry - " + screen)
                    XCTFail("The installed \(screen) header differs from Home for \(label): expected \(expected), observed \(actual)")
                    return nil
                }
            }
        }
        guard let brand = frames["PasoFi home"], let help = frames["Help"], let account = frames["My PasoFi"],
              brand.maxX <= help.minX + 1, help.maxX <= account.minX + 1,
              brand.minY < app.frame.minY + app.frame.height / 3 else {
            capture(app, "Overlapping header - " + screen)
            XCTFail("The installed header controls overlap or are outside the top of the screen")
            return nil
        }
        capture(app, "PasoFi header - " + screen)
        print("PASOFI_NATIVE_HEADER_GEOMETRY_CONFIRMED screen=" + screen)
        return frames
    }

    @MainActor private func returnHome(_ app: XCUIApplication) -> Bool {
        let brand = button(app, "PasoFi home")
        guard show(brand, in: app, towardTop: true) else { XCTFail("The shared header cannot return to Home"); return false }
        brand.tap()
        guard button(app, "Browse bundles").waitForExistence(timeout: 10) else {
            XCTFail("The Home-specific Browse bundles control did not resume"); return false
        }
        return true
    }

    @MainActor private func compactAccountNavigation(_ app: XCUIApplication, heading: XCUIElement, screen: String) {
        for label in ["← Back to PasoFi", "Back to PasoFi", "My WiFi", "My account", "Recover"] {
            XCTAssertFalse(button(app, label).exists, "The installed " + screen + " screen must not retain the removed account-tool pill: " + label)
        }
        let authEntries = [button(app, "Sign in"), app.links.matching(NSPredicate(format: "label ==[c] %@", "Sign up")).firstMatch]
        for entry in authEntries where entry.exists {
            XCTAssertGreaterThanOrEqual(entry.frame.minY, heading.frame.maxY - 1,
                "Signed-out authentication belongs below the destination heading, not in a top tools row")
        }
        print("PASOFI_NATIVE_COMPACT_ACCOUNT_NAVIGATION_CONFIRMED screen=" + screen)
    }

    @MainActor private func observeHomeStory(_ app: XCUIApplication, baseline: [String: CGRect]) -> Bool {
        let photo = app.images.matching(NSPredicate(format: "label == %@",
            "Two adults working together on a laptop at a shared table")).firstMatch
        guard show(photo, in: app) else {
            capture(app, "Missing Home study image"); XCTFail("Home did not display the restored study image"); return false
        }
        capture(app, "PasoFi Home study image")
        let compare = button(app, "Compare bundles")
        guard show(compare, in: app) else { XCTFail("Home did not expose Compare bundles"); return false }
        let copy = app.staticTexts.matching(NSPredicate(format: "label == %@",
            "Study together, keep work moving, or catch up with someone you love. Choose the bundle that fits your day.")).firstMatch
        let headings = app.staticTexts.matching(NSPredicate(format: "label == %@", "More from every connection."))
        guard visible(copy, in: app), headings.allElementsBoundByIndex.contains(where: { visible($0, in: app) }) else {
            capture(app, "Missing Home study copy"); XCTFail("The restored Home study heading and copy were not visible"); return false
        }
        capture(app, "PasoFi Home study copy and Compare bundles")
        print("PASOFI_NATIVE_HOME_STUDY_SECTION_CONFIRMED; image, heading, full copy and Compare bundles were observed")
        compare.tap()
        guard button(app, "Help & FAQs").waitForExistence(timeout: 10),
              header(app, screen: "compare-bundles", baseline: baseline) != nil else {
            XCTFail("Compare bundles did not reach the full catalogue with the shared header"); return false
        }
        print("PASOFI_NATIVE_COMPARE_BUNDLES_NAVIGATION_CONFIRMED")
        return true
    }

    @MainActor private func cashBundleControl(_ app: XCUIApplication) -> XCUIElement? {
        let candidates = app.descendants(matching: .any).matching(NSPredicate(
            format: "label BEGINSWITH[c] %@", "Cash bundle")).allElementsBoundByIndex
        return candidates.filter {
            [.button, .popUpButton, .other].contains($0.elementType)
                && $0.exists && $0.isEnabled && $0.isHittable && $0.frame.height >= 30 && $0.frame.width >= 80
        }.min { $0.frame.width * $0.frame.height < $1.frame.width * $1.frame.height }
    }

    @MainActor private func observeCashPicker(_ app: XCUIApplication) -> Bool {
        guard let control = cashBundleControl(app) else {
            capture(app, "Cash bundle control accessibility")
            XCTFail("No enabled native Cash bundle control was exposed for read-only picker inspection"); return false
        }
        let selected = (control.value as? String ?? "") + "|" + control.label
        guard selected.lowercased().contains("flex") else {
            capture(app, "Cash bundle selection before picker")
            XCTFail("The native Cash bundle control did not expose the selected Flex value"); return false
        }
        control.tap()
        Thread.sleep(forTimeInterval: 0.5)
        capture(app, "PasoFi native bundle picker - no option selected")
        // The retained iOS picker exposes native buttons. Bind their accessibility
        // identities so property reads do not re-resolve an index in a later tree.
        let options = app.buttons.matching(NSPredicate(
            format: "label BEGINSWITH[c] %@ AND label CONTAINS[c] %@", "THREE", "WEEK")).allElementsBoundByAccessibilityElement
            .filter { $0.exists && $0.isEnabled && $0.isHittable && !$0.frame.isEmpty }
        let threeWeek = options.first
        if let row = threeWeek {
            print("PASOFI_NATIVE_THREE_WEEK_PICKER_ROW_OBSERVED width=\(row.frame.width) height=\(row.frame.height); screenshot requires visual review for one-line rendering")
        } else {
            print("PASOFI_NATIVE_BUNDLE_PICKER_UNQUALIFIED; Three Week was not visible in the opened picker")
        }
        var dismissed = false
        for label in ["Done", "Cancel"] {
            let close = button(app, label)
            if close.exists && close.isHittable { close.tap(); dismissed = true; break }
        }
        if !dismissed, let row = threeWeek {
            // iOS 26 exposes this select as a context menu. The retained device
            // screenshot showed that a status-bar corner tap does not dismiss it.
            // Use only the observed empty gap within the app's shared header,
            // outside the complete visible option list and all header controls.
            let brand = button(app, "PasoFi home"), help = button(app, "Help")
            let prefixes = ["Choose a bundle", "MINI", "FLEX", "WEEK", "FORTNIGHT", "THREE", "MONTH"]
            let menu = app.buttons.matching(NSCompoundPredicate(orPredicateWithSubpredicates:
                prefixes.map { NSPredicate(format: "label BEGINSWITH[c] %@", $0) }))
                .allElementsBoundByAccessibilityElement.filter { $0.exists && $0.isHittable && !$0.frame.isEmpty }
            let menuFrame = menu.reduce(CGRect.null) { $0.union($1.frame) }
            let left = brand.frame.maxX + 4, right = help.frame.minX - 4
            let top = max(brand.frame.minY, help.frame.minY) + 4
            let bottom = min(brand.frame.maxY, help.frame.maxY) - 4
            let gap = CGRect(x: left, y: top, width: right - left, height: bottom - top)
            if visible(brand, in: app), visible(help, in: app), menu.count >= 2,
                right - left >= 8, bottom - top >= 8, app.frame.contains(gap),
                !menuFrame.insetBy(dx: -12, dy: -12).intersects(gap),
                !row.frame.insetBy(dx: -12, dy: -12).intersects(gap) {
                app.coordinate(withNormalizedOffset: .zero).withOffset(CGVector(
                    dx: gap.midX - app.frame.minX, dy: gap.midY - app.frame.minY)).tap()
                dismissed = true
            }
        }
        Thread.sleep(forTimeInterval: 0.3)
        guard dismissed, let restored = cashBundleControl(app),
              (restored.value as? String ?? "") + "|" + restored.label == selected,
              !options.contains(where: { $0.exists && $0.isHittable }) else {
            capture(app, "Cash picker dismissal or selection changed")
            XCTFail("The opened bundle picker did not close with the original Flex selection intact"); return false
        }
        guard threeWeek != nil else {
            XCTFail("The native picker requires a retained visible Three Week row; a collapsed field or hidden wheel row is not acceptance")
            return false
        }
        print("PASOFI_NATIVE_BUNDLE_PICKER_SELECTION_UNCHANGED; no option, pairing or payment action was selected")
        return true
    }

    @MainActor private func observeCashLayout(_ app: XCUIApplication) -> Bool {
        let create = button(app, "Create private pairing code")
        guard show(create, in: app) else {
            capture(app, "Cash pairing action not visible")
            XCTFail("The cash pairing action could not be brought fully into view"); return false
        }
        let readyDeadline = Date().addingTimeInterval(12)
        while create.exists && !create.isEnabled && Date() < readyDeadline {
            Thread.sleep(forTimeInterval: 0.25)
        }
        guard create.isEnabled, create.frame.height >= 44,
              create.frame.minX > app.frame.minX, create.frame.maxX < app.frame.maxX else {
            capture(app, "Cash pairing action geometry")
            XCTFail("The cash pairing action is clipped, unavailable or smaller than a 44-point touch target"); return false
        }
        let label = app.staticTexts.matching(NSPredicate(format: "label ==[c] %@", "Cash bundle")).firstMatch
        guard label.exists, label.isHittable, abs(create.frame.minX - label.frame.minX) <= 3 else {
            capture(app, "Cash field and action alignment")
            XCTFail("The pairing action does not align with the cash bundle field"); return false
        }
        capture(app, "PasoFi cash pairing action spacing - untouched")
        print("PASOFI_NATIVE_PAIRING_ACTION_LAYOUT_OBSERVED height=\(create.frame.height) labelGap=\(create.frame.minY - label.frame.maxY); no pairing action was tapped")
        return observeCashPicker(app)
    }

    @MainActor private func openOnlinePanel(_ app: XCUIApplication, online: XCUIElement,
                                            baseline: [String: CGRect]) -> Bool {
        let checkout = text(app, "Checkout", exact: true)
        let cash = text(app, "Buy with an agent", exact: true)
        // A WebKit control clipped by the sticky header can still report isHittable.
        let belowHeader = (baseline.values.map { $0.maxY }.max() ?? app.frame.minY) + 24
        for attempt in 0..<2 {
            if checkout.exists { return true }
            guard cash.exists, online.isEnabled, show(online, in: app, attempts: 8, minimumY: belowHeader) else {
                capture(app, "Cash and online navigation before selection")
                XCTFail("The cash panel did not expose a fully visible Online payment tab below the header")
                return false
            }
            // Only the navigation tab is tapped. No order or payment control is operated.
            online.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5)).tap()
            if checkout.waitForExistence(timeout: 5) { return true }
            if attempt == 0 && cash.exists { continue }
            break
        }
        capture(app, "Online payment navigation did not reveal Checkout")
        XCTFail("The Online payment tab did not open the Checkout panel after a bounded navigation retry")
        return false
    }

    @MainActor private func observePurchaseChoices(_ app: XCUIApplication, baseline: [String: CGRect]) {
        let bundles = button(app, "Bundles")
        guard bundles.waitForExistence(timeout: 15) else { XCTFail("Home did not offer Bundles"); return }
        bundles.tap()
        var deadline = Date().addingTimeInterval(55)
        var retried = false, opened = false, selectedOnline = false
        var checkedPurchaseHeader = false, inspectedCash = false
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
                let buy = button(app, "Buy 5 GB for 7 days")
                if buy.exists && buy.isEnabled && buy.isHittable {
                    buy.tap(); opened = true; scrollStep = 0
                    deadline = Date().addingTimeInterval(55)
                    print("PASOFI_NATIVE_FLEX_SELECTED; no checkout was submitted")
                    continue
                }
                reveal(buy, in: app, step: &scrollStep)
            } else {
                if !checkedPurchaseHeader {
                    guard button(app, "Back to bundles").exists else {
                        Thread.sleep(forTimeInterval: 0.5); continue
                    }
                    guard header(app, screen: "flex-entry", baseline: baseline) != nil else { return }
                    checkedPurchaseHeader = true
                }
                if !inspectedCash && button(app, "Create private pairing code").exists {
                    guard observeCashLayout(app), show(button(app, "PasoFi home"), in: app, towardTop: true) else { return }
                    app.swipeDown() // A visible non-sticky header may still be partly scrolled.
                    Thread.sleep(forTimeInterval: 0.25)
                    guard header(app, screen: "flex-cash", baseline: baseline) != nil else { return }
                    inspectedCash = true; scrollStep = 0
                    deadline = Date().addingTimeInterval(55)
                    continue
                }
                let online = button(app, "Online payment")
                if !selectedOnline && online.exists {
                    if button(app, "Cash with an agent").exists {
                        print("PASOFI_NATIVE_CASH_AND_ONLINE_CHOICES_CONFIRMED")
                    }
                    guard openOnlinePanel(app, online: online, baseline: baseline) else { return }
                    selectedOnline = true; scrollStep = 0
                    deadline = Date().addingTimeInterval(55)
                    guard header(app, screen: "flex-online", baseline: baseline) != nil else { return }
                    print("PASOFI_NATIVE_ONLINE_CHECKOUT_PANEL_CONFIRMED")
                    continue
                }
                if text(app, "Online checkout is not enabled here").exists {
                    print("PASOFI_NATIVE_ONLINE_CHECKOUT_DISABLED; no card eligibility was established")
                    return
                }
                if !selectedOnline && !online.exists && text(app, "Cash bundle").exists {
                    print("PASOFI_NATIVE_CASH_CHOICES_ONLY; no card eligibility was established")
                    return
                }
                if text(app, "Loading available bundles and locations").exists || text(app, "Checking payment methods").exists {
                    Thread.sleep(forTimeInterval: 0.5)
                    continue
                }
                let card = text(app, "Card", exact: true)
                // The app enables this button only after the service has offered
                // a method that accepts the bundle's price. It is never pressed.
                let pay = app.buttons.matching(NSPredicate(format: "label BEGINSWITH[c] %@", "Continue to pay ")).firstMatch
                if card.exists && card.isHittable && pay.exists && pay.isEnabled {
                    print("PASOFI_NATIVE_FLEX_CARD_ELIGIBILITY_CONFIRMED; the offered card method is visible and accepts this bundle; no order, pairing, payment or wallet authorization was attempted.")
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
        if selectedOnline {
            XCTFail("The Checkout panel did not expose the offered card method and a ready pay button")
        } else if opened {
            XCTFail("The selected bundle did not expose an available purchase path")
        } else {
            XCTFail("The installed app did not expose the published bundle after at most one offered catalogue retry")
        }
    }

    @MainActor func testConfiguredAccountEntry() throws {
        let app = XCUIApplication(bundleIdentifier: "onesa.pasofi")
        // Start from a known navigation state, as the independent installed
        // navigation and sign-in tests do. A foreground WebView may still be
        // on a previous route even when the shared header is visible.
        app.launch()
        guard returnHome(app) else { return }
        print("PASOFI_RELEASE_FOREGROUND")
        let openAccount = button(app, "My PasoFi")
        guard openAccount.waitForExistence(timeout: 40),
              show(openAccount, in: app, towardTop: true), openAccount.isEnabled else {
            capture(app, "Configured Home account entry unavailable")
            XCTFail("The configured home did not offer an enabled, visible My PasoFi")
            return
        }
        guard let baseline = header(app, screen: "home") else { return }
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
        guard header(app, screen: "my-pasofi", baseline: baseline) != nil else { return }
        #if PASOFI_REQUIRE_NATIVE_CONNECTION
        guard signIn.exists else {
            XCTFail("Strict native connection check requires the real in-app Sign in control; a disabled, unavailable or web fallback gate cannot qualify the connection")
            return
        }
        print("PASOFI_NATIVE_GUEST_CONNECTION_CONFIRMED; authentication, session persistence and wallet acceptance were not exercised.")
        #endif
        let connected = signIn.exists
        guard returnHome(app) else { return }
        print("PASOFI_RETURNED_HOME")
        if connected { observePurchaseChoices(app, baseline: baseline) }
    }

    @MainActor func testInstalledOnesaSignInLaunch() throws {
        let app = XCUIApplication(bundleIdentifier: "onesa.pasofi")
        app.launch()
        guard returnHome(app) else { return }
        let account = button(app, "My PasoFi")
        guard show(account, in: app, towardTop: true) else {
            XCTFail("The installed app did not offer My PasoFi")
            return
        }
        account.tap()
        let signIn = button(app, "Sign in")
        guard signIn.waitForExistence(timeout: 25) else {
            #if PASOFI_REQUIRE_NATIVE_CONNECTION
            XCTFail("The published native account did not offer Sign in")
            return
            #else
            throw XCTSkip("The public native sign-in entry is unavailable on this simulator")
            #endif
        }
        guard show(signIn, in: app) else { XCTFail("The account Sign in control could not be tapped"); return }
        signIn.tap()
        let modalReady = text(app, "PasoFi will reopen this screen when you sign in.", exact: true)
        guard modalReady.waitForExistence(timeout: 20), show(signIn, in: app), signIn.isEnabled else {
            capture(app, "PasoFi sign-in modal did not become ready")
            XCTFail("The installed sign-in modal did not offer its enabled Sign in control")
            return
        }
        signIn.tap()

        let springboard = XCUIApplication(bundleIdentifier: "com.apple.springboard")
        let authSheet = XCUIApplication(bundleIdentifier: "com.apple.SafariViewService")
        let safari = XCUIApplication(bundleIdentifier: "com.apple.mobilesafari")
        let issuer = "auth.onesa.eu"
        // The configured simulator product is named App in Apple's system
        // dialog. A distributed product can display its PasoFi name instead.
        let consent = NSPredicate(format: "label MATCHES[c] %@",
            #"^[“"]?(?:PasoFi|App)[”"]?\s+Wants\s+to\s+Use\s+[“"]?auth[.]onesa[.]eu[”"]?\s+to\s+Sign\s+In$"#)
        let issuerAddress = NSPredicate(format: "label ==[c] %@ OR value ==[c] %@", issuer, issuer)
        let fallback = app.links.matching(NSPredicate(format: "label ==[c] %@", "Open PasoFi on the web")).firstMatch
        let failure = text(app, "The sign-in page could not be opened.", exact: true)
        let cancelled = text(app, "Sign-in cancelled.", exact: true)

        func observeCancellation() {
            guard cancelled.waitForExistence(timeout: 12), modalReady.exists, visible(signIn, in: app),
                  signIn.isEnabled, !fallback.exists, !failure.exists else {
                capture(app, "PasoFi sign-in cancellation did not return to a retryable screen")
                XCTFail("Cancelling the iOS auth sheet did not restore the enabled PasoFi sign-in control")
                return
            }
            capture(app, "PasoFi sign-in after the Onesa sheet was dismissed")
            print("PASOFI_NATIVE_ONESA_CANCELLATION_CONFIRMED; the installed app can retry sign-in.")
        }

        let deadline = Date().addingTimeInterval(30)
        repeat {
            // The system consent prompt can belong to SpringBoard or the app.
            // Its exact issuer and two actions distinguish it from a web fallback.
            for owner in [app, springboard] {
                let prompt = owner.staticTexts.matching(consent).firstMatch
                guard prompt.exists else { continue }
                let cancel = button(owner, "Cancel")
                let allow = button(owner, "Continue")
                guard cancel.exists && allow.exists && cancel.isHittable else { continue }
                capture(app, "Onesa system consent for auth.onesa.eu before authentication")
                cancel.tap()
                print("PASOFI_NATIVE_ONESA_ISSUER_CONSENT_OBSERVED host=auth.onesa.eu; consent dismissed without signing in.")
                observeCancellation()
                return
            }
            // The embedded auth sheet may have a foreground accessibility owner
            // distinct from the app. Require issuer chrome plus a hosted form.
            for owner in [safari, authSheet, app] where owner.state == .runningForeground {
                let address = owner.descendants(matching: .any).matching(issuerAddress).firstMatch
                guard address.exists else { continue }
                let fields = owner.webViews.firstMatch
                guard fields.exists,
                      fields.textFields.matching(NSPredicate(format: "label ==[c] %@ OR label ==[c] %@", "Email address", "Email")).firstMatch.exists
                        || fields.secureTextFields.firstMatch.exists else { continue }
                capture(owner, "Onesa issuer form before entering credentials")
                print("PASOFI_NATIVE_ONESA_ISSUER_FORM_OBSERVED host=auth.onesa.eu; no credentials entered or submitted.")
                guard let close = ["Cancel", "Done"].map({ button(owner, $0) })
                    .first(where: { $0.exists && $0.isHittable }) else {
                    XCTFail("The iOS authentication sheet did not expose a dismissal control")
                    return
                }
                close.tap()
                observeCancellation()
                return
            }
            if app.state == .runningForeground && failure.exists && fallback.exists && fallback.isHittable {
                capture(app, "PasoFi web fallback after native sign-in launch failure")
                print("PASOFI_NATIVE_ONESA_WEB_FALLBACK_OBSERVED; native issuer launch was not observed.")
                #if PASOFI_REQUIRE_NATIVE_CONNECTION
                XCTFail("The installed PasoFi app fell back to the web instead of opening native Onesa sign-in")
                return
                #else
                throw XCTSkip("The expected web fallback is visible. This simulator has not qualified native issuer launch.")
                #endif
            }
            if app.state == .runningForeground && cancelled.exists {
                capture(app, "iOS cancelled authentication before the Onesa issuer was observed")
                XCTFail("The iOS authentication session cancelled before the test could observe auth.onesa.eu")
                return
            }
            RunLoop.current.run(until: Date().addingTimeInterval(0.3))
        } while Date() < deadline

        capture(app, "PasoFi sign-in launch remained unqualified")
        XCTFail("Tapping enabled Sign in did not show the exact issuer consent, its hosted form, or the labelled web fallback")
    }

    @MainActor func testHomeAndAccountNavigationLayout() throws {
        let app = XCUIApplication(bundleIdentifier: "onesa.pasofi")
        app.launch()
        guard returnHome(app), let baseline = header(app, screen: "navigation-home") else { return }
        let destinations = [
            ("History", "Your activity", "history"),
            ("Account", "Your account", "account"),
            ("Redeem voucher", "Redeem a voucher", "voucher"),
            ("Check usage", "Your internet", "usage")
        ]
        for (label, heading, screen) in destinations {
            let entry = button(app, label)
            guard show(entry, in: app, allowNavigation: label == "History" || label == "Account") else {
                XCTFail("Home did not expose " + label); return
            }
            entry.tap()
            let title = app.staticTexts.matching(NSPredicate(format: "label ==[c] %@", heading)).firstMatch
            let contentReady = title.waitForExistence(timeout: 22)
            guard header(app, screen: screen, baseline: baseline) != nil else { return }
            if contentReady {
                if screen == "history" || screen == "account" {
                    compactAccountNavigation(app, heading: title, screen: screen)
                }
                print("PASOFI_NATIVE_ACCOUNT_DESTINATION_CONFIRMED screen=" + screen + "; navigation only")
            } else {
                print("PASOFI_NATIVE_ACCOUNT_DESTINATION_UNQUALIFIED screen=" + screen + "; requested content was not observed")
                #if PASOFI_REQUIRE_NATIVE_CONNECTION
                XCTFail("The requested account destination did not load on the required native connection")
                return
                #endif
            }
            guard returnHome(app) else { return }
        }
        XCTAssertFalse(app.staticTexts.matching(NSPredicate(format: "label ==[c] %@", "Find Wi-Fi")).firstMatch.exists, "Home must not retain the old inline location list")
        let locationsEntry = button(app, "Hotspot locations")
        guard show(locationsEntry, in: app) else { XCTFail("Home did not expose Hotspot locations"); return }
        locationsEntry.tap()
        let hubHeading = app.staticTexts.matching(NSPredicate(format: "label ==[c] %@", "Hotspot locations")).firstMatch
        guard hubHeading.waitForExistence(timeout: 10), header(app, screen: "locations-hub", baseline: baseline) != nil else {
            XCTFail("The Hotspot locations shortcut did not open its map hub"); return
        }
        for name in ["Kuwadzana", "Lawfield Farm"] {
            let pin = button(app, name)
            guard pin.waitForExistence(timeout: 10), show(pin, in: app) else { XCTFail("The hotspot map lacks its selectable pin: " + name); return }
        }
        for (name, copyLabel, confirmation) in [("Kuwadzana", "Copy Address for Kuwadzana", "Address copied."), ("Lawfield Farm", "Copy Address for Lawfield Farm (map link)", "Map link copied.")] {
            let contact = app.links.matching(NSPredicate(format: "label ==[c] %@", "Contact Agent on WhatsApp")).firstMatch
            let directions = app.links.matching(NSPredicate(format: "label ==[c] %@", "Get Directions to " + name)).firstMatch
            let copy = button(app, copyLabel)
            guard !contact.exists, !directions.exists, !copy.exists else { XCTFail("Location actions must stay inside a selected map pin popup: " + name); return }
            let pin = button(app, name)
            guard show(pin, in: app) else { XCTFail("The hotspot pin is not selectable: " + name); return }
            pin.tap()
            let title = app.staticTexts.matching(NSPredicate(format: "label ==[c] %@", name)).firstMatch
            guard title.waitForExistence(timeout: 5), contact.waitForExistence(timeout: 5), show(contact, in: app) else {
                XCTFail("The selected pin did not open its location heading and Contact Agent action: " + name); return
            }
            guard copy.waitForExistence(timeout: 5), show(copy, in: app) else { XCTFail("The selected pin lacks its labelled copy action: " + name); return }
            guard directions.waitForExistence(timeout: 5), show(directions, in: app),
                  visible(contact, in: app), visible(copy, in: app),
                  contact.frame.maxY <= copy.frame.minY, copy.frame.maxY <= directions.frame.minY else {
                capture(app, "Missing or unordered location action rows - " + name)
                XCTFail("The selected pin must show Contact Agent, Copy Address and Get Directions in three ordered rows: " + name); return
            }
            copy.tap()
            guard text(app, confirmation, exact: true).waitForExistence(timeout: 8) else {
                let manualCopy = text(app, "Copy could not complete. Select the text above and copy it.", exact: true)
                capture(app, "PasoFi location copy after one tap - " + name)
                if manualCopy.exists {
                    XCTFail("The native clipboard did not confirm the copy. The manual fallback appeared for " + name)
                } else {
                    XCTFail("The location copy action did not show success or a manual fallback for " + name)
                }
                return
            }
            capture(app, "PasoFi selected map pin - " + name)
            let close = button(app, "Close popup")
            guard close.waitForExistence(timeout: 5), show(close, in: app) else { XCTFail("The selected location popup lacks its close control: " + name); return }
            close.tap()
            guard close.waitForNonExistence(timeout: 5), contact.waitForNonExistence(timeout: 5), copy.waitForNonExistence(timeout: 5), directions.waitForNonExistence(timeout: 5) else {
                XCTFail("Close popup did not close the selected location: " + name); return
            }
            if name == "Kuwadzana" {
                // Closing preserves the map position; widen the view before selecting the other pin.
                let zoomOut = button(app, "Zoom out")
                guard zoomOut.waitForExistence(timeout: 5), show(zoomOut, in: app) else { XCTFail("The hotspot map lacks a visible Zoom out control"); return }
                zoomOut.tap()
            }
        }
        capture(app, "PasoFi map - no location selected")
        print("PASOFI_NATIVE_PUBLIC_LOCATIONS_CONFIRMED; named map pins, ordered Contact Agent/Copy Address/Get Directions rows and public address/map-link copy observed; no contact, direction, geolocation or online-status check performed")
        guard returnHome(app) else { return }
        button(app, "Help").tap()
        let helpChat = app.links.matching(NSPredicate(format: "label ==[c] %@", "Chat on WhatsApp")).firstMatch
        guard helpChat.waitForExistence(timeout: 5), show(helpChat, in: app) else { XCTFail("Help did not expose Chat on WhatsApp"); return }
        capture(app, "PasoFi Help WhatsApp action - unopened")
        let helpLocations = button(app, "Find Wi-Fi locations")
        guard show(helpLocations, in: app) else { XCTFail("Help did not expose Find Wi-Fi locations"); return }
        helpLocations.tap()
        let locationHeading = app.staticTexts.matching(NSPredicate(format: "label ==[c] %@", "Hotspot locations")).firstMatch
        guard locationHeading.waitForExistence(timeout: 10),
              header(app, screen: "help-locations", baseline: baseline) != nil else {
            XCTFail("Help did not return to the public hotspot map"); return
        }
        print("PASOFI_NATIVE_HELP_LOCATIONS_NAVIGATION_CONFIRMED")
        guard returnHome(app), observeHomeStory(app, baseline: baseline) else { return }
    }
}
