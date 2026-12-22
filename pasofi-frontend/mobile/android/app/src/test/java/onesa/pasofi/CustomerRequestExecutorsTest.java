package onesa.pasofi;

import static org.junit.Assert.*;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collections;
import java.util.List;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.RejectedExecutionException;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;
import org.junit.After;
import org.junit.Test;

public class CustomerRequestExecutorsTest {
    private static final String ID = "17c4d8af-3950-44e1-84a0-f8b4d38c0862";
    private final CustomerRequestExecutors workers = new CustomerRequestExecutors();
    private final CountDownLatch release = new CountDownLatch(1);

    private static CustomerApiPolicy.Options options(String method, String path, String body) {
        CustomerApiPolicy.Options value = CustomerApiPolicy.parse(ID, path, method, body, null, "json");
        assertNotNull(path, value);
        return value;
    }
    private static final CustomerApiPolicy.Options READ = options("GET", "/api/usage", null),
        CHAT = options("POST", "/api/help/chat", "{\"message\":\"Help\"}"), LOGOUT = options("DELETE", "/api/session", null);
    private void hold() { try { release.await(5, TimeUnit.SECONDS); } catch (InterruptedException ignored) { Thread.currentThread().interrupt(); } }
    @After public void stop() { release.countDown(); workers.shutdownNow(); }

    @Test public void aSlowHelpAnswerDoesNotDelayBalanceOrSignOut() throws Exception {
        CountDownLatch finished = new CountDownLatch(2);
        workers.request(CHAT, CHAT.changesIdentity(), this::hold);
        workers.request(CHAT, CHAT.changesIdentity(), this::hold);
        workers.request(READ, READ.changesIdentity(), finished::countDown);
        workers.request(LOGOUT, LOGOUT.changesIdentity(), finished::countDown);
        assertTrue(finished.await(2, TimeUnit.SECONDS));
    }

    @Test public void ordinaryRequestsRunTogetherUpToTheLimit() throws Exception {
        CountDownLatch together = new CountDownLatch(CustomerRequestExecutors.ORDINARY_THREADS);
        AtomicInteger started = new AtomicInteger();
        for (int request = 0; request < CustomerRequestExecutors.ORDINARY_THREADS + 2; request++) {
            workers.request(READ, false, () -> { started.incrementAndGet(); together.countDown(); hold(); });
        }
        assertTrue(together.await(2, TimeUnit.SECONDS));
        Thread.sleep(100);
        assertEquals(CustomerRequestExecutors.ORDINARY_THREADS, started.get());
    }

    @Test public void startupAndIdentityChangesKeepTheirOrderEvenWhenEveryReadIsSlow() throws Exception {
        for (int request = 0; request < CustomerRequestExecutors.ORDINARY_THREADS; request++) workers.request(READ, false, this::hold);
        List<Integer> order = Collections.synchronizedList(new ArrayList<>());
        CountDownLatch finished = new CountDownLatch(3);
        workers.ordered(() -> { try { Thread.sleep(50); } catch (InterruptedException ignored) { } order.add(1); finished.countDown(); });
        // A session read that finishes an earlier sign-out is an identity change too.
        workers.request(READ, true, () -> { order.add(2); finished.countDown(); });
        workers.ordered(() -> { order.add(3); finished.countDown(); });
        assertTrue(finished.await(2, TimeUnit.SECONDS));
        assertEquals(Arrays.asList(1, 2, 3), order);
    }

    @Test public void aClosedPluginAcceptsNoMoreWork() {
        workers.shutdownNow();
        for (CustomerApiPolicy.Options options : Arrays.asList(READ, CHAT, LOGOUT)) {
            assertThrows(RejectedExecutionException.class, () -> workers.request(options, options.changesIdentity(), () -> { }));
        }
    }
}
