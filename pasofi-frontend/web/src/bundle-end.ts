// Tells a customer once that their bundle is used up, on whichever screen is open.
// The service decides from its own records: a connection that merely ended is not a
// bundle that ended. The app and the website keep identical copies of this file.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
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
const inUseKey = 'pasofi.bundleInUse.v1', toldKey = 'pasofi.bundleEnded.v1', redeemedKey = 'pasofi.bundleRedeemed.v1', changed = 'pasofi:bundle-end', outdated = 'pasofi:bundle-end-outdated';
const memory = new Map<string, string>();
let lastRunning = -Infinity;
const read = (key: string) => { try { return localStorage.getItem(key); } catch { return memory.get(key) ?? null; } };
function write(key: string, value: string | null) {
  if (value === null) memory.delete(key); else memory.set(key, value);
  try { if (value === null) localStorage.removeItem(key); else localStorage.setItem(key, value); } catch { /* This page only. */ }
}
/**
 * The moment a balance shows that no bundle runs any more, the service is asked why. While one runs,
 * the end of an earlier one is no news, and a voucher redeemed meanwhile was for later.
 */
export function noteBundleInUse(running: boolean) {
  if (running) { lastRunning = performance.now(); if (read(inUseKey) !== '1') write(inUseKey, '1'); write(redeemedKey, null); dispatchEvent(new Event(outdated)); }
  else if (read(inUseKey) === '1') dispatchEvent(new Event(changed));
}
/**
 * A voucher was redeemed on this phone, so its customer knows that the last bundle is over.
 * The service cannot tell: a redeemed voucher counts from the day it was sold. Whatever was
 * bought just now, here or on another phone, it does tell.
 */
export function noteVoucherRedeemed() { write(redeemedKey, '1'); }
/** Another customer on this phone must not hear about this one's bundle. */
export function forgetBundleEnd() { write(inUseKey, null); write(redeemedKey, null); dispatchEvent(new Event(outdated)); }

const checkEveryMs = 30_000, checkAgainMs = 8_000;

/**
 * `quiet` while the customer buys, pays or redeems, and at any other time to say nothing.
 * `customerHere` says whether this phone may hold a customer at all, so a visitor is never asked about.
 * `connecting` while the Connect screen is open: it offers a waiting bundle itself, so there the pop-up
 * only tells of a bundle that was still running on that screen.
 */
export function useBundleEnd(quiet: boolean, customerHere: () => boolean, connecting: boolean) {
  const opened = useMemo(() => performance.now(), [connecting]);
  const [ended, setEnded] = useState<EndedBundle | null>(null), hushed = useRef(quiet), here = useRef(customerHere); hushed.current = quiet; here.current = customerHere;
  const check = useRef(() => {}), stop = useRef(() => {});
  useEffect(() => {
    let controller: AbortController | null = null, last = -Infinity;
    const run = async (now = false) => {
      if (controller || hushed.current || document.hidden || !navigator.onLine || (!now && performance.now() - last < checkAgainMs)) return;
      const request = new AbortController(); controller = request; last = performance.now();
      try {
        const answer = await apiRead<unknown>('/api/ended-bundle', request.signal);
        if (request.signal.aborted || hushed.current || !validBundleEnd(answer)) return;
        const { ended: end, running } = answer;
        if (running) lastRunning = performance.now();
        if (end?.nextReady && read(redeemedKey) === '1') write(toldKey, end.id);
        write(redeemedKey, null);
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
    const drop = () => { controller?.abort(); controller = null; setEnded(null); };
    stop.current = drop;
    // Closed in one tab is closed in all.
    const storage = (event: StorageEvent) => { if (event.key === toldKey) setEnded(null); };
    check.current = () => { if (read(inUseKey) === '1' || here.current()) void run(true); };
    const timer = setInterval(poll, checkEveryMs);
    addEventListener(changed, poll); addEventListener(outdated, drop); addEventListener('online', back); addEventListener('storage', storage); document.addEventListener('visibilitychange', back);
    return () => {
      controller?.abort(); clearInterval(timer);
      removeEventListener(changed, poll); removeEventListener(outdated, drop); removeEventListener('online', back); removeEventListener('storage', storage); document.removeEventListener('visibilitychange', back);
    };
  }, []);
  // What was known before a purchase is out of date after it, so it is asked again.
  useEffect(() => { if (quiet) stop.current(); else check.current(); }, [quiet]);
  const close = useCallback(() => setEnded(open => { if (open) { write(toldKey, open.id); write(inUseKey, null); } return null; }), []);
  return { ended: quiet || (connecting && ended?.nextReady && lastRunning < opened) ? null : ended, close };
}
