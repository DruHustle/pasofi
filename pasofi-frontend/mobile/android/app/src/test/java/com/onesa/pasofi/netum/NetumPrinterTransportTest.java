package com.onesa.pasofi.netum;

import static org.junit.Assert.*;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Iterator;
import java.util.List;
import org.junit.Before;
import org.junit.Test;

public class NetumPrinterTransportTest {
    private static final String PRINTER = "66:55:44:33:22:11";
    private static final String OTHER = "AA:BB:CC:DD:EE:FF";

    /** Deterministic main thread, worker queue and clock. */
    static final class FakePlatform implements NetumPrinterTransport.Platform {
        boolean main = true;
        boolean foreground = true;
        long now = 10_000;
        long slept;
        final ArrayDeque<Runnable> mainQueue = new ArrayDeque<>();
        final ArrayDeque<Runnable> workers = new ArrayDeque<>();
        final List<Object[]> timers = new ArrayList<>();

        @Override public boolean isMainThread() { return main; }
        @Override public boolean isForeground() { return foreground; }
        @Override public long uptimeMillis() { return now; }
        @Override public void post(Runnable task) { mainQueue.add(task); }
        @Override public void postDelayed(Runnable task, long delay) { timers.add(new Object[]{now + delay, task}); }
        @Override public void background(Runnable task) { workers.add(task); }
        @Override public void sleep(long millis) { slept += millis; }

        void runMain() { while (!mainQueue.isEmpty()) mainQueue.poll().run(); }

        void runWorkers() {
            while (!workers.isEmpty()) {
                main = false;
                try { workers.poll().run(); } finally { main = true; }
            }
        }

        void settle() {
            while (!mainQueue.isEmpty() || !workers.isEmpty()) {
                runWorkers();
                runMain();
            }
        }

        void advance(long millis) {
            now += millis;
            for (Iterator<Object[]> due = new ArrayList<>(timers).iterator(); due.hasNext(); ) {
                Object[] timer = due.next();
                if ((long) timer[0] <= now) {
                    timers.remove(timer);
                    ((Runnable) timer[1]).run();
                }
            }
            settle();
        }
    }

    static final class FakeLink implements NetumPrinterTransport.Link {
        IOException connectFailure;
        int writesBeforeFailure = -1;
        Runnable onDropped;
        boolean connected;
        int closes;
        int writes;
        final ByteArrayOutputStream written = new ByteArrayOutputStream();

        @Override public void connect(Runnable dropped) throws IOException {
            if (closes > 0) throw new IOException("closed");
            if (connectFailure != null) throw connectFailure;
            onDropped = dropped;
            connected = true;
        }

        @Override public void write(byte[] data, int offset, int length) throws IOException {
            writes++;
            if (closes > 0) throw new IOException("closed");
            if (writesBeforeFailure == 0) throw new IOException("link lost");
            if (writesBeforeFailure > 0) writesBeforeFailure--;
            written.write(data, offset, length);
        }

        @Override public void close() { closes++; }
    }

    static final class FakeRadio implements NetumPrinterTransport.Radio {
        boolean present = true;
        boolean enabled = true;
        boolean canConnect = true;
        boolean startSucceeds = true;
        int starts;
        int stops;
        NetumPrinterTransport.DiscoveryHandler handler;
        final List<String> linked = new ArrayList<>();
        final List<FakeLink> links = new ArrayList<>();
        IOException nextConnectFailure;

        @Override public boolean present() { return present; }
        @Override public boolean enabled() { return enabled; }
        @Override public boolean canConnect() { return canConnect; }

        @Override public boolean startDiscovery(NetumPrinterTransport.DiscoveryHandler discovery) {
            starts++;
            if (!startSucceeds) return false;
            handler = discovery;
            return true;
        }

        @Override public void stopDiscovery() {
            stops++;
            handler = null;
        }

        @Override public NetumPrinterTransport.Link link(String address) {
            linked.add(address);
            FakeLink link = new FakeLink();
            link.connectFailure = nextConnectFailure;
            links.add(link);
            return link;
        }

        void report(String address, String name) { handler.found(address, name); }
    }

    private FakePlatform platform;
    private FakeRadio radio;
    private NetumPrinterTransport transport;
    private List<String[]> found;
    private List<NetumPrinterTransport.State> states;

    @Before public void setUp() {
        platform = new FakePlatform();
        radio = new FakeRadio();
        transport = new NetumPrinterTransport(platform, radio);
        found = new ArrayList<>();
        states = new ArrayList<>();
        transport.setStateHandler(states::add);
    }

    private void scan() throws NetumPrinterException {
        transport.scan(true, (address, name) -> found.add(new String[]{address, name}));
    }

