package com.onesa.pasofi.netum;

import static org.junit.Assert.*;

import android.content.Context;
import android.content.Intent;
import android.view.View;
import android.widget.TextView;
import androidx.core.graphics.Insets;
import androidx.core.view.ViewCompat;
import androidx.core.view.WindowInsetsCompat;
import androidx.test.core.app.ActivityScenario;
import androidx.test.ext.junit.runners.AndroidJUnit4;
import androidx.test.platform.app.InstrumentationRegistry;
import com.onesa.pasofi.R;
import java.util.concurrent.atomic.AtomicReference;
import org.junit.Test;
import org.junit.runner.RunWith;

@RunWith(AndroidJUnit4.class)
public class ReceiptPrintActivityTest {
    private static Intent print(String ticket) {
        Context context = InstrumentationRegistry.getInstrumentation().getTargetContext();
        Intent intent = new Intent(context, ReceiptPrintActivity.class);
        if (ticket != null) intent.putExtra(ReceiptPrintActivity.EXTRA_TICKET, ticket);
        return intent;
    }

    @Test public void aMissingOrMalformedTicketOffersNoPrinterControls() {
        for (String ticket : new String[]{null, "short", "AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-abcd="}) {
            try (ActivityScenario<ReceiptPrintActivity> screen = ActivityScenario.launch(print(ticket))) {
                AtomicReference<String> message = new AtomicReference<>();
                AtomicReference<Integer> controls = new AtomicReference<>();
                screen.onActivity(activity -> {
                    message.set(((TextView) activity.findViewById(R.id.netum_message)).getText().toString());
                    controls.set(activity.findViewById(R.id.netum_printer_section).getVisibility());
                });
                assertEquals(InstrumentationRegistry.getInstrumentation().getTargetContext().getString(R.string.netum_link_expired), message.get());
                assertEquals(Integer.valueOf(View.GONE), controls.get());
            }
        }
    }

    @Test public void theHeadingAndControlsStayClearOfTheSystemBars() {
        try (ActivityScenario<ReceiptPrintActivity> screen = ActivityScenario.launch(print("AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-abcde"))) {
            screen.onActivity(activity -> {
                View heading = activity.findViewById(R.id.netum_heading);
                View close = activity.findViewById(R.id.netum_close);
                WindowInsetsCompat insets = ViewCompat.getRootWindowInsets(heading);
                assertNotNull(insets);
                Insets bars = insets.getInsets(WindowInsetsCompat.Type.systemBars() | WindowInsetsCompat.Type.displayCutout());
                int[] at = new int[2];
                heading.getLocationInWindow(at);
                assertTrue("heading top " + at[1] + " under bar " + bars.top, at[1] >= bars.top);
                close.getLocationInWindow(at);
                int window = activity.getWindow().getDecorView().getHeight();
                assertTrue("close bottom under navigation bar", at[1] + close.getHeight() <= window - bars.bottom);
            });
        }
    }

    @Test public void aValidTicketShowsTheScanStepAndIsRemovedFromTheIntent() {
        String ticket = "AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-abcde";
        try (ActivityScenario<ReceiptPrintActivity> screen = ActivityScenario.launch(print(ticket))) {
            screen.onActivity(activity -> {
                assertFalse(activity.getIntent().hasExtra(ReceiptPrintActivity.EXTRA_TICKET));
                View section = activity.findViewById(R.id.netum_printer_section);
                TextView message = activity.findViewById(R.id.netum_message);
                boolean bluetooth = new AndroidBluetoothRadio(activity).present();
                assertEquals(bluetooth ? View.VISIBLE : View.GONE, section.getVisibility());
                if (bluetooth) {
                    assertEquals(View.VISIBLE, activity.findViewById(R.id.netum_scan).getVisibility());
                    assertEquals(View.GONE, activity.findViewById(R.id.netum_choices).getVisibility());
                } else {
                    assertEquals(activity.getString(R.string.netum_unavailable), message.getText().toString());
                }
            });
        }
    }
}
