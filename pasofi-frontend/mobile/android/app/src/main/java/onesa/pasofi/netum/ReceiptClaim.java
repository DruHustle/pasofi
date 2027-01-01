package onesa.pasofi.netum;

import java.text.NumberFormat;
import java.text.ParseException;
import java.text.SimpleDateFormat;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collections;
import java.util.Currency;
import java.util.Date;
import java.util.List;
import java.util.Locale;
import java.util.TimeZone;
import java.util.regex.Pattern;
import org.json.JSONException;
import org.json.JSONObject;
import org.json.JSONTokener;

/**
 * Validates the claimed print job and paid receipt the same way as the iOS route, then lists what to print.
 * Only a 58 mm system job that is now printing, and either a voucher-free test or a confirmed cash paper sale
 * with its valid voucher, is accepted.
 */
final class ReceiptClaim {
    static final String VOUCHER_LINK = "https://hotspot.pasofi.mobile.onesa.eu/connect#voucher?code=";
    private static final String REDEEM = "Scan on PasoFi Wi-Fi to redeem";
    private static final Pattern UUID = Pattern.compile("^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$");
    private static final Pattern CURRENCY = Pattern.compile("^[A-Z]{3}$");
    private static final Pattern VOUCHER = Pattern.compile("^[A-HJ-NP-Z2-9]{16}$");

    /** What one copy of the receipt shows. Copies are stacked into one raster, like the iOS sheet. */
    static final class Printable {
        final List<String> rows;
        final String voucherCode;
        final int copies;
        final boolean reprint;
        final int copyHeight;
        /** Under the QR code: how the voucher is used. */
        final List<String> notes;

        Printable(List<String> rows, String voucherCode, int copies, boolean reprint, int copyHeight, String... notes) {
            this.rows = Collections.unmodifiableList(rows);
            this.voucherCode = voucherCode;
            this.copies = copies;
            this.reprint = reprint;
            this.copyHeight = copyHeight;
            this.notes = Collections.unmodifiableList(Arrays.asList(notes));
        }

        String qrPayload() { return voucherCode == null ? null : VOUCHER_LINK + voucherCode; }
    }

    private ReceiptClaim() {}

    static Printable parse(String body, Locale locale, TimeZone zone) {
        try {
            Object root = new JSONTokener(body).nextValue();
            if (!(root instanceof JSONObject)) throw invalid();
            JSONObject claim = (JSONObject) root;
            JSONObject job = object(claim, "job");
            if (!"system".equals(string(job, "transport")) || !"printing".equals(string(job, "status"))
                || integer(job, "paperWidth") != 58) throw invalid();
            int copies = (int) integer(job, "copies");
            if (copies < 1 || copies > 5) throw invalid();
            boolean reprint = bool(job, "reprint");
            String kind = string(job, "kind");
            String siteId = uuid(job, "siteId");
            if ("test".equals(kind)) {
                if (!absent(claim, "receipt") || !absent(job, "saleId") || !absent(job, "voucherId")) throw invalid();
                List<String> rows = new ArrayList<>();
                rows.add("PasoFi");
                rows.add("Test receipt");
                rows.add("58 mm paper");
                return new Printable(rows, null, copies, reprint, 126);
            }
            if (!"receipt".equals(kind)) throw invalid();
            JSONObject receipt = object(claim, "receipt");
            JSONObject sale = object(receipt, "sale");
            JSONObject payment = object(sale, "payment");
            JSONObject voucher = object(receipt, "voucher");
            String saleId = uuid(sale, "id");
            long price = integer(sale, "priceMinor");
            long validity = integer(sale, "validitySeconds");
            String currency = string(sale, "currency");
            if (!saleId.equals(uuid(job, "saleId")) || !uuid(sale, "siteId").equals(siteId)
                || !uuid(voucher, "id").equals(uuid(job, "voucherId"))
                || !"valid".equals(string(voucher, "state")) || !"paper".equals(string(sale, "delivery"))
                || !"cash".equals(string(payment, "method")) || !"agent_attestation".equals(string(payment, "evidence"))
                || integer(payment, "receivedMinor") != price || !currency.equals(string(payment, "currency"))
                || string(payment, "confirmedAt").isEmpty() || price <= 0 || validity <= 0
                || !CURRENCY.matcher(currency).matches()) throw invalid();
            String code = string(voucher, "code").toUpperCase(Locale.ROOT).replaceAll("[\\s-]", "");
            if (!VOUCHER.matcher(code).matches()) throw invalid();
            long phones = severalPhones(sale);
            boolean demo = bool(sale, "simulation");
            List<String> rows = new ArrayList<>();
            rows.add("PasoFi");
            rows.add(bounded(string(sale, "siteName")));
            rows.add(bounded(string(sale, "bundleId")) + " · " + duration(validity) + (phones > 0 ? " · " + phones + " phones at once" : ""));
            // The line for several phones takes the room of the demo mark, so five copies still fit one raster.
            rows.add("Cash paid " + amount(price, currency, locale) + (demo && phones > 0 ? " · Demo receipt" : ""));
            rows.add("Sale " + saleId);
            rows.add("Sold " + dateLabel(string(sale, "soldAt"), locale, zone));
            rows.add("Start by " + dateLabel(string(sale, "startBy"), locale, zone));
            if (demo && phones == 0) rows.add("Demo receipt");
            return phones > 0 ? new Printable(rows, code, copies, reprint, 480, REDEEM, "Enter the same code on each phone.")
                : new Printable(rows, code, copies, reprint, 480, REDEEM);
        } catch (JSONException | ClassCastException | NullPointerException error) {
            throw invalid();
        }
    }

