package com.onesa.pasofi.netum;

import android.annotation.SuppressLint;
import android.bluetooth.BluetoothAdapter;
import android.bluetooth.BluetoothClass;
import android.bluetooth.BluetoothDevice;
import android.bluetooth.BluetoothManager;
import android.bluetooth.BluetoothSocket;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.content.pm.PackageManager;
import android.os.Build;
import androidx.core.content.ContextCompat;
import androidx.core.content.IntentCompat;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.util.Set;
import java.util.UUID;

/**
 * Classic Bluetooth discovery and the Serial Port Profile used by ESC/POS receipt printers.
 * Every Bluetooth call follows a {@link #canConnect()} or {@link #canDiscover()} check and handles revocation.
 */
@SuppressLint("MissingPermission")
final class AndroidBluetoothRadio implements NetumPrinterTransport.Radio {
    static final UUID SERIAL_PORT = UUID.fromString("00001101-0000-1000-8000-00805F9B34FB");

    private final Context context;
    private final BluetoothAdapter adapter;
    private BroadcastReceiver receiver;

    AndroidBluetoothRadio(Context context) {
        this.context = context.getApplicationContext();
        BluetoothManager manager = this.context.getSystemService(BluetoothManager.class);
        boolean hardware = this.context.getPackageManager().hasSystemFeature(PackageManager.FEATURE_BLUETOOTH);
        adapter = hardware && manager != null ? manager.getAdapter() : null;
    }

    private boolean granted(String[] permissions) {
        for (String permission : permissions) {
            if (ContextCompat.checkSelfPermission(context, permission) != PackageManager.PERMISSION_GRANTED) return false;
        }
        return true;
    }

    boolean canDiscover() { return granted(NetumPermissions.discover(Build.VERSION.SDK_INT)); }

    @Override public boolean present() { return adapter != null; }

    @Override public boolean enabled() {
        try {
            return adapter != null && adapter.isEnabled();
        } catch (SecurityException denied) {
            return false;
        }
    }

    @Override public boolean canConnect() { return granted(NetumPermissions.connect(Build.VERSION.SDK_INT)); }

    private static boolean mayBePrinter(BluetoothDevice device) {
        BluetoothClass type = device.getBluetoothClass();
        return NetumPermissions.mayBePrinter(type == null ? 0x1F00 : type.getMajorDeviceClass(), device.getType());
    }

    @Override public boolean startDiscovery(NetumPrinterTransport.DiscoveryHandler handler) {
        if (adapter == null || !canConnect()) return false;
        stopDiscovery();
        try {
            Set<BluetoothDevice> paired = adapter.getBondedDevices();
            if (paired != null) {
                for (BluetoothDevice device : paired) {
                    if (mayBePrinter(device)) handler.found(device.getAddress(), device.getName());
                }
            }
            if (!canDiscover()) return true;
            receiver = new BroadcastReceiver() {
                @Override public void onReceive(Context ignored, Intent intent) {
                    BluetoothDevice device = IntentCompat.getParcelableExtra(intent, BluetoothDevice.EXTRA_DEVICE, BluetoothDevice.class);
                    String name = intent.getStringExtra(BluetoothDevice.EXTRA_NAME);
                    try {
                        // Names can arrive after the device; report it once the name is known.
                        if (device != null && name != null && mayBePrinter(device)) handler.found(device.getAddress(), name);
                    } catch (SecurityException revoked) {
                        stopDiscovery();
                    }
                }
            };
            IntentFilter filter = new IntentFilter(BluetoothDevice.ACTION_FOUND);
            filter.addAction(BluetoothDevice.ACTION_NAME_CHANGED);
            ContextCompat.registerReceiver(context, receiver, filter, ContextCompat.RECEIVER_NOT_EXPORTED);
            if (adapter.isDiscovering()) adapter.cancelDiscovery();
            adapter.startDiscovery();
            return true;
        } catch (SecurityException denied) {
            stopDiscovery();
            return false;
        }
    }

    @Override public void stopDiscovery() {
        if (receiver != null) {
            try {
                context.unregisterReceiver(receiver);
            } catch (IllegalArgumentException alreadyRemoved) {
                // Nothing to remove.
            }
            receiver = null;
        }
        try {
            if (adapter != null && canDiscover() && adapter.isDiscovering()) adapter.cancelDiscovery();
        } catch (SecurityException denied) {
            // Discovery stops on its own.
        }
    }

    @Override public NetumPrinterTransport.Link link(String address) {
        if (adapter == null || !BluetoothAdapter.checkBluetoothAddress(address)) return null;
        return new SerialLink(adapter, adapter.getRemoteDevice(address), this);
    }

    /** One RFCOMM socket. The reader thread only watches for the connection to end; printer status bytes are ignored. */
    private static final class SerialLink implements NetumPrinterTransport.Link {
        private final BluetoothAdapter adapter;
        private final BluetoothDevice device;
        private final AndroidBluetoothRadio radio;
        private final Object lock = new Object();
        private BluetoothSocket socket;
        private OutputStream output;
        private boolean closed;

        SerialLink(BluetoothAdapter adapter, BluetoothDevice device, AndroidBluetoothRadio radio) {
            this.adapter = adapter;
            this.device = device;
            this.radio = radio;
        }

        @Override public void connect(Runnable onDropped) throws IOException {
            BluetoothSocket created;
            synchronized (lock) {
                if (closed) throw new IOException("closed");
                created = device.createRfcommSocketToServiceRecord(SERIAL_PORT);
                socket = created;
            }
            try {
                // Discovery slows or breaks a new RFCOMM connection.
                if (radio.canDiscover() && adapter.isDiscovering()) adapter.cancelDiscovery();
            } catch (SecurityException ignored) {
                // Continue without cancelling.
            }
            created.connect();
            InputStream input = created.getInputStream();
            synchronized (lock) {
                if (closed) throw new IOException("closed");
                output = created.getOutputStream();
            }
            Thread reader = new Thread(() -> {
                byte[] ignored = new byte[64];
                try {
                    while (input.read(ignored) >= 0) {
                        // Discard status bytes.
                    }
                } catch (IOException ended) {
                    // The socket closed.
                }
                onDropped.run();
            }, "pasofi-netum-link");
            reader.setDaemon(true);
            reader.start();
        }

        @Override public void write(byte[] data, int offset, int length) throws IOException {
            OutputStream target;
            synchronized (lock) {
                if (closed || output == null) throw new IOException("not_connected");
                target = output;
            }
            target.write(data, offset, length);
            target.flush();
        }

        @Override public void close() {
            BluetoothSocket closing;
            synchronized (lock) {
                closed = true;
                closing = socket;
                socket = null;
                output = null;
            }
            if (closing != null) {
                try {
                    closing.close();
                } catch (IOException ignored) {
                    // Already closed.
                }
            }
        }
    }
}
