package com.onesa.pasofi.netum;

import android.os.Handler;
import android.os.Looper;
import android.os.SystemClock;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/** Main-thread handler, background workers and the print screen's visibility. */
final class AndroidPlatform implements NetumPrinterTransport.Platform {
    // Connect and close must run concurrently: close aborts a blocking RFCOMM connect.
    static final ExecutorService WORKERS = Executors.newCachedThreadPool(task -> {
        Thread thread = new Thread(task, "pasofi-netum");
        thread.setDaemon(true);
        return thread;
    });

    private final Handler main = new Handler(Looper.getMainLooper());
    private volatile boolean foreground;

    void setForeground(boolean visible) { foreground = visible; }

    @Override public boolean isMainThread() { return Looper.myLooper() == Looper.getMainLooper(); }
    @Override public boolean isForeground() { return foreground; }
    @Override public long uptimeMillis() { return SystemClock.uptimeMillis(); }
    @Override public void post(Runnable task) { main.post(task); }
    @Override public void postDelayed(Runnable task, long delayMillis) { main.postDelayed(task, delayMillis); }
    @Override public void background(Runnable task) { WORKERS.execute(task); }
    @Override public void sleep(long millis) throws InterruptedException { Thread.sleep(millis); }
}
