import { useCallback, useEffect, useRef } from 'react';
import { ApiError } from './api';
import { endsIn, hasEnded } from './page-clock';

const everyMs = 20_000, tooManyMs = 60_000;
// The line can come back while the failed read was still waiting for its answer. Nobody listened then.
const backWithinMs = 15_000; let onlineAt = -Infinity;
if (typeof addEventListener === 'function') addEventListener('online', () => { onlineAt = performance.now(); });
/**
 * Repeats a first read that got no answer, so that a page never needs a reload to get going:
 * as soon as the phone is online, also when that was while the read failed, or the page is looked at again, and every 20 seconds.
 * Never while the page is hidden, and never twice at once. Those two moments and the returned
 * function, for a button, allow the quick repeats of `apiRead`; the regular round asks once.
 */
export function useKeepAsking(waiting: boolean, ask: (quick: boolean) => Promise<unknown>): () => void {
  const latest = useRef(ask), start = useRef(() => {}), answeredBack = useRef(-Infinity);
  useEffect(() => { latest.current = ask; });
  useEffect(() => {
    if (!waiting) return;
    let asking = false, notBefore = 0;
    const again = (quick: boolean) => {
      if (asking || document.hidden || !hasEnded(notBefore)) return;
      asking = true;
      void latest.current(quick)
        .catch(error => { if (error instanceof ApiError && error.status === 429) notBefore = endsIn(error.retryAfterMs ?? tooManyMs); })
        .finally(() => { asking = false; });
    };
    const now = () => again(true), timer = setInterval(() => again(false), everyMs);
    start.current = now;
    addEventListener('online', now); document.addEventListener('visibilitychange', now);
    // Once for each time the line comes back, so that a service that stays down is not asked without a pause.
    if (onlineAt > answeredBack.current && performance.now() - onlineAt < backWithinMs) { answeredBack.current = onlineAt; now(); }
    return () => { start.current = () => {}; clearInterval(timer); removeEventListener('online', now); document.removeEventListener('visibilitychange', now); };
  }, [waiting]);
  return useCallback(() => start.current(), []);
}
