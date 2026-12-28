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
    public void theHelpPageItselfCannotCauseAnotherReplacement() {
        String help = RouterLoginPages.helpFor("https://login.pasofi.mobile.onesa.eu/login", true, APP);
        assertTrue(help.endsWith(RouterLoginPages.HELP_PAGE));
        assertNull(RouterLoginPages.helpFor(help, true, APP));
    }
}
