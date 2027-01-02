package onesa.pasofi.netum;

import static org.junit.Assert.*;

import androidx.test.ext.junit.runners.AndroidJUnit4;
import com.google.zxing.BinaryBitmap;
import com.google.zxing.RGBLuminanceSource;
import com.google.zxing.common.HybridBinarizer;
import com.google.zxing.qrcode.QRCodeReader;
import java.util.Locale;
import java.util.TimeZone;
import org.junit.Test;
import org.junit.runner.RunWith;

/** Renders with the device fonts, then checks the ESC/POS raster a NETUM printer would receive. */
@RunWith(AndroidJUnit4.class)
public class ReceiptRendererTest {
    private static final String CLAIM = "{\"job\":{\"saleId\":\"eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee\","
        + "\"siteId\":\"dddddddd-dddd-4ddd-8ddd-dddddddddddd\",\"voucherId\":\"ffffffff-ffff-4fff-8fff-ffffffffffff\","
        + "\"kind\":\"receipt\",\"transport\":\"system\",\"status\":\"printing\",\"paperWidth\":58,\"copies\":1,\"reprint\":true},"
        + "\"receipt\":{\"sale\":{\"id\":\"eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee\",\"siteId\":\"dddddddd-dddd-4ddd-8ddd-dddddddddddd\","
        + "\"siteName\":\"A very long outlet name that is wider than the fifty-eight millimetre paper roll\",\"bundleId\":\"flex\","
        + "\"priceMinor\":150,\"currency\":\"USD\",\"startBy\":\"2027-01-02T18:00:00.000Z\",\"soldAt\":\"2026-12-06T10:15:00.000Z\","
        + "\"validitySeconds\":604800,\"delivery\":\"paper\",\"simulation\":false,\"payment\":{\"method\":\"cash\","
        + "\"evidence\":\"agent_attestation\",\"receivedMinor\":150,\"currency\":\"USD\",\"confirmedAt\":\"2026-12-06T10:15:00.000Z\"}},"
        + "\"voucher\":{\"id\":\"ffffffff-ffff-4fff-8fff-ffffffffffff\",\"code\":\"ABCD-EFGH-JKLM-NPQR\",\"state\":\"valid\"}}}";

    private static int darkDots(MonoImage image, int top, int bottom) {
        int dots = 0;
        for (int y = top; y < bottom; y++) for (int x = 0; x < image.width; x++) if (image.get(x, y)) dots++;
        return dots;
    }

    @Test public void aPaidReceiptRendersAs384DotsWithTextAndAScannableVoucher() throws Exception {
        rendersWhole(CLAIM);
    }

    @Test public void aReceiptForSeveralPhonesKeepsTheSameLength() throws Exception {
        rendersWhole(CLAIM.replace("\"simulation\":false", "\"simulation\":true,\"phones\":5"));
    }

    private static void rendersWhole(String claim) throws Exception {
        ReceiptLayout layout = ReceiptLayout.of(ReceiptClaim.parse(claim, Locale.US, TimeZone.getTimeZone("UTC")));
        MonoImage image = ReceiptRenderer.render(layout);
        assertEquals(384, image.width);
        assertEquals(480, image.height);
        for (ReceiptLayout.Text text : layout.texts) {
            assertTrue(text.value, darkDots(image, text.top, text.top + text.lineHeight) > 20);
        }
        // Long names are shortened inside the side margins.
        for (int y = 0; y < image.height; y++) {
            for (int x = 0; x < 6; x++) {
                assertFalse(image.get(x, y));
                assertFalse(image.get(image.width - 1 - x, y));
            }
        }
        int[] pixels = new int[image.width * image.height];
        for (int y = 0; y < image.height; y++) {
            for (int x = 0; x < image.width; x++) pixels[y * image.width + x] = image.get(x, y) ? 0xFF000000 : 0xFFFFFFFF;
        }
        String scanned = new QRCodeReader().decode(new BinaryBitmap(new HybridBinarizer(
            new RGBLuminanceSource(image.width, image.height, pixels)))).getText();
        assertEquals("https://hotspot.pasofi.mobile.onesa.eu/connect#voucher?code=ABCDEFGHJKLMNPQR", scanned);
        byte[] raster = EscPos.raster(image);
        assertEquals(2 + 4 * 8 + 48 * 480 + 3, raster.length);
    }

    @Test public void aTestReceiptHasNoVoucherCode() throws Exception {
        String claim = "{\"job\":{\"saleId\":null,\"siteId\":\"dddddddd-dddd-4ddd-8ddd-dddddddddddd\",\"voucherId\":null,"
            + "\"kind\":\"test\",\"transport\":\"system\",\"status\":\"printing\",\"paperWidth\":58,\"copies\":1,\"reprint\":false},"
            + "\"receipt\":null}";
        MonoImage image = ReceiptRenderer.render(ReceiptLayout.of(ReceiptClaim.parse(claim, Locale.US, TimeZone.getDefault())));
        assertEquals(126, image.height);
        assertTrue(darkDots(image, 0, 41) > 100);
        assertEquals(0, darkDots(image, 100, 126));
    }
}
