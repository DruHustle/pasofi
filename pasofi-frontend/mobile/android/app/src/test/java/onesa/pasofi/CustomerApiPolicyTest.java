package onesa.pasofi;

import static org.junit.Assert.*;
import java.util.Arrays;
import java.util.Collections;
import org.junit.Test;

public class CustomerApiPolicyTest {
    private static final String ID = "17c4d8af-3950-44e1-84a0-f8b4d38c0862";
    private static final String TOKEN = repeat('T', 43);
    private static final long NOW = 1_700_000_000_000L;
    private static final String COOKIE = "__Host-pamofi_session=" + TOKEN + "; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=2592000";
    private static String repeat(char character, int count) { char[] value = new char[count]; Arrays.fill(value, character); return new String(value); }
    private static CustomerApiPolicy.Options request(String method, String path) {
        String kind = path.endsWith("/pdf") || path.equals("/api/invoice-downloads") ? "pdf" : "json";
        return CustomerApiPolicy.parse(ID, path, method, null, null, kind);
    }
    private static void rejectsCookie(String cookie, CustomerApiPolicy.Options options, int status) {
        try { CustomerApiPolicy.cookieUpdate(Collections.singletonList(cookie), options, status, NOW); fail("Expected cookie rejection"); }
        catch (IllegalArgumentException expected) { assertEquals("invalid_cookie", expected.getMessage()); }
    }

    @Test public void acceptsOnlyTheExactAccountHandoffReturnIntent() {
        assertTrue(CustomerApiPolicy.isAccountHandoffReturn("android.intent.action.VIEW", "com.onesa.pasofi://account/handoff"));
        for (String[] invalid : new String[][]{
            {"android.intent.action.MAIN", "com.onesa.pasofi://account/handoff"},
            {"android.intent.action.VIEW", "com.onesa.pasofi://account/handoff?code=secret"},
            {"android.intent.action.VIEW", "com.onesa.pasofi://account/handoff#fragment"},
            {"android.intent.action.VIEW", "com.onesa.pasofi://account/other"},
            {"android.intent.action.VIEW", "https://pasofi.mobile.onesa.eu/#account"},
            {null, "com.onesa.pasofi://account/handoff"},
            {"android.intent.action.VIEW", null}
        }) assertFalse(CustomerApiPolicy.isAccountHandoffReturn(invalid[0], invalid[1]));
    }

    @Test public void aiHelpUsesExactGuestRoutesWithoutChangingOrdinaryDeadlinesOrCookieAuthority() {
        CustomerApiPolicy.Options chat = request("POST", "/api/help/chat");
        assertNotNull(chat); assertTrue(chat.publicRead()); assertFalse(chat.changesIdentity()); assertEquals(30, chat.timeoutSeconds());
        CustomerApiPolicy.Options availability = request("GET", "/api/help/chat/availability");
        assertNotNull(availability); assertTrue(availability.publicRead()); assertEquals(10, availability.timeoutSeconds());
        for (CustomerApiPolicy.Options ordinary : new CustomerApiPolicy.Options[]{request("GET", "/api/help"), request("GET", "/api/session"), request("POST", "/api/orders"), request("POST", "/api/agent-checkouts/preview")}) {
            assertEquals(10, ordinary.timeoutSeconds()); assertFalse(ordinary.helpChat());
        }
        for (String[] invalid : new String[][]{{"GET", "/api/help/chat"}, {"DELETE", "/api/help/chat"}, {"POST", "/api/help/chat/availability"},
            {"POST", "/api/help/chat/tools"}, {"POST", "/api/help/chat?model_id=other"}, {"GET", "/api/help/chat/availability?token=private"}}) assertNull(request(invalid[0], invalid[1]));
        assertNull(CustomerApiPolicy.parse(ID, "/api/help/chat", "POST", "{}", null, "pdf"));
        rejectsCookie(COOKIE, chat, 200); rejectsCookie(COOKIE, availability, 200);
    }

