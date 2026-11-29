package com.onesa.pasofi;

import static org.junit.Assert.*;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.net.InetAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.nio.charset.StandardCharsets;
import java.util.Arrays;
import java.util.Collections;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicReference;
import javax.net.ssl.SSLParameters;
import javax.net.ssl.SSLServerSocket;
import javax.net.ssl.SSLSocket;
import okhttp3.OkHttpClient;
import okhttp3.Protocol;
import okhttp3.Request;
import okhttp3.Response;
import okhttp3.internal.concurrent.TaskRunner;
import okhttp3.internal.http2.Header;
import okhttp3.internal.http2.Http2Connection;
import okhttp3.internal.http2.Http2Stream;
import okhttp3.tls.HandshakeCertificates;
import okhttp3.tls.HeldCertificate;
import okio.Buffer;
import okio.Sink;
import org.junit.Test;

/** Real framing regressions for the dedicated nonpooled customer transport. */
public class CustomerHttpFramingTest {
    private static Request request(String url) {
        CustomerApiPolicy.Options options = CustomerApiPolicy.parse("17c4d8af-3950-44e1-84a0-f8b4d38c0862", "/api/capabilities", "GET", null, null, "json");
        return CustomerHttpTransport.request("https://api.pasofi.test", options, null, null).newBuilder().url(url).build();
    }
    private static String readToEof(Response response, CountDownLatch consumed) throws IOException {
        ByteArrayOutputStream bytes = new ByteArrayOutputStream(); byte[] chunk = new byte[8192];
        try (InputStream input = response.body().byteStream()) {
            int count;
            while ((count = input.read(chunk)) != -1) { bytes.write(chunk, 0, count); consumed.countDown(); }
        }
        return new String(bytes.toByteArray(), StandardCharsets.UTF_8);
    }
    private static void readHeaders(Socket socket) throws IOException {
        InputStream input = socket.getInputStream(); int state = 0, count = 0, value;
        byte[] end = new byte[]{13, 10, 13, 10};
        while ((value = input.read()) != -1 && ++count < 8192) {
            state = value == end[state] ? state + 1 : (value == 13 ? 1 : 0);
            if (state == 4) return;
        }
        throw new IOException("Incomplete fixture headers");
    }
    private static void close(OkHttpClient client) { client.dispatcher().executorService().shutdownNow(); client.connectionPool().evictAll(); }

