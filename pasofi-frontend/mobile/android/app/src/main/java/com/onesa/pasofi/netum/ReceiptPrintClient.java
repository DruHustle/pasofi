package com.onesa.pasofi.netum;

import java.io.IOException;
import java.util.Collections;
import java.util.concurrent.TimeUnit;
import okhttp3.Authenticator;
import okhttp3.ConnectionPool;
import okhttp3.CookieJar;
import okhttp3.MediaType;
import okhttp3.OkHttpClient;
import okhttp3.Protocol;
import okhttp3.Request;
import okhttp3.RequestBody;
import okhttp3.Response;
import okhttp3.ResponseBody;
import okio.Buffer;
import okio.BufferedSource;

/**
 * Claims a one-use print ticket and records the outcome. The ticket is the only credential: no cookie, origin,
 * authorization or customer header is sent, redirects are refused and a mutation is never retried.
 */
final class ReceiptPrintClient {
    static final String ORIGIN = "https://pasofi.mobile.onesa.eu";
    static final int MAX_BODY_BYTES = 16_384;
    private static final MediaType JSON = MediaType.get("application/json; charset=utf-8");

    private final String origin;
    private final OkHttpClient client;

    ReceiptPrintClient() {
        this(ORIGIN, defaultClient());
    }

    ReceiptPrintClient(String origin, OkHttpClient client) {
        this.origin = origin;
        this.client = client;
    }

    static OkHttpClient defaultClient() {
        // Capacitor installs a process-global CookieHandler; this client never consults it.
        return new OkHttpClient.Builder().cookieJar(CookieJar.NO_COOKIES)
            .protocols(Collections.singletonList(Protocol.HTTP_1_1))
            .connectionPool(new ConnectionPool(0, 1, TimeUnit.SECONDS))
            .followRedirects(false).followSslRedirects(false).retryOnConnectionFailure(false)
            .authenticator(Authenticator.NONE).proxyAuthenticator(Authenticator.NONE).cache(null)
            .callTimeout(10, TimeUnit.SECONDS).connectTimeout(8, TimeUnit.SECONDS)
            .readTimeout(8, TimeUnit.SECONDS).writeTimeout(8, TimeUnit.SECONDS).build();
    }

    /** Returns the claimed job and receipt JSON. The ticket is spent even if the response is lost. */
    String claim(String ticket) throws IOException {
        if (!ReceiptPrintLink.validTicket(ticket)) throw new IOException("invalid_ticket");
        return post("claim", "{\"ticket\":\"" + ticket + "\"}");
    }

    /** Records that bytes were submitted (outcome unconfirmed) or that nothing reached the printer. */
    void record(String ticket, boolean submitted) throws IOException {
        if (!ReceiptPrintLink.validTicket(ticket)) throw new IOException("invalid_ticket");
        String outcome = submitted
            ? "\"status\":\"unknown\",\"errorCode\":\"submission_unverified\""
            : "\"status\":\"failed\",\"errorCode\":\"platform_unavailable\"";
        post("result", "{\"ticket\":\"" + ticket + "\"," + outcome + "}");
    }

    private String post(String action, String body) throws IOException {
        Request request = new Request.Builder().url(origin + "/api/native/receipt-print/" + action)
            .post(RequestBody.create(body, JSON))
            .header("Accept", "application/json").header("Accept-Encoding", "identity")
            .header("Cache-Control", "no-store").build();
        try (Response response = client.newCall(request).execute()) {
            int status = response.code();
            boolean accepted = status == 200 || ("result".equals(action) && status == 204);
            if (!accepted || response.priorResponse() != null || !response.request().url().equals(request.url())) {
                throw new IOException("request_failed");
            }
            ResponseBody responseBody = response.body();
            if (status == 204) return "";
            MediaType type = responseBody == null ? null : responseBody.contentType();
            if (type == null || !"application".equals(type.type()) || !"json".equals(type.subtype())
                || responseBody.contentLength() > MAX_BODY_BYTES) throw new IOException("request_failed");
            BufferedSource source = responseBody.source();
            Buffer buffer = new Buffer();
            while (source.read(buffer, 2048) != -1) {
                if (buffer.size() > MAX_BODY_BYTES) throw new IOException("request_failed");
            }
            return buffer.readUtf8();
        }
    }
}