    @Test public void pinsOneCanonicalHttpsDnsOriginWithoutPathsOrCredentials() {
        assertTrue(CustomerApiPolicy.validOrigin("https://api.pasofi.test"));
        for (String value : new String[]{null, "", "http://api.pasofi.test", "https://api.pasofi.test/", "https://API.pasofi.test",
            "https://api.pasofi.test:443", "https://user:password@api.pasofi.test", "https://api.pasofi.test/api", "https://api.pasofi.test?q=1",
            "https://api.pasofi.test#fragment", "https://127.0.0.1", "https://[::1]", "https://api.local", "https://api.localhost", "https://api.pasofi.test\n"}) {
            assertFalse(String.valueOf(value), CustomerApiPolicy.validOrigin(value));
        }
    }

    @Test public void browserSignInUsesOnlyTheCompiledPublicOrigin() {
        assertEquals("https://pasofi.example.test/#account", CustomerApiPolicy.browserSignInUrl("https://pasofi.example.test"));
        for (String value : new String[]{null, "http://pasofi.example.test", "https://pasofi.example.test?code=private", "https://user@pasofi.example.test", "https://pasofi.example.test/#account", "https://127.0.0.1"}) assertNull(CustomerApiPolicy.browserSignInUrl(value));
        assertEquals("https://pasofi.example.test/native/onesa-callback.html", CustomerApiPolicy.signInReturnUrl("https://pasofi.example.test"));
        assertNull(CustomerApiPolicy.signInReturnUrl("http://pasofi.example.test"));
        assertNotNull(request("GET", "/api/onesa/availability"));
        assertNull(request("POST", "/api/onesa/availability"));
        assertNull(request("GET", "/api/onesa/availability?code=private"));
        assertNull(request("POST", "/api/onesa/complete"));
        assertTrue(request("POST", "/api/onesa/native-session").recovery());
        assertNull(request("GET", "/api/onesa/native-session"));
        assertNull(request("POST", "/api/onesa/native-session?token=invalid"));
        assertNotNull(request("POST", "/api/onesa/close-account"));
        assertFalse(request("POST", "/api/onesa/close-account").changesIdentity());
        assertNull(request("GET", "/api/onesa/close-account"));
        assertNotNull(request("POST", "/api/onesa/verification-email"));
        assertFalse(request("POST", "/api/onesa/verification-email").changesIdentity());
        assertNull(request("GET", "/api/onesa/verification-email"));
        assertNull(request("POST", "/api/onesa/verification-email?email=customer%40example.com"));
    }

    @Test public void agentOfferPreviewIsAnExactPublicPostWithoutStaffAuthority() {
        CustomerApiPolicy.Options preview = CustomerApiPolicy.parse(ID, "/api/agent-checkouts/preview", "POST",
            "{\"id\":\"" + ID + "\",\"code\":\"" + TOKEN + "\"}", null, "json");
        assertNotNull(preview);
        assertTrue(preview.publicRead());
        assertFalse(preview.changesIdentity());
        assertNull(request("GET", "/api/agent-checkouts/preview"));
        assertNull(request("DELETE", "/api/agent-checkouts/preview"));
        assertNull(request("POST", "/api/agent-checkouts/preview?code=" + TOKEN));
        assertNull(request("POST", "/api/staff/agent-checkouts"));
        assertNull(request("GET", "/api/staff/agent-checkouts/" + ID));
        assertNull(request("POST", "/api/agent-checkouts/" + ID));
    }

