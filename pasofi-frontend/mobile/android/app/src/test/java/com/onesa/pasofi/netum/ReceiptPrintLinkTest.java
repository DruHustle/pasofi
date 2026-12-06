package com.onesa.pasofi.netum;

import static org.junit.Assert.*;

import java.util.Arrays;
import org.junit.Test;

public class ReceiptPrintLinkTest {
    private static final String VIEW = "android.intent.action.VIEW";
    private static final String TICKET = "AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-abcde";
    private static final String LINK = "https://hotspot.pasofi.mobile.onesa.eu/native/receipt-print.html";

    @Test public void acceptsTheIssuedLinkAndReturnsItsTicket() {
        assertEquals(43, TICKET.length());
        assertTrue(ReceiptPrintLink.matches(VIEW, LINK + "#ticket=" + TICKET));
        assertEquals(TICKET, ReceiptPrintLink.ticket(VIEW, LINK + "#ticket=" + TICKET));
        assertTrue(ReceiptPrintLink.validTicket(TICKET));
    }

    @Test public void consumesMalformedPrintLinksWithoutATicket() {
        char[] longer = new char[44];
        Arrays.fill(longer, 'a');
        for (String link : new String[]{
            LINK,
            LINK + "#",
            LINK + "#ticket=",
            LINK + "#ticket=" + TICKET.substring(1),
            LINK + "#ticket=" + new String(longer),
            LINK + "#ticket=" + TICKET + "&next=1",
            LINK + "#ticket=" + TICKET.replace('A', '+'),
            LINK + "#ticket%3D" + TICKET,
            LINK + "?ticket=" + TICKET,
            LINK + "?x=1#ticket=" + TICKET,
        }) {
            assertTrue(link, ReceiptPrintLink.matches(VIEW, link));
            assertNull(link, ReceiptPrintLink.ticket(VIEW, link));
        }
    }

    @Test public void leavesEveryOtherLinkToTheApp() {
        for (String[] intent : new String[][]{
            {VIEW, "http://hotspot.pasofi.mobile.onesa.eu/native/receipt-print.html#ticket=" + TICKET},
            {VIEW, "https://pasofi.mobile.onesa.eu/native/receipt-print.html#ticket=" + TICKET},
            {VIEW, "https://HOTSPOT.pasofi.mobile.onesa.eu/native/receipt-print.html#ticket=" + TICKET},
            {VIEW, "https://hotspot.pasofi.mobile.onesa.eu:443/native/receipt-print.html#ticket=" + TICKET},
            {VIEW, "https://agent@hotspot.pasofi.mobile.onesa.eu/native/receipt-print.html#ticket=" + TICKET},
            {VIEW, "https://hotspot.pasofi.mobile.onesa.eu/native/receipt-print.html/#ticket=" + TICKET},
            {VIEW, "https://hotspot.pasofi.mobile.onesa.eu/native/%72eceipt-print.html#ticket=" + TICKET},
            {VIEW, "https://hotspot.pasofi.mobile.onesa.eu/native/onesa-callback.html"},
            {VIEW, "com.onesa.pasofi://account/handoff"},
            {VIEW, "not a uri"},
            {VIEW, null},
            {"android.intent.action.MAIN", LINK + "#ticket=" + TICKET},
            {null, LINK + "#ticket=" + TICKET},
        }) {
            assertFalse(String.valueOf(intent[1]), ReceiptPrintLink.matches(intent[0], intent[1]));
            assertNull(ReceiptPrintLink.ticket(intent[0], intent[1]));
        }
        assertFalse(ReceiptPrintLink.validTicket(null));
        assertFalse(ReceiptPrintLink.validTicket(TICKET + "="));
    }
}
