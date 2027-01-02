package onesa.pasofi.netum;

import com.google.zxing.BarcodeFormat;
import com.google.zxing.EncodeHintType;
import com.google.zxing.WriterException;
import com.google.zxing.common.BitMatrix;
import com.google.zxing.qrcode.QRCodeWriter;
import com.google.zxing.qrcode.decoder.ErrorCorrectionLevel;
import java.util.ArrayList;
import java.util.Collections;
import java.util.EnumMap;
import java.util.List;
import java.util.Map;

/** Positions on the 384-dot receipt, matching the iOS raster. Text is drawn by the platform; QR modules are painted directly. */
final class ReceiptLayout {
    static final int WIDTH = 384;
    static final int MARGIN = 12;
    static final int QR_SIDE_LIMIT = 232;

    enum Style { TITLE, BODY, EMPHASIS, CODE, NOTE }

    static final class Text {
        final String value;
        final Style style;
        final int top;
        final int lineHeight;

        Text(String value, Style style, int top, int lineHeight) {
            this.value = value;
            this.style = style;
            this.top = top;
            this.lineHeight = lineHeight;
        }
    }

    static final class Code {
        final BitMatrix modules;
        final int left;
        final int top;
        final int scale;

        Code(BitMatrix modules, int left, int top, int scale) {
            this.modules = modules;
            this.left = left;
            this.top = top;
            this.scale = scale;
        }

        int side() { return modules.getWidth() * scale; }
    }

    final int height;
    final List<Text> texts;
    final List<Code> codes;

    private ReceiptLayout(int height, List<Text> texts, List<Code> codes) {
        this.height = height;
        this.texts = Collections.unmodifiableList(texts);
        this.codes = Collections.unmodifiableList(codes);
    }

    static ReceiptLayout of(ReceiptClaim.Printable receipt) {
        BitMatrix qr = receipt.voucherCode == null ? null : encode(receipt.qrPayload());
        List<Text> texts = new ArrayList<>();
        List<Code> codes = new ArrayList<>();
        for (int copy = 0; copy < receipt.copies; copy++) {
            int y = copy * receipt.copyHeight + MARGIN;
            for (int index = 0; index < receipt.rows.size(); index++) {
                boolean title = index == 0;
                int lineHeight = title ? 29 : 20;
                texts.add(new Text(receipt.rows.get(index), title ? Style.TITLE : Style.BODY, y, lineHeight));
                y += lineHeight;
            }
            if (receipt.reprint || copy > 0) {
                texts.add(new Text("Duplicate copy", Style.EMPHASIS, y, 20));
                y += 20;
            }
            if (qr != null) {
                texts.add(new Text(groups(receipt.voucherCode), Style.CODE, y, 28));
                y += 28;
                int modules = qr.getWidth();
                int scale = QR_SIDE_LIMIT / (modules + 8);
                int side = modules * scale;
                y += 4 * scale;
                codes.add(new Code(qr, (WIDTH - side) / 2, y, scale));
                y += side + 4 * scale;
                for (String note : receipt.notes) {
                    texts.add(new Text(note, Style.NOTE, y, 18));
                    y += 18;
                }
            }
        }
        int height = receipt.copyHeight * receipt.copies;
        if (height > EscPos.MAX_ROWS) throw new IllegalArgumentException("invalid_receipt");
        return new ReceiptLayout(height, texts, codes);
    }

    static String groups(String code) {
        StringBuilder out = new StringBuilder();
        for (int index = 0; index < code.length(); index += 4) {
            if (index > 0) out.append(' ');
            out.append(code, index, Math.min(code.length(), index + 4));
        }
        return out.toString();
    }

    static BitMatrix encode(String payload) {
        Map<EncodeHintType, Object> hints = new EnumMap<>(EncodeHintType.class);
        hints.put(EncodeHintType.ERROR_CORRECTION, ErrorCorrectionLevel.M);
        hints.put(EncodeHintType.MARGIN, 0);
        // The payload is ASCII; no character-set hint, so no ECI segment that some scanners mishandle.
        try {
            // Width and height 0 return one matrix cell per QR module.
            return new QRCodeWriter().encode(payload, BarcodeFormat.QR_CODE, 0, 0, hints);
        } catch (WriterException | IllegalArgumentException error) {
            throw new IllegalArgumentException("invalid_receipt");
        }
    }

    /** Paints the QR modules as solid squares so the code stays sharp after thresholding. */
    void paintCodes(MonoImage image) {
        if (image.width != WIDTH || image.height != height) throw new IllegalArgumentException("invalid_raster");
        for (Code code : codes) {
            for (int row = 0; row < code.modules.getHeight(); row++) {
                for (int column = 0; column < code.modules.getWidth(); column++) {
                    if (code.modules.get(column, row)) {
                        image.fill(code.left + column * code.scale, code.top + row * code.scale, code.scale, code.scale);
                    }
                }
            }
        }
    }
}