    @Test public void versionTwoPreservesPrivateRoutesPublicReadsAndExactQueryBounds() {
        for (String path : new String[]{"/api/v2/bundles", "/api/v2/access?limit=25&offset=0", "/api/v2/usage?view=activity&offset=0",
            "/api/v2/usage?entitlementIds=" + ID, "/api/v2/payments/methods?siteId=" + ID + "&bundleId=unlimited-day-v1",
            "/api/v2/orders?requestKey=" + repeat('R', 43), "/api/v2/orders/" + ID + "/status", "/api/v2/receipt-pairings/" + ID}) {
            CustomerApiPolicy.Options value = request("GET", path);
            assertNotNull(path, value); assertFalse(path, value.changesIdentity());
        }
        for (String path : new String[]{"/api/v2/orders", "/api/v2/agent-checkouts/preview", "/api/v2/receipt-pairings",
            "/api/v2/receipt-pairings/" + ID + "/cancel", "/api/v2/vouchers/redeem", "/api/v2/network/credentials",
            "/api/v2/orders/" + ID + "/checkout", "/api/v2/orders/" + ID + "/mock-payment", "/api/v2/orders/" + ID + "/expire-unused",
            "/api/v2/orders/" + ID + "/ecocash-code"}) {
            assertNotNull(path, request("POST", path)); assertNull(path, request("POST", path + "?customerId=" + ID));
        }
        assertTrue(request("GET", "/api/v2/bundles").publicRead());
        assertTrue(request("GET", "/api/v2/payments/methods").publicRead());
        assertTrue(request("POST", "/api/v2/agent-checkouts/preview").publicRead());
        assertFalse(request("GET", "/api/v2/access").publicRead());
        assertFalse(request("GET", "/api/v2/usage").publicRead());
        assertFalse(request("POST", "/api/v2/network/credentials").publicRead());
        for (String path : new String[]{"/api/v2/session", "/api/v2/recovery", "/api/v2/network/disconnect", "/api/v2/network/sites",
            "/api/v2/staff/sales", "/api/v2/admin/bundles", "/api/v2/internal/radius/grants", "/api/v2/orders/" + ID + "/demo-confirm",
            "/api/v2/access?limit=1&limit=2", "/api/v2/usage?view=activity&entitlementIds=" + ID,
            "/api/v2/usage?offset=1", "/api/v2/usage?customerId=" + ID, "/api/v2/orders?requestKey=short"}) {
            assertNull(path, request("GET", path)); assertNull(path, request("POST", path));
        }
        assertNotNull(request("POST", "/api/recovery"));
        assertNotNull(request("POST", "/api/network/disconnect"));
    }

    @Test public void acceptsOnlyTheCustomerWorkflowMethodsIncludingInvoices() {
        String[][] routes = {{"GET", "/api/capabilities"}, {"GET", "/api/bundles"}, {"GET", "/api/sites"}, {"GET", "/api/ended-bundle"}, {"GET", "/api/session"},
            {"POST", "/api/session"}, {"DELETE", "/api/session"}, {"GET", "/api/recovery/status"}, {"POST", "/api/recovery"},
            {"POST", "/api/recovery/setup"}, {"POST", "/api/recovery/rotate"}, {"POST", "/api/handoff"}, {"POST", "/api/handoff/redeem"},
            {"GET", "/api/orders"}, {"POST", "/api/orders"}, {"GET", "/api/orders/" + ID + "/status"}, {"POST", "/api/orders/" + ID + "/checkout"},
            {"POST", "/api/orders/" + ID + "/expire-unused"}, {"POST", "/api/orders/" + ID + "/ecocash-code"}, {"POST", "/api/vouchers/redeem"}, {"POST", "/api/receipt-pairings"},
            {"GET", "/api/receipt-pairings/" + ID}, {"POST", "/api/receipt-pairings/" + ID + "/cancel"}, {"GET", "/api/network/sites"},
            {"GET", "/api/network/session"}, {"POST", "/api/network/credentials"}, {"POST", "/api/network/disconnect"},
            {"GET", "/api/customer/invoices"}, {"GET", "/api/customer/invoices/" + ID}, {"GET", "/api/customer/invoices/" + ID + "/pdf"},
            {"POST", "/api/invoice-downloads"}};
        for (String[] route : routes) assertNotNull(route[0] + " " + route[1], request(route[0], route[1]));
        for (String[] route : new String[][]{{"HEAD", "/api/session"}, {"PUT", "/api/session"}, {"POST", "/api/bundles"}, {"POST", "/api/ended-bundle"}, {"GET", "/api/ended-bundle?customerId=" + ID},
            {"DELETE", "/api/orders"}, {"GET", "/api/recovery"}, {"GET", "/api/invoice-downloads"}}) assertNull(request(route[0], route[1]));
    }

    @Test public void rejectsStaffInternalRedirectAndTraversalTargetsBeforeNetworking() {
        for (String path : new String[]{"/api/staff/session", "/api/staff/invoices/" + ID + "/pdf", "/api/admin/routers", "/api/internal/v1/session",
            "/api/callbacks/stripe", "https://elsewhere.test/api/session", "//elsewhere.test/api/session", "/api/../api/session", "/api/%2e%2e/session",
            "/api/%73ession", "/api/session#fragment", "/api/session\\extra", "/api//session", "/api/session\n", "/api/session?__pamofi_path=session",
            "/api/session?path=session", "/api/gateway?__pamofi_path=session"}) assertNull(path, request("GET", path));
        assertNull(request("GET", "/api/session?"));
        assertNull(request("POST", "/api/orders/" + ID + "/demo-confirm"));
        assertNull(request("GET", "/api/orders/" + ID + "/ecocash-code"));
        assertNull(request("GET", "/api/staff/ecocash-payments"));
        assertNull(request("POST", "/api/staff/ecocash-payments/" + ID + "/confirm"));
        assertNull(request("POST", "/api/staff/login"));
        assertNull(request("POST", "/api/admin/routers/" + ID + "/changes"));
    }

