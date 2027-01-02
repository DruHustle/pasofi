package onesa.pasofi.netum;

import static org.junit.Assert.*;

import com.google.zxing.BinaryBitmap;
import com.google.zxing.LuminanceSource;
import com.google.zxing.RGBLuminanceSource;
import com.google.zxing.Result;
import com.google.zxing.common.HybridBinarizer;
import com.google.zxing.qrcode.QRCodeReader;
import java.text.DateFormat;
import java.util.Arrays;
import java.util.Locale;
import java.util.TimeZone;
import org.json.JSONObject;
import org.junit.Test;

public class ReceiptClaimTest {
    private static final String SITE = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
    private static final String SALE = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
    private static final String VOUCHER = "ffffffff-ffff-4fff-8fff-ffffffffffff";
    private static final TimeZone UTC = TimeZone.getTimeZone("UTC");

    private static JSONObject receiptClaim() throws Exception {
        JSONObject payment = new JSONObject().put("method", "cash").put("evidence", "agent_attestation")
            .put("receivedMinor", 150).put("currency", "USD").put("confirmedAt", "2026-12-06T10:15:00.000Z");
        JSONObject sale = new JSONObject().put("id", SALE).put("siteId", SITE).put("siteName", "Kuwadzana\u0007 outlet")
            .put("bundleId", "flex").put("priceMinor", 150).put("currency", "USD").put("startBy", "2027-01-02T18:00:00.000Z")
            .put("soldAt", "2026-12-06T10:15:00Z").put("validitySeconds", 604800).put("delivery", "paper")
            .put("simulation", false).put("payment", payment);
        JSONObject voucher = new JSONObject().put("id", VOUCHER).put("code", "abcd-efgh jklm-npqr").put("state", "valid");
        JSONObject job = new JSONObject().put("saleId", SALE.toUpperCase(Locale.ROOT)).put("siteId", SITE).put("voucherId", VOUCHER)
            .put("kind", "receipt").put("transport", "system").put("status", "printing").put("paperWidth", 58)
            .put("copies", 1).put("reprint", false);
        return new JSONObject().put("job", job).put("receipt", new JSONObject().put("sale", sale).put("voucher", voucher));
    }

    private static JSONObject testClaim() throws Exception {
        JSONObject job = new JSONObject().put("saleId", JSONObject.NULL).put("siteId", SITE).put("voucherId", JSONObject.NULL)
            .put("kind", "test").put("transport", "system").put("status", "printing").put("paperWidth", 58)
            .put("copies", 2).put("reprint", false);
        return new JSONObject().put("job", job).put("receipt", JSONObject.NULL);
    }

    private static ReceiptClaim.Printable parse(JSONObject claim) throws Exception {
        return ReceiptClaim.parse(claim.toString(), Locale.US, UTC);
    }

    private interface Change { void apply(JSONObject claim) throws Exception; }

    private static void rejects(JSONObject base, Change change) throws Exception {
        change.apply(base);
        try {
            parse(base);
            fail("Expected rejection of " + base);
        } catch (IllegalArgumentException expected) {
            assertEquals("invalid_receipt", expected.getMessage());
        }
    }

    private static JSONObject job(JSONObject claim) throws Exception { return claim.getJSONObject("job"); }
    private static JSONObject sale(JSONObject claim) throws Exception { return claim.getJSONObject("receipt").getJSONObject("sale"); }
    private static JSONObject payment(JSONObject claim) throws Exception { return sale(claim).getJSONObject("payment"); }
    private static JSONObject voucher(JSONObject claim) throws Exception { return claim.getJSONObject("receipt").getJSONObject("voucher"); }

    private static String decode(MonoImage image, int top, int height) throws Exception {
        int[] pixels = new int[image.width * height];
        for (int y = 0; y < height; y++) {
            for (int x = 0; x < image.width; x++) pixels[y * image.width + x] = image.get(x, top + y) ? 0xFF000000 : 0xFFFFFFFF;
        }
        LuminanceSource source = new RGBLuminanceSource(image.width, height, pixels);
        Result result = new QRCodeReader().decode(new BinaryBitmap(new HybridBinarizer(source)));
        return result.getText();
    }

    @Test public void aConfirmedCashPaperSaleListsTheIOSReceiptRows() throws Exception {
        ReceiptClaim.Printable receipt = parse(receiptClaim());
        DateFormat label = DateFormat.getDateTimeInstance(DateFormat.MEDIUM, DateFormat.SHORT, Locale.US);
        label.setTimeZone(UTC);
        String sold = label.format(new java.util.Date(1_796_552_100_000L));
        assertEquals(Arrays.asList("PasoFi", "Kuwadzana outlet", "flex · 7 d", "Cash paid $1.50", "Sale " + SALE,
            "Sold " + sold, "Start by " + label.format(new java.util.Date(1_798_912_800_000L))), receipt.rows);
        assertEquals("ABCDEFGHJKLMNPQR", receipt.voucherCode);
        assertEquals("https://hotspot.pasofi.mobile.onesa.eu/connect#voucher?code=ABCDEFGHJKLMNPQR", receipt.qrPayload());
        assertEquals(480, receipt.copyHeight);
        assertEquals(1, receipt.copies);
        assertFalse(receipt.reprint);
    }