    private static IllegalArgumentException invalid() {
        return new IllegalArgumentException("invalid_receipt");
    }

    private static boolean absent(JSONObject object, String key) {
        return !object.has(key) || object.isNull(key);
    }

    private static JSONObject object(JSONObject parent, String key) {
        Object value = parent.opt(key);
        if (!(value instanceof JSONObject)) throw invalid();
        return (JSONObject) value;
    }

    // Android's org.json coerces types in getString/getInt; these accessors do not.
    private static String string(JSONObject parent, String key) {
        Object value = parent.opt(key);
        if (!(value instanceof String)) throw invalid();
        return (String) value;
    }

    private static long integer(JSONObject parent, String key) {
        Object value = parent.opt(key);
        if (!(value instanceof Integer) && !(value instanceof Long)) throw invalid();
        return ((Number) value).longValue();
    }

    /** Only a service with several phones per bundle sends the number. No receipt is refused because of it. */
    private static long severalPhones(JSONObject sale) {
        Object value = sale.opt("phones");
        long phones = value instanceof Integer || value instanceof Long ? ((Number) value).longValue() : 0;
        return phones > 1 && phones <= 5 ? phones : 0;
    }

    private static boolean bool(JSONObject parent, String key) {
        Object value = parent.opt(key);
        if (!(value instanceof Boolean)) throw invalid();
        return (Boolean) value;
    }

    private static String uuid(JSONObject parent, String key) {
        String value = string(parent, key);
        if (!UUID.matcher(value).matches()) throw invalid();
        return value.toLowerCase(Locale.ROOT);
    }

    static String bounded(String value) {
        StringBuilder out = new StringBuilder();
        int count = 0;
        for (int index = 0; index < value.length() && count < 100; ) {
            int point = value.codePointAt(index);
            index += Character.charCount(point);
            int type = Character.getType(point);
            if (type == Character.CONTROL || type == Character.FORMAT) continue;
            out.appendCodePoint(point);
            count++;
        }
        return out.toString();
    }

    static String duration(long seconds) {
        if (seconds % 86_400 == 0) return (seconds / 86_400) + " d";
        if (seconds % 3_600 == 0) return (seconds / 3_600) + " h";
        return Math.max(1, seconds / 60) + " min";
    }

    static String amount(long minor, String currency, Locale locale) {
        try {
            NumberFormat format = NumberFormat.getCurrencyInstance(locale);
            format.setCurrency(Currency.getInstance(currency));
            format.setMinimumFractionDigits(2);
            format.setMaximumFractionDigits(2);
            return format.format(minor / 100.0);
        } catch (IllegalArgumentException unknownCurrency) {
            return currency + " " + String.format(Locale.ROOT, "%.2f", minor / 100.0);
        }
    }

    static String dateLabel(String value, Locale locale, TimeZone zone) {
        for (String pattern : new String[]{"yyyy-MM-dd'T'HH:mm:ss.SSSXXX", "yyyy-MM-dd'T'HH:mm:ssXXX"}) {
            SimpleDateFormat parser = new SimpleDateFormat(pattern, Locale.ROOT);
            parser.setLenient(false);
            try {
                Date date = parser.parse(value);
                if (date == null) continue;
                java.text.DateFormat label = java.text.DateFormat.getDateTimeInstance(
                    java.text.DateFormat.MEDIUM, java.text.DateFormat.SHORT, locale);
                label.setTimeZone(zone);
                return label.format(date);
            } catch (ParseException | IllegalArgumentException ignored) {
                // Try the next ISO 8601 form, then print the bounded value.
            }
        }
        return bounded(value);
    }
}