    @Test public void boundsQueriesAndRefusesDuplicatesUnknownKeysAndMutationQueries() {
        for (String path : new String[]{"/api/access?limit=100&offset=1000000", "/api/usage?entitlementIds=" + ID + "%2C" + ID,
            "/api/orders?requestKey=" + repeat('R', 43), "/api/payments/methods?siteId=" + ID + "&bundleId=flex",
            "/api/customer/invoices?limit=25&offset=0&orderId=" + ID, "/api/customer/invoices?limit=100", "/api/help?q=How+do+I+connect%3F"}) assertNotNull(path, request("GET", path));
        for (String path : new String[]{"/api/access?limit=0", "/api/access?limit=101", "/api/customer/invoices?limit=101", "/api/access?offset=-1", "/api/access?offset=1000001",
            "/api/access?limit=1&limit=2", "/api/access?limit=1&%6cimit=2", "/api/access?customerId=" + ID, "/api/session?customerId=" + ID,
            "/api/orders?requestKey=short", "/api/usage?entitlementIds=wrong", "/api/help?q=bad%00value", "/api/help?q=%FF",
            "/api/help?q=" + repeat('x', 201), "/api/help?q=%q1"}) assertNull(path, request("GET", path));
        assertNull(request("POST", "/api/orders?requestKey=" + repeat('R', 43)));
    }

    @Test public void activityQueriesAreBoundedPrivateReadsWithoutClientSelectedOwnership() {
        for (String query : new String[]{"view=activity", "view=activity&limit=25", "view=activity&offset=0",
            "limit=100&view=activity&offset=1000000", "view=%61ctivity&limit=1&offset=0"}) {
            CustomerApiPolicy.Options value = request("GET", "/api/usage?" + query);
            assertNotNull(query, value);
            assertFalse(query, value.publicRead());
            assertFalse(query, value.changesIdentity());
        }
        for (String query : new String[]{"view=account", "view=guest", "view=", "view=Activity", "view=activity%00",
            "view=activity&view=activity", "view=activity&%76iew=activity", "limit=25", "offset=0", "limit=25&offset=0",
            "entitlementIds=" + ID + "&limit=1", "entitlementIds=" + ID + "&offset=0",
            "view=activity&entitlementIds=" + ID, "entitlementIds=" + ID + "&view=activity",
            "view=activity&limit=0", "view=activity&limit=101", "view=activity&limit=01", "view=activity&limit=-1",
            "view=activity&offset=-1", "view=activity&offset=1000001", "view=activity&offset=01",
            "view=activity&customerId=" + ID, "view=activity&scope=account", "view=activity&guest=true"}) {
            assertNull(query, request("GET", "/api/usage?" + query));
        }
        assertNotNull(request("GET", "/api/usage"));
        assertNotNull(request("GET", "/api/usage?entitlementIds=" + ID));
        assertNull(request("POST", "/api/usage?view=activity"));
    }

    @Test public void boundsRequestBodiesAndKeepsCreationRetryKeysOutOfJavascript() {
        assertNotNull(CustomerApiPolicy.parse(ID, "/api/orders", "POST", "{}", repeat('K', 43), "json"));
        assertNull(CustomerApiPolicy.parse(ID, "/api/session", "POST", null, repeat('K', 43), "json"));
        assertNull(CustomerApiPolicy.parse(ID, "/api/orders", "POST", "{}", "short", "json"));
        assertNull(CustomerApiPolicy.parse(ID, "/api/orders", "POST", "{}", repeat('K', 129), "json"));
        assertNull(CustomerApiPolicy.parse(ID, "/api/orders", "POST", repeat('x', 32769), null, "json"));
        assertNull(CustomerApiPolicy.parse(ID, "/api/orders", "POST", repeat('\u00e9', 16385), null, "json"));
        assertNull(CustomerApiPolicy.parse(ID, "/api/session", "GET", "{}", null, "json"));
        assertNull(CustomerApiPolicy.parse(ID, "/api/session", "DELETE", "{}", null, "json"));
        assertNull(CustomerApiPolicy.parse("not-a-uuid", "/api/session", "GET", null, null, "json"));
        assertNull(CustomerApiPolicy.parse(ID, "/api/customer/invoices/" + ID + "/pdf", "GET", null, null, "json"));
        assertNull(CustomerApiPolicy.parse(ID, "/api/session", "GET", null, null, "pdf"));
    }

