package onesa.pasofi;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;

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
    public void theHelpPageItselfCannotCauseAnotherReplacement() {
        String help = RouterLoginPages.helpFor("https://login.pasofi.mobile.onesa.eu/login", true, APP);
        assertTrue(help.endsWith(RouterLoginPages.HELP_PAGE));
        assertNull(RouterLoginPages.helpFor(help, true, APP));
    }
}
