import { useCallback, useEffect, useRef, useState } from 'react';
import { api, ApiError } from './api';
import { localDate } from './business';

import { allowanceContractVersion } from './allowance-contract';
import { validUsageSnapshot, type UsageSnapshot } from './usage-contract';
export type { UsageSnapshot } from './usage-contract';
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);

// Decimal GB, exact integer arithmetic even when an account exceeds Number.MAX_SAFE_INTEGER.
export function dataAmount(value: string) {
  const amount = BigInt(value);
  if (amount > 0n && amount < 1_000_000n) return '<0.001 GB';
  return `${new Intl.NumberFormat().format(amount / 1_000_000_000n)}.${String(amount % 1_000_000_000n / 1_000_000n).padStart(3, '0')} GB`;
}
const elapsedLabel = (seconds: number) => seconds < 5 ? 'just now' : seconds < 60 ? `${Math.floor(seconds)} seconds ago` : seconds < 3600 ? `${Math.floor(seconds / 60)} minutes ago` : `${Math.floor(seconds / 3600)} hours ago`;

export function useLiveUsage(customerId: string | null, active: boolean, entitlementIds: string[], onSnapshot: (snapshot: UsageSnapshot) => void, onSessionInvalid: (customerId: string) => void, blockedByUpgrade = false) {
  const [upgradeRequired, setUpgradeRequired] = useState(false);
  const [snapshot, setSnapshot] = useState<UsageSnapshot | null>(null), [refreshing, setRefreshing] = useState(false), [failed, setFailed] = useState(false);
  const [online, setOnline] = useState(navigator.onLine), [visible, setVisible] = useState(!document.hidden), [clock, setClock] = useState(performance.now());
  const receivedAt = useRef<number | null>(null), generation = useRef(0);
  const latest = useRef({ customerId, active, entitlementIds, onSnapshot, onSessionInvalid, blockedByUpgrade }); latest.current = { customerId, active, entitlementIds, onSnapshot, onSessionInvalid, blockedByUpgrade };
  const controls = useRef<{ refresh: () => Promise<void>; pause: () => void } | null>(null);
  const refresh = useCallback(() => controls.current?.refresh() ?? Promise.resolve(), []);
  useEffect(() => {
    const owner = customerId, epoch = ++generation.current;
    let requestNumber = 0, controller: AbortController | null = null, inFlight = false, stopped = false, failures = 0, retryAt = 0;
    receivedAt.current = null; setSnapshot(null); setFailed(false); setRefreshing(false); setUpgradeRequired(false);
    const current = () => generation.current === epoch && latest.current.customerId === owner && !stopped;
    const pause = () => { ++requestNumber; controller?.abort(); controller = null; inFlight = false; if (current()) setRefreshing(false); };
    const run = async (force = false) => {
      if (!owner || !current() || latest.current.blockedByUpgrade || (!latest.current.active && !force) || !navigator.onLine || document.hidden) return;
      if (force) { failures = 0; retryAt = 0; }
      else if (performance.now() < retryAt) return;
      if (inFlight && !force) return;
      // A manual or post-mutation refresh supersedes any read that began before the mutation.
      if (inFlight) pause();
      const request = ++requestNumber, abort = new AbortController(); controller = abort; inFlight = true; setRefreshing(true);
      const accepts = () => current() && request === requestNumber && !abort.signal.aborted;
      try {
        const ids = [...new Set(latest.current.entitlementIds)].filter(id => uuid.test(id)).slice(0, 100);
        const contractVersion = allowanceContractVersion();
        const result = await api<unknown>(`/api/usage${ids.length ? `?entitlementIds=${encodeURIComponent(ids.join(','))}` : ''}`, { signal: abort.signal });
        if (!accepts()) return;
        if (record(result) && typeof result.customerId === 'string' && result.customerId !== owner) throw new ApiError(401, 'session_changed');
        if (!validUsageSnapshot(result, contractVersion)) throw Error('invalid_usage_snapshot');
        receivedAt.current = performance.now(); failures = 0; retryAt = 0; setClock(receivedAt.current); setSnapshot(result); setFailed(false); latest.current.onSnapshot(result);
      } catch (error) {
        if (!accepts()) return;
        if (error instanceof ApiError && (error.status === 426 || error.code === 'upgrade_required')) {
          stopped = true; ++requestNumber; abort.abort(); receivedAt.current = null; setSnapshot(null); setRefreshing(false); setUpgradeRequired(true);
        } else if (error instanceof ApiError && error.status === 401) {
          stopped = true; ++requestNumber; abort.abort(); receivedAt.current = null; setSnapshot(null); setRefreshing(false); latest.current.onSessionInvalid(owner);
        } else {
          ++failures;
          retryAt = performance.now() + Math.max(Math.min(5_000 * 2 ** Math.min(failures - 1, 4), 60_000), error instanceof ApiError ? error.retryAfterMs ?? (error.status === 429 ? 60_000 : 0) : 0);
          setFailed(true); // Keep the last good snapshot, explicitly stale, through malformed or failed reads.
        }
      } finally {
        if (accepts()) { inFlight = false; controller = null; setRefreshing(false); }
      }
    };
    controls.current = { refresh: () => run(true), pause };
    const environmentChanged = () => {
      setOnline(navigator.onLine); setVisible(!document.hidden); setClock(performance.now());
      if (navigator.onLine && !document.hidden && latest.current.active) { if (receivedAt.current !== null) setFailed(true); void run(true); } else pause();
    };
    const focused = () => { if (latest.current.active) { if (receivedAt.current !== null) setFailed(true); void run(true); } };
    window.addEventListener('online', environmentChanged); window.addEventListener('offline', environmentChanged); window.addEventListener('focus', focused); document.addEventListener('visibilitychange', environmentChanged);
    const poll = setInterval(() => { void run(); }, 5_000), ticker = setInterval(() => { if (!document.hidden) setClock(performance.now()); }, 1_000);
    void run();
    return () => {
      ++generation.current; pause(); controls.current = null; clearInterval(poll); clearInterval(ticker);
      window.removeEventListener('online', environmentChanged); window.removeEventListener('offline', environmentChanged); window.removeEventListener('focus', focused); document.removeEventListener('visibilitychange', environmentChanged);
    };
  }, [customerId]);
  const previousActive = useRef(active);
  useEffect(() => {
    if (previousActive.current !== active) { if (active) { if (receivedAt.current !== null) setFailed(true); void refresh(); } else controls.current?.pause(); }
    previousActive.current = active;
  }, [active, refresh]);
  const currentSnapshot = snapshot?.customerId === customerId ? snapshot : null;
  const ageSeconds = receivedAt.current === null ? null : Math.max(0, (clock - receivedAt.current) / 1000);
  const status = upgradeRequired || blockedByUpgrade ? 'upgrade' : !online ? 'offline' : !visible || !active ? 'paused' : failed || (ageSeconds !== null && ageSeconds >= 15) ? 'stale' : currentSnapshot ? 'ready' : 'loading';
  return { snapshot: currentSnapshot, refreshing, refresh, upgradeRequired, status, fresh: status === 'ready', ageSeconds };
}