    @Test public void customerCookieCanOnlyBeAcceptedAtTheMatchingSuccessfulIdentityTransition() {
        for (String path : new String[]{"/api/session", "/api/recovery", "/api/handoff/redeem"}) {
            CustomerApiPolicy.CookieUpdate value = CustomerApiPolicy.cookieUpdate(Collections.singletonList(COOKIE), request("POST", path), path.equals("/api/session") ? 201 : 200, NOW);
            assertEquals(TOKEN, value.token); assertEquals(NOW + 2_592_000_000L, value.expiresAt);
        }
        rejectsCookie(COOKIE, request("GET", "/api/session"), 200);
        rejectsCookie(COOKIE, request("GET", "/api/capabilities"), 200);
        rejectsCookie(COOKIE, request("POST", "/api/recovery"), 401);
        rejectsCookie(COOKIE, request("POST", "/api/handoff"), 200);
        rejectsCookie(COOKIE, request("DELETE", "/api/session"), 204);
        assertNull(CustomerApiPolicy.cookieUpdate(Collections.<String>emptyList(), request("GET", "/api/session"), 200, NOW));
    }

    @Test public void aVoucherCodeMayBringTheCustomerCookieOnItsTwoAddressesOnly() {
        for (String path : new String[]{"/api/vouchers/redeem", "/api/v2/vouchers/redeem"}) {
            CustomerApiPolicy.Options redeem = request("POST", path);
            assertTrue(redeem.redeemsVoucher()); assertFalse(redeem.changesIdentity()); assertFalse(redeem.publicRead());
            CustomerApiPolicy.CookieUpdate value = CustomerApiPolicy.cookieUpdate(Collections.singletonList(COOKIE), redeem, 200, NOW);
            assertEquals(TOKEN, value.token); assertEquals(NOW + 2_592_000_000L, value.expiresAt);
            assertNull(CustomerApiPolicy.cookieUpdate(Collections.<String>emptyList(), redeem, 200, NOW));
            for (int status : new int[]{201, 202, 401, 409, 503}) rejectsCookie(COOKIE, redeem, status);
            for (String cookie : new String[]{COOKIE.replace("__Host-pamofi_session", "__Host-pamofi_staff_session"), COOKIE + "; Domain=api.pasofi.test", COOKIE.replace("; HttpOnly", ""),
                COOKIE.replace("; Secure", ""), COOKIE.replace("2592000", "2592001"), COOKIE.replace(TOKEN, "short"), COOKIE.replace(TOKEN, "").replace("2592000", "0")}) rejectsCookie(cookie, redeem, 200);
            try { CustomerApiPolicy.cookieUpdate(Arrays.asList(COOKIE, COOKIE), redeem, 200, NOW); fail("Expected duplicate-cookie refusal"); }
            catch (IllegalArgumentException expected) { assertEquals("invalid_cookie", expected.getMessage()); }
            assertNull(CustomerApiPolicy.parse(ID, path, "GET", null, null, "json")); assertNull(CustomerApiPolicy.parse(ID, path, "DELETE", null, null, "json"));
            assertNull(CustomerApiPolicy.parse(ID, path + "?reopen=true", "POST", null, null, "json")); assertNull(CustomerApiPolicy.parse(ID, path + "/", "POST", null, null, "json"));
        }
        for (String path : new String[]{"/api/orders", "/api/v2/orders", "/api/receipt-pairings", "/api/v2/receipt-pairings", "/api/network/credentials", "/api/v2/network/credentials", "/api/network/disconnect",
            "/api/handoff", "/api/recovery/setup", "/api/onesa/close-account"}) { assertFalse(request("POST", path).redeemsVoucher()); rejectsCookie(COOKIE, request("POST", path), 200); }
        for (String path : new String[]{"/api/staff/vouchers/redeem", "/api/v3/vouchers/redeem", "/api/staff/session"}) assertNull(CustomerApiPolicy.parse(ID, path, "POST", null, null, "json"));
    }

