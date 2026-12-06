package com.onesa.pasofi.netum;

import android.graphics.Bitmap;
import android.graphics.Canvas;
import android.graphics.Color;
import android.graphics.Paint;
import android.graphics.Typeface;
import android.text.TextPaint;
import android.text.TextUtils;

/** Draws the receipt text with the platform fonts, thresholds it and paints the QR modules. */
final class ReceiptRenderer {
    private ReceiptRenderer() {}

    static MonoImage render(ReceiptLayout layout) {
        Bitmap bitmap = Bitmap.createBitmap(ReceiptLayout.WIDTH, layout.height, Bitmap.Config.ARGB_8888);
        try {
            Canvas canvas = new Canvas(bitmap);
            canvas.drawColor(Color.WHITE);
            TextPaint paint = new TextPaint(Paint.ANTI_ALIAS_FLAG);
            paint.setColor(Color.BLACK);
            paint.setTextAlign(Paint.Align.CENTER);
            float available = ReceiptLayout.WIDTH - 2f * ReceiptLayout.MARGIN;
            for (ReceiptLayout.Text text : layout.texts) {
                style(paint, text.style);
                CharSequence fitted = TextUtils.ellipsize(text.value, paint, available, TextUtils.TruncateAt.MIDDLE);
                Paint.FontMetrics metrics = paint.getFontMetrics();
                float baseline = text.top + (text.lineHeight - (metrics.descent - metrics.ascent)) / 2f - metrics.ascent;
                canvas.drawText(fitted, 0, fitted.length(), ReceiptLayout.WIDTH / 2f, baseline, paint);
            }
            int[] pixels = new int[ReceiptLayout.WIDTH * layout.height];
            bitmap.getPixels(pixels, 0, ReceiptLayout.WIDTH, 0, 0, ReceiptLayout.WIDTH, layout.height);
            MonoImage image = MonoImage.fromArgb(ReceiptLayout.WIDTH, layout.height, pixels);
            layout.paintCodes(image);
            return image;
        } finally {
            bitmap.recycle();
        }
    }

    private static void style(TextPaint paint, ReceiptLayout.Style style) {
        switch (style) {
            case TITLE:
                paint.setTypeface(Typeface.DEFAULT_BOLD);
                paint.setTextSize(24);
                break;
            case EMPHASIS:
                paint.setTypeface(Typeface.DEFAULT_BOLD);
                paint.setTextSize(16);
                break;
            case CODE:
                paint.setTypeface(Typeface.create(Typeface.MONOSPACE, Typeface.BOLD));
                paint.setTextSize(24);
                break;
            case NOTE:
                paint.setTypeface(Typeface.DEFAULT);
                paint.setTextSize(15);
                break;
            default:
                paint.setTypeface(Typeface.DEFAULT);
                paint.setTextSize(16);
        }
    }
}
