package onesa.pasofi;

import java.net.Inet4Address;
import java.net.InetAddress;
import java.net.URI;
import java.util.Arrays;
import java.util.List;

/** Knows the routers' sign-in names: whether this phone is at a hotspot, and when a page that did not open is replaced by the app's own help. */
final class RouterLoginPages {
    /** Bundled page; it needs no network and only leads back into the app. */
    static final String HELP_PAGE = "/wifi-help.html";
    // These names also answer on the public internet, with another certificate.
    private static final List<String> HOSTS = Arrays.asList("login.pasofi.mobile.onesa.eu", "wifi.pasofi.mobile.onesa.eu");

    /** The name every PasoFi router answers itself. */
    static final String SIGN_IN_HOST = HOSTS.get(0);

    private RouterLoginPages() {}

    /** Only a PasoFi router answers its sign-in name with a private address. */
    static boolean answeredByRouter(InetAddress address) {
        return address instanceof Inet4Address && address.isSiteLocalAddress();
    }

    static boolean matches(String address) {
        if (address == null) return false;
        try {
            URI uri = new URI(address);
            return "https".equalsIgnoreCase(uri.getScheme()) && uri.getHost() != null &&
                HOSTS.contains(uri.getHost().toLowerCase(java.util.Locale.ROOT)) && uri.getPort() == -1 && uri.getRawUserInfo() == null;
        } catch (Exception ignored) { return false; }
    }

    /** The help page on the app's own origin, or null when nothing should be replaced. */
    static String helpFor(String failedAddress, boolean mainFrame, String appOrigin) {
        return mainFrame && appOrigin != null && matches(failedAddress) ? appOrigin.replaceAll("/+$", "") + HELP_PAGE : null;
    }
}