    @Test public void rejectsForeignDuplicateCrossDomainInsecureAndOverscopedCookies() {
        CustomerApiPolicy.Options create = request("POST", "/api/session");
        for (String cookie : new String[]{COOKIE.replace("__Host-pamofi_session", "__Host-pamofi_staff_session"), COOKIE + "; Domain=api.pasofi.test",
            COOKIE.replace("Secure; ", ""), COOKIE.replace("HttpOnly; ", ""), COOKIE.replace("Path=/", "Path=/api"), COOKIE.replace("SameSite=Lax", "SameSite=None"),
            COOKIE + "; Path=/", COOKIE + "; Priority=High", COOKIE.replace(TOKEN, "invalid"), COOKIE.replace("2592000", "2592001"),
            COOKIE.replace("; Max-Age=2592000", ""), COOKIE.replace("2592000", "0"), COOKIE + "; Expires=not-a-date", COOKIE + "\r\n"}) rejectsCookie(cookie, create, 201);
        try { CustomerApiPolicy.cookieUpdate(Arrays.asList(COOKIE, COOKIE), create, 201, NOW); fail("Expected duplicate-cookie refusal"); }
        catch (IllegalArgumentException expected) { assertEquals("invalid_cookie", expected.getMessage()); }
    }

    @Test public void onlyConfirmedLogoutCanClearTheHostCookie() {
        String clear = "__Host-pamofi_session=; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=0";
        CustomerApiPolicy.Options logout = request("DELETE", "/api/session");
        CustomerApiPolicy.CookieUpdate value = CustomerApiPolicy.cookieUpdate(Collections.singletonList(clear), logout, 204, NOW);
        assertNull(value.token); assertEquals(0, value.expiresAt);
        String expiry = clear.replace("Max-Age=0", "Expires=Thu, 01 Jan 1970 00:00:00 GMT");
        assertNull(CustomerApiPolicy.cookieUpdate(Collections.singletonList(expiry), logout, 204, NOW).token);
        rejectsCookie(clear, logout, 401); rejectsCookie(clear, request("POST", "/api/session"), 201);
        rejectsCookie(clear.replace("session=", "session"), logout, 204);
        rejectsCookie(clear.replace("Max-Age=0", "Max-Age=3600"), logout, 204);
        rejectsCookie(clear.replace("Max-Age=0", "Expires=Thu, 01 Jan 2099 00:00:00 GMT"), logout, 204);
    }

    @Test public void retryAfterIsBoundedAndNeverAcceptsUntrustedHeaderContent() {
        assertEquals(20_000, CustomerApiPolicy.retryAfter("20", NOW));
        assertEquals(300_000, CustomerApiPolicy.retryAfter("999999999", NOW));
        for (String value : new String[]{null, "", "-1", "0", "not-a-date", "20\r\nSet-Cookie: synthetic", repeat('9', 65)}) assertEquals(0, CustomerApiPolicy.retryAfter(value, NOW));
    }

    @Test public void identityOperationsRequireTheirExactSuccessfulStatusBeforeChangingPrivateState() {
        assertTrue(CustomerApiPolicy.allowedStatus(request("POST", "/api/session"), 200));
        assertTrue(CustomerApiPolicy.allowedStatus(request("POST", "/api/session"), 201));
        assertFalse(CustomerApiPolicy.allowedStatus(request("POST", "/api/session"), 202));
        assertFalse(CustomerApiPolicy.allowedStatus(request("POST", "/api/recovery"), 201));
        assertFalse(CustomerApiPolicy.allowedStatus(request("POST", "/api/handoff/redeem"), 204));
        assertFalse(CustomerApiPolicy.allowedStatus(request("GET", "/api/session"), 204));
        assertTrue(CustomerApiPolicy.allowedStatus(request("DELETE", "/api/session"), 204));
        assertFalse(CustomerApiPolicy.allowedStatus(request("DELETE", "/api/session"), 200));
        assertFalse(CustomerApiPolicy.allowedStatus(request("GET", "/api/session"), 307));
        assertTrue(CustomerApiPolicy.allowedStatus(request("GET", "/api/session"), 401));
    }
}
