package com.onesa.pasofi.netum;

import java.io.ByteArrayOutputStream;
import java.nio.charset.StandardCharsets;

/** ESC/POS commands for 58 mm printers with a 384-dot print line, such as the NETUM NT-1809 and NT-1809DD. */
final class EscPos {
    static final int MAX_DOTS = 384;
    static final int MAX_ROWS = 2400;
    static final int MAX_TEXT_BYTES = 4096;
    /** Smaller raster bands suit printers with small receive buffers. */
    static final int BAND_ROWS = 128;
    /** Moves the last printed line past the tear bar. */
    static final int FEED_LINES = 4;

    private static final byte ESC = 0x1B, GS = 0x1D;

    private EscPos() {}

    /**
     * Plain receipt text. Printable ASCII passes through; other printable characters become '?'
     * because the printer's code page is not known. Control characters other than newline and tab are rejected.
     */
    static byte[] text(String text) {
        if (text == null || text.isEmpty() || text.getBytes(StandardCharsets.UTF_8).length > MAX_TEXT_BYTES) {
            throw new IllegalArgumentException("invalid_text");
        }
        ByteArrayOutputStream out = new ByteArrayOutputStream(text.length() + 8);
        initialize(out);
        int last = -1;
        for (int index = 0; index < text.length(); ) {
            int point = text.codePointAt(index);
            index += Character.charCount(point);
            int type = Character.getType(point);
            boolean control = type == Character.CONTROL || type == Character.FORMAT
                || type == Character.LINE_SEPARATOR || type == Character.PARAGRAPH_SEPARATOR;
            if (point == '\n' || point == '\t') last = point;
            else if (control) throw new IllegalArgumentException("invalid_text");
            else last = point >= 0x20 && point <= 0x7E ? point : '?';
            out.write(last);
        }
        if (last != '\n') out.write('\n');
        feed(out);
        return out.toByteArray();
    }

    /** GS v 0 raster bit image in bands, for images up to 384 by 2400 dots. */
    static byte[] raster(MonoImage image) {
        if (image == null || image.width > MAX_DOTS || image.height > MAX_ROWS) throw new IllegalArgumentException("invalid_raster");
        ByteArrayOutputStream out = new ByteArrayOutputStream(image.bits.length + 8 * (image.height / BAND_ROWS + 1) + 8);
        initialize(out);
        for (int top = 0; top < image.height; top += BAND_ROWS) {
            int rows = Math.min(BAND_ROWS, image.height - top);
            out.write(GS);
            out.write('v');
            out.write('0');
            out.write(0);
            out.write(image.rowBytes & 0xff);
            out.write((image.rowBytes >> 8) & 0xff);
            out.write(rows & 0xff);
            out.write((rows >> 8) & 0xff);
            out.write(image.bits, top * image.rowBytes, rows * image.rowBytes);
        }
        feed(out);
        return out.toByteArray();
    }

    private static void initialize(ByteArrayOutputStream out) {
        out.write(ESC);
        out.write('@');
    }

    private static void feed(ByteArrayOutputStream out) {
        out.write(ESC);
        out.write('d');
        out.write(FEED_LINES);
    }
}
