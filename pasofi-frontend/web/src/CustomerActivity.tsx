import { useEffect, useRef, useState, type ReactNode } from 'react';
import { api, ApiError } from './api';
import { localDate, messageFor } from './business';
import { dataAmount } from './LiveUsage';
import './customer-activity.css';

type ActivitySession = {
  allowanceType?: 'metered' | 'time_only'; grantId: string; siteId: string; siteName: string | null;
  state: 'pending' | 'active' | 'uncertain' | 'closed';
  issuedAt: string; closedAt: string | null; lastAccountingAt: string | null;
  chargedBytes: string; connected: boolean;
};
type Activity = { customerId: string; asOf: string } & (
  | { scope: 'session'; availability: 'current' | 'none' | 'unverified' | 'ambiguous'; session: ActivitySession | null }
  | { scope: 'account'; lifetimeAccountedBytes: string; sessions: ActivitySession[]; hasMore: boolean; nextOffset: number | null }
);
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const bytes = (value: unknown): value is string => typeof value === 'string' && /^(0|[1-9][0-9]{0,79})$/.test(value);
const date = (value: unknown): value is string => typeof value === 'string' && Number.isFinite(Date.parse(value));
const nullableDate = (value: unknown) => value === null || date(value);
function validSession(value: unknown): value is ActivitySession {
  return record(value) && typeof value.grantId === 'string' && uuid.test(value.grantId)
    && typeof value.siteId === 'string' && uuid.test(value.siteId)
    && (value.siteName === null || typeof value.siteName === 'string')
    && ['pending', 'active', 'uncertain', 'closed'].includes(String(value.state))
    && date(value.issuedAt) && nullableDate(value.closedAt) && nullableDate(value.lastAccountingAt)
    && (value.allowanceType === undefined || ['metered', 'time_only'].includes(String(value.allowanceType)))
    && bytes(value.chargedBytes) && typeof value.connected === 'boolean';
}
function validActivity(value: unknown, offset: number): value is Activity {
  if (!record(value) || typeof value.customerId !== 'string' || !uuid.test(value.customerId) || !date(value.asOf)) return false;
  if (value.scope === 'session') {
    return ['current', 'none', 'unverified', 'ambiguous'].includes(String(value.availability))
      && (value.availability === 'current'
        ? validSession(value.session) && value.session.state === 'active' && value.session.connected && value.session.closedAt === null && date(value.session.lastAccountingAt)
        : value.session === null);
  }
  return value.scope === 'account' && bytes(value.lifetimeAccountedBytes)
    && Array.isArray(value.sessions) && value.sessions.length <= 100 && value.sessions.every(validSession)
    && typeof value.hasMore === 'boolean' && (value.hasMore
      ? Number.isSafeInteger(value.nextOffset) && Number(value.nextOffset) > offset && Number(value.nextOffset) <= 1_000_000
      : value.nextOffset === null);
}

/**
 * Recorded connections, shown under Usage. With `gate`, the Purchases screen uses the
 * same check only to decide whether this session may see the account's history.
 */
