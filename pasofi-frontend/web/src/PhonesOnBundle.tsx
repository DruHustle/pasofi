import { useEffect, useState } from 'react';
import { api } from './api';
import { messageFor } from './business';
import { endsIn, hasEnded } from './page-clock';
import { nextPhones, otherPhones, phonesElsewhere, phonesHere } from './phones-in-use';
import { phonesOf, sharedPhones, type UsageSnapshot } from './usage-contract';
import './phones-on-bundle.css';

// The router confirms the end of a connection within about a minute, and a lost one after about two.
const offlineWithinMs = 180_000;
type Usage = { snapshot: UsageSnapshot | null; fresh: boolean; refreshing: boolean; refresh: () => Promise<void> };

/** On Usage: how many phones are on the bundle, and the one thing this phone may want to do about it. Nothing for a bundle with one phone. */
export default function PhonesOnBundle({ usage, connect, endGuest }: { usage: Usage; connect?: () => void; endGuest?: (error: unknown) => boolean }) {
  const { snapshot, fresh, refreshing, refresh } = usage, phones = sharedPhones(snapshot), session = snapshot?.session, next = phonesOf(snapshot)?.next;
  const [busy, setBusy] = useState(false), [problem, setProblem] = useState(''), [until, setUntil] = useState(0);
  const online = session?.connected === true && !session.disconnectRequested, others = phones ? otherPhones(phones) : 0;
  useEffect(() => { if (!others) { setUntil(0); setProblem(''); } }, [others]);
  async function endOthers() {
    if (busy || !session) return;
    setBusy(true); setProblem('');
    try {
      await api('/api/network/disconnect', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ grantId: session.grantId, others: true }) });
      setUntil(endsIn(offlineWithinMs)); await refresh();
    } catch (error) { if (!endGuest?.(error)) setProblem(messageFor(error)); }
    finally { setBusy(false); }
  }
  if (!snapshot || snapshot.hold.active || !phones && !next) return null;
  const elsewhere = phones && !online ? phonesElsewhere(phones) : null, ending = others > 0 && until > 0 && !hasEnded(until);
  return <div className="usage-phones" data-testid="phones">
    {phones && online && <p>{phonesHere(phones)}</p>}
    {phones && online && others > 0 && (ending ? <p role="status">Taking your other phones offline…</p> : <>
      <button type="button" className="secondary" disabled={busy || refreshing && !fresh || !fresh} aria-describedby="usage-phones-note" onClick={() => void endOthers()}>Take my other phones offline</button>
      <p className="usage-note" id="usage-phones-note">They stay offline until someone taps Connect on them.</p>
    </>)}
    {elsewhere && <><p>{elsewhere.title}. {elsewhere.text}</p>{connect && <button type="button" className="secondary" onClick={connect}>Connect this phone</button>}</>}
    {problem && <p className="notice" role="alert">{problem}</p>}
    {next && <p>{nextPhones(next)}</p>}
  </div>;
}
