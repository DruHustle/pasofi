package com.onesa.pasofi.netum;

import java.io.IOException;
import java.util.Arrays;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.regex.Pattern;

/**
 * Bluetooth serial (SPP) transport for the NETUM NT-1809 and NT-1809DD, matching the iOS adapter's states.
 *
 * <p>Call every public method on the main thread while the print screen is visible. The operator starts each scan,
 * confirms the physical printer and its model label, and chooses to print. A completed submission means PasoFi
 * handed the ESC/POS bytes to the Bluetooth link; only the operator can confirm the paper. Nothing is retried
 * automatically and no receipt contents are kept after a submission finishes.
 */
public final class NetumPrinterTransport {
    public enum State { IDLE, SCANNING, CONNECTING, CONNECTED, DISCONNECTING }

    public interface DiscoveryHandler { void found(String address, String displayName); }
    public interface StateHandler { void changed(State state); }
    /** {@code complete} is false when the link failed part-way; some of the receipt may still have printed. */
    public interface SubmitHandler { void finished(boolean complete); }

    /** Threads, clock and visibility. Tests supply a deterministic implementation. */
    public interface Platform {
        boolean isMainThread();
        boolean isForeground();
        long uptimeMillis();
        void post(Runnable task);
        void postDelayed(Runnable task, long delayMillis);
        void background(Runnable task);
        void sleep(long millis) throws InterruptedException;
    }

    /** The Bluetooth adapter. Discovery results may arrive on any thread. */
    public interface Radio {
        boolean present();
        boolean enabled();
        boolean canConnect();
        /** Reports paired printers, then nearby ones when discovery is permitted. False if nothing could start. */
        boolean startDiscovery(DiscoveryHandler handler);
        void stopDiscovery();
        /** An unconnected link to a reported address, or null. Performs no I/O. */
        Link link(String address);
    }

    /** One serial connection. {@code connect} and {@code write} block; {@code close} may run on any thread and aborts both. */
    public interface Link {
        /** Connects, then calls {@code onDropped} from any thread when the connection ends. */
        void connect(Runnable onDropped) throws IOException;
        void write(byte[] data, int offset, int length) throws IOException;
        void close();
    }

    public static final List<String> SUPPORTED_MODELS = Arrays.asList("NT-1809", "NT-1809DD");
    static final long SCAN_MILLIS = 15_000;
    /** Leaves time for a first-time pairing prompt. */
    static final long CONNECT_MILLIS = 30_000;
    static final long DISCOVERY_VALID_MILLIS = 120_000;
    static final int MAX_DISCOVERED = 32;
    static final int MAX_NAME = 80;
    static final int CHUNK_BYTES = 4096;
    static final Pattern ADDRESS = Pattern.compile("^[0-9A-F]{2}(?::[0-9A-F]{2}){5}$");

    private final Platform platform;
    private final Radio radio;
    private final Map<String, String> discovered = new LinkedHashMap<>();
    private State state = State.IDLE;
    private StateHandler stateHandler;
    private DiscoveryHandler discoveryHandler;
    private long discoveryValidUntil;
    private long scanGeneration;
    private long connectionGeneration;
    private Link link;
    private boolean writing;

    public NetumPrinterTransport(Platform platform, Radio radio) {
        this.platform = platform;
        this.radio = radio;
    }

    public State state() { return state; }

    public boolean isAvailable() { return radio.present(); }

    public void setStateHandler(StateHandler handler) { stateHandler = handler; }

    private static NetumPrinterException reject(NetumPrinterException.Code code, String message) {
        return new NetumPrinterException(code, message);
    }

    private void update(State next) {
        if (state == next) return;
        state = next;
        platform.post(() -> {
            StateHandler handler = stateHandler;
            if (state == next && handler != null) handler.changed(next);
        });
    }

    private void requireUserAction(boolean userConsent) throws NetumPrinterException {
        if (!radio.present()) throw reject(NetumPrinterException.Code.UNAVAILABLE, "This device has no Bluetooth.");
        if (!userConsent || !platform.isMainThread() || !platform.isForeground()) {
            throw reject(NetumPrinterException.Code.CONSENT, "Select the printing action while PasoFi is open.");
        }
    }