export default function CustomerActivity({ gate = false, connection = null, owner, verify, invalid, children, onUpgradeRequired }: { gate?: boolean; connection?: string | null; owner: string | null; verify: () => Promise<string>; invalid: (owner: string) => void; children?: ReactNode; onUpgradeRequired?: () => void }) {
  const [upgradeRequired, setUpgradeRequired] = useState(false);
  const [activity, setActivity] = useState<Activity | null>(null), [loading, setLoading] = useState(false), [failed, setFailed] = useState(false);
  const sequence = useRef(0), controller = useRef<AbortController | null>(null);
  const current = useRef({ owner, verify, invalid, onUpgradeRequired }); current.current = { owner, verify, invalid, onUpgradeRequired };
  async function load(offset = 0) {
    const expectedOwner = current.current.owner;
    if (!expectedOwner) return;
    const request = ++sequence.current, abort = new AbortController();
    controller.current?.abort(); controller.current = abort;
    const accepts = () => !abort.signal.aborted && sequence.current === request && current.current.owner === expectedOwner;
    // Never retain account-wide presentation while its authorization is unknown.
    const previous = offset > 0 && activity?.scope === 'account' ? activity : null;
    setActivity(null); setLoading(true); setFailed(false);
    try {
      if (await current.current.verify() !== expectedOwner) throw new ApiError(401, 'session_changed');
      if (!accepts()) return;
      const result = await api<unknown>(`/api/usage?view=activity${offset ? `&offset=${offset}` : ''}`, { signal: abort.signal });
      if (!accepts()) return;
      if (record(result) && typeof result.customerId === 'string' && result.customerId !== expectedOwner) throw new ApiError(401, 'session_changed');
      if (!validActivity(result, offset)) throw Error('invalid_activity');
      if (await current.current.verify() !== expectedOwner) throw new ApiError(401, 'session_changed');
      if (!accepts()) return;
      setActivity(result.scope === 'account' && previous
        ? { ...result, sessions: [...new Map([...previous.sessions, ...result.sessions].map(session => [session.grantId, session])).values()] }
        : result);
    } catch (error) {
      if (!accepts()) return;
      setActivity(null); setFailed(true);
      if (error instanceof ApiError && (error.status === 426 || error.code === 'upgrade_required')) { setUpgradeRequired(true); current.current.onUpgradeRequired?.(); }
      if (error instanceof ApiError && error.status === 401) current.current.invalid(expectedOwner);
    } finally { if (accepts()) setLoading(false); }
  }
  useEffect(() => {
    setActivity(null); setFailed(false); setLoading(false); setUpgradeRequired(false);
    if (owner) void load();
    return () => { ++sequence.current; controller.current?.abort(); };
  }, [owner]);
  // The live balance shares this screen, so a new connection or a disconnect reads the record again.
  const known = useRef<{ owner: string | null; connection: string } | null>(null);
  useEffect(() => {
    if (connection === null) return;
    if (owner && known.current?.owner === owner && known.current.connection !== connection) void load();
    known.current = { owner, connection };
  }, [owner, connection]);
  const visible = activity?.customerId === owner ? activity : null;
  const sessions = visible?.scope === 'account' ? visible.sessions : visible?.session ? [visible.session] : [];
  if (gate) return <>
    {owner && (upgradeRequired ? <p className="notice" role="status">{messageFor(new ApiError(426, 'upgrade_required'))}</p>
      : loading ? <p role="status">Loading your purchases…</p>
      : failed ? <div className="notice" role="status"><p>Your purchases could not be loaded.</p><button type="button" className="secondary" onClick={() => void load()}>Try again</button></div>
      : visible?.scope === 'session' && <p className="notice" role="status">Your bundles are under Usage. Sign in to see your purchases and receipts here.</p>)}
    {visible?.scope === 'account' && children}
  </>;
  // Signed out there is no activity to show; the page offers sign-in instead of an empty card.
  return <>
    {owner && <section className="workspace-card customer-activity" aria-labelledby="activity-heading" aria-busy={loading}>
      <div className="customer-activity-heading"><h3 id="activity-heading">{visible?.scope === 'account' ? 'Your connections' : 'Current session usage'}</h3>
        {owner && <button className="text-button" type="button" disabled={loading || upgradeRequired} onClick={() => void load()}>Refresh activity</button>}
      </div>
      {upgradeRequired ? <p className="notice" role="status">{messageFor(new ApiError(426, 'upgrade_required'))}</p> : loading ? <p role="status">Checking authorized activity…</p> : failed ? <div className="notice" role="status"><p>Your connections could not be loaded.</p><button type="button" className="secondary" onClick={() => void load()}>Retry activity</button></div> : !owner ? <p>No current session activity.</p> : visible && <>
        {visible.scope === 'account' ? <p className="customer-activity-total"><strong>{dataAmount(visible.lifetimeAccountedBytes)}</strong><span>Used in total</span></p>
          : <p>Without signing in, activity shows only the current authorized hotspot session.</p>}
        {sessions.length ? <ul className="customer-activity-list">{sessions.map(session => <li key={session.grantId}>
          <div><strong>{session.siteName || 'PasoFi hotspot'}</strong><span>{session.connected ? 'Connected at last check' : session.state === 'closed' ? 'Ended' : session.state === 'pending' ? 'Connection pending' : session.state === 'uncertain' ? 'Needs review' : 'Recorded session'}</span></div>
          <p><strong>{dataAmount(session.chargedBytes)}</strong> used {visible.scope === 'session' ? 'this session' : 'in this session'}</p>
          {session.allowanceType === 'time_only' && <small>Unlimited data · measured usage shown above</small>}
          <small>Started {localDate(session.issuedAt)}{session.closedAt ? ` · Ended ${localDate(session.closedAt)}` : ''}</small>
          {session.lastAccountingAt && <small>Last router report {localDate(session.lastAccountingAt)}</small>}
        </li>)}</ul> : <p className="customer-activity-empty">{visible.scope === 'account' ? 'No connection activity yet.' : visible.availability === 'none' ? 'No current hotspot session.' : 'Current session usage could not be verified.'}</p>}
        <small className="customer-activity-checked">Checked {localDate(visible.asOf)}</small>
        {visible.scope === 'account' && visible.hasMore && <button type="button" className="secondary" onClick={() => void load(visible.nextOffset!)}>Show earlier connections</button>}
      </>}
    </section>}
    {visible?.scope === 'account' && children}
  </>;
}