    @Test public void actualClientNegotiatesSafeFramingWhenHttp2EndStreamFollowsDeclaredBytes() throws Exception {
        HeldCertificate certificate = new HeldCertificate.Builder().addSubjectAlternativeName("localhost").build();
        HandshakeCertificates serverTls = new HandshakeCertificates.Builder().heldCertificate(certificate).build();
        HandshakeCertificates fixtureTrust = new HandshakeCertificates.Builder().addTrustedCertificate(certificate.certificate()).build();
        // Only this local fixture certificate is trusted. Hostname verification stays enabled.
        OkHttpClient client = CustomerHttpTransport.client().newBuilder()
            .sslSocketFactory(fixtureTrust.sslSocketFactory(), fixtureTrust.trustManager())
            .dns(host -> { if (!host.equals("localhost")) throw new java.net.UnknownHostException(); return Collections.singletonList(InetAddress.getByName("127.0.0.1")); }).build();
        ExecutorService worker = Executors.newSingleThreadExecutor();
        CountDownLatch consumed = new CountDownLatch(1), ended = new CountDownLatch(1);
        AtomicReference<String> negotiated = new AtomicReference<>();
        try (SSLServerSocket server = (SSLServerSocket) serverTls.sslContext().getServerSocketFactory().createServerSocket(0, 1, InetAddress.getByName("127.0.0.1"))) {
            server.setSoTimeout(4000);
            Future<?> serving = worker.submit(() -> {
                try (SSLSocket socket = (SSLSocket) server.accept()) {
                    socket.setSoTimeout(4000);
                    SSLParameters parameters = socket.getSSLParameters();
                    parameters.setApplicationProtocols(new String[]{"h2", "http/1.1"}); socket.setSSLParameters(parameters);
                    socket.startHandshake(); negotiated.set(socket.getApplicationProtocol());
                    if ("h2".equals(negotiated.get())) {
                        Http2Connection connection = new Http2Connection.Builder(false, TaskRunner.INSTANCE).socket(socket)
                            .listener(new Http2Connection.Listener() {
                                @Override public void onStream(Http2Stream stream) throws IOException {
                                    try {
                                        stream.writeHeaders(Arrays.asList(new Header(":status", "200"), new Header("content-type", "application/json"), new Header("content-length", "2")), false, true);
                                        Sink sink = stream.getSink(); sink.write(new Buffer().writeUtf8("{}"), 2); sink.flush();
                                        // Legal HTTP/2: END_STREAM can arrive after the declared bytes.
                                        // A zero-idle pool must not close the body before this final read.
                                        if (!consumed.await(3, TimeUnit.SECONDS)) throw new IOException("Fixture body was not consumed");
                                        sink.close();
                                    } catch (InterruptedException error) { Thread.currentThread().interrupt(); throw new IOException(error); }
                                    catch (IOException closedByBrokenClient) { /* The pre-fix client closes here before EOF. */ }
                                    finally { ended.countDown(); }
                                }
                            }).build();
                        connection.start();
                        if (!ended.await(4, TimeUnit.SECONDS)) throw new IOException("Fixture stream did not end");
                        connection.close();
                    } else {
                        readHeaders(socket);
                        socket.getOutputStream().write("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 2\r\n\r\n{}".getBytes(StandardCharsets.US_ASCII));
                        socket.getOutputStream().flush();
                    }
                } catch (Exception error) { throw new RuntimeException(error); }
            });
            Throwable primaryFailure = null;
            try {
                try (Response response = client.newCall(request("https://localhost:" + server.getLocalPort() + "/api/capabilities")).execute()) {
                    assertEquals(200, response.code());
                    assertEquals("{}", readToEof(response, consumed));
                    assertEquals(Protocol.HTTP_1_1, response.protocol());
                }
            } catch (Exception | AssertionError error) {
                primaryFailure = error; throw error;
            } finally {
                try { serving.get(5, TimeUnit.SECONDS); }
                catch (Exception serverFailure) {
                    if (primaryFailure == null) throw serverFailure;
                    primaryFailure.addSuppressed(serverFailure);
                }
            }
            assertEquals("http/1.1", negotiated.get());
            assertFalse(client.retryOnConnectionFailure());
            assertEquals(0, client.connectionPool().idleConnectionCount());
        } finally { worker.shutdownNow(); close(client); }
    }

    @Test public void fixedAndChunkedBodiesReachEofButTruncationIsRejected() throws Exception {
        String[] frames = {
            "Content-Length: 2\r\n\r\n{}",
            "Transfer-Encoding: chunked\r\n\r\n2\r\n{}\r\n0\r\n\r\n",
            "Content-Length: 4\r\n\r\n{}"
        };
        OkHttpClient client = CustomerHttpTransport.client();
        ExecutorService worker = Executors.newSingleThreadExecutor();
        try {
            for (int index = 0; index < frames.length; index++) {
                final String frame = frames[index];
                try (ServerSocket server = new ServerSocket(0, 1, InetAddress.getByName("127.0.0.1"))) {
                    server.setSoTimeout(4000);
                    Future<?> serving = worker.submit(() -> {
                        try (Socket socket = server.accept()) {
                            socket.setSoTimeout(4000); readHeaders(socket);
                            socket.getOutputStream().write(("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nConnection: close\r\n" + frame).getBytes(StandardCharsets.US_ASCII));
                            socket.getOutputStream().flush();
                        } catch (Exception error) { throw new RuntimeException(error); }
                    });
                    try (Response response = client.newCall(request("http://127.0.0.1:" + server.getLocalPort() + "/api/capabilities")).execute()) {
                        try { assertEquals("{}", readToEof(response, new CountDownLatch(0))); if (index == 2) fail("Accepted a truncated body"); }
                        catch (IOException expected) { if (index != 2) throw expected; }
                    } finally { serving.get(5, TimeUnit.SECONDS); }
                }
            }
        } finally { worker.shutdownNow(); close(client); }
    }
}