    private void requireRadio() throws NetumPrinterException {
        if (!radio.canConnect()) {
            throw reject(NetumPrinterException.Code.PERMISSION, "Allow PasoFi to connect to nearby devices.");
        }
        if (!radio.enabled()) throw reject(NetumPrinterException.Code.BLUETOOTH_OFF, "Turn on Bluetooth.");
    }

    /** Starts discovery after a visible operator action. Device names are for display only. */
    public void scan(boolean userConsent, DiscoveryHandler onDiscovery) throws NetumPrinterException {
        requireUserAction(userConsent);
        if (state != State.IDLE) {
            throw reject(NetumPrinterException.Code.BUSY, "Disconnect the printer or finish the current scan first.");
        }
        requireRadio();
        discovered.clear();
        discoveryHandler = onDiscovery;
        discoveryValidUntil = platform.uptimeMillis() + DISCOVERY_VALID_MILLIS;
        final long generation = ++scanGeneration;
        update(State.SCANNING);
        if (!radio.startDiscovery((address, name) -> found(generation, address, name))) {
            stopScan();
            throw reject(NetumPrinterException.Code.UNAVAILABLE, "Bluetooth discovery could not start.");
        }
        platform.postDelayed(() -> {
            if (scanGeneration == generation) stopScan();
        }, SCAN_MILLIS);
    }

    private void found(long generation, String address, String name) {
        if (!platform.isMainThread()) {
            platform.post(() -> found(generation, address, name));
            return;
        }
        if (scanGeneration != generation || state != State.SCANNING || !platform.isForeground()) return;
        if (address == null || !ADDRESS.matcher(address).matches() || discovered.containsKey(address)
            || discovered.size() >= MAX_DISCOVERED) return;
        String display = displayName(name);
        discovered.put(address, display);
        DiscoveryHandler handler = discoveryHandler;
        if (handler != null) handler.found(address, display);
    }

    static String displayName(String name) {
        if (name == null) return "Bluetooth printer";
        StringBuilder clean = new StringBuilder();
        for (int index = 0; index < name.length(); ) {
            int point = name.codePointAt(index);
            index += Character.charCount(point);
            int type = Character.getType(point);
            boolean control = type == Character.CONTROL || type == Character.FORMAT
                || type == Character.LINE_SEPARATOR || type == Character.PARAGRAPH_SEPARATOR;
            clean.appendCodePoint(control ? ' ' : point);
        }
        String trimmed = clean.toString().trim();
        if (trimmed.codePointCount(0, trimmed.length()) > MAX_NAME) {
            trimmed = trimmed.substring(0, trimmed.offsetByCodePoints(0, MAX_NAME)).trim();
        }
        return trimmed.isEmpty() ? "Bluetooth printer" : trimmed;
    }

    public void stopScan() {
        if (!platform.isMainThread() || state != State.SCANNING) return;
        scanGeneration++;
        discoveryHandler = null;
        radio.stopDiscovery();
        update(State.IDLE);
    }

    /** Connects to a printer from the current scan after the operator confirms its NT-1809 or NT-1809DD label. */
    public void connectSelectedPrinter(String address, String confirmedModel, boolean userConsent) throws NetumPrinterException {
        requireUserAction(userConsent);
        if (state != State.IDLE && state != State.SCANNING) {
            throw reject(NetumPrinterException.Code.BUSY, "Disconnect the current printer first.");
        }
        if (address == null || !SUPPORTED_MODELS.contains(confirmedModel)) {
            throw reject(NetumPrinterException.Code.DEVICE, "Select a printer and confirm its NT-1809 or NT-1809DD model label.");
        }
        if (!discovered.containsKey(address) || discoveryValidUntil <= platform.uptimeMillis()) {
            throw reject(NetumPrinterException.Code.DEVICE, "Scan again to find the verified printer.");
        }
        requireRadio();
        Link next;
        try {
            next = radio.link(address);
        } catch (RuntimeException ignored) {
            next = null;
        }
        if (next == null) throw reject(NetumPrinterException.Code.DEVICE, "Scan again to find the verified printer.");
        stopScan();
        final Link opening = next;
        link = opening;
        final long generation = ++connectionGeneration;
        update(State.CONNECTING);
        platform.background(() -> {
            try {
                opening.connect(() -> platform.post(() -> dropped(generation)));
                platform.post(() -> opened(generation, opening));
            } catch (IOException | RuntimeException failure) {
                opening.close();
                platform.post(() -> connectionFailed(generation));
            }
        });
        platform.postDelayed(() -> {
            if (connectionGeneration == generation && state == State.CONNECTING) disconnect();
        }, CONNECT_MILLIS);
    }

