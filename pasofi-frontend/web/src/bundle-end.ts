// Tells a customer once that their bundle is used up, on whichever screen is open.
// The service decides from its own records: a connection that merely ended is not a
// bundle that ended. The app and the website keep identical copies of this file.
import { useCallback, useEffect, useRef, useState } from 'react';
import { ApiError, apiRead } from './api';

export type EndedBundle = { id: string; reason: 'data' | 'time'; allowance_type: 'metered' | 'time_only'; byte_limit: string | null; validity_seconds: number; nextReady: boolean };
type BundleEnd = { running: boolean; ended: EndedBundle | null };

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
function validBundleEnd(value: unknown): value is BundleEnd {
  if (!record(value) || typeof value.running !== 'boolean' || value.ended === undefined) return false;
  const ended = value.ended;
  return ended === null || record(ended) && typeof ended.id === 'string' && uuid.test(ended.id) && (ended.reason === 'data' || ended.reason === 'time')
    && (ended.allowance_type === 'time_only' ? ended.byte_limit === null : ended.allowance_type === 'metered' && typeof ended.byte_limit === 'string' && /^[1-9]\d{0,18}$/.test(ended.byte_limit))
    && Number.isSafeInteger(ended.validity_seconds) && (ended.validity_seconds as number) > 0 && typeof ended.nextReady === 'boolean';
}

// Noted by every balance that is read, so that only a phone with a running bundle keeps asking.
const inUseKey = 'pasofi.bundleInUse.v1', toldKey = 'pasofi.bundleEnded.v1', changed = 'pasofi:bundle-end', forgotten = 'pasofi:bundle-end-forgotten';
const memory = new Map<string, string>();
const read = (key: string) => { try { return localStorage.getItem(key); } catch { return memory.get(key) ?? null; } };
function write(key: string, value: string | null) {
  if (value === null) memory.delete(key); else memory.set(key, value);
  try { if (value === null) localStorage.removeItem(key); else localStorage.setItem(key, value); } catch { /* This page only. */ }
}
/** The moment a balance shows that no bundle runs any more, the service is asked why. */
export function noteBundleInUse(running: boolean) {
  if (running) { if (read(inUseKey) !== '1') write(inUseKey, '1'); }
  else if (read(inUseKey) === '1') dispatchEvent(new Event(changed));
}
/** Another customer on this phone must not hear about this one's bundle. */
export function forgetBundleEnd() { write(inUseKey, null); dispatchEvent(new Event(forgotten)); }

const checkEveryMs = 30_000, checkAgainMs = 8_000;

/**
 * `buying` while the customer buys, pays or redeems; `quiet` for any other time to say nothing.
 * `customerHere` says whether this phone may hold a customer at all, so a visitor is never asked about.
 */
export function useBundleEnd(buying: boolean, quietNow: boolean, customerHere: () => boolean) {
  const quiet = buying || quietNow;
  const [ended, setEnded] = useState<EndedBundle | null>(null), hushed = useRef(quiet), here = useRef(customerHere); hushed.current = quiet; here.current = customerHere;
  const check = useRef<(afterBuying: boolean) => void>(() => {}), stop = useRef(() => {}), bought = useRef(false);
  useEffect(() => {
    let controller: AbortController | null = null, last = -Infinity;
    const run = async ({ now = false, afterBuying = false } = {}) => {
      if (controller || hushed.current || document.hidden || !navigator.onLine || (!now && performance.now() - last < checkAgainMs)) return;
      const request = new AbortController(); controller = request; last = performance.now();
      try {
        const answer = await apiRead<unknown>('/api/ended-bundle', request.signal);
        if (request.signal.aborted || hushed.current || !validBundleEnd(answer)) return;
        const { ended: end, running } = answer;
        // Someone who has just bought or redeemed the next bundle knows.
        if (afterBuying && end?.nextReady) write(toldKey, end.id);
        const news = end && end.id !== read(toldKey) ? end : null;
        write(inUseKey, running || news ? '1' : null);
        // The same news leaves the open pop-up as it is.
        setEnded(before => before && news && before.id === news.id && before.nextReady === news.nextReady ? before : news);
      } catch (error) {
        if (!request.signal.aborted && error instanceof ApiError && error.status === 401) { write(inUseKey, null); setEnded(null); }
      } finally { if (controller === request) controller = null; }
    };
    const poll = () => { if (read(inUseKey) === '1') void run(); };
    const back = () => { if (read(inUseKey) === '1' || here.current()) void run(); };
    const forget = () => { controller?.abort(); controller = null; setEnded(null); };
    stop.current = forget;
    // Closed in one tab is closed in all.
    const storage = (event: StorageEvent) => { if (event.key === toldKey) setEnded(null); };
    check.current = afterBuying => { if (read(inUseKey) === '1' || here.current()) void run({ now: true, afterBuying }); };
    const timer = setInterval(poll, checkEveryMs);
    addEventListener(changed, poll); addEventListener(forgotten, forget); addEventListener('online', back); addEventListener('storage', storage); document.addEventListener('visibilitychange', back);
    return () => {
      controller?.abort(); clearInterval(timer);
      removeEventListener(changed, poll); removeEventListener(forgotten, forget); removeEventListener('online', back); removeEventListener('storage', storage); document.removeEventListener('visibilitychange', back);
    };
  }, []);
  // What was known before a purchase is out of date after it, so it is asked again.
  useEffect(() => { if (buying) bought.current = true; if (quiet) stop.current(); else { check.current(bought.current); bought.current = false; } }, [quiet, buying]);
  const close = useCallback(() => setEnded(open => { if (open) { write(toldKey, open.id); write(inUseKey, null); } return null; }), []);
  return { ended: quiet ? null : ended, close };
}
