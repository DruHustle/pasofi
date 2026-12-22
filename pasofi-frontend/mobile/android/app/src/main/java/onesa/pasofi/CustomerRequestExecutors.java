package onesa.pasofi;

import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * Threads for customer HTTP. A request's deadline starts when the app accepts
 * it, so one slow answer must not hold back the others: ordinary requests share
 * a small pool and a long help answer has its own thread. Startup and every
 * identity change keep one thread, in the order the app accepted them.
 */
final class CustomerRequestExecutors {
    static final int ORDINARY_THREADS = 4;
    private final ExecutorService ordered = Executors.newSingleThreadExecutor();
    private final ExecutorService ordinary = Executors.newFixedThreadPool(ORDINARY_THREADS);
    private final ExecutorService helpChat = Executors.newSingleThreadExecutor();

    void ordered(Runnable work) { ordered.execute(work); }

    void request(CustomerApiPolicy.Options options, boolean changesIdentity, Runnable work) {
        (changesIdentity ? ordered : options.helpChat() ? helpChat : ordinary).execute(work);
    }

    void shutdownNow() { ordered.shutdownNow(); ordinary.shutdownNow(); helpChat.shutdownNow(); }
}
