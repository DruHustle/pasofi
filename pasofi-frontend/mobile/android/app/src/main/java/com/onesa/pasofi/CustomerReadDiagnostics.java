package com.onesa.pasofi;

import java.io.EOFException;
import java.io.IOException;
import java.io.InterruptedIOException;
import java.net.ConnectException;
import java.net.ProtocolException;
import java.net.SocketException;
import java.net.SocketTimeoutException;
import java.net.UnknownHostException;
import java.nio.charset.CharacterCodingException;
import java.util.List;
import java.util.concurrent.TimeUnit;
import javax.net.ssl.SSLException;
import javax.net.ssl.SSLHandshakeException;
import javax.net.ssl.SSLPeerUnverifiedException;
import org.json.JSONException;

/** Fixed, credential-free observations for explicitly enabled public GET checks. */
final class CustomerReadDiagnostics {
    static final String TAG = "PasoFiPublicRead";
    enum Kind { CAPABILITIES, BUNDLES, SITES, PAYMENT_METHODS }
    enum Phase { QUEUED, PREPARE, NETWORK, HEADER_POLICY, BODY, UTF8, JSON, APPLY, COMPLETE }
    private enum Header { NONE, JSON, PDF, IDENTITY, OTHER, MULTIPLE }
    private final Kind kind;
    private final long accepted;
    private long started;
    private Phase phase = Phase.QUEUED;
    private int status, typeCount, encodingCount;
    private Header type = Header.NONE, encoding = Header.NONE;
    private boolean emitted;

    static Kind kind(String method, String path) {
        if (!"GET".equals(method) || path == null) return null;
        if (path.equals("/api/capabilities")) return Kind.CAPABILITIES;
        if (path.equals("/api/bundles")) return Kind.BUNDLES;
        if (path.equals("/api/sites")) return Kind.SITES;
        if (path.startsWith("/api/payments/methods?")) return Kind.PAYMENT_METHODS;
        return null;
    }

    CustomerReadDiagnostics(Kind kind, long accepted) { this.kind = kind; this.accepted = accepted; }

    synchronized void started(long now) {
        if (emitted) return;
        started = now; phase = Phase.PREPARE;
    }

    synchronized void phase(Phase value) { if (!emitted) phase = value; }

    synchronized void headers(int code, List<String> types, List<String> encodings) {
        if (emitted) return;
        status = code >= 100 && code <= 599 ? code : 0;
        typeCount = Math.min(4, types.size()); encodingCount = Math.min(4, encodings.size());
        type = types.isEmpty() ? Header.NONE : types.size() > 1 ? Header.MULTIPLE
            : types.get(0).matches("(?i)^application/json(?:\\s*;\\s*charset=utf-8)?$") ? Header.JSON
            : types.get(0).equalsIgnoreCase("application/pdf") ? Header.PDF : Header.OTHER;
        encoding = encodings.isEmpty() ? Header.NONE : encodings.size() > 1 ? Header.MULTIPLE
            : encodings.get(0).equalsIgnoreCase("identity") ? Header.IDENTITY : Header.OTHER;
        phase = Phase.HEADER_POLICY;
    }

    private static long millis(long duration) { return Math.max(0, Math.min(60000, TimeUnit.NANOSECONDS.toMillis(duration))); }

    private static String reason(String code) {
        switch (code) {
            case "ok": return "OK";
            case "request_timeout": return "TIMEOUT";
            case "request_cancelled": return "CANCELLED";
            case "invalid_response": case "native_response_rejected": return "INVALID_RESPONSE";
            case "invalid_request": case "native_request_rejected": return "INVALID_REQUEST";
            case "native_session_storage_unavailable": return "STORAGE_UNAVAILABLE";
            case "session_changed": case "session_unconfirmed": return "SESSION_CHANGED";
            case "logout_pending": return "LOGOUT_PENDING";
            default: return "REQUEST_FAILED";
        }
    }

    private static String exception(Throwable error) {
        if (error == null) return "NONE";
        if (error instanceof UnknownHostException) return "DNS";
        if (error instanceof ConnectException) return "CONNECT";
        if (error instanceof SSLPeerUnverifiedException) return "TLS_PEER";
        if (error instanceof SSLHandshakeException) return "TLS_HANDSHAKE";
        if (error instanceof SSLException) return "TLS";
        if (error instanceof SocketTimeoutException) return "SOCKET_TIMEOUT";
        if (error instanceof SocketException) return "SOCKET";
        if (error instanceof EOFException) return "EOF";
        if (error instanceof ProtocolException) return "PROTOCOL";
        if (error instanceof CharacterCodingException) return "UTF8";
        if (error instanceof InterruptedIOException) return "INTERRUPTED_IO";
        if (error instanceof IOException) return "IO";
        if (error instanceof JSONException) return "JSON";
        if (error instanceof IllegalStateException) return "STATE";
        if (error instanceof IllegalArgumentException) return "ARGUMENT";
        return "OTHER";
    }

    synchronized String finish(String code, Throwable error, long now) {
        if (emitted) return null;
        emitted = true;
        return "kind=" + kind + " phase=" + phase
            + " queue_ms=" + millis((started == 0 ? now : started) - accepted)
            + " work_ms=" + (started == 0 ? 0 : millis(now - started))
            + " total_ms=" + millis(now - accepted) + " status=" + status
            + " type=" + type + " type_count=" + typeCount
            + " encoding=" + encoding + " encoding_count=" + encodingCount
            + " reason=" + reason(code) + " exception=" + exception(error);
    }
}
