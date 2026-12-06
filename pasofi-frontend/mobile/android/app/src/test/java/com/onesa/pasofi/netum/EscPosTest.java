package com.onesa.pasofi.netum;

import static org.junit.Assert.*;

import java.io.ByteArrayOutputStream;
import java.nio.charset.StandardCharsets;
import java.util.Arrays;
import org.junit.Test;

public class EscPosTest {
    private static final byte[] INIT = {0x1B, 0x40};
    private static final byte[] FEED = {0x1B, 0x64, 4};

    private static byte[] join(byte[]... parts) {
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        for (byte[] part : parts) out.write(part, 0, part.length);
        return out.toByteArray();
    }

    private static byte[] ascii(String value) { return value.getBytes(StandardCharsets.US_ASCII); }

    private static void rejectsText(String text) {
        try {
            EscPos.text(text);
            fail("Expected text rejection");
        } catch (IllegalArgumentException expected) {
            assertEquals("invalid_text", expected.getMessage());
        }
    }

    private static void rejectsRaster(MonoImage image) {
        try {
            EscPos.raster(image);
            fail("Expected raster rejection");
        } catch (IllegalArgumentException expected) {
            assertEquals("invalid_raster", expected.getMessage());
        }
    }

    @Test public void textInitializesPrintsAndFeedsPastTheTearBar() {
        assertArrayEquals(join(INIT, ascii("PasoFi\nCash\tpaid\n"), FEED), EscPos.text("PasoFi\nCash\tpaid"));
        assertArrayEquals(join(INIT, ascii("Ends with a newline\n"), FEED), EscPos.text("Ends with a newline\n"));
    }

    @Test public void textOutsidePrintableAsciiBecomesAQuestionMark() {
        assertArrayEquals(join(INIT, ascii("Caf? ? ?\n"), FEED), EscPos.text("Café € 🖨"));
    }

    @Test public void textRejectsControlCharactersAndOversizedReceipts() {
        rejectsText(null);
        rejectsText("");
        rejectsText("carriage\rreturn");
        rejectsText("bell\u0007");
        rejectsText("escape\u001b@");
        rejectsText("hidden​text");
        rejectsText("line separator");
        char[] large = new char[EscPos.MAX_TEXT_BYTES + 1];
        Arrays.fill(large, 'a');
        rejectsText(new String(large));
        char[] wide = new char[EscPos.MAX_TEXT_BYTES / 2 + 1];
        Arrays.fill(wide, 'é');
        rejectsText(new String(wide));
        large = new char[EscPos.MAX_TEXT_BYTES];
        Arrays.fill(large, 'a');
        assertEquals(2 + EscPos.MAX_TEXT_BYTES + 1 + 3, EscPos.text(new String(large)).length);
    }

    @Test public void rasterUsesGsV0WithLittleEndianSizesAndMsbFirstDots() {
        MonoImage image = new MonoImage(384, 2);
        image.set(0, 0);
        image.set(7, 0);
        image.set(383, 1);
        byte[] encoded = EscPos.raster(image);
        byte[] header = {0x1D, 0x76, 0x30, 0, 48, 0, 2, 0};
        byte[] rows = new byte[96];
        rows[0] = (byte) 0x81;
        rows[95] = 0x01;
        assertArrayEquals(join(INIT, header, rows, FEED), encoded);
    }

    @Test public void tallRastersAreSentInBandsThatTogetherCoverEveryRow() {
        MonoImage image = new MonoImage(20, 300);
        for (int y = 0; y < 300; y++) image.set(y % 20, y);
        byte[] encoded = EscPos.raster(image);
        assertEquals(3, image.rowBytes);
        int offset = 2;
        int[] bands = {128, 128, 44};
        ByteArrayOutputStream rows = new ByteArrayOutputStream();
        for (int band : bands) {
            assertArrayEquals(new byte[]{0x1D, 0x76, 0x30, 0, 3, 0, (byte) band, 0}, Arrays.copyOfRange(encoded, offset, offset + 8));
            offset += 8;
            rows.write(encoded, offset, band * 3);
            offset += band * 3;
        }
        assertArrayEquals(image.bits, rows.toByteArray());
        assertArrayEquals(FEED, Arrays.copyOfRange(encoded, offset, encoded.length));
    }

    @Test public void rasterLimitsMatchA58MillimetrePrintLine() {
        assertEquals(2 + 8 * 19 + 48 * 2400 + 3, EscPos.raster(new MonoImage(384, 2400)).length);
        rejectsRaster(null);
        rejectsRaster(new MonoImage(385, 1));
        rejectsRaster(new MonoImage(384, 2401));
    }

    @Test public void monochromeConversionThresholdsAgainstWhitePaper() {
        int[] pixels = {
            0xFF000000, // black
            0xFFFFFFFF, // white
            0x00000000, // transparent black is paper
            0xFF7F7F7F, // dark grey prints
            0xFF808080, // light grey does not
            0x80000000, // half-transparent black still prints
            0xFFFF0000, // saturated red is dark
            0xFF00FF00, // green is light
        };
        MonoImage image = MonoImage.fromArgb(8, 1, pixels);
        boolean[] expected = {true, false, false, true, false, true, true, false};
        for (int x = 0; x < expected.length; x++) assertEquals("pixel " + x, expected[x], image.get(x, 0));
        assertFalse(image.get(-1, 0));
        assertFalse(image.get(8, 0));
        try {
            MonoImage.fromArgb(2, 2, new int[3]);
            fail("Expected size rejection");
        } catch (IllegalArgumentException expectedRejection) {
            assertEquals("invalid_raster", expectedRejection.getMessage());
        }
    }
}
