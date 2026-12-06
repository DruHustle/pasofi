package com.onesa.pasofi.netum;

import android.bluetooth.BluetoothAdapter;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.view.View;
import android.view.ViewGroup;
import android.widget.Button;
import android.widget.RadioButton;
import android.widget.RadioGroup;
import android.widget.TextView;
import androidx.activity.EdgeToEdge;
import androidx.activity.result.ActivityResultLauncher;
import androidx.activity.result.contract.ActivityResultContracts;
import androidx.appcompat.app.AppCompatActivity;
import androidx.core.content.ContextCompat;
import androidx.core.graphics.Insets;
import androidx.core.view.ViewCompat;
import androidx.core.view.WindowInsetsCompat;
import com.onesa.pasofi.R;
import java.io.IOException;
import java.util.ArrayList;
import java.util.List;
import java.util.Locale;
import java.util.TimeZone;

/**
 * The native print screen opened by the verified receipt link. Mirrors the iOS sheet: the operator scans, picks the
 * printer, confirms the model on its label and prints. PasoFi reports the receipt as sent, never as printed, and
 * never retries a claim or a submission.
 */
public final class ReceiptPrintActivity extends AppCompatActivity {
    public static final String EXTRA_TICKET = "com.onesa.pasofi.netum.extra.TICKET";
    private static final long SCAN_UI_MILLIS = 12_000;
    private static final long CONNECT_UI_MILLIS = 28_000;
    private static ReceiptPrintClient sharedClient;

    private static final class Device {
        final String address;
        final String name;

        Device(String address, String name) {
            this.address = address;
            this.name = name;
        }
    }

    private final Handler handler = new Handler(Looper.getMainLooper());
    private final List<Device> devices = new ArrayList<>();
    private AndroidPlatform platform;
    private AndroidBluetoothRadio radio;
    private NetumPrinterTransport transport;
    private ReceiptPrintClient client;
    private ActivityResultLauncher<String[]> permissionRequest;
    private ActivityResultLauncher<Intent> bluetoothRequest;
    private String ticket;
    private String selected;
    private String printerModel = "";
    private String message = "";
    private boolean available;
    private boolean expired;
    private boolean scanning;
    private boolean printing;
    private boolean submitStarted;
    private boolean completed;
    private boolean closed;
    private Runnable scanDeadline;
    private Runnable connectionDeadline;

    private View section;
    private Button scanButton;
    private View scanningRow;
    private View choices;
    private RadioGroup printers;
    private RadioGroup models;
    private Button printButton;
    private View status;
    private View progress;
    private TextView messageView;
    private Button closeButton;

    private static synchronized ReceiptPrintClient client() {
        if (sharedClient == null) sharedClient = new ReceiptPrintClient();
        return sharedClient;
    }

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        // Android 15+ draws every app edge to edge; do the same on older versions and keep the controls clear of the bars.
        EdgeToEdge.enable(this);
        super.onCreate(savedInstanceState);
        setContentView(R.layout.activity_receipt_print);
        setTitle(R.string.netum_title);
        ViewCompat.setOnApplyWindowInsetsListener(findViewById(R.id.netum_root), (view, insets) -> {
            Insets bars = insets.getInsets(WindowInsetsCompat.Type.systemBars() | WindowInsetsCompat.Type.displayCutout());
            view.setPadding(bars.left, bars.top, bars.right, bars.bottom);
            return WindowInsetsCompat.CONSUMED;
        });
        String candidate = getIntent().getStringExtra(EXTRA_TICKET);
        getIntent().removeExtra(EXTRA_TICKET);
        // A recreated screen never reuses its ticket: it may already have been claimed.
        ticket = savedInstanceState == null && ReceiptPrintLink.validTicket(candidate) ? candidate : null;
        platform = new AndroidPlatform();
        radio = new AndroidBluetoothRadio(this);
        transport = new NetumPrinterTransport(platform, radio);
        client = client();
        available = transport.isAvailable();
        expired = ticket == null;
        if (expired) message = getString(R.string.netum_link_expired);
        else if (!available) message = getString(R.string.netum_unavailable);
        permissionRequest = registerForActivityResult(new ActivityResultContracts.RequestMultiplePermissions(),
            result -> afterPermissions());
        bluetoothRequest = registerForActivityResult(new ActivityResultContracts.StartActivityForResult(),
            result -> afterBluetoothRequest());

        section = findViewById(R.id.netum_printer_section);
        scanButton = findViewById(R.id.netum_scan);
        scanningRow = findViewById(R.id.netum_scanning);
        choices = findViewById(R.id.netum_choices);
        printers = findViewById(R.id.netum_printers);
        models = findViewById(R.id.netum_models);
        printButton = findViewById(R.id.netum_print);
        status = findViewById(R.id.netum_status);
        progress = findViewById(R.id.netum_progress);
        messageView = findViewById(R.id.netum_message);
        closeButton = findViewById(R.id.netum_close);

