package com.onesa.pasofi;

import static org.junit.Assert.*;
import java.io.IOException;
import java.util.Arrays;
import java.util.Collections;
import java.util.concurrent.TimeUnit;
import org.junit.Test;

public class CustomerReadDiagnosticsTest {
    private static long ms(long value) { return TimeUnit.MILLISECONDS.toNanos(value); }

    @Test public void onlyFixedPublicGetCategoriesAreEligible() {
        assertEquals(CustomerReadDiagnostics.Kind.CAPABILITIES, CustomerReadDiagnostics.kind("GET", "/api/capabilities"));
        assertEquals(CustomerReadDiagnostics.Kind.PAYMENT_METHODS, CustomerReadDiagnostics.kind("GET", "/api/payments/methods?siteId=synthetic&bundleId=flex"));
        for (String path : Arrays.asList("/api/session", "/api/orders", "/api/invoices/private", "/api/agent-checkouts/preview")) {
            assertNull(CustomerReadDiagnostics.kind("GET", path));
            assertNull(CustomerReadDiagnostics.kind("POST", path));
        }
        assertNull(CustomerReadDiagnostics.kind("POST", "/api/capabilities"));
        assertNull(CustomerReadDiagnostics.kind("GET", "/api/capabilities?extra=private"));
    }

    @Test public void queueExpiryIsDistinctAndEmittedOnlyOnce() {
        CustomerReadDiagnostics value = new CustomerReadDiagnostics(CustomerReadDiagnostics.Kind.BUNDLES, ms(1));
        String line = value.finish("request_timeout", null, ms(10001));
        assertTrue(line.contains("phase=QUEUED queue_ms=10000 work_ms=0 total_ms=10000"));
        assertTrue(line.endsWith("reason=TIMEOUT exception=NONE"));
        value.started(ms(10002));
        assertNull(value.finish("ok", null, ms(10003)));
    }

    @Test public void headersAndExceptionsNeverExposeArbitraryValues() {
        CustomerReadDiagnostics value = new CustomerReadDiagnostics(CustomerReadDiagnostics.Kind.CAPABILITIES, ms(1));
        value.started(ms(3001));
        value.headers(200, Collections.singletonList("private-header-value"), Collections.singletonList("private-encoding"));
        value.phase(CustomerReadDiagnostics.Phase.BODY);
        String line = value.finish("untrusted-reason", new IOException("private-exception-message"), ms(9001));
        assertTrue(line.contains("phase=BODY queue_ms=3000 work_ms=6000 total_ms=9000 status=200"));
        assertTrue(line.contains("type=OTHER type_count=1 encoding=OTHER encoding_count=1"));
        assertTrue(line.endsWith("reason=REQUEST_FAILED exception=IO"));
        assertFalse(line.contains("private"));
        assertFalse(line.contains("untrusted"));
    }
}