    @Test public void demoAndReprintedReceiptsSayWhatTheyAre() throws Exception {
        JSONObject claim = receiptClaim();
        sale(claim).put("simulation", true);
        job(claim).put("reprint", true).put("copies", 2);
        ReceiptClaim.Printable receipt = parse(claim);
        assertEquals("Demo receipt", receipt.rows.get(receipt.rows.size() - 1));
        assertTrue(receipt.reprint);
        assertEquals(2, receipt.copies);
    }

    @Test public void aBundleForSeveralPhonesNamesTheNumberAndTheSameCode() throws Exception {
        JSONObject claim = receiptClaim();
        sale(claim).put("phones", 3);
        ReceiptClaim.Printable receipt = parse(claim);
        assertEquals("flex · 7 d · 3 phones at once", receipt.rows.get(2));
        assertEquals("Cash paid $1.50", receipt.rows.get(3));
        assertEquals(Arrays.asList("Scan on PasoFi Wi-Fi to redeem", "Enter the same code on each phone."), receipt.notes);
        sale(claim).put("simulation", true);
        assertEquals("Cash paid $1.50 · Demo receipt", parse(claim).rows.get(3));
        // One phone, no number, and anything that is not a number of phones: today's receipt.
        java.util.List<String> today = parse(receiptClaim()).rows;
        for (Object phones : new Object[]{1, 0, 6, -2, 2.5, "3", JSONObject.NULL}) {
            JSONObject other = receiptClaim();
            sale(other).put("phones", phones);
            assertEquals(today, parse(other).rows);
            assertEquals(Arrays.asList("Scan on PasoFi Wi-Fi to redeem"), parse(other).notes);
        }
    }

    @Test public void aTestJobHasNoVoucher() throws Exception {
        ReceiptClaim.Printable receipt = parse(testClaim());
        assertEquals(Arrays.asList("PasoFi", "Test receipt", "58 mm paper"), receipt.rows);
        assertNull(receipt.voucherCode);
        assertNull(receipt.qrPayload());
        assertEquals(126, receipt.copyHeight);
        JSONObject absent = testClaim();
        absent.remove("receipt");
        job(absent).remove("saleId");
        job(absent).remove("voucherId");
        assertEquals(3, parse(absent).rows.size());
    }

    @Test public void rejectsJobsThatAreNotAnActive58MillimetreSystemPrint() throws Exception {
        rejects(receiptClaim(), claim -> job(claim).put("transport", "epson_epos"));
        rejects(receiptClaim(), claim -> job(claim).put("status", "queued"));
        rejects(receiptClaim(), claim -> job(claim).put("paperWidth", 80));
        rejects(receiptClaim(), claim -> job(claim).put("paperWidth", "58"));
        rejects(receiptClaim(), claim -> job(claim).put("copies", 0));
        rejects(receiptClaim(), claim -> job(claim).put("copies", 6));
        rejects(receiptClaim(), claim -> job(claim).put("copies", 1.5));
        rejects(receiptClaim(), claim -> job(claim).put("reprint", "false"));
        rejects(receiptClaim(), claim -> job(claim).put("kind", "label"));
        rejects(receiptClaim(), claim -> job(claim).put("siteId", "outlet"));
        rejects(testClaim(), claim -> claim.put("receipt", receiptClaim().getJSONObject("receipt")));
        rejects(testClaim(), claim -> job(claim).put("saleId", SALE));
        rejects(testClaim(), claim -> job(claim).put("voucherId", VOUCHER));
    }

    @Test public void rejectsAReceiptThatIsNotTheJobsPaidCashVoucher() throws Exception {
        rejects(receiptClaim(), claim -> claim.remove("receipt"));
        rejects(receiptClaim(), claim -> job(claim).put("saleId", VOUCHER));
        rejects(receiptClaim(), claim -> job(claim).put("voucherId", SALE));
        rejects(receiptClaim(), claim -> sale(claim).put("siteId", SALE));
        rejects(receiptClaim(), claim -> voucher(claim).put("state", "redeemed"));
        rejects(receiptClaim(), claim -> sale(claim).put("delivery", "sms"));
        rejects(receiptClaim(), claim -> payment(claim).put("method", "card"));
        rejects(receiptClaim(), claim -> payment(claim).put("evidence", "provider"));
        rejects(receiptClaim(), claim -> payment(claim).put("receivedMinor", 100));
        rejects(receiptClaim(), claim -> payment(claim).put("currency", "ZWG"));
        rejects(receiptClaim(), claim -> payment(claim).put("confirmedAt", ""));
        rejects(receiptClaim(), claim -> { sale(claim).put("priceMinor", 0); payment(claim).put("receivedMinor", 0); });
        rejects(receiptClaim(), claim -> sale(claim).put("priceMinor", "150"));
        rejects(receiptClaim(), claim -> sale(claim).put("validitySeconds", 0));
        rejects(receiptClaim(), claim -> { sale(claim).put("currency", "usd"); payment(claim).put("currency", "usd"); });
        rejects(receiptClaim(), claim -> sale(claim).remove("siteName"));
        rejects(receiptClaim(), claim -> sale(claim).put("simulation", JSONObject.NULL));
        rejects(receiptClaim(), claim -> voucher(claim).put("code", "ABCD-EFGH-JKLM-NPQI"));
        rejects(receiptClaim(), claim -> voucher(claim).put("code", "ABCD-EFGH-JKLM-NPQ"));
        rejects(receiptClaim(), claim -> voucher(claim).put("code", 1234));
    }

