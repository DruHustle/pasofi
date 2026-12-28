package onesa.pasofi;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.net.InetAddress;
import java.net.UnknownHostException;

/** Says whether this phone is on PasoFi Wi-Fi. It asks for a name only, so it needs no permission and sends nothing to the router. */
@CapacitorPlugin(name = "PasoFiHotspot")
public final class PasoFiHotspotPlugin extends Plugin {
    @PluginMethod
    public void nearby(PluginCall call) {
        // A name lookup can wait for the network, so it never holds up the app.
        new Thread(() -> {
            boolean nearby = false;
            try { nearby = RouterLoginPages.answeredByRouter(InetAddress.getByName(RouterLoginPages.SIGN_IN_HOST)); }
            catch (UnknownHostException | SecurityException ignored) { /* Not at a hotspot, as far as this phone can tell. */ }
            JSObject answer = new JSObject();
            answer.put("nearby", nearby);
            call.resolve(answer);
        }, "pasofi-hotspot").start();
    }
}
