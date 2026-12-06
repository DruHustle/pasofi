package com.onesa.pasofi.netum;

import java.net.URI;
import java.net.URISyntaxException;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/** The verified App Link from the staff receipt: https://hotspot.pasofi.mobile.onesa.eu/native/receipt-print.html#ticket=… */
public final class ReceiptPrintLink {
    public static final String HOST = "hotspot.pasofi.mobile.onesa.eu";
    public static final String PATH = "/native/receipt-print.html";
    private static final Pattern FRAGMENT = Pattern.compile("^ticket=([A-Za-z0-9_-]{43})$");
    static final Pattern TICKET = Pattern.compile("^[A-Za-z0-9_-]{43}$");

    private ReceiptPrintLink() {}

    /** True for any receipt print link, valid or not, so it is never forwarded to the web layer. */
    public static boolean matches(String action, String data) {
        URI uri = parse(action, data);
        return uri != null && "https".equals(uri.getScheme()) && HOST.equals(uri.getRawAuthority())
            && PATH.equals(uri.getRawPath());
    }

    /** The one-use ticket, or null when the link is not exactly the issued form. */
    public static String ticket(String action, String data) {
        if (!matches(action, data)) return null;
        URI uri = parse(action, data);
        if (uri.getRawQuery() != null || uri.getRawFragment() == null) return null;
        Matcher fragment = FRAGMENT.matcher(uri.getRawFragment());
        return fragment.matches() ? fragment.group(1) : null;
    }

    static boolean validTicket(String ticket) {
        return ticket != null && TICKET.matcher(ticket).matches();
    }

    private static URI parse(String action, String data) {
        if (!"android.intent.action.VIEW".equals(action) || data == null || data.length() > 512) return null;
        try {
            return new URI(data);
        } catch (URISyntaxException ignored) {
            return null;
        }
    }
}