    @Test public void rejectsAnythingButAJsonObject() throws Exception {
        for (String body : new String[]{"", "[]", "null", "\"job\"", "{\"job\":", "{}"}) {
            try {
                ReceiptClaim.parse(body, Locale.US, UTC);
                fail("Expected rejection of " + body);
            } catch (IllegalArgumentException expected) {
                assertEquals("invalid_receipt", expected.getMessage());
            }
        }
    }

    @Test public void labelsFollowTheIOSFormatting() throws Exception {
        assertEquals("7 d", ReceiptClaim.duration(604_800));
        assertEquals("3 h", ReceiptClaim.duration(10_800));
        assertEquals("90 min", ReceiptClaim.duration(5_400));
        assertEquals("1 min", ReceiptClaim.duration(30));
        assertEquals("$1.50", ReceiptClaim.amount(150, "USD", Locale.US));
        assertTrue(ReceiptClaim.amount(150, "XQQ", Locale.US).contains("1.50"));
        assertEquals("not a date", ReceiptClaim.dateLabel("not a date", Locale.US, UTC));
        assertNotEquals("2026-12-06T10:15:00.000Z", ReceiptClaim.dateLabel("2026-12-06T10:15:00.000Z", Locale.US, UTC));
        char[] long_ = new char[150];
        Arrays.fill(long_, 'x');
        assertEquals(100, ReceiptClaim.bounded(new String(long_)).length());
        assertEquals("ab", ReceiptClaim.bounded("a\u0000​b"));
    }

    @Test public void layoutMatchesTheIOSReceiptAndItsQrCodeScans() throws Exception {
        layoutFits(1);
        layoutFits(5);
    }

    private static void layoutFits(int phones) throws Exception {
        JSONObject claim = receiptClaim();
        job(claim).put("copies", 2);
        sale(claim).put("simulation", true).put("phones", phones);
        ReceiptClaim.Printable receipt = parse(claim);
        ReceiptLayout layout = ReceiptLayout.of(receipt);
        assertEquals(960, layout.height);
        assertEquals(2, layout.codes.size());
        long duplicates = layout.texts.stream().filter(text -> text.value.equals("Duplicate copy")).count();
        assertEquals(1, duplicates);
        assertEquals("ABCD EFGH JKLM NPQR", layout.texts.stream().filter(text -> text.style == ReceiptLayout.Style.CODE)
            .findFirst().get().value);
        for (ReceiptLayout.Text text : layout.texts) {
            int copy = text.top / receipt.copyHeight;
            assertTrue(text.value, text.top + text.lineHeight <= (copy + 1) * receipt.copyHeight);
        }
        MonoImage image = new MonoImage(ReceiptLayout.WIDTH, layout.height);
        layout.paintCodes(image);
        for (ReceiptLayout.Code code : layout.codes) {
            assertTrue(code.side() <= ReceiptLayout.QR_SIDE_LIMIT);
            assertEquals((ReceiptLayout.WIDTH - code.side()) / 2, code.left);
            int quiet = 4 * code.scale;
            assertEquals(receipt.qrPayload(), decode(image, code.top - quiet, code.side() + 2 * quiet));
        }
        byte[] raster = EscPos.raster(image);
        assertEquals(2 + 8 * 8 + 48 * 960 + 3, raster.length);
    }

    @Test public void fiveCopiesFitTheLongestRasterAndATestReceiptIsShort() throws Exception {
        JSONObject claim = receiptClaim();
        job(claim).put("copies", 5).put("reprint", true);
        ReceiptLayout layout = ReceiptLayout.of(parse(claim));
        assertEquals(EscPos.MAX_ROWS, layout.height);
        assertEquals(5, layout.texts.stream().filter(text -> text.value.equals("Duplicate copy")).count());
        ReceiptLayout test = ReceiptLayout.of(parse(testClaim()));
        assertEquals(252, test.height);
        assertTrue(test.codes.isEmpty());
        assertEquals(1, test.texts.stream().filter(text -> text.value.equals("Duplicate copy")).count());
    }
}