    private FakeLink connected() throws NetumPrinterException {
        scan();
        radio.report(PRINTER, "NT-1809DD");
        transport.connectSelectedPrinter(PRINTER, "NT-1809DD", true);
        platform.settle();
        assertEquals(NetumPrinterTransport.State.CONNECTED, transport.state());
        return radio.links.get(radio.links.size() - 1);
    }

    private static NetumPrinterException.Code rejection(ThrowingAction action) {
        try {
            action.run();
        } catch (NetumPrinterException rejected) {
            return rejected.code;
        }
        fail("Expected the transport to reject the action");
        return null;
    }

    private interface ThrowingAction { void run() throws NetumPrinterException; }

    private static MonoImage receipt(int rows) {
        MonoImage image = new MonoImage(384, rows);
        image.fill(0, 0, 384, 1);
        return image;
    }

    @Test public void scanRequiresAVisibleOperatorActionAndAReadyRadio() {
        assertEquals(NetumPrinterException.Code.CONSENT, rejection(() -> transport.scan(false, (a, n) -> {})));
        platform.main = false;
        assertEquals(NetumPrinterException.Code.CONSENT, rejection(this::scan));
        platform.main = true;
        platform.foreground = false;
        assertEquals(NetumPrinterException.Code.CONSENT, rejection(this::scan));
        platform.foreground = true;
        radio.canConnect = false;
        assertEquals(NetumPrinterException.Code.PERMISSION, rejection(this::scan));
        radio.canConnect = true;
        radio.enabled = false;
        assertEquals(NetumPrinterException.Code.BLUETOOTH_OFF, rejection(this::scan));
        radio.present = false;
        assertEquals(NetumPrinterException.Code.UNAVAILABLE, rejection(this::scan));
        assertEquals(0, radio.starts);
        assertEquals(NetumPrinterTransport.State.IDLE, transport.state());
    }

    @Test public void scanReportsEachPrinterOnceWithASafeDisplayName() throws NetumPrinterException {
        scan();
        assertEquals(NetumPrinterTransport.State.SCANNING, transport.state());
        radio.report(PRINTER, "  NT-1809DD\u0000‮ printer\n");
        radio.report(PRINTER, "Duplicate");
        radio.report("not-an-address", "Ignored");
        radio.report("aa:bb:cc:dd:ee:ff", "Lower-case addresses are not Android's format");
        radio.report(OTHER, null);
        assertEquals(2, found.size());
        assertArrayEquals(new String[]{PRINTER, "NT-1809DD   printer"}, found.get(0));
        assertArrayEquals(new String[]{OTHER, "Bluetooth printer"}, found.get(1));
        char[] longName = new char[200];
        Arrays.fill(longName, 'N');
        assertEquals(80, NetumPrinterTransport.displayName(new String(longName)).length());
        assertEquals("Bluetooth printer", NetumPrinterTransport.displayName(" \t\u0007 "));
    }

    @Test public void discoveryIsCappedAndResultsOffTheMainThreadArePosted() throws NetumPrinterException {
        scan();
        platform.main = false;
        radio.report(PRINTER, "Posted");
        platform.main = true;
        assertTrue(found.isEmpty());
        platform.runMain();
        assertEquals(1, found.size());
        for (int index = 0; index < 40; index++) radio.report(String.format("00:00:00:00:00:%02X", index), "P" + index);
        assertEquals(NetumPrinterTransport.MAX_DISCOVERED, found.size());
    }

    @Test public void scanStopsAfterFifteenSecondsAndIgnoresLateResults() throws NetumPrinterException {
        scan();
        NetumPrinterTransport.DiscoveryHandler late = radio.handler;
        platform.advance(NetumPrinterTransport.SCAN_MILLIS - 1);
        assertEquals(NetumPrinterTransport.State.SCANNING, transport.state());
        platform.advance(1);
        assertEquals(NetumPrinterTransport.State.IDLE, transport.state());
        assertEquals(1, radio.stops);
        late.found(PRINTER, "Late");
        assertTrue(found.isEmpty());
        assertEquals(Arrays.asList(NetumPrinterTransport.State.SCANNING, NetumPrinterTransport.State.IDLE), states);
    }

    @Test public void aScanThatCannotStartReturnsToIdle() {
        radio.startSucceeds = false;
        assertEquals(NetumPrinterException.Code.UNAVAILABLE, rejection(this::scan));
        assertEquals(NetumPrinterTransport.State.IDLE, transport.state());
    }

