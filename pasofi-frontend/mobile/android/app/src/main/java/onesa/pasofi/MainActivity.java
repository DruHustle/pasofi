package onesa.pasofi;

import android.content.Intent;
import android.os.Bundle;
import android.widget.Toast;
import com.getcapacitor.BridgeActivity;
import onesa.pasofi.netum.ReceiptPrintActivity;
import onesa.pasofi.netum.ReceiptPrintLink;

public class MainActivity extends BridgeActivity {
    @Override
    protected void onCreate(Bundle savedInstanceState) {
        // Remove a receipt print link before Capacitor reads the launch intent, so the ticket never reaches the web layer.
        boolean receiptLink = ReceiptPrintLink.matches(getIntent().getAction(), getIntent().getDataString());
        String ticket = receiptLink ? ReceiptPrintLink.ticket(getIntent().getAction(), getIntent().getDataString()) : null;
        if (receiptLink) getIntent().setData(null);
        registerPlugin(PasoFiStripePlugin.class);
        registerPlugin(PasoFiCustomerApiPlugin.class);
        registerPlugin(PasoFiHotspotPlugin.class);
        super.onCreate(savedInstanceState);
        if (getBridge() != null) {
            getBridge().setWebViewClient(new PasoFiWebViewClient(getBridge()));
            // Android otherwise enlarges only the words by the phone's font size, and they no longer fit their
            // buttons and cards. The phone's display size setting still enlarges the whole app evenly.
            getBridge().getWebView().getSettings().setTextZoom(100);
        }
        // A recreated activity never reopens a link that was already handled.
        if (receiptLink && savedInstanceState == null) openReceiptPrint(ticket);
    }

    @Override
    protected void onNewIntent(Intent intent) {
        if (intent != null && ReceiptPrintLink.matches(intent.getAction(), intent.getDataString())) {
            String ticket = ReceiptPrintLink.ticket(intent.getAction(), intent.getDataString());
            intent.setData(null);
            super.onNewIntent(intent);
            openReceiptPrint(ticket);
            return;
        }
        super.onNewIntent(intent);
    }

    private void openReceiptPrint(String ticket) {
        if (ticket == null) {
            Toast.makeText(this, R.string.netum_link_expired, Toast.LENGTH_LONG).show();
            return;
        }
        Intent print = new Intent(this, ReceiptPrintActivity.class);
        print.putExtra(ReceiptPrintActivity.EXTRA_TICKET, ticket);
        startActivity(print);
    }
}