function validityLabel(milliseconds: number) {
  const minutes = Math.max(0, Math.ceil(milliseconds / 60_000));
  const days = Math.floor(minutes / 1440), hours = Math.floor(minutes % 1440 / 60), remainder = minutes % 60;
  return days > 0 ? `${days}d ${hours}h` : hours > 0 ? `${hours}h ${remainder}m` : `${remainder}m`;
}

export default function LiveUsage({ usage, onBuyData, onConnect }: { usage: ReturnType<typeof useLiveUsage>; onBuyData?: () => void; onConnect?: () => void }) {
  const { snapshot, refreshing, refresh, status, ageSeconds, fresh } = usage;
  const total = snapshot ? BigInt(snapshot.totals.allowanceBytes) : 0n;
  const percent = snapshot && total > 0n ? Number(BigInt(snapshot.totals.usedBytes) * 1000n / total) / 10 : 0;
  const remainingPercent = total > 0n ? Math.max(0, 100 - percent) : 0;
  const routerAge = snapshot?.lastAccountingAt ? Math.max(0, (Date.parse(snapshot.asOf) - Date.parse(snapshot.lastAccountingAt)) / 1000 + (ageSeconds ?? 0)) : null;
  const statusText = status === 'upgrade' ? 'Update PasoFi to view these bundles. Your purchases are safe.' : status === 'offline' ? 'Offline · showing the last confirmed balance' : status === 'paused' ? 'Updates paused while this view is inactive' : status === 'stale' ? 'Update delayed · showing the last confirmed balance' : status === 'ready' ? 'Updates automatically every 5 seconds' : 'Checking your data balance…';
  const session = snapshot?.session;
  const connected = fresh && snapshot?.connectivity === 'recent_accounting' && session?.state === 'active' && session.connected && !session.disconnectRequested && !snapshot.hold.active;
  // Bundle validity comes from the entitlement, never the shorter session-grant deadline.
  // Anchor the countdown to the server snapshot plus monotonic age, avoiding device clock skew.
  const verifiedNow = snapshot ? Date.parse(snapshot.asOf) + (ageSeconds ?? 0) * 1000 : 0;
  const activeUpdates = snapshot?.entitlementUpdates.filter(item => item.activated_at && !item.revoked_at && item.expires_at && Date.parse(item.expires_at) > verifiedNow) ?? [];
  const sessionEntitlement = session ? activeUpdates.find(item => item.id === session.entitlementId) : undefined;
  const timedBundle = sessionEntitlement ?? [...activeUpdates].sort((a, b) => Date.parse(a.expires_at!) - Date.parse(b.expires_at!))[0];
  const activeTimed = snapshot?.timeOnly?.active ?? [], queuedTimed = snapshot?.timeOnly?.queued ?? [];
  const hasTimed = activeTimed.length + queuedTimed.length > 0;
  const timedCurrent = activeTimed.find(item => item.id === session?.entitlementId) ?? (!sessionEntitlement ? activeTimed[0] : undefined);
  const shownExpiry = timedCurrent?.expiresAt ?? timedBundle?.expires_at;
  const activeCount = (snapshot?.active.bundleCount ?? 0) + activeTimed.length;
  const hasQueued = (snapshot?.queued.bundleCount ?? 0) + queuedTimed.length > 0;
  const queuedOnly = activeCount === 0 && hasQueued;
  const usable = snapshot?.contractVersion === 2 ? snapshot.hasUsableAllowance : snapshot && BigInt(snapshot.totals.remainingBytes) > 0n;
  const connectNext = onConnect && hasQueued && usable && fresh && snapshot?.connectivity === 'none' && !session && !snapshot.hold.active;
  const primaryAction = connectNext ? onConnect : onBuyData;
  const connectionText = !fresh ? 'Status unverified' : snapshot?.hold.active || snapshot?.connectivity === 'uncertain' || snapshot?.connectivity === 'held' ? 'Needs review' : session?.disconnectRequested ? 'Disconnect pending' : connected ? 'Connected' : snapshot?.connectivity === 'stale' ? 'Router update delayed' : session ? 'Sign-in pending' : connectNext ? 'Ready to connect' : 'Not connected';
  // No bundle at all: a ring, meter and breakdown of zeros says nothing a new customer can use.
  const empty = !!snapshot && !hasTimed && snapshot.totals.bundleCount === 0 && BigInt(snapshot.totals.usedBytes) === 0n;
  const showMetered = !!snapshot && !empty && (!hasTimed || snapshot.totals.bundleCount > 0);
  const validityTitle = !sessionEntitlement && activeCount > 1 ? 'Shown bundle time' : 'Bundle time left';
  return <section className="workspace-card live-usage premium-usage" aria-labelledby="usage-heading" data-testid="live-usage">
    <div className="usage-card-top"><span className="eyebrow">YOUR DATA</span><span className={`usage-connection-pill ${connected ? 'is-connected' : ''}`} data-testid="usage-connection-status"><i aria-hidden="true" />{connectionText}</span></div>
    <div className="usage-primary-grid"><div><h3 id="usage-heading">{hasTimed ? 'Data allowance' : 'Remaining data'}</h3>{snapshot ? <p className="usage-remaining" data-testid="usage-remaining">{hasTimed ? activeTimed.length ? 'Unlimited data' : 'Unlimited data queued' : empty ? '0 GB' : dataAmount(snapshot.totals.remainingBytes)}</p> : <div className="usage-loading-amount" aria-hidden="true">—<small>GB</small></div>}<p className={`usage-freshness ${status}`} role="status">{statusText}</p></div>
      {snapshot && !hasTimed && !empty && <div className="usage-ring" aria-hidden="true"><svg width="120" height="120" viewBox="0 0 120 120">
        <circle cx="60" cy="60" r="51" className="usage-ring-track" />
        <circle cx="60" cy="60" r="51" className="usage-ring-fill" pathLength="100" strokeDasharray={`${remainingPercent} 100`} transform="rotate(-90 60 60)" />
        <text x="60" y="62" textAnchor="middle" className="usage-ring-percent">{Math.round(remainingPercent)}%</text>
        <text x="60" y="78" textAnchor="middle" className="usage-ring-label">REMAINING</text>
      </svg></div>}
    </div>
    {snapshot ? <>
      {hasTimed && <section aria-label="Unlimited bundles"><p>{activeTimed.length ? `${activeTimed.length} active unlimited ${activeTimed.length === 1 ? 'bundle' : 'bundles'}` : 'Unlimited data is queued for a future connection.'}{queuedTimed.length > 0 && activeTimed.length > 0 ? ` · ${queuedTimed.length} queued` : ''}</p>
        {[...activeTimed, ...queuedTimed].map(item => <div key={item.id}><strong>{item.bundleId.replace(/-v[0-9]+$/, '').replaceAll('-', ' ')}</strong><p>{item.expiresAt ? <>Expires {localDate(item.expiresAt)}</> : <>Start by {localDate(item.startBy)} · time starts on first connection</>}</p><small>{dataAmount(item.consumedBytes)} recorded usage · no data cap</small></div>)}
        <p>Time continues while disconnected. An earlier eligible bundle is used first; buying Unlimited does not replace it.</p></section>}
      {showMetered && <>{hasTimed && <h4>Fixed bundles · {dataAmount(snapshot.totals.remainingBytes)} remaining</h4>}
      <div className="usage-meter-label"><span><strong data-testid="usage-used">{dataAmount(snapshot.totals.usedBytes)}</strong> used</span><span>of {dataAmount(snapshot.totals.allowanceBytes)}</span></div>
      <progress max={100} value={percent} aria-label="Data allowance used" aria-valuetext={`${dataAmount(snapshot.totals.usedBytes)} used of ${dataAmount(snapshot.totals.allowanceBytes)} (${percent}%)`} /></>}
      <dl className="usage-validity"><div><dt>{validityTitle}</dt><dd data-testid="usage-bundle-time">{shownExpiry ? validityLabel(Date.parse(shownExpiry) - verifiedNow) : queuedOnly ? 'Not started' : activeCount > 0 ? 'Check details' : 'No active bundle'}</dd><small>{shownExpiry ? <>Expires <time dateTime={shownExpiry}>{localDate(shownExpiry)}</time>{!fresh ? ' · last confirmed validity' : ''}</> : queuedOnly ? 'Starts with your first connection' : empty ? 'Buy a bundle or redeem a voucher to get started' : 'See individual bundle validity below'}</small></div></dl>
      {primaryAction && <button className="primary usage-top-up" onClick={primaryAction}>{connectNext ? 'Connect to a hotspot' : 'Buy more data'}<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M5 12h14m-6-6 6 6-6 6" /></svg></button>}
      {showMetered && <dl className="usage-breakdown usage-allowances"><div><dt>Activated bundles remaining</dt><dd data-testid="usage-active">{dataAmount(snapshot.active.remainingBytes)}</dd><small>{snapshot.active.bundleCount} {snapshot.active.bundleCount === 1 ? 'bundle' : 'bundles'} within validity</small></div><div><dt>Queued for your next connection</dt><dd data-testid="usage-queued">{dataAmount(snapshot.queued.remainingBytes)}</dd><small>{snapshot.queued.bundleCount} {snapshot.queued.bundleCount === 1 ? 'bundle' : 'bundles'} · validity has not started</small></div></dl>}
      {snapshot.hold.active || snapshot.connectivity === 'uncertain' ? <p className="notice">Your remaining data is shown above. A previous connection needs review before another can start. Ask an agent for help; do not buy another bundle to clear this review.</p> : snapshot.connectivity === 'stale' ? <p className="notice">Router reports are delayed. The balance includes recorded usage; more recent usage may not have arrived yet.</p> : snapshot.connectivity === 'pending' ? <p className="usage-note">Hotspot sign-in is pending. Prepared sign-in details do not confirm a connection.</p> : null}
      <details className="usage-explanation"><summary>Balance details</summary><div className="usage-timestamps"><p>Balance checked <span>{ageSeconds === null ? '—' : elapsedLabel(ageSeconds)}</span> · <time dateTime={snapshot.asOf}>{localDate(snapshot.asOf)}</time></p><p>Last router report received: {snapshot.lastAccountingAt ? <><time dateTime={snapshot.lastAccountingAt}>{localDate(snapshot.lastAccountingAt)}</time> <span>({elapsedLabel(routerAge!)})</span></> : 'No report yet'}</p></div><p className="usage-note">Usage reflects verified router reports, normally received about every {snapshot.accounting.expectedIntervalSeconds} seconds. Fixed data totals exclude unlimited bundles. Queued bundle validity starts after a successful hotspot connection.</p>{BigInt(snapshot.reservationOutstandingBytes) > 0n && <p className="usage-note">Current connection reservation: {dataAmount(snapshot.reservationOutstandingBytes)}. This is shown separately from recorded usage and is not deducted again from the balance above. A reservation may remain under review after its bundle expires or is reversed.</p>}</details>
    </> : <p className="usage-note">{status === 'upgrade' ? 'Install the latest PasoFi app, or reload PasoFi on the web. Account recovery and disconnect remain available.' : status === 'offline' ? 'Reconnect to check your balance. No previously confirmed balance is available in this view.' : status === 'stale' ? 'Your balance could not be verified. Retry when the service is available.' : 'Your recorded allowance will appear here when the account check completes.'}</p>}
    <button className="usage-refresh" disabled={refreshing || status === 'offline' || status === 'upgrade'} onClick={refresh} aria-label="Refresh data balance"><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M20 7v5h-5M4 17v-5h5m-4-3a8 8 0 0 1 13-4l2 3M4 16l2 3a8 8 0 0 0 13-4" /></svg>{refreshing ? 'Refreshing…' : 'Refresh balance'}</button>
  </section>;
}