    @Test public void connectingRequiresTheConfirmedModelAndAPrinterFromThisScan() throws NetumPrinterException {
        scan();
        radio.report(PRINTER, "NT-1809DD");
        assertEquals(NetumPrinterException.Code.DEVICE, rejection(() -> transport.connectSelectedPrinter(PRINTER, "", true)));
        assertEquals(NetumPrinterException.Code.DEVICE, rejection(() -> transport.connectSelectedPrinter(PRINTER, "NT-8003DD", true)));
        assertEquals(NetumPrinterException.Code.DEVICE, rejection(() -> transport.connectSelectedPrinter(OTHER, "NT-1809", true)));
        assertEquals(NetumPrinterException.Code.CONSENT, rejection(() -> transport.connectSelectedPrinter(PRINTER, "NT-1809", false)));
        platform.now += NetumPrinterTransport.DISCOVERY_VALID_MILLIS;
        assertEquals(NetumPrinterException.Code.DEVICE, rejection(() -> transport.connectSelectedPrinter(PRINTER, "NT-1809", true)));
        assertTrue(radio.linked.isEmpty());
    }

    @Test public void theConfirmedPrinterConnectsAfterDiscoveryStops() throws NetumPrinterException {
        scan();
        radio.report(PRINTER, "NT-1809");
        transport.connectSelectedPrinter(PRINTER, "NT-1809", true);
        assertEquals(1, radio.stops);
        assertEquals(NetumPrinterTransport.State.CONNECTING, transport.state());
        assertEquals(NetumPrinterException.Code.BUSY, rejection(this::scan));
        platform.settle();
        assertEquals(NetumPrinterTransport.State.CONNECTED, transport.state());
        assertEquals(Arrays.asList(PRINTER), radio.linked);
        assertEquals(NetumPrinterTransport.State.CONNECTED, states.get(states.size() - 1));
    }

    @Test public void aFailedConnectionReturnsToIdleWithoutRetrying() throws NetumPrinterException {
        radio.nextConnectFailure = new IOException("page timeout");
        scan();
        radio.report(PRINTER, "NT-1809DD");
        transport.connectSelectedPrinter(PRINTER, "NT-1809DD", true);
        platform.settle();
        assertEquals(NetumPrinterTransport.State.IDLE, transport.state());
        assertEquals(1, radio.linked.size());
        assertEquals(1, radio.links.get(0).closes);
        platform.advance(NetumPrinterTransport.CONNECT_MILLIS);
        assertEquals(1, radio.linked.size());
    }

    @Test public void aStalledConnectionIsClosedAfterItsDeadline() throws NetumPrinterException {
        scan();
        radio.report(PRINTER, "NT-1809DD");
        transport.connectSelectedPrinter(PRINTER, "NT-1809DD", true);
        // The blocking connect has not returned yet.
        platform.now += NetumPrinterTransport.CONNECT_MILLIS;
        Runnable connect = platform.workers.poll();
        platform.advance(0);
        assertEquals(NetumPrinterTransport.State.IDLE, transport.state());
        assertEquals(1, radio.links.get(0).closes);
        // A late connect is closed and does not revive the connection.
        platform.main = false;
        connect.run();
        platform.main = true;
        platform.settle();
        assertEquals(NetumPrinterTransport.State.IDLE, transport.state());
        assertTrue(radio.links.get(0).closes >= 1);
        assertFalse(radio.links.get(0).connected);
    }

    @Test public void aConnectionThatFinishesInTheBackgroundIsDisconnected() throws NetumPrinterException {
        scan();
        radio.report(PRINTER, "NT-1809DD");
        transport.connectSelectedPrinter(PRINTER, "NT-1809DD", true);
        platform.foreground = false;
        platform.settle();
        assertEquals(NetumPrinterTransport.State.IDLE, transport.state());
        assertEquals(1, radio.links.get(0).closes);
    }

    @Test public void submissionWritesTheRasterOnceAndReportsItSent() throws NetumPrinterException {
        FakeLink link = connected();
        MonoImage image = receipt(300);
        List<Boolean> outcomes = new ArrayList<>();
        transport.submitReceiptImage(image, true, outcomes::add);
        assertEquals(NetumPrinterException.Code.BUSY, rejection(() -> transport.submitReceiptImage(image, true, outcomes::add)));
        platform.settle();
        assertEquals(Arrays.asList(true), outcomes);
        byte[] expected = EscPos.raster(image);
        assertArrayEquals(expected, link.written.toByteArray());
        assertEquals((expected.length + NetumPrinterTransport.CHUNK_BYTES - 1) / NetumPrinterTransport.CHUNK_BYTES, link.writes);
        assertEquals(NetumPrinterTransport.drainMillis(expected.length), platform.slept);
        assertEquals(0, link.closes);
        assertEquals(NetumPrinterTransport.State.CONNECTED, transport.state());
    }

