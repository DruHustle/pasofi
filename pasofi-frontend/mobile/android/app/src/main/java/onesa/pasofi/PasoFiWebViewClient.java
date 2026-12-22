package onesa.pasofi;

import android.net.http.SslError;
import android.webkit.SslErrorHandler;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebView;
import com.getcapacitor.Bridge;
import com.getcapacitor.BridgeWebViewClient;

/**
 * "Connect now" leaves the app's page for the router's sign-in page. Without the
 * PasoFi Wi-Fi that page cannot open, so the app shows its own help instead.
 *
 * Capacitor's server.errorPath is not used: it also replaces the app after any
 * HTTP error or failed navigation, on iOS too, and ignores certificate errors.
 */
final class PasoFiWebViewClient extends BridgeWebViewClient {
    private final Bridge bridge;

    PasoFiWebViewClient(Bridge bridge) {
        super(bridge);
        this.bridge = bridge;
    }

    @Override
    public void onReceivedError(WebView view, WebResourceRequest request, WebResourceError error) {
        super.onReceivedError(view, request, error);
        showHelp(view, request.getUrl().toString(), request.isForMainFrame());
    }

    @Override
    public void onReceivedSslError(WebView view, SslErrorHandler handler, SslError error) {
        // Over mobile data the sign-in name reaches a public server with another
        // certificate. Never continue: the hotspot password must not be sent there.
        handler.cancel();
        // Nothing inside the app's pages loads from these names; only Connect now does.
        showHelp(view, error.getUrl(), true);
    }

    private void showHelp(WebView view, String failedAddress, boolean mainFrame) {
        String help = RouterLoginPages.helpFor(failedAddress, mainFrame, bridge.getLocalUrl());
        // Let the WebView finish the refused navigation before opening another page.
        if (help != null) view.post(() -> view.loadUrl(help));
    }
}