    private void opened(long generation, Link opened) {
        if (connectionGeneration != generation || state != State.CONNECTING || link != opened) {
            platform.background(opened::close);
            return;
        }
        if (!platform.isForeground()) {
            disconnect();
            return;
        }
        update(State.CONNECTED);
    }

    private void connectionFailed(long generation) {
        if (connectionGeneration != generation || state != State.CONNECTING) return;
        connectionGeneration++;
        link = null;
        update(State.IDLE);
    }

    private void dropped(long generation) {
        if (connectionGeneration != generation || (state != State.CONNECTING && state != State.CONNECTED)) return;
        connectionGeneration++;
        Link closing = link;
        link = null;
        if (closing != null) platform.background(closing::close);
        update(State.IDLE);
    }

    private void requireConnected(boolean userConsent) throws NetumPrinterException {
        requireUserAction(userConsent);
        if (state != State.CONNECTED || link == null) {
            throw reject(NetumPrinterException.Code.NOT_CONNECTED, "Connect the verified NETUM printer before printing.");
        }
        if (writing) throw reject(NetumPrinterException.Code.BUSY, "Wait for the current receipt to finish sending.");
    }

    /** Plain text up to 4 KB. A finished callback means the bytes were handed to the printer link. */
    public void submitReceiptText(String text, boolean userConsent, SubmitHandler done) throws NetumPrinterException {
        requireConnected(userConsent);
        byte[] bytes;
        try {
            bytes = EscPos.text(text);
        } catch (IllegalArgumentException invalid) {
            throw reject(NetumPrinterException.Code.RECEIPT, "Use plain receipt text up to 4 KB.");
        }
        send(bytes, done);
    }

    /** An upright raster up to 384 by 2400 dots. A finished callback means the bytes were handed to the printer link. */
    public void submitReceiptImage(MonoImage image, boolean userConsent, SubmitHandler done) throws NetumPrinterException {
        requireConnected(userConsent);
        byte[] bytes;
        try {
            bytes = EscPos.raster(image);
        } catch (IllegalArgumentException invalid) {
            throw reject(NetumPrinterException.Code.RECEIPT, "Use an upright receipt image up to 384 by 2400 pixels.");
        }
        send(bytes, done);
    }

    private void send(byte[] bytes, SubmitHandler done) {
        writing = true;
        final Link target = link;
        platform.background(() -> {
            boolean complete = false;
            try {
                for (int offset = 0; offset < bytes.length; offset += CHUNK_BYTES) {
                    target.write(bytes, offset, Math.min(CHUNK_BYTES, bytes.length - offset));
                }
                // Closing an RFCOMM socket can discard bytes the Bluetooth stack has not transmitted yet.
                platform.sleep(drainMillis(bytes.length));
                complete = true;
            } catch (InterruptedException interrupted) {
                Thread.currentThread().interrupt();
            } catch (IOException | RuntimeException ignored) {
                // The link closed part-way. The operator checks the paper; nothing is resent.
            }
            final boolean finished = complete;
            platform.post(() -> {
                writing = false;
                if (done != null) done.finished(finished);
            });
        });
    }

    static long drainMillis(int bytes) {
        return Math.min(10_000L, 250L + bytes / 16);
    }

    /** Closes any connection. A new connection waits until the previous link has closed. */
    public void disconnect() {
        if (!platform.isMainThread()) return;
        boolean connected = state == State.CONNECTING || state == State.CONNECTED;
        stopScan();
        final long generation = ++connectionGeneration;
        discovered.clear();
        if (!connected) return;
        final Link closing = link;
        link = null;
        update(State.DISCONNECTING);
        platform.background(() -> {
            if (closing != null) closing.close();
            platform.post(() -> {
                if (connectionGeneration == generation && state == State.DISCONNECTING) update(State.IDLE);
            });
        });
    }
}
