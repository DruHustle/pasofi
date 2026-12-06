package com.onesa.pasofi.netum;

import static org.junit.Assert.*;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.CookieHandler;
import java.net.CookieManager;
import java.net.HttpCookie;
import java.net.InetAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import okhttp3.OkHttpClient;
import org.junit.After;
import org.junit.Before;
import org.junit.Test;

/** Real OkHttp requests against a loopback server: one-use ticket only, no ambient credentials, bounded replies. */
public class ReceiptPrintClientTest {
    private static final String TICKET = "AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-abcde";

    private static final class Seen {
        final String line;
        final Map<String, String> headers;
        final String body;

        Seen(String line, Map<String, String> headers, String body) {
            this.line = line;
            this.headers = headers;
            this.body = body;
        }
    }

    /** Answers each connection with the next canned response and records the request. */
    private static final class Server implements AutoCloseable {
        final ServerSocket socket;
        final List<Seen> seen = new ArrayList<>();
        final List<String> responses = new ArrayList<>();
        final ExecutorService thread = Executors.newSingleThreadExecutor();

        Server(String... replies) throws IOException {
            socket = new ServerSocket(0, 4, InetAddress.getByName("127.0.0.1"));
            socket.setSoTimeout(4000);
            responses.addAll(Arrays.asList(replies));
            thread.execute(() -> {
                for (String reply : responses) {
                    try (Socket client = socket.accept()) {
                        client.setSoTimeout(4000);
                        InputStream input = client.getInputStream();
                        String first = line(input);
                        Map<String, String> headers = new LinkedHashMap<>();
                        for (String header = line(input); !header.isEmpty(); header = line(input)) {
                            int colon = header.indexOf(':');
                            headers.put(header.substring(0, colon).trim().toLowerCase(Locale.ROOT), header.substring(colon + 1).trim());
                        }
                        int length = Integer.parseInt(headers.getOrDefault("content-length", "0"));
                        byte[] body = new byte[length];
                        for (int read = 0; read < length; ) read += input.read(body, read, length - read);
                        synchronized (seen) { seen.add(new Seen(first, headers, new String(body, StandardCharsets.UTF_8))); }
                        OutputStream output = client.getOutputStream();
                        output.write(reply.getBytes(StandardCharsets.UTF_8));
                        output.flush();
                    } catch (IOException stopped) {
                        return;
                    }
                }
            });
        }

        String origin() { return "http://127.0.0.1:" + socket.getLocalPort(); }

        List<Seen> requests() throws InterruptedException {
            thread.shutdown();
            thread.awaitTermination(5, TimeUnit.SECONDS);
            synchronized (seen) { return new ArrayList<>(seen); }
        }

        @Override public void close() throws IOException {
            thread.shutdownNow();
            socket.close();
        }

        private static String line(InputStream input) throws IOException {
            ByteArrayOutputStream out = new ByteArrayOutputStream();
            for (int next = input.read(); next != -1 && next != '\n'; next = input.read()) if (next != '\r') out.write(next);
            return out.toString("UTF-8");
        }
    }

    private static String reply(int status, String type, String body) {
        String head = "HTTP/1.1 " + status + " Status\r\nConnection: close\r\nContent-Length: " + body.getBytes(StandardCharsets.UTF_8).length + "\r\n";
        if (type != null) head += "Content-Type: " + type + "\r\n";
        return head + "\r\n" + body;
    }

    private CookieHandler previousCookies;
    private OkHttpClient http;

    @Before public void installAmbientCookie() throws Exception {
        previousCookies = CookieHandler.getDefault();
        CookieManager cookies = new CookieManager();
        HttpCookie cookie = new HttpCookie("staff", "ambient");
        cookie.setPath("/");
        cookies.getCookieStore().add(new URI("http://127.0.0.1/"), cookie);
        CookieHandler.setDefault(cookies);
        http = ReceiptPrintClient.defaultClient();
    }

    @After public void restore() {
        CookieHandler.setDefault(previousCookies);
        http.dispatcher().executorService().shutdownNow();
        http.connectionPool().evictAll();
    }

