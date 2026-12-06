package com.onesa.pasofi.netum;

/** A 1-bit raster in printer order: rows top to bottom, most significant bit leftmost, 1 = black dot. */
final class MonoImage {
    final int width;
    final int height;
    final int rowBytes;
    final byte[] bits;

    MonoImage(int width, int height) {
        if (width < 1 || height < 1 || (long) width * height > 4_000_000L) throw new IllegalArgumentException("invalid_raster");
        this.width = width;
        this.height = height;
        this.rowBytes = (width + 7) / 8;
        this.bits = new byte[rowBytes * height];
    }

    /** Thresholds ARGB pixels composited over white paper. */
    static MonoImage fromArgb(int width, int height, int[] pixels) {
        MonoImage image = new MonoImage(width, height);
        if (pixels == null || pixels.length != width * height) throw new IllegalArgumentException("invalid_raster");
        for (int y = 0; y < height; y++) {
            for (int x = 0; x < width; x++) {
                int pixel = pixels[y * width + x];
                int alpha = pixel >>> 24;
                int red = (pixel >> 16) & 0xff, green = (pixel >> 8) & 0xff, blue = pixel & 0xff;
                int luminance = (red * 299 + green * 587 + blue * 114) / 1000;
                int onWhite = (luminance * alpha + 255 * (255 - alpha)) / 255;
                if (onWhite < 128) image.set(x, y);
            }
        }
        return image;
    }

    void set(int x, int y) {
        if (x < 0 || y < 0 || x >= width || y >= height) return;
        bits[y * rowBytes + x / 8] |= (byte) (0x80 >>> (x % 8));
    }

    boolean get(int x, int y) {
        if (x < 0 || y < 0 || x >= width || y >= height) return false;
        return (bits[y * rowBytes + x / 8] & (0x80 >>> (x % 8))) != 0;
    }

    void fill(int left, int top, int fillWidth, int fillHeight) {
        for (int y = top; y < top + fillHeight; y++) {
            for (int x = left; x < left + fillWidth; x++) set(x, y);
        }
    }
}