    @Test public void aLinkLostWhileSendingIsReportedIncompleteAndNotResent() throws NetumPrinterException {
        FakeLink link = connected();
        link.writesBeforeFailure = 1;
        List<Boolean> outcomes = new ArrayList<>();
        transport.submitReceiptImage(receipt(2400), true, outcomes::add);
        platform.settle();
        assertEquals(Arrays.asList(false), outcomes);
        assertEquals(2, link.writes);
        assertEquals(0, platform.slept);
    }

    @Test public void submissionRequiresAConnectedPrinterAndAValidReceipt() throws NetumPrinterException {
        assertEquals(NetumPrinterException.Code.NOT_CONNECTED, rejection(() -> transport.submitReceiptText("PasoFi", true, null)));
        connected();
        assertEquals(NetumPrinterException.Code.CONSENT, rejection(() -> transport.submitReceiptText("PasoFi", false, null)));
        assertEquals(NetumPrinterException.Code.RECEIPT, rejection(() -> transport.submitReceiptText("bell\u0007", true, null)));
        assertEquals(NetumPrinterException.Code.RECEIPT, rejection(() -> transport.submitReceiptImage(new MonoImage(385, 10), true, null)));
        assertEquals(NetumPrinterException.Code.RECEIPT, rejection(() -> transport.submitReceiptImage(new MonoImage(384, 2401), true, null)));
        List<Boolean> outcomes = new ArrayList<>();
        transport.submitReceiptText("PasoFi\nTest receipt", true, outcomes::add);
        platform.settle();
        assertEquals(Arrays.asList(true), outcomes);
    }

    @Test public void aDroppedConnectionReturnsToIdleAndOnlyItsOwnDropCounts() throws NetumPrinterException {
        FakeLink first = connected();
        first.onDropped.run();
        platform.settle();
        assertEquals(NetumPrinterTransport.State.IDLE, transport.state());
        assertEquals(NetumPrinterException.Code.NOT_CONNECTED, rejection(() -> transport.submitReceiptText("PasoFi", true, null)));
        FakeLink second = connected();
        first.onDropped.run();
        platform.settle();
        assertEquals(NetumPrinterTransport.State.CONNECTED, transport.state());
        assertEquals(0, second.closes);
    }

    @Test public void disconnectWaitsForTheLinkToCloseBeforeANewScan() throws NetumPrinterException {
        FakeLink link = connected();
        transport.disconnect();
        assertEquals(NetumPrinterTransport.State.DISCONNECTING, transport.state());
        assertEquals(NetumPrinterException.Code.BUSY, rejection(this::scan));
        platform.runWorkers();
        assertEquals(1, link.closes);
        platform.runMain();
        assertEquals(NetumPrinterTransport.State.IDLE, transport.state());
        // Disconnecting forgets the previous discoveries.
        assertEquals(NetumPrinterException.Code.DEVICE, rejection(() -> transport.connectSelectedPrinter(PRINTER, "NT-1809DD", true)));
        scan();
        assertEquals(NetumPrinterTransport.State.SCANNING, transport.state());
    }

    @Test public void disconnectingWhileSendingAbortsTheWriteWithoutARetry() throws NetumPrinterException {
        FakeLink link = connected();
        List<Boolean> outcomes = new ArrayList<>();
        transport.submitReceiptImage(receipt(100), true, outcomes::add);
        transport.disconnect();
        // The close runs while the write is still waiting for the link.
        Runnable send = platform.workers.poll();
        platform.runWorkers();
        platform.workers.add(send);
        platform.settle();
        assertEquals(NetumPrinterTransport.State.IDLE, transport.state());
        assertEquals(Arrays.asList(false), outcomes);
        assertEquals(1, link.writes);
        assertEquals(0, link.written.size());
    }

    @Test public void stateChangesAreDeliveredOnTheMainThreadOnlyWhileCurrent() throws NetumPrinterException {
        states.clear();
        scan();
        transport.stopScan();
        platform.runMain();
        assertEquals(Arrays.asList(NetumPrinterTransport.State.IDLE), states);
        transport.setStateHandler(null);
        scan();
        platform.runMain();
        assertEquals(1, states.size());
    }

    @Test public void drainTimeGrowsWithTheReceiptAndIsCapped() {
        assertEquals(250, NetumPrinterTransport.drainMillis(0));
        assertEquals(250 + 1152, NetumPrinterTransport.drainMillis(18_432));
        assertEquals(10_000, NetumPrinterTransport.drainMillis(1_000_000));
    }
}
