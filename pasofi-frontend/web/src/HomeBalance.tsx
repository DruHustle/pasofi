import { useCallback, useEffect, useRef, useState } from 'react';
import { api, ApiError } from './api';
import { allowanceContractVersion } from './allowance-contract';
import { validUsageSnapshot, type UsageSnapshot } from './usage-contract';
import { dataAmount, validityLabel } from './usage-format';
import { localDate } from './business';
import type { CustomerTab } from './CustomerAccess';
import Icon from './Icon';

type Props = {
  vouchers: boolean;
  buy: (button?: HTMLButtonElement) => void;
  account: (tab: CustomerTab, button: HTMLButtonElement) => void;
  help: (button?: HTMLButtonElement) => void;
};
type State = { status: 'loading' } | { status: 'ready'; snapshot: UsageSnapshot } | { status: 'error' } | { status: 'hidden' };

/** What a signed-in customer has left, read once when Home opens and again when they come back to it. */
export function balanceSummary(snapshot: UsageSnapshot) {
  const now = Date.parse(snapshot.asOf);
  const activeTimed = snapshot.timeOnly?.active ?? [], queuedTimed = snapshot.timeOnly?.queued ?? [];
  const metered = snapshot.totals.bundleCount > 0;
  const remaining = BigInt(snapshot.totals.remainingBytes), allowance = BigInt(snapshot.totals.allowanceBytes);
  const meteredExpiry = snapshot.entitlementUpdates
    .filter(item => item.allowance_type !== 'time_only' && item.activated_at && !item.revoked_at && item.expires_at && Date.parse(item.expires_at) > now)
    .map(item => item.expires_at!).sort((a, b) => Date.parse(a) - Date.parse(b))[0] ?? null;
  const timedExpiry = activeTimed.map(item => item.expiresAt!).sort((a, b) => Date.parse(b) - Date.parse(a))[0] ?? null;
  if (activeTimed.length + queuedTimed.length > 0) {
    const expires = timedExpiry;
    return {
      kind: 'unlimited' as const,
      amount: expires ? 'Unlimited data' : 'Unlimited data ready',
      detail: expires ? `${validityLabel(Date.parse(expires) - now)} left` : 'Time starts when you next connect',
      expires,
      extra: metered && remaining > 0n ? `Plus ${dataAmount(snapshot.totals.remainingBytes)} on data bundles` : null,
      low: false,
    };
  }
  if (!metered) return { kind: 'empty' as const, amount: 'No active bundle', detail: 'Buy a bundle or redeem a voucher to get online.', expires: null, extra: null, low: false };
  if (remaining === 0n) return { kind: 'used' as const, amount: '0 GB left', detail: 'Your data is used up. Buy a bundle to keep browsing.', expires: null, extra: null, low: false };
  const queuedOnly = snapshot.active.bundleCount === 0;
  return {
    kind: 'metered' as const,
    amount: `${dataAmount(snapshot.totals.remainingBytes)} ${queuedOnly ? 'ready' : 'left'}`,
    detail: queuedOnly ? 'Time starts when you next connect' : meteredExpiry ? `${validityLabel(Date.parse(meteredExpiry) - now)} left` : 'See usage for bundle times',
    expires: queuedOnly ? null : meteredExpiry,
    extra: null,
    // Less than a tenth of everything bought is left.
    low: allowance > 0n && remaining * 10n < allowance,
  };
}

export default function HomeBalance({ vouchers, buy, account, help }: Props) {
  const [state, setState] = useState<State>({ status: 'loading' });
  const generation = useRef(0), shown = useRef(false);
  const read = useCallback(async () => {
    const epoch = ++generation.current;
    const contractVersion = allowanceContractVersion();
    if (!shown.current) setState({ status: 'loading' });
    try {
      const result = await api<unknown>('/api/usage');
      if (epoch !== generation.current) return;
      if (!validUsageSnapshot(result, contractVersion)) throw Error('invalid_usage_snapshot');
      shown.current = true; setState({ status: 'ready', snapshot: result });
    } catch (error) {
      if (epoch !== generation.current) return;
      // Signed out, or an app update is needed: the usage screen explains both, so Home stays quiet.
      if (error instanceof ApiError && (error.status === 401 || error.status === 403 || error.status === 426 || error.code === 'upgrade_required')) { shown.current = false; setState({ status: 'hidden' }); }
      else if (!shown.current) setState({ status: 'error' });
    }
  }, []);
  useEffect(() => {
    void read();
    const back = () => { if (!document.hidden && navigator.onLine) void read(); };
    window.addEventListener('focus', back); document.addEventListener('visibilitychange', back); window.addEventListener('online', back);
    return () => { ++generation.current; window.removeEventListener('focus', back); document.removeEventListener('visibilitychange', back); window.removeEventListener('online', back); };
  }, [read]);

  if (state.status === 'hidden') return null;
  const heading = <h2 id="home-balance-heading">Your data</h2>;
  if (state.status === 'loading') return <section className="pasofi-home-balance is-loading" aria-labelledby="home-balance-heading" aria-busy="true">
    <div className="pasofi-home-balance-main">{heading}<p className="pasofi-home-balance-status" role="status">Checking your balance…</p></div>
  </section>;
  if (state.status === 'error') return <section className="pasofi-home-balance" aria-labelledby="home-balance-heading">
    <div className="pasofi-home-balance-main">{heading}<p className="pasofi-home-balance-status" role="status">We couldn't check your balance just now.</p></div>
    <div className="pasofi-home-balance-actions">
      <button className="pf-button pf-button-primary" onClick={() => void read()}>Try again</button>
      <button className="pf-button" onClick={event => account('access', event.currentTarget)}>View usage</button>
    </div>
  </section>;

  const { snapshot } = state, summary = balanceSummary(snapshot);
  const empty = summary.kind === 'empty';
  return <section className={`pasofi-home-balance is-${summary.kind}${summary.low ? ' is-low' : ''}`} aria-labelledby="home-balance-heading" data-testid="home-balance">
    <div className="pasofi-home-balance-main">
      <div className="pasofi-home-balance-title">{heading}{summary.low && <span className="pasofi-home-balance-tag">Running low</span>}</div>
      <p className="pasofi-home-balance-amount" data-testid="home-balance-amount">{summary.amount}</p>
      <p className="pasofi-home-balance-detail">{summary.detail}{summary.expires && <> · until <time dateTime={summary.expires}>{localDate(summary.expires)}</time></>}</p>
      {summary.extra && <p className="pasofi-home-balance-detail">{summary.extra}</p>}
      {snapshot.hold.active && <p className="pasofi-home-balance-hold"><Icon name="help"/> Your access is paused for a check. <button className="pf-text-link" onClick={event => help(event.currentTarget)}>Get help</button></p>}
    </div>
    <div className="pasofi-home-balance-actions">
      <button className="pf-button pf-button-primary" onClick={event => buy(event.currentTarget)}>{empty ? 'Buy a bundle' : 'Buy more data'}</button>
      {empty
        ? vouchers && <button className="pf-button" onClick={event => account('voucher', event.currentTarget)}>Redeem voucher</button>
        : <button className="pf-button" onClick={event => account('access', event.currentTarget)}>View usage</button>}
    </div>
  </section>;
}