    private static void assertCredentialFree(Seen request) {
        for (String header : new String[]{"cookie", "origin", "authorization", "x-pasofi-native-customer", "idempotency-key"}) {
            assertFalse(header, request.headers.containsKey(header));
        }
        assertEquals("application/json", request.headers.get("accept"));
        assertTrue(request.headers.get("content-type").startsWith("application/json"));
    }

    @Test public void claimSendsOnlyTheTicketAndReturnsTheJson() throws Exception {
        try (Server server = new Server(reply(200, "application/json; charset=utf-8", "{\"job\":{}}"))) {
            String body = new ReceiptPrintClient(server.origin(), http).claim(TICKET);
            assertEquals("{\"job\":{}}", body);
            List<Seen> requests = server.requests();
            assertEquals(1, requests.size());
            assertEquals("POST /api/native/receipt-print/claim HTTP/1.1", requests.get(0).line);
            assertEquals("{\"ticket\":\"" + TICKET + "\"}", requests.get(0).body);
            assertCredentialFree(requests.get(0));
        }
    }

    @Test public void resultReportsSubmittedAsUnconfirmedAndUnsentAsFailed() throws Exception {
        try (Server server = new Server(reply(200, "application/json", "{\"job\":{}}"), reply(204, null, ""))) {
            ReceiptPrintClient client = new ReceiptPrintClient(server.origin(), http);
            client.record(TICKET, true);
            client.record(TICKET, false);
            List<Seen> requests = server.requests();
            assertEquals("POST /api/native/receipt-print/result HTTP/1.1", requests.get(0).line);
            assertEquals("{\"ticket\":\"" + TICKET + "\",\"status\":\"unknown\",\"errorCode\":\"submission_unverified\"}", requests.get(0).body);
            assertEquals("{\"ticket\":\"" + TICKET + "\",\"status\":\"failed\",\"errorCode\":\"platform_unavailable\"}", requests.get(1).body);
            for (Seen request : requests) assertCredentialFree(request);
        }
    }

    @Test public void refusesRedirectsErrorsAndUnexpectedReplies() throws Exception {
        char[] large = new char[ReceiptPrintClient.MAX_BODY_BYTES + 1];
        Arrays.fill(large, ' ');
        String[] replies = {
            "HTTP/1.1 307 Temporary Redirect\r\nConnection: close\r\nLocation: /api/native/receipt-print/claim\r\nContent-Length: 0\r\n\r\n",
            reply(409, "application/json", "{\"error\":\"print_job_already_started\"}"),
            reply(200, "text/html", "<html></html>"),
            reply(200, "application/json", new String(large)),
            reply(204, null, ""),
        };
        try (Server server = new Server(replies)) {
            ReceiptPrintClient client = new ReceiptPrintClient(server.origin(), http);
            for (int attempt = 0; attempt < replies.length; attempt++) {
                try {
                    client.claim(TICKET);
                    fail("Expected claim " + attempt + " to fail");
                } catch (IOException expected) {
                    assertEquals("request_failed", expected.getMessage());
                }
            }
            // Each failure was one request: no redirect was followed and nothing was retried.
            assertEquals(replies.length, server.requests().size());
        }
    }

    @Test public void malformedTicketsNeverLeaveTheDevice() throws Exception {
        try (Server server = new Server()) {
            ReceiptPrintClient client = new ReceiptPrintClient(server.origin(), http);
            for (String ticket : new String[]{null, "", TICKET + "a", TICKET.substring(1), TICKET.replace('A', '"')}) {
                try {
                    client.claim(ticket);
                    fail("Expected rejection");
                } catch (IOException expected) {
                    assertEquals("invalid_ticket", expected.getMessage());
                }
                try {
                    client.record(ticket, true);
                    fail("Expected rejection");
                } catch (IOException expected) {
                    assertEquals("invalid_ticket", expected.getMessage());
                }
            }
            assertTrue(server.requests().isEmpty());
        }
    }
}