        scanButton.setOnClickListener(view -> requestScan());
        printButton.setOnClickListener(view -> printReceipt());
        closeButton.setOnClickListener(view -> finish());
        printers.setOnCheckedChangeListener((group, id) -> {
            View checked = id == View.NO_ID ? null : group.findViewById(id);
            selected = checked == null ? null : (String) checked.getTag();
            render();
        });
        models.setOnCheckedChangeListener((group, id) -> {
            if (id == R.id.netum_model_1809) printerModel = "NT-1809";
            else if (id == R.id.netum_model_1809dd) printerModel = "NT-1809DD";
            else printerModel = "";
            render();
        });
        render();
    }

    @Override
    protected void onStart() {
        super.onStart();
        platform.setForeground(true);
    }

    @Override
    protected void onStop() {
        // Like the iOS adapter, leaving the screen ends discovery and any connection.
        platform.setForeground(false);
        stopScan();
        if (transport.state() != NetumPrinterTransport.State.IDLE) transport.disconnect();
        render();
        super.onStop();
    }

    @Override
    protected void onDestroy() {
        close();
        super.onDestroy();
    }

    private void close() {
        if (closed) return;
        closed = true;
        stopScan();
        cancelConnectionDeadline();
        transport.setStateHandler(null);
        transport.disconnect();
    }

    private void requestScan() {
        if (!available || expired || printing || completed) return;
        List<String> missing = new ArrayList<>();
        for (String permission : NetumPermissions.scan(Build.VERSION.SDK_INT)) {
            if (ContextCompat.checkSelfPermission(this, permission) != PackageManager.PERMISSION_GRANTED) missing.add(permission);
        }
        if (!missing.isEmpty()) {
            permissionRequest.launch(missing.toArray(new String[0]));
            return;
        }
        startWithBluetooth();
    }

    private void afterPermissions() {
        if (closed) return;
        // Without nearby discovery, paired printers are still listed.
        if (!radio.canConnect()) {
            message = getString(R.string.netum_allow_nearby);
            render();
            return;
        }
        startWithBluetooth();
    }

    private void startWithBluetooth() {
        if (radio.enabled()) {
            scan();
            return;
        }
        try {
            bluetoothRequest.launch(new Intent(BluetoothAdapter.ACTION_REQUEST_ENABLE));
        } catch (RuntimeException unavailable) {
            message = getString(R.string.netum_bluetooth_off);
            render();
        }
    }

    private void afterBluetoothRequest() {
        if (closed) return;
        if (radio.enabled()) {
            scan();
        } else {
            message = getString(R.string.netum_bluetooth_off);
            render();
        }
    }

    private void scan() {
        if (!available || expired || printing || completed || closed) return;
        stopScan();
        clearDevices();
        message = "";
        scanning = true;
        render();
        try {
            transport.scan(true, (address, name) -> {
                if (!scanning || closed) return;
                for (Device device : devices) if (device.address.equals(address)) return;
                addDevice(new Device(address, name.length() > 64 ? name.substring(0, 64) : name));
            });
        } catch (NetumPrinterException failure) {
            stopScan();
            if (failure.code == NetumPrinterException.Code.BLUETOOTH_OFF) message = getString(R.string.netum_bluetooth_off);
            else if (failure.code == NetumPrinterException.Code.PERMISSION) message = getString(R.string.netum_allow_nearby);
            else message = getString(R.string.netum_scan_failed);
            render();
            return;
        }
        scanDeadline = () -> {
            scanDeadline = null;
            stopScan();
            if (devices.isEmpty()) message = getString(R.string.netum_none_found);
            render();
        };
        handler.postDelayed(scanDeadline, SCAN_UI_MILLIS);
    }

    private void stopScan() {
        if (scanDeadline != null) handler.removeCallbacks(scanDeadline);
        scanDeadline = null;
        if (scanning) transport.stopScan();
        scanning = false;
    }

    private void addDevice(Device device) {
        devices.add(device);
        RadioButton option = new RadioButton(this);
        option.setId(View.generateViewId());
        option.setTag(device.address);
        option.setMinHeight(Math.round(48 * getResources().getDisplayMetrics().density));
        // The address suffix tells printers with the same generic name apart.
        option.setText(getString(R.string.netum_device, device.name, device.address.substring(device.address.length() - 5)));
        printers.addView(option, new RadioGroup.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));
        render();
    }

    private void clearDevices() {
        devices.clear();
        printers.clearCheck();
        printers.removeAllViews();
        selected = null;
    }

    private void printReceipt() {
        if (selected == null || !NetumPrinterTransport.SUPPORTED_MODELS.contains(printerModel)
            || printing || completed || !available || expired || closed) return;
        stopScan();
        printing = true;
        submitStarted = false;
        message = getString(R.string.netum_connecting);
        render();
        transport.setStateHandler(this::transportChanged);
        try {
            transport.connectSelectedPrinter(selected, printerModel, true);
        } catch (NetumPrinterException failure) {
            connectionFailed();
            return;
        }
        connectionDeadline = () -> {
            connectionDeadline = null;
            if (printing && !submitStarted) connectionFailed();
        };
        handler.postDelayed(connectionDeadline, CONNECT_UI_MILLIS);
    }

    private void transportChanged(NetumPrinterTransport.State state) {
        if (!printing || closed) return;
        if (state == NetumPrinterTransport.State.CONNECTED) {
            cancelConnectionDeadline();
            if (!submitStarted) submit();
        } else if (state == NetumPrinterTransport.State.IDLE && !submitStarted) {
            connectionFailed();
        }
    }

    private void cancelConnectionDeadline() {
        if (connectionDeadline != null) handler.removeCallbacks(connectionDeadline);
        connectionDeadline = null;
    }

    private void connectionFailed() {
        cancelConnectionDeadline();
        transport.setStateHandler(null);
        transport.disconnect();
        printing = false;
        clearDevices();
        message = getString(R.string.netum_connect_failed);
        render();
    }

    /** Claims the ticket only once the printer is connected, so a failed connection leaves the job queued. */
    private void submit() {
        submitStarted = true;
        message = getString(R.string.netum_sending);
        render();
        final String spent = ticket;
        ticket = null;
        final Locale locale = Locale.getDefault();
        final TimeZone zone = TimeZone.getDefault();
        final ReceiptPrintClient requests = client;
        AndroidPlatform.WORKERS.execute(() -> {
            boolean claimed = false;
            MonoImage raster = null;
            try {
                String body = requests.claim(spent);
                claimed = true;
                raster = ReceiptRenderer.render(ReceiptLayout.of(ReceiptClaim.parse(body, locale, zone)));
            } catch (IOException | RuntimeException ignored) {
                // A claim can succeed while its response is lost. The ticket is never claimed again.
            }
            final boolean claimMade = claimed;
            final MonoImage image = raster;
            handler.post(() -> deliver(spent, claimMade, image));
        });
    }

    private void deliver(String spent, boolean claimed, MonoImage image) {
        if (!claimed) {
            finishPrint(null, false, false);
            return;
        }
        if (image == null || closed || transport.state() != NetumPrinterTransport.State.CONNECTED) {
            finishPrint(spent, false, false);
            return;
        }
        try {
            transport.submitReceiptImage(image, true, complete -> finishPrint(spent, true, complete));
        } catch (NetumPrinterException rejected) {
            finishPrint(spent, false, false);
        }
    }

    /** Records the outcome once for a claimed ticket, even if the screen has closed, then disconnects. */
    private void finishPrint(String claimedTicket, boolean submitted, boolean complete) {
        if (claimedTicket != null) {
            final ReceiptPrintClient requests = client;
            AndroidPlatform.WORKERS.execute(() -> {
                try {
                    requests.record(claimedTicket, submitted);
                } catch (IOException ignored) {
                    // The server marks an expired claim as unconfirmed.
                }
            });
        }
        transport.setStateHandler(null);
        transport.disconnect();
        if (closed) return;
        message = getString(!submitted ? R.string.netum_not_printed
            : complete ? R.string.netum_submitted : R.string.netum_interrupted);
        completed = true;
        printing = false;
        render();
    }

    private void render() {
        if (closed || section == null) return;
        boolean usable = available && !expired;
        section.setVisibility(usable && !completed ? View.VISIBLE : View.GONE);
        scanButton.setVisibility(scanning ? View.GONE : View.VISIBLE);
        scanButton.setEnabled(!printing);
        scanningRow.setVisibility(scanning ? View.VISIBLE : View.GONE);
        choices.setVisibility(devices.isEmpty() ? View.GONE : View.VISIBLE);
        for (RadioGroup group : new RadioGroup[]{printers, models}) {
            for (int index = 0; index < group.getChildCount(); index++) group.getChildAt(index).setEnabled(!printing);
        }
        printButton.setEnabled(selected != null && !printerModel.isEmpty() && !printing);
        status.setVisibility(message.isEmpty() ? View.GONE : View.VISIBLE);
        progress.setVisibility(printing ? View.VISIBLE : View.GONE);
        messageView.setText(message);
        closeButton.setText(completed ? R.string.netum_done : R.string.netum_close);
    }
}
