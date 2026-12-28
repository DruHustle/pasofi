package onesa.pasofi;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.InetAddress;
import java.net.URL;

/**
 * Says whether this phone is on PasoFi Wi-Fi, and at which hotspot. Away from a
 * PasoFi router it only asks for a name. At one it also reads the router's public
 * status page, whose links name the hotspot; it sends nothing about the customer.
 */
@CapacitorPlugin(name = "PasoFiHotspot")
public final class PasoFiHotspotPlugin extends Plugin {
    private static final int PATIENCE_MS = 3_000, PAGE_LIMIT = 16 * 1024;

    @PluginMethod
    public void nearby(PluginCall call) {
        // Both can wait for the network, so they never hold up the app.
        new Thread(() -> {
            boolean nearby = false;
            String nas = null;
            try {
                nearby = RouterLoginPages.answeredByRouter(InetAddress.getByName(RouterLoginPages.SIGN_IN_HOST));
                if (nearby) nas = RouterLoginPages.hotspotId(read(RouterLoginPages.STATUS_PAGE));
            } catch (IOException | RuntimeException ignored) { /* Not at a hotspot, or its page gave no answer: the customer chooses. */ }
            JSObject answer = new JSObject();
            answer.put("nearby", nearby);
            if (nas != null) answer.put("nas", nas);
            call.resolve(answer);
        }, "pasofi-hotspot").start();
    }

    static String read(String page) throws IOException {
        HttpURLConnection connection = (HttpURLConnection) new URL(page).openConnection();
        try {
            connection.setConnectTimeout(PATIENCE_MS);
            connection.setReadTimeout(PATIENCE_MS);
            connection.setUseCaches(false);
            ByteArrayOutputStream text = new ByteArrayOutputStream();
            try (InputStream body = connection.getInputStream()) {
                byte[] part = new byte[4096];
                for (int size; text.size() < PAGE_LIMIT && (size = body.read(part)) > 0; ) text.write(part, 0, size);
            }
            return text.toString("UTF-8");
        } finally { connection.disconnect(); }
    }
}
