package onesa.pasofi;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;

import java.net.InetAddress;
import org.junit.Test;

public class RouterLoginPagesTest {
    private static final String APP = "https://localhost";

    @Test
    public void aSignInPageThatCannotOpenLeadsToTheAppsOwnHelp() {
        for (String host : new String[] { "login", "wifi" })
            assertEquals("https://localhost/wifi-help.html", RouterLoginPages.helpFor("https://" + host + ".pasofi.mobile.onesa.eu/login", true, APP));
        assertEquals("https://localhost/wifi-help.html", RouterLoginPages.helpFor("https://LOGIN.pasofi.mobile.onesa.eu/login?dst=x", true, APP + "/"));
    }

    @Test
    public void otherFailuresNeverReplaceTheAppsPage() {
        assertNull(RouterLoginPages.helpFor("https://login.pasofi.mobile.onesa.eu/login", false, APP));
        assertNull(RouterLoginPages.helpFor("https://login.pasofi.mobile.onesa.eu/login", true, null));
        for (String other : new String[] { null, "", "not a url", APP + "/", APP + "/wifi-help.html", "https://api.pasofi.mobile.onesa.eu/api/orders",
            "https://js.stripe.com/", "http://login.pasofi.mobile.onesa.eu/login", "https://login.pasofi.mobile.onesa.eu.example.test/login",
            "https://user@login.pasofi.mobile.onesa.eu/login", "https://login.pasofi.mobile.onesa.eu:8443/login" }) {
            assertFalse(RouterLoginPages.matches(other));
            assertNull(RouterLoginPages.helpFor(other, true, APP));
        }
    }

    @Test
    public void onlyAPrivateAnswerMeansAPasoFiRouter() throws Exception {
        for (String router : new String[] { "10.77.10.1", "172.16.0.1", "172.31.255.254", "192.168.88.1" })
            assertTrue(router, RouterLoginPages.answeredByRouter(InetAddress.getByName(router)));
        for (String other : new String[] { "92.5.170.138", "172.32.0.1", "11.0.0.1", "100.64.0.1", "127.0.0.1", "169.254.1.1", "0.0.0.0", "fd00::1", "fec0::1", "::1" })
            assertFalse(other, RouterLoginPages.answeredByRouter(InetAddress.getByName(other)));
        assertFalse(RouterLoginPages.answeredByRouter(null));
        assertTrue(RouterLoginPages.matches("https://" + RouterLoginPages.SIGN_IN_HOST + "/login"));
    }

    @Test
    public void theRoutersOwnPageNamesItsHotspot() throws Exception {
        String nas = "0f8d7a52-8f9e-4c71-9b0b-3c2f6f1a2b3c", other = "1f8d7a52-8f9e-4c71-9b0b-3c2f6f1a2b3c";
        String links = "<a href=\"https://hotspot.pasofi.mobile.onesa.eu/connect#bundles?nas=" + nas + "\">View bundles</a>"
            + "<a href=\"https://hotspot.pasofi.mobile.onesa.eu/connect#wifi?reconnect=1&amp;via=login.pasofi.mobile.onesa.eu&amp;nas=" + nas + "\">Reconnect</a>";
        assertEquals(nas, RouterLoginPages.hotspotId(links));
        assertNull(RouterLoginPages.hotspotId(links + "<a href=\"/connect#voucher?nas=" + other + "\">"));
        for (String none : new String[] { null, "", "<form action=\"/login\">", "?nas=", "?nas=" + nas.toUpperCase(java.util.Locale.ROOT), "?nas=" + nas + "0", "xnas=" + nas })
            assertNull(none, RouterLoginPages.hotspotId(none));

        // The page is read as it is, through the router's own redirect, and never beyond a sensible size.
        try (java.net.ServerSocket router = new java.net.ServerSocket(0, 5, InetAddress.getByName("127.0.0.1"))) {
            Thread answers = new Thread(() -> { while (!router.isClosed()) try (java.net.Socket phone = router.accept()) { answer(phone, links); } catch (java.io.IOException closed) { /* The phone has read enough, or the test is over. */ } });
            answers.setDaemon(true); answers.start();
            String origin = "http://127.0.0.1:" + router.getLocalPort();
            assertEquals(nas, RouterLoginPages.hotspotId(PasoFiHotspotPlugin.read(origin + "/status")));
            assertTrue(PasoFiHotspotPlugin.read(origin + "/endless").length() < 32 * 1024);
            try { PasoFiHotspotPlugin.read(origin + "/missing"); org.junit.Assert.fail("A missing page is no answer"); } catch (java.io.IOException expected) { /* The customer chooses. */ }
        }
    }

    private static void answer(java.net.Socket phone, String page) throws java.io.IOException {
        java.io.BufferedReader asked = new java.io.BufferedReader(new java.io.InputStreamReader(phone.getInputStream(), "UTF-8"));
        String path = asked.readLine().split(" ")[1];
        for (String line; (line = asked.readLine()) != null && !line.isEmpty(); ) { /* The rest of the request says nothing here. */ }
        java.io.OutputStream reply = phone.getOutputStream();
        String head = path.equals("/status") ? "302 Found\r\nLocation: /login\r\nContent-Length: 0" : path.equals("/missing") ? "404 Not Found\r\nContent-Length: 0" : "200 OK";
        reply.write(("HTTP/1.1 " + head + "\r\nConnection: close\r\n\r\n" + (path.equals("/login") ? page : "")).getBytes("UTF-8"));
        if (path.equals("/endless")) for (int i = 0; i < 1000; i++) reply.write(new byte[4096]);
        reply.flush();
    }

    @Test
    public void theHelpPageItselfCannotCauseAnotherReplacement() {
        String help = RouterLoginPages.helpFor("https://login.pasofi.mobile.onesa.eu/login", true, APP);
        assertTrue(help.endsWith(RouterLoginPages.HELP_PAGE));
        assertNull(RouterLoginPages.helpFor(help, true, APP));
    }
}
