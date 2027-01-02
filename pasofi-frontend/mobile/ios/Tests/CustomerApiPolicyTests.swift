import Foundation
import Security

@main
struct CustomerApiPolicyTests {
    static let id = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"
    static let other = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb"
    static let origin = "https://pasofi.example.test"
    static let now = Date(timeIntervalSince1970: 1_800_000_000)
    static let token = String(repeating: "A", count: 43)
    static let retry = String(repeating: "B", count: 43)
    static let cookie = "__Host-pamofi_session=" + token + "; Max-Age=2592000; Path=/; HttpOnly; Secure; SameSite=Lax"
    static var checks = 0

    static func check(_ condition: Bool, _ description: String) {
        precondition(condition, description); checks += 1
    }
    static func rejects(_ description: String, _ operation: () throws -> Void) {
        do { try operation(); preconditionFailure(description) } catch { checks += 1 }
    }
    static func request(_ path: String = "/api/session", _ method: String = "GET", type: String = "json", data: String? = nil, key: String? = nil) throws -> CustomerApiRequest {
        try CustomerApiPolicy.request(id: id, path: path, method: method, responseType: type, data: data, key: key)
    }
    static func main() throws {
        var accountReturnQueue = AccountHandoffReturnQueue()
        check(!accountReturnQueue.takePending(), "No cold-start account return is pending by default")
        accountReturnQueue.recordBeforePluginLoad()
        check(accountReturnQueue.takePending(), "Cold-start account return is retained until plugin load")
        check(!accountReturnQueue.takePending(), "Cold-start account return is delivered only once")

        check(CustomerApiPolicy.origin(origin) == origin, "Public HTTPS origin accepted")
        check(CustomerApiPolicy.privateStateAccess == kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly, "Private state can be saved on a locked phone and stays on this device")
        check(CustomerApiPolicy.storageFailure(errSecInteractionNotAllowed) == .storageLocked && CustomerApiFailure.storageLocked.rawValue == "native_session_storage_locked", "A locked phone is named as locked")
        for status in [errSecNotAvailable, errSecMissingEntitlement, errSecDiskFull, errSecDuplicateItem, errSecAuthFailed] { check(CustomerApiPolicy.storageFailure(status) == .storage, "Any other storage fault never blames the lock") }
        let helpChat = try request("/api/help/chat", "POST", data: "{\"message\":\"Help with a pending payment\"}")
        let helpAvailability = try request("/api/help/chat/availability")
        check(helpChat.isPublicRead && !helpChat.changesIdentity && helpChat.timeout == 30, "AI Help is a public guest operation with a chat-only deadline")
        check(helpAvailability.isPublicRead && helpAvailability.timeout == 10, "AI availability retains the ordinary public-read deadline")
        for ordinary in [try request("/api/help"), try request(), try request("/api/orders", "POST", data: "{}"), try request("/api/agent-checkouts/preview", "POST", data: "{}" )] {
            check(ordinary.timeout == 10 && !ordinary.isHelpChat, "Account, payment, FAQ and quote deadlines remain unchanged")
        }
        for (path, method) in [("/api/help/chat", "GET"), ("/api/help/chat", "DELETE"), ("/api/help/chat/availability", "POST"), ("/api/help/chat/tools", "POST"), ("/api/help/chat?model_id=other", "POST"), ("/api/help/chat/availability?token=private", "GET")] {
            rejects("AI Help cannot widen methods, authority or query scope") { _ = try request(path, method) }
        }
        rejects("AI Help cannot request a PDF") { _ = try request("/api/help/chat", "POST", type: "pdf", data: "{}") }
        check(CustomerApiPolicy.browserSignInURL(origin)?.absoluteString == origin + "/#account", "Only fixed public sign-in destination")
        let routers = ["https://login.pasofi.mobile.onesa.eu", "https://wifi.pasofi.mobile.onesa.eu"]
        let details = "fixture&name=x+y %", hidden = "test only/pass?#"
        let signIn = CustomerApiPolicy.routerSignIn(routers[0] + "/login", username: details, password: hidden, origins: routers)
        check(signIn?.url?.absoluteString == routers[0] + "/login" && signIn?.httpMethod == "POST", "Hotspot sign-in posts to the exact router page without details in its URL")
        check(signIn?.value(forHTTPHeaderField: "Content-Type") == "application/x-www-form-urlencoded", "Hotspot sign-in is an ordinary form")
        check(signIn?.httpBody.map { String(decoding: $0, as: UTF8.self) } == "username=fixture%26name%3Dx%2By%20%25&password=test%20only%2Fpass%3F%23&var=fixture%26name%3Dx%2By%20%25&session-id=test%20only%2Fpass%3F%23", "Hotspot details cannot add or alter form fields")
        for destination in [routers[0], routers[0] + "/login/", routers[0] + "/login?dst=x", routers[0] + "/login#x", routers[0] + ":8443/login", "http://login.pasofi.mobile.onesa.eu/login",
                            "https://login.pasofi.mobile.onesa.eu.evil.example/login", "https://user@login.pasofi.mobile.onesa.eu/login", "https://hotspot.pasofi.mobile.onesa.eu/login"] {
            check(CustomerApiPolicy.routerSignIn(destination, username: "u", password: "p", origins: routers) == nil, "Hotspot details never go to " + destination)
        }
        check(CustomerApiPolicy.routerSignIn(routers[0] + "/login", username: "u", password: "p", origins: []) == nil, "No compiled router means no native sign-in")
        check(CustomerApiPolicy.routerSignIn("http://router.example/login", username: "u", password: "p", origins: ["http://router.example"]) == nil, "An unsafe compiled router is ignored")
        for value in ["", "line\nbreak", String(repeating: "a", count: 257)] {
            check(CustomerApiPolicy.routerSignIn(routers[0] + "/login", username: value, password: "p", origins: routers) == nil && CustomerApiPolicy.routerSignIn(routers[0] + "/login", username: "u", password: value, origins: routers) == nil, "Malformed hotspot details are rejected")
        }
        for router: UInt32 in [0x0a4d0a01, 0xac100001, 0xac1ffffe, 0xc0a85801] { check(CustomerApiPolicy.answeredByRouter(router), "A private answer means a PasoFi router") }
        for other: UInt32 in [0x5c05aa8a, 0xac200001, 0x0b000001, 0x64400001, 0x7f000001, 0xa9fe0101, 0] { check(!CustomerApiPolicy.answeredByRouter(other), "Any other answer means no PasoFi Wi-Fi") }
        let nas = "0f8d7a52-8f9e-4c71-9b0b-3c2f6f1a2b3c"
        let links = "<a href=\"/connect#bundles?nas=\(nas)\">View bundles</a><a href=\"/connect#wifi?reconnect=1&amp;via=login.pasofi.mobile.onesa.eu&amp;nas=\(nas)\">Reconnect</a>"
        check(CustomerApiPolicy.hotspotId(in: links) == nas, "The router's own page names its hotspot")
        for none in ["", "?nas=", "?nas=\(nas.uppercased())", "?nas=\(nas)0", "xnas=\(nas)", links + "?nas=1f8d7a52-8f9e-4c71-9b0b-3c2f6f1a2b3c"] { check(CustomerApiPolicy.hotspotId(in: none) == nil, "A page that names no single hotspot is no answer") }
        let routerPage = URL(string: routers[0] + "/login")!
        check(CustomerApiPolicy.isRouterPage(URL(string: routers[0] + "/status")!, of: routerPage), "The router's own status page stays in the sheet")
        for outside in ["https://hotspot.pasofi.mobile.onesa.eu/connect", "http://login.pasofi.mobile.onesa.eu/status", "https://login.pasofi.mobile.onesa.eu:8443/status", "about:blank", "tel:+263000000000"] {
            check(!CustomerApiPolicy.isRouterPage(URL(string: outside)!, of: routerPage), "The sign-in sheet never opens " + outside)
        }
        _ = try request("/api/onesa/availability"); checks += 1
        rejects("Availability cannot mutate") { _ = try request("/api/onesa/availability", "POST") }
        rejects("Availability does not accept private query") { _ = try request("/api/onesa/availability?code=private") }
        _ = try request("/api/onesa/native-session","POST"); checks += 1
        rejects("Native session requires POST") { _ = try request("/api/onesa/native-session") }
        rejects("Native session never accepts credentials in the query") { _ = try request("/api/onesa/native-session?token=invalid","POST") }
        let closure = try request("/api/onesa/close-account", "POST", data: "{\"confirm\":\"delete-account\"}")
        check(!closure.changesIdentity && !closure.isPublicRead, "Account deletion sets no session; the following sign-out clears it")
        rejects("Account deletion requires POST") { _ = try request("/api/onesa/close-account") }
        let confirmation = try request("/api/onesa/verification-email", "POST", data: "{\"email\":\"customer@example.com\"}")
        check(!confirmation.changesIdentity && !confirmation.isPublicRead, "A new confirmation email changes no session")
        rejects("A new confirmation email requires POST") { _ = try request("/api/onesa/verification-email") }
        rejects("The address never enters a request URL") { _ = try request("/api/onesa/verification-email?email=customer%40example.com", "POST") }
        let preview = try request("/api/agent-checkouts/preview", "POST", data: "{\"id\":\"" + id + "\",\"code\":\"" + token + "\"}")
        check(preview.isPublicRead && !preview.changesIdentity, "Agent preview is a public quote read without customer or staff authority")
        rejects("Agent preview cannot use GET") { _ = try request("/api/agent-checkouts/preview") }
        rejects("Agent preview cannot use DELETE") { _ = try request("/api/agent-checkouts/preview", "DELETE") }
        rejects("Agent code cannot enter a request URL") { _ = try request("/api/agent-checkouts/preview?code=" + token, "POST") }
        rejects("Customer cannot create agent offers") { _ = try request("/api/staff/agent-checkouts", "POST", data: "{}") }
        rejects("Customer cannot read staff offer status") { _ = try request("/api/staff/agent-checkouts/" + id) }
        rejects("No wildcard customer agent route") { _ = try request("/api/agent-checkouts/" + id, "POST", data: "{}") }
        rejects("Native does not exchange browser OIDC credentials") { _ = try request("/api/onesa/complete", "POST") }
        for invalid in ["http://pasofi.example.test", "https://user@pasofi.example.test", "https://pasofi.example.test/", "https://pasofi.example.test/api", "https://pasofi.example.test:8443", "https://127.0.0.1", "https://pasofi.local", "https://sub.localhost", "https://pasofi.example.test?route=evil"] {
            check(CustomerApiPolicy.origin(invalid) == nil && CustomerApiPolicy.browserSignInURL(invalid) == nil, "Unexpected origin rejected")
        }
        for path in ["/api/capabilities", "/api/session", "/api/access?offset=0&limit=100", "/api/orders?requestKey=" + retry, "/api/payments/methods?siteId=" + id + "&bundleId=flex", "/api/usage?entitlementIds=" + id + "%2C" + other, "/api/customer/invoices?orderId=" + id + "&limit=1", "/api/customer/invoices?limit=100"] {
            _ = try request(path); checks += 1
        }
        for path in ["https://evil.example/api/session", "//evil.example/api/session", "/api/staff/session", "/api/admin/routers", "/api/customer/invoices/../staff", "/api/%73ession", "/api/session#fragment", "/api/session?path=staff/session", "/api/session?__pamofi_path=staff/session", "/api/access?offset=0&offset=1", "/api/access?limit=101", "/api/customer/invoices?limit=101", "/api/access?offset=1000001", "/api/usage?entitlementIds=" + id + ",", "/api/orders?requestKey=short", "/api/help?q=%00", "/api/help?q=%zz", "/api/session\n"] {
            rejects("Host/path/query escape rejected") { _ = try request(path) }
        }
        for query in ["view=activity", "view=activity&limit=25", "view=activity&offset=0", "limit=100&view=activity&offset=1000000", "view=%61ctivity&limit=1&offset=0"] {
            let activity = try request("/api/usage?" + query)
            check(!activity.isPublicRead && !activity.changesIdentity, "Activity remains a private read without client-selected ownership")
        }
        for query in ["view=account", "view=guest", "view=", "view=Activity", "view=activity%00", "view=activity&view=activity", "view=activity&%76iew=activity", "limit=25", "offset=0", "limit=25&offset=0", "entitlementIds=" + id + "&limit=1", "entitlementIds=" + id + "&offset=0", "view=activity&entitlementIds=" + id, "entitlementIds=" + id + "&view=activity", "view=activity&limit=0", "view=activity&limit=101", "view=activity&limit=01", "view=activity&limit=-1", "view=activity&offset=-1", "view=activity&offset=1000001", "view=activity&offset=01", "view=activity&customerId=" + id, "view=activity&scope=account", "view=activity&guest=true"] {
            rejects("Activity query cannot widen ownership, mix views or escape pagination bounds") { _ = try request("/api/usage?" + query) }
        }
        let bundleEnd = try request("/api/ended-bundle")
        check(!bundleEnd.isPublicRead && !bundleEnd.changesIdentity, "The used-up bundle remains a private read")
        rejects("The used-up bundle is read only") { _ = try request("/api/ended-bundle", "POST", data: "{}") }
        rejects("The used-up bundle takes no query") { _ = try request("/api/ended-bundle?customerId=" + id) }
        _ = try request("/api/usage"); checks += 1
        _ = try request("/api/usage?entitlementIds=" + id); checks += 1
        rejects("Activity is a read-only view") { _ = try request("/api/usage?view=activity", "POST") }
        rejects("Staff mutation rejected") { _ = try request("/api/staff/login", "POST", data: "{}") }
        rejects("Query on mutation rejected") { _ = try request("/api/session?x=y", "POST") }
        rejects("Native session key cannot enter from JavaScript") { _ = try request("/api/session", "POST", key: retry) }
        rejects("Method mismatch rejected") { _ = try request("/api/bundles", "DELETE") }
        rejects("JSON object required") { _ = try request("/api/orders", "POST", data: "[]") }
        rejects("JSON byte limit enforced") { _ = try request("/api/orders", "POST", data: "{\"v\":\"" + String(repeating: "x", count: CustomerApiPolicy.bodyLimit) + "\"}") }
        _ = try request("/api/orders", "POST", data: "{}", key: id); checks += 1
        _ = try request("/api/customer/invoices/" + id + "/pdf", type: "pdf"); checks += 1
        _ = try request("/api/invoice-downloads", "POST", type: "pdf", data: "{\"token\":\"synthetic\"}"); checks += 1
        rejects("PDF requested on JSON route rejected") { _ = try request("/api/session", type: "pdf") }
        rejects("Invoice PDF cannot be read as JSON") { _ = try request("/api/customer/invoices/" + id + "/pdf") }

        for path in ["/api/v2/bundles", "/api/v2/access?limit=25&offset=0", "/api/v2/usage?view=activity&offset=0",
                     "/api/v2/usage?entitlementIds=" + id, "/api/v2/payments/methods?siteId=" + id + "&bundleId=unlimited-day-v1",
                     "/api/v2/orders?requestKey=" + retry, "/api/v2/orders/" + id + "/status", "/api/v2/receipt-pairings/" + id] {
            let value = try request(path)
            check(!value.changesIdentity, "Versioned reads cannot change identity")
        }
        for path in ["/api/v2/orders", "/api/v2/agent-checkouts/preview", "/api/v2/receipt-pairings",
                     "/api/v2/receipt-pairings/" + id + "/cancel", "/api/v2/vouchers/redeem", "/api/v2/network/credentials",
                     "/api/v2/orders/" + id + "/checkout", "/api/v2/orders/" + id + "/mock-payment", "/api/v2/orders/" + id + "/expire-unused",
                     "/api/orders/" + id + "/ecocash-code", "/api/v2/orders/" + id + "/ecocash-code"] {
            _ = try request(path, "POST"); checks += 1
            rejects("No versioned mutation queries") { _ = try request(path + "?customerId=" + id, "POST") }
        }
        check(try request("/api/v2/bundles").isPublicRead, "Versioned catalogue remains public")
        check(try request("/api/v2/agent-checkouts/preview", "POST").isPublicRead, "Versioned agent preview remains public")
        for path in ["/api/payments/methods", "/api/v2/payments/methods"] {
            let methods = try request(path + "?siteId=" + id + "&bundleId=flex")
            check(methods.isPublicRead && !methods.changesIdentity, "Payment methods describe an offer, so they are read without the customer session")
        }
        for path in ["/api/v2/access", "/api/v2/usage", "/api/v2/orders"] {
            let value = try request(path)
            check(!value.isPublicRead, "Versioned private read retains cookie/owner fences")
        }
        for path in ["/api/v2/session", "/api/v2/recovery", "/api/v2/network/disconnect", "/api/v2/network/sites",
                     "/api/v2/staff/sales", "/api/v2/admin/bundles", "/api/v2/internal/radius/grants", "/api/v2/orders/" + id + "/demo-confirm",
                     "/api/v2/access?limit=1&limit=2", "/api/v2/usage?view=activity&entitlementIds=" + id,
                     "/api/v2/usage?offset=1", "/api/v2/usage?customerId=" + id, "/api/v2/orders?requestKey=short"] {
            rejects("Versioned path cannot broaden authority") { _ = try request(path) }
            rejects("Versioned path cannot broaden mutation authority") { _ = try request(path, "POST") }
        }
        _ = try request("/api/recovery", "POST"); checks += 1
        _ = try request("/api/network/disconnect", "POST"); checks += 1

        let parsed = try CustomerSessionCookie.parse(cookie, clearing: false, now: now)
        check(parsed.token == token && parsed.expiresAt == now.timeIntervalSince1970 + 2_592_000, "Cookie attributes and lifetime preserved")
        for invalid in [cookie + "; Domain=pasofi.example.test", cookie + "; Path=/", cookie.replacingOccurrences(of: "; HttpOnly", with: ""), cookie.replacingOccurrences(of: "Secure", with: "Secure=true"), cookie.replacingOccurrences(of: "Lax", with: "None"), cookie.replacingOccurrences(of: "2592000", with: "2592001"), cookie + ", __Host-pamofi_session=" + token] {
            rejects("Malformed or widened cookie rejected") { _ = try CustomerSessionCookie.parse(invalid, clearing: false, now: now) }
        }
        let clearCookie = "__Host-pamofi_session=; Path=/; HttpOnly; Secure; SameSite=Lax; Expires=Thu, 01 Jan 1970 00:00:00 GMT"
        check(try CustomerSessionCookie.parse(clearCookie, clearing: true, now: now).token == nil, "Only a clearing cookie clears session")
        rejects("Session token on logout rejected") { _ = try CustomerSessionCookie.parse(cookie, clearing: true, now: now) }

        let create = try request("/api/session", "POST")
        var pending = CustomerSessionState(origin: origin)
        pending.creationRetry = retry
        let restoredPending = try JSONDecoder().decode(CustomerSessionState.self, from: JSONEncoder().encode(pending))
        check(restoredPending.creationRetry == retry && restoredPending.token == nil, "Ambiguous create survives native state round-trip")
        try pending.accept(create, status: 201, body: ["customerId": id], cookie: cookie, now: now)
        check(pending.creationRetry == retry && pending.creationCustomerId == id, "Create response does not prematurely clear retry authority")
        var restored = try JSONDecoder().decode(CustomerSessionState.self, from: JSONEncoder().encode(pending))
        try restored.validate(expectedOrigin: origin)
        rejects("Origin partition cannot be changed") { try restored.validate(expectedOrigin: "https://other.example.test") }
        var wrongOwner = restored
        rejects("Confirmation from another customer is rejected") { try wrongOwner.accept(request(), status: 200, body: ["customerId": other], cookie: nil, now: now) }
        try restored.accept(request(), status: 200, body: ["customerId": id], cookie: nil, now: now)
        check(restored.creationRetry == nil && restored.creationCustomerId == nil && restored.token == token, "Confirmed GET clears only creation retry")
        var rejectedSession = pending
        try rejectedSession.accept(request(), status: 401, body: ["error": "onesa_sign_in_required"], cookie: nil, now: now)
        check(rejectedSession.token == token, "An expired Onesa session retains its account marker until explicit sign-out")
        try rejectedSession.accept(request(), status: 401, body: ["error": "not_authenticated"], cookie: nil, now: now)
        let rejectedRestart = try JSONDecoder().decode(CustomerSessionState.self, from: JSONEncoder().encode(rejectedSession))
        check(rejectedRestart.token == nil && rejectedRestart.expiresAt == nil && rejectedRestart.creationRetry == nil && rejectedRestart.creationCustomerId == nil,
              "Authoritative session rejection retires existing private authority across restart")
        var cannotRevive = rejectedRestart
        rejects("Restored server session cannot revive a retired native credential") {
            try cannotRevive.accept(request(), status: 200, body: ["customerId": id], cookie: nil, now: now)
        }
        try cannotRevive.accept(request("/api/handoff/redeem", "POST", data: "{}"), status: 200, body: ["customerId": id], cookie: cookie, now: now)
        check(cannotRevive.token == token, "Fresh explicit handoff can establish the same customer again")
        var unconfirmedCreation = CustomerSessionState(origin: origin)
        unconfirmedCreation.creationRetry = retry
        try unconfirmedCreation.accept(request(), status: 401, body: ["error": "not_authenticated"], cookie: nil, now: now)
        check(unconfirmedCreation.creationRetry == retry && unconfirmedCreation.token == nil,
              "A missing token does not discard an ambiguous account-creation retry")
        for (operation, status) in [(try request(), 503), (try request(), 403), (try request("/api/orders"), 401), (try request("/api/handoff/redeem", "POST", data: "{}"), 401)] {
            var preserved = pending
            try preserved.accept(operation, status: status, body: ["error": "unavailable_or_denied"], cookie: nil, now: now)
            check(preserved == pending, "Outages and unrelated denials preserve private authority")
        }
        var malformedRejection = pending
        rejects("Unexpected cookie on rejection cannot alter private authority") {
            try malformedRejection.accept(request(), status: 401, body: ["error": "not_authenticated"], cookie: cookie, now: now)
        }
        check(malformedRejection == pending, "Response validation still precedes credential retirement")
        var incomplete = CustomerSessionState(origin: origin)
        incomplete.creationRetry = retry
        rejects("Invalid body cannot adopt new cookie") { try incomplete.accept(create, status: 201, body: ["customerId": "invalid"], cookie: cookie, now: now) }
        check(incomplete.token == nil, "Invalid response leaves original candidate token absent")
        rejects("Commerce route cannot rotate cookie") { try restored.accept(request("/api/orders", "POST", data: "{}"), status: 201, body: [:], cookie: cookie, now: now) }
        rejects("Failed auth cannot rotate cookie") { try restored.accept(create, status: 409, body: ["error": "conflict"], cookie: cookie, now: now) }

        var expiredRetry = pending
        try expiredRetry.accept(create, status: 409, body: ["error": "other_conflict"], cookie: nil, now: now)
        check(expiredRetry.creationRetry == retry, "Unrelated409 keeps ambiguous retry")
        try expiredRetry.accept(create, status: 409, body: ["error": "session_retry_expired"], cookie: nil, now: now)
        check(expiredRetry.creationRetry == nil && expiredRetry.creationCustomerId == nil && expiredRetry.token == token, "Authoritative terminal retry clears key without creating an account")
        var recovery = pending
        rejects("Recovery success requires a new cookie") { try recovery.accept(request("/api/recovery", "POST", data: "{}"), status: 200, body: ["customerId": other], cookie: nil, now: now) }
        try recovery.accept(request("/api/recovery", "POST", data: "{}"), status: 200, body: ["customerId": other], cookie: cookie, now: now)
        check(recovery.creationRetry == nil && recovery.creationCustomerId == nil, "Explicit recovery clears abandoned creation state")

        let opening = "__Host-pamofi_session=" + String(repeating: "C", count: 43) + "; Max-Age=2592000; Path=/; HttpOnly; Secure; SameSite=Lax"
        for path in ["/api/vouchers/redeem", "/api/v2/vouchers/redeem"] {
            let redeem = try request(path, "POST", data: "{\"code\":\"ABCDEFGH23456789\",\"reopen\":true}")
            check(redeem.redeemsVoucher && !redeem.changesIdentity && !redeem.isPublicRead, "Redeeming is an ordinary private request until its answer opens another guest")
            var kept = pending
            try kept.accept(redeem, status: 200, body: ["entitlementId": id, "replayed": false, "customerId": id], cookie: nil, now: now)
            check(kept == pending, "A voucher redeemed for the guest who is here changes no private authority")
            var opened = pending
            try opened.accept(redeem, status: 200, body: ["entitlementId": id, "replayed": true, "customerId": other], cookie: opening, now: now)
            check(opened.token == String(repeating: "C", count: 43) && opened.expiresAt == now.timeIntervalSince1970 + 2_592_000, "A voucher code opens the guest who holds its bundle")
            check(opened.creationRetry == nil && opened.creationCustomerId == nil && !opened.logoutPending, "Opening that guest clears abandoned creation state")
            try opened.accept(request(), status: 200, body: ["customerId": other], cookie: nil, now: now)
            check(opened.token == String(repeating: "C", count: 43), "The next session read confirms the opened guest")
            let refusals: [(Int, [String: Any], String)] = [(200, ["entitlementId": id, "replayed": true], opening), (200, ["customerId": "invalid"], opening), (201, ["customerId": other], opening),
                (401, ["error": "not_authenticated"], opening), (409, ["error": "voucher_in_account", "customerId": other], opening), (200, ["customerId": other], clearCookie),
                (200, ["customerId": other], opening + "; Domain=pasofi.example.test"), (200, ["customerId": other], opening.replacingOccurrences(of: "__Host-pamofi_session", with: "__Host-pamofi_staff_session"))]
            for (status, body, cookie) in refusals {
                var refused = pending
                rejects("A voucher answer without a customer, success or one strict customer cookie opens nobody") { try refused.accept(redeem, status: status, body: body, cookie: cookie, now: now) }
                check(refused == pending, "A refused voucher answer leaves private authority as it was")
            }
            var leaving = pending
            leaving.logoutPending = true
            let beforeVoucher = leaving
            rejects("A voucher cannot replace a session that is being signed out") { try leaving.accept(redeem, status: 200, body: ["customerId": other], cookie: opening, now: now) }
            check(leaving == beforeVoucher, "A pending sign-out survives a late voucher answer")
        }
        for path in ["/api/orders", "/api/v2/orders", "/api/receipt-pairings", "/api/v2/receipt-pairings", "/api/network/credentials", "/api/v2/network/credentials", "/api/network/disconnect", "/api/handoff", "/api/recovery/setup", "/api/onesa/close-account"] {
            let operation = try request(path, "POST", data: "{}")
            var unchanged = pending
            check(!operation.redeemsVoucher, "Only the two voucher addresses redeem")
            rejects("No other address may bring a new session") { try unchanged.accept(operation, status: 200, body: ["customerId": other], cookie: opening, now: now) }
            check(unchanged == pending, "Another address leaves private authority as it was")
        }
        for (path, method) in [("/api/vouchers/redeem", "GET"), ("/api/v2/vouchers/redeem", "GET"), ("/api/vouchers/redeem", "DELETE"), ("/api/vouchers/redeem/", "POST"), ("/api/vouchers/redeem?reopen=true", "POST"),
                               ("/api/v3/vouchers/redeem", "POST"), ("/api/staff/vouchers/redeem", "POST"), ("/api/staff/session", "POST")] {
            rejects("The voucher address admits no other spelling, method or staff route") { _ = try request(path, method) }
        }

        var logout = pending
        logout.logoutPending = true
        let beforePublicHelp = logout
        try logout.accept(helpChat, status: 200, body: ["version": 1, "mode": "ai", "answer": "Reviewed guidance"], cookie: nil, now: now)
        check(logout == beforePublicHelp && helpChat.isPublicRead, "Public chat preserves private pending-logout authority")
        rejects("AI Help cannot establish or rotate an account cookie") { try logout.accept(helpChat, status: 200, body: [:], cookie: cookie, now: now) }
        let restart = try JSONDecoder().decode(CustomerSessionState.self, from: JSONEncoder().encode(logout))
        check(restart.shouldResumeLogout(try request()), "Restarted session read resumes prior logout")
        check(!restart.shouldResumeLogout(try request("/api/orders", "POST", data: "{}")), "Queued mutation cannot resume or bypass logout")
        let oneRetry = try request().resumingLogout()
        check(oneRetry.method == "DELETE" && oneRetry.path == "/api/session" && !restart.shouldResumeLogout(oneRetry), "Exactly one DELETE per session read, no recursive retry")
        try logout.accept(oneRetry, status: 503, body: ["error": "unavailable"], cookie: nil, now: now)
        check(logout.logoutPending && logout.creationRetry == retry && logout.token == token, "Ambiguous logout retains private revocation material")
        try logout.accept(oneRetry, status: 204, body: nil, cookie: clearCookie, now: now)
        check(!logout.logoutPending && logout.token == nil && logout.creationRetry == nil, "Confirmed logout clears all private authority")
        var noCookie = CustomerSessionState(origin: origin)
        noCookie.creationRetry = retry; noCookie.logoutPending = true
        try noCookie.accept(oneRetry, status: 204, body: nil, cookie: nil, now: now)
        check(noCookie.creationRetry == nil && !noCookie.logoutPending, "Confirmed204 clears even absent or revoked cookie state")
        check(CustomerApiPolicy.retryAfter("999999") == 300_000, "Retry delay remains bounded")
        check(CustomerApiPolicy.retryAfter("not a date") == nil, "Malformed retry metadata is ignored")
        print("PasoFi native customer policy: \(checks) checks passed (no device/storage/network qualification).")
    }
}
