import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { api, ApiError, noLine, readPatiently, unanswered } from './api';
import { useKeepAsking } from './keep-asking';
import { currentSession } from './session';
import { clearNetworkRequest, justPrepared, networkRequestLifetimeMs, readNetworkRequest, saveNetworkRequest, type NetworkRequest } from './network-request';
import { type Capabilities, localDate, messageFor, storageFault } from './business';
import { endsIn, hasEnded } from './page-clock';
import { SuccessNote } from './SuccessMark';
import { type UsageSnapshot, dataAmount } from './LiveUsage';
import { phonesOf } from './usage-contract';
import { nextPhones, phonesElsewhere, phonesHere } from './phones-in-use';
import { captiveBrowser, claimAutomaticReconnect, type ReconnectRequest } from './reconnect';
import { applePhone, readHotspotHint, rememberHotspot } from './hotspot-hint';
import { noteSignInHere, type ThisPhone } from './this-phone';
import { openRouterLogin, pasoFiHotspot, usesNativeRouterLogin } from './router-login';

/** What a blocked customer can read out, so that PasoFi finds the purchase under review at once. */
function reviewedPurchase(hold?: UsageSnapshot['hold']) {
  const { invoiceNumber, cardSerial, purchasedAt } = hold?.reference ?? {};
  if (typeof invoiceNumber === 'string' && invoiceNumber) return `invoice ${invoiceNumber}`;
  if (typeof cardSerial === 'string' && cardSerial) return `card ${cardSerial}`;
  return typeof purchasedAt === 'string' && Number.isFinite(Date.parse(purchasedAt)) ? `the bundle from ${localDate(purchasedAt)}` : '';
}
type NetworkPoint = { nasId: string; siteId: string; siteName: string; name: string; loginUrl: string };
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const formOrigins = (() => {
  try {
    const values: unknown = JSON.parse(import.meta.env.VITE_PAMOFI_ROUTER_FORM_ORIGINS ||
      '["https://login.pasofi.mobile.onesa.eu","https://wifi.pasofi.mobile.onesa.eu"]');
    if (!Array.isArray(values) || values.length > 20 || !values.every(value => {
      if (typeof value !== 'string') return false;
      const url = new URL(value);
      return url.protocol === 'https:' && url.origin === value && !url.hostname.includes('*') && !['hotspot.pamofi.onesa.eu', 'hotspot.pasofi.onesa.eu'].includes(url.hostname) && !url.username && !url.password;
    })) return [] as string[];
    return values as string[];
  } catch { return [] as string[]; }
})();
type Credential = { username: string; password: string; expiresAt: string; loginUrl: string; siteId: string; nasId: string; accessContractVersion?: 1 | 2 };
// An automatic sign-in is one bounded attempt for one customer. It waits for an
// earlier connection's confirmed end; the ledger still decides when that is.
// "move" has asked for that end. "added" follows a bundle that was added just now
// on a phone at a hotspot. `again`: when the service may be asked once more.
// `late`: the phone was locked until the time was over, so this is one more short try; first the phone says whether it is at a hotspot.
type Automatic = { customerId: string; kind: 'reconnect' | 'move' | 'added'; added?: boolean; resumed?: boolean; again?: number; late?: 'asking' | 'here'; via: string | null; nasId: string | null; deadline: number };
/** `added`: a bundle was added or used up just now, so the balance may still show what was before. `resumed`: it goes on after the line was lost. */
export type ConnectRequest = { nas: string | null; added: boolean; resumed?: boolean };
// After a power cut at the hotspot the earlier connection stays open for a little over two minutes.
export const automaticReconnectWaitMs = 150_000, moveWaitMs = 180_000;
const askAgainMs = 5_000;
// How long after the wait an unlocked phone may still begin the late try, and how long that try has to read the balance and connect.
const lateWithinMs = 15 * 60_000, lateWaitMs = 20_000;
const chooseHotspotMessage = 'Choose your PasoFi hotspot, then tap Connect now.', notConnectedMessage = 'We could not connect you yet.';
const stillClosing = 'Your earlier connection hasn’t closed yet. Wait a minute, then tap Connect now.';
// The hotspot named by the router page this phone opened most recently, when the
// server's current list still has it. Matching is the only validation a hint can
// have; the network service authorizes the connection itself.
function hintedPoint(sites: NetworkPoint[]) {
  const hint = readHotspotHint();
  return hint ? sites.find(site => site.nasId.toLowerCase() === hint.nas) : undefined;
}
// A sign-in prepared for one hotspot gives way when this phone has been at another
// one since; the router it is on now would refuse the earlier details.
function movedSince(request: NetworkRequest, sites: NetworkPoint[]) {
  const hint = readHotspotHint();
  return !!hint && hint.nas !== request.nasId.toLowerCase() && hint.at > request.preparedAt && !!hintedPoint(sites);
}
const signedInElsewhere = 'Your Wi-Fi is still on at another connection. Tap Move my Wi-Fi to this phone.';
// A router can take a while to report a connection it has made.
const onlineWithinMs = 5 * 60_000, arrivedForMs = 15_000;
const disconnectingMessage = 'Disconnecting. This usually takes under a minute.';
// How long the router's page may take to open before the way on is shown here.
const signInPageWaitMs = 8_000;
const signingInMessage = 'Signing you in to PasoFi Wi-Fi…';
const signInPageMessage = 'The Wi-Fi sign-in page could not open. Join the PasoFi Wi-Fi first, then try again or use the manual connection details below.';
const movingMessage = 'Moving your Wi-Fi to this phone. This can take a minute.';
// A connection the router has confirmed is the best record of where this phone is,
// unless the phone joined another hotspot after that connection was made.
export function useConfirmedHotspot(usage: UsageSnapshot | null, fresh: boolean) {
  const session = usage?.session, online = fresh && session?.connected === true && session.state === 'active';
  useEffect(() => {
    if (!online || !session?.nasId) return;
    const hint = readHotspotHint();
    if (!hint || hint.nas === session.nasId.toLowerCase() || !(Date.parse(session.issuedAt) <= hint.at)) rememberHotspot(session.nasId);
  }, [online, session?.nasId, session?.issuedAt]);
}
export default function NetworkAccess({ customerId, capabilities, usage, fresh, unverified = false, resuming = false, bundleComing = false, refreshing, refresh, onUpgradeRequired, onBuyData, reconnect = null, onReconnectHandled, connect = null, onConnectHandled, onConnectLater, endGuest, onOnline, thisPhone = 'unknown', onNotThisPhone, reminder }: { customerId: string; capabilities: Capabilities; usage: UsageSnapshot | null; fresh: boolean; unverified?: boolean; /** The line went while the customer was connecting. That goes on by itself once it is back. */ resuming?: boolean; /** A paid bundle may be on its way into this balance. */ bundleComing?: boolean; refreshing: boolean; refresh: () => Promise<void>; onUpgradeRequired?: () => void; onBuyData?: () => void; reconnect?: ReconnectRequest | null; onReconnectHandled?: () => void; connect?: ConnectRequest | null; onConnectHandled?: () => void; /** The line went on the customer's own tap at this hotspot; null: that tap no longer counts. */ onConnectLater?: (nasId: string | null) => void; endGuest?: (error: unknown) => boolean; onOnline?: () => void; thisPhone?: ThisPhone; onNotThisPhone?: (grantId: string) => void; reminder?: ReactNode }) {
  const captive = useMemo(() => captiveBrowser(), []);
  const [sites, setSites] = useState<NetworkPoint[]>([]), [nasId, setNasId] = useState('');
  const [sitesLoading, setSitesLoading] = useState(true), [sitesError, setSitesError] = useState(false), [sitesAttempt, setSitesAttempt] = useState(0);
  const [credentials, setCredentials] = useState<(Credential & { shownUntil: number }) | null>(null);
  // One tap normally does it all. The details are only shown to someone who asked for them, or when that tap could not finish.
  const [showDetails, setShowDetails] = useState(false);
  const [showPassword, setShowPassword] = useState(false);
  const [busy, setBusy] = useState(false), [message, setMessage] = useState(''), [problem, setProblem] = useState(''), [now, setNow] = useState(Date.now());
  const showProblem = (text: string) => { setProblem(text); setMessage(text); };
  const retrying = useRef(false);
  const request = useRef<NetworkRequest | null>(null), restored = useRef(false), live = useRef(false), generation = useRef(0);
  const [automatic, setAutomatic] = useState<Automatic | null>(null), [pausedFor, setPausedFor] = useState<string | null>(null);
  // PasoFi stopped trying and the phone is still offline, so one button goes on.
  const [notYet, setNotYet] = useState(false);
  const submitOnReady = useRef(false), promptOnReady = useRef(false), loginForm = useRef<HTMLFormElement>(null), handledReconnect = useRef<ReconnectRequest | null>(null);
  const listed = usage?.customerId === customerId ? usage.session : null, phones = usage?.customerId === customerId ? phonesOf(usage) : null, shared = phones && phones.allowed > 1 ? phones : null;
  // With several phones on one bundle the service shows this window's own connection only, and a new sign-in may take its
  // place at any time. So one that went silent, or that the router has just shown to be `over`, is nothing to wait for.
  const [over, setOver] = useState<{ grantId: string; at: number } | null>(null);
  const session = shared && listed && !listed.disconnectRequested && !listed.accountingAnomaly && (listed.state === 'pending'
    ? request.current?.siteId !== listed.siteId || request.current?.nasId !== listed.nasId : !listed.connected || listed.grantId === over?.grantId) ? null : listed;
  const noDataRemaining = usage?.customerId === customerId && (usage.contractVersion === 2 ? usage.hasUsableAllowance !== true : usage.totals.remainingBytes === '0');
  const signInBlocked = noDataRemaining || !!usage?.hold.active || !!session && (
    session.state !== 'pending' || session.disconnectRequested || session.accountingAnomaly || !!session.lastAccountingAt ||
    (request.current !== null && (session.siteId !== request.current.siteId || session.nasId !== request.current.nasId))
  );
  const canShowCredentials = fresh && !signInBlocked;
  const validity = useRef({ customerId, allowed: canShowCredentials, grantId: session?.grantId, revision: 0 });
  const isCurrent = (revision: number) => live.current && generation.current === revision && validity.current.customerId === customerId;
  function clearRequest() { request.current = null; clearNetworkRequest(); }
  // When this phone last prepared a sign-in here, also before the router's page took this one's place.
  const joining = useRef(0), [arrived, setArrived] = useState(false);
  async function verifyOwner() { if (await currentSession() !== customerId) throw new ApiError(401, 'session_changed'); }
  useEffect(() => {
    live.current = true; ++generation.current;
    request.current = capabilities.networkAccess ? readNetworkRequest(customerId) : null; restored.current = !!request.current;
    joining.current = request.current && justPrepared(request.current) ? request.current.preparedAt : 0; setArrived(false); setNotYet(false);
    if (!capabilities.networkAccess) clearNetworkRequest();
    setCredentials(null); setShowPassword(false); setBusy(false); setMessage(''); setSites([]); setNasId(request.current && justPrepared(request.current) ? request.current.nasId : '');
    const timer = setInterval(() => setNow(Date.now()), 1_000);
    return () => { live.current = false; ++generation.current; clearInterval(timer); };
  }, [customerId, capabilities.networkAccess]);
  // Only the latest request for the hotspots counts.
  const sitesRequest = useRef<AbortController | null>(null);
  async function readSites(quick = true) {
    sitesRequest.current?.abort();
    const revision = generation.current, controller = sitesRequest.current = new AbortController();
    const current = () => !controller.signal.aborted && isCurrent(revision);
    try {
      const result = await readPatiently(() => api<{ accessPoints: NetworkPoint[] }>('/api/network/sites', { signal: controller.signal }), () => !quick || !current());
      // An older site's deduplicated list cannot identify the physical router.
      if (!Array.isArray(result.accessPoints) || new Set(result.accessPoints.map(site => site?.nasId)).size !== result.accessPoints.length || !result.accessPoints.every(site => {
        if (!site || typeof site.nasId !== 'string' || !uuid.test(site.nasId) || typeof site.siteId !== 'string' || !uuid.test(site.siteId) || typeof site.siteName !== 'string' || !site.siteName || typeof site.name !== 'string' || !site.name || typeof site.loginUrl !== 'string') return false;
        const url = new URL(site.loginUrl); return url.protocol === 'https:' && !url.username && !url.password && !url.search && !url.hash && url.pathname === '/login';
      })) throw Error('invalid_hotspot_locations');
      if (current()) {
        const saved = request.current;
        const removed = !!saved && !result.accessPoints.some(site => site.nasId === saved.nasId && site.siteId === saved.siteId);
        const moved = !!saved && !retrying.current && movedSince(saved, result.accessPoints);
        if (removed || moved) clearRequest();
        const hinted = hintedPoint(result.accessPoints);
        setSites(result.accessPoints); setSitesError(false);
        setNasId(value => !removed && !moved && result.accessPoints.some(site => site.nasId === value) ? value : hinted ? hinted.nasId : result.accessPoints.length === 1 ? result.accessPoints[0].nasId : '');
      }
    } catch (error) { if (current()) { setSitesError(true); throw error; } }
    finally { if (current()) setSitesLoading(false); }
  }
  useEffect(() => {
    setSitesError(false); setSitesLoading(capabilities.networkAccess);
    if (capabilities.networkAccess) void readSites().catch(() => { /* Asked again by itself. */ });
    return () => sitesRequest.current?.abort();
  }, [customerId, capabilities.networkAccess, sitesAttempt]);
  useKeepAsking(sitesError, readSites);
  // The line is back while the first answer is still awaited, or a balance has just arrived after it was lost.
  // The list is then asked for at once, because without it there is no button to connect with.
  const lineLost = useRef(false), sitesMissing = capabilities.networkAccess && (sitesLoading || sitesError);
  useEffect(() => {
    if (!sitesMissing || sitesError) return;
    const again = () => void readSites().catch(() => { /* Asked again by itself. */ });
    addEventListener('online', again); return () => removeEventListener('online', again);
  }, [sitesMissing, sitesError]);
  useEffect(() => {
    if (unverified) lineLost.current = true;
    else if (fresh && lineLost.current) { lineLost.current = false; if (sitesMissing) void readSites().catch(() => { /* Asked again by itself. */ }); }
  }, [unverified, fresh]);
  useEffect(() => { if (credentials && hasEnded(credentials.shownUntil)) { setCredentials(null); clearRequest(); } }, [now, credentials]);
  useLayoutEffect(() => {
    const previous = validity.current;
    const grantEnded = !!previous.grantId && previous.grantId !== session?.grantId;
    if (previous.customerId !== customerId || (previous.allowed && !canShowCredentials) || grantEnded) previous.revision++;
    previous.customerId = customerId;
    previous.allowed = canShowCredentials;
    previous.grantId = session?.grantId;
    if (signInBlocked || grantEnded) clearRequest();
    // Keep the retry key through a temporary loss of freshness, but require
    // another verified preparation before showing its password again.
    if (!canShowCredentials || grantEnded) { setCredentials(null); setShowPassword(false); }
  }, [customerId, session?.grantId, signInBlocked, canShowCredentials]);
  async function prepare(event: React.FormEvent) {
    event.preventDefault();
    const selected = sites.find(site => site.nasId === nasId);
    if (!selected) return;
    // Connect is a deliberate choice of a named hotspot, so one tap prepares the
    // sign-in and sends it. Only a registered login address is ever submitted to.
    submitOnReady.current = formOrigins.includes(new URL(selected.loginUrl).origin);
    promptOnReady.current = false;
    await prepareFor(selected);
  }
  // Submitting the form from the iPhone app would open Safari without its details.
  // Afterwards Connect to Wi-Fi is back. It repeats this request, or starts a new one once the server says it is over.
  async function nativeSignIn(details: Credential) {
    const revision = generation.current;
    setBusy(true); setMessage(signingInMessage);
    try {
      await openRouterLogin(details);
      if (isCurrent(revision)) { setMessage('Checking your connection…'); await refresh(); if (isCurrent(revision)) { setMessage(''); setCredentials(null); restored.current = true; } }
    } catch { if (isCurrent(revision)) { setMessage(signInPageMessage); setShowDetails(true); } }
    finally { if (isCurrent(revision)) setBusy(false); }
  }
  async function prepareManually() {
    submitOnReady.current = false; promptOnReady.current = false;
    const selected = sites.find(site => site.nasId === nasId);
    if (selected) await prepareFor(selected);
  }
  const requestExpired = (error: unknown) => error instanceof ApiError && error.status === 409 && error.code === 'credential_expired';
  function newRequest(selected: NetworkPoint) {
    request.current = { customerId, siteId: selected.siteId, nasId: selected.nasId, key: crypto.randomUUID(), preparedAt: Date.now() }; restored.current = false;
    saveNetworkRequest(request.current);
  }
  const askForDetails = (selected: NetworkPoint) => api<Credential>('/api/network/credentials', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ siteId: selected.siteId, nasId: selected.nasId, requestKey: request.current!.key }) });
  async function prepareFor(selected: NetworkPoint, attempt?: Automatic) {
    if (busy || sitesLoading || sitesError || !capabilities.networkAccess || !canShowCredentials || (session && !retryPending)) return;
    const revision = generation.current, verifiedRevision = validity.current.revision, oneTap = submitOnReady.current;
    // The same attempt goes on until its deadline; then the button says what is left to do.
    const goOn = () => { if (attempt && Date.now() < attempt.deadline) setAutomatic({ ...attempt, again: Date.now() + askAgainMs }); else setNotYet(true); };
    noLater(); setBusy(true); setMessage(''); setCredentials(null); setShowPassword(false);
    try {
      // Connecting starts only from a fresh balance, and that balance has just confirmed this account.
      if (!isCurrent(revision) || validity.current.revision !== verifiedRevision) return;
      if (!request.current || request.current.customerId !== customerId || request.current.siteId !== selected.siteId || request.current.nasId !== selected.nasId) {
        newRequest(selected);
      }
      const result = await askForDetails(selected).catch(async error => {
        // A request kept from before a reload can be long over, and only the server knows. It has just said so, so a new one is safe.
        if (!restored.current || session || !requestExpired(error) || !isCurrent(revision)) throw error;
        newRequest(selected);
        return askForDetails(selected);
      });
      if (!isCurrent(revision)) return;
      if (!validity.current.allowed || validity.current.revision !== verifiedRevision) { if (attempt) return goOn(); setMessage('Your account changed. Check the connection, then try again.'); return; }
      const url = new URL(result.loginUrl);
      if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash || url.pathname !== '/login' || result.siteId !== selected.siteId || result.nasId !== selected.nasId || result.loginUrl !== selected.loginUrl || typeof result.username !== 'string' || typeof result.password !== 'string' || (capabilities.allowanceContractVersion === 2 && result.accessContractVersion !== 1 && result.accessContractVersion !== 2) || !Number.isFinite(Date.parse(result.expiresAt))) throw Error('invalid_connection_details');
      setShowDetails(!submitOnReady.current);
      joining.current = Date.now(); noteSignInHere(customerId, request.current?.preparedAt || Date.now()); setCredentials({ ...result, shownUntil: endsIn(networkRequestLifetimeMs) }); await refresh();
    } catch (error) {
      // An ended guest has no login to use again. The screen around this panel then says what to do.
      if (isCurrent(revision) && !endGuest?.(error)) {
        submitOnReady.current = false; promptOnReady.current = false;
        const expired = requestExpired(error);
        // A lost response must retry the same preparation. Rotate only after
        // the credential authority confirms it is no longer usable.
        if (expired) clearRequest();
        // The earlier connection is still closing, or the answer was lost on a weak line.
        // One that has gone on after a lost line already is not repeated; the button is there at once instead.
        if (attempt && !storageFault(error) && (expired || unanswered(error) && !(attempt.resumed && noLine(error)) || error instanceof ApiError && error.code === 'session_pending_or_active')) { goOn(); await refresh(); return; }
        if (attempt) setNotYet(true);
        // The customer tapped Connect as the line went. Once it is back, that goes on without another tap, so nothing has failed yet.
        else if (oneTap && onConnectLater && unanswered(error) && !storageFault(error)) { onConnectLater(selected.nasId); await refresh(); return; }
        if (error instanceof ApiError && (error.status === 426 || error.code === 'upgrade_required')) { showProblem(messageFor(error)); onUpgradeRequired?.(); return; }
        showProblem(expired ? 'Your sign-in details expired. Connect again.' : messageFor(error, notConnectedMessage));
        await refresh();
      }
    }
    finally { if (isCurrent(revision)) setBusy(false); }
  }
  async function disconnect(move = false) {
    if (busy || !session || !fresh) return; const revision = generation.current; setBusy(true); setMessage('');
    noLater(); setAutomatic(null); submitOnReady.current = false; promptOnReady.current = false; setNotYet(false);
    // The earlier connection may be at another hotspot. Move to the one this phone
    // joined last; only when none is known is it taken to be the same hotspot again.
    const site = hintedPoint(sites) ?? sites.find(point => point.nasId === session.nasId && point.siteId === session.siteId);
    try {
      await verifyOwner(); if (!isCurrent(revision)) return;
      // The existing disconnect path fences the old credential and removes the
      // router session; the grant is released only after the ledger confirms it.
      // Moving is not "stay offline": the phone may still come back by itself.
      if (!session.disconnectRequested) await api('/api/network/disconnect', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ grantId: session.grantId, ...(move ? { move: true } : {}) }) });
      if (isCurrent(revision)) {
        setCredentials(null); clearRequest();
        if (move) {
          setAutomatic({ customerId, kind: 'move', via: null, nasId: site?.nasId ?? null, deadline: Date.now() + moveWaitMs });
          setMessage(movingMessage);
        } else setMessage(disconnectingMessage);
        await refresh();
      }
    } catch (error) { if (isCurrent(revision) && !endGuest?.(error)) { setAutomatic(null); showProblem(messageFor(error)); } }
    finally { if (isCurrent(revision)) setBusy(false); }
  }
  // It went on into nothing: the phone is somewhere else by now, or the line stayed away. Then the button is there at once.
  const resumes = useRef(false);
  function noLater() { resumes.current = false; onConnectLater?.(null); }
  useEffect(() => {
    if (resuming) { resumes.current = true; return; }
    if (!resumes.current) return;
    resumes.current = false; if (!connect && !busy && !credentials && !connected) setNotYet(true);
  }, [resuming]);
  const retryPending = !!request.current && request.current.customerId === customerId && !credentials && session?.state === 'pending' && session.siteId === request.current.siteId && session.nasId === request.current.nasId && !session.disconnectRequested;
  retrying.current = retryPending;
  // Retrying repeats the prepared request, so it must keep that request's hotspot.
  useEffect(() => { if (retryPending && request.current) setNasId(request.current.nasId); }, [retryPending]);
  const connected = fresh && session?.connected === true && session.state === 'active';
  // The sign-in prepared here has put this phone online, which also starts the bundle's time.
  useEffect(() => {
    if (!connected) { if (fresh) setArrived(false); return; }
    setNotYet(false);
    if (thisPhone !== 'yes' || !joining.current || Math.abs(Date.now() - joining.current) > onlineWithinMs) return;
    joining.current = 0; setMessage(''); setArrived(true); onOnline?.();
  }, [connected, fresh, thisPhone]);
  // It is said once, at the moment it happens; afterwards "Connected" is enough.
  useEffect(() => {
    if (!arrived) return;
    const end = () => setArrived(false), left = () => { if (document.hidden) end(); };
    const timer = setTimeout(end, arrivedForMs); document.addEventListener('visibilitychange', left);
    return () => { clearTimeout(timer); document.removeEventListener('visibilitychange', left); };
  }, [arrived]);
  // Once the connection has ended, what was said about it is no longer true.
  useEffect(() => { if (fresh && !session) setMessage(value => [disconnectingMessage, movingMessage, signedInElsewhere, stillClosing].includes(value) ? '' : value); }, [fresh, session, message]);
  const active = automatic?.customerId === customerId ? automatic : null;
  // An earlier connection has to end first. While that one counts as online it may be this phone's, and then nothing here may say otherwise.
  const waiting = !!session && !retryPending, reconnecting = !!active && active.kind !== 'move' && waiting && !(active.kind === 'added' && connected);
  const canMove = capabilities.networkAccess && fresh && !!session && !shared && !session.disconnectRequested && !retryPending && !usage?.hold.active && !noDataRemaining && active?.kind !== 'move' && !credentials;
  function cancelAutomatic() { noLater(); setAutomatic(null); submitOnReady.current = false; promptOnReady.current = false; setMessage('Automatic sign-in cancelled.'); }
  // It went on all the same: the router let this phone back in by itself. Only the ages count: the phone's clock can be wrong.
  const balanceReadAt = useMemo(() => Date.now(), [usage?.asOf]);
  useEffect(() => { if (over && usage && listed?.grantId === over.grantId && listed.lastAccountingAt && Date.parse(usage.asOf) - Date.parse(listed.lastAccountingAt) < balanceReadAt - over.at) setOver(null); }, [usage]);
  // A welcome-page link arms one automatic attempt per tab every two minutes.
  useEffect(() => {
    if (!reconnect || handledReconnect.current === reconnect) return;
    handledReconnect.current = reconnect; onReconnectHandled?.();
    if (!capabilities.networkAccess) return;
    setPausedFor(null); setNotYet(false);
    if (claimAutomaticReconnect()) setAutomatic({ customerId, kind: 'reconnect', via: reconnect.via, nasId: reconnect.nas, deadline: Date.now() + automaticReconnectWaitMs });
    else setPausedFor(customerId);
  }, [reconnect, capabilities.networkAccess, customerId]);
  // A bundle was just added on a phone that is on PasoFi Wi-Fi: one attempt, without another tap.
  useEffect(() => {
    if (!connect) return;
    onConnectHandled?.();
    // Someone who has tapped Connect meanwhile is on the way already.
    if (!capabilities.networkAccess || connected || busy || credentials) return;
    setPausedFor(null); setNotYet(false);
    setAutomatic({ customerId, kind: 'added', added: connect.added, resumed: connect.resumed, via: null, nasId: connect.nas, deadline: Date.now() + automaticReconnectWaitMs });
  }, [connect]);
  useEffect(() => {
    if (!active || busy || credentials || sitesLoading) return;
    const stop = (text = '', offline = true) => { setAutomatic(null); submitOnReady.current = false; promptOnReady.current = false; setNotYet(offline); if (text) setMessage(text); };
    // The running connection went on without this phone, and then the page says so in place of "Connected".
    const notThisPhone = () => { if (connected) { stop('', false); onNotThisPhone?.(session.grantId); } else stop(signedInElsewhere); };
    if (!capabilities.networkAccess || !sitesError && sites.length === 0) return stop('', false);
    // A locked phone stands still. Unlocked soon after, it asks once, if it has not asked yet and nothing is known to be in the way.
    if (now > active.deadline && !active.again && !active.late && !(fresh && (waiting || noDataRemaining)) && now - active.deadline < lateWithinMs) {
      if (document.hidden) return;
      const attempt: Automatic = { ...active, late: 'asking', deadline: Date.now() + lateWaitMs };
      setAutomatic(attempt);
      void pasoFiHotspot().then(here => setAutomatic(current => current !== attempt ? current : here ? { ...attempt, late: 'here', nasId: here.nas ?? attempt.nasId } : { ...attempt, deadline: 0 }));
      return;
    }
    if (now > active.deadline) return !waiting ? stop(sitesError || active.kind !== 'move' ? '' : stillClosing) : active.kind === 'added' && connected ? stop('', false) : active.kind === 'move' || session?.disconnectRequested ? stop(stillClosing) : notThisPhone();
    if (!fresh) return;
    if (usage?.hold.active) return stop('', false);
    // A bundle added just now may not be in this balance yet.
    if (noDataRemaining) { if (!active.added || connected) stop('', false); return; }
    // The router led here, so this phone is offline and its own earlier connection is over. The other phones are not in the way.
    if (shared && waiting && connected && active.kind === 'reconnect') return setOver({ grantId: session.grantId, at: Date.now() });
    if (waiting || active.late === 'asking' || active.again && now < active.again) return;
    if (!canShowCredentials) return;
    // The hotspots are asked for again by themselves; the attempt goes on with them or ends at its deadline.
    if (sitesError) return;
    // A link that names a hotspot must never fall back to another site: its
    // credentials would be refused by the router this phone is actually on.
    if (active.nasId && !sites.some(point => point.nasId.toLowerCase() === active.nasId?.toLowerCase())) return stop('This hotspot isn’t ready for sign-in yet. Ask your PasoFi agent for help.', false);
    const byHost = active.via ? sites.filter(site => new URL(site.loginUrl).hostname === active.via) : [];
    const saved = request.current && (retryPending || justPrepared(request.current) && !movedSince(request.current, sites)) ? sites.find(site => site.nasId === request.current?.nasId && site.siteId === request.current?.siteId) : undefined;
    const site = (active.nasId ? sites.find(point => point.nasId.toLowerCase() === active.nasId?.toLowerCase()) : undefined) ?? saved ?? (byHost.length === 1 ? byHost[0] : undefined)
      // Nobody tapped Connect after adding a bundle, so an earlier visit must not choose between hotspots.
      ?? (active.kind === 'added' && sites.length > 1 ? undefined : hintedPoint(sites) ?? (sites.length === 1 ? sites[0] : undefined) ?? sites.find(point => point.nasId === nasId));
    if (!site) return stop(chooseHotspotMessage);
    setAutomatic(null); setNasId(site.nasId);
    submitOnReady.current = formOrigins.includes(new URL(site.loginUrl).origin);
    promptOnReady.current = !submitOnReady.current;
    void prepareFor(site, active);
  });
  useEffect(() => {
    if (!credentials || !canShowCredentials) return;
    if (promptOnReady.current) {
      promptOnReady.current = false;
      setMessage('Your Wi-Fi is ready. Use the details below.');
    }
    if (!submitOnReady.current || !loginForm.current) return;
    submitOnReady.current = false;
    if (usesNativeRouterLogin()) { void nativeSignIn(credentials); return; }
    setMessage(signingInMessage);
    const form = loginForm.current;
    if (typeof form.requestSubmit === 'function') form.requestSubmit(); else form.submit();
  }, [credentials, canShowCredentials]);
  // The router's page replaces this one. Still here after a while: say so, and show the details.
  useEffect(() => {
    if (!credentials || showDetails || usesNativeRouterLogin()) return;
    const timer = setTimeout(() => { setMessage(signInPageMessage); setShowDetails(true); }, signInPageWaitMs);
    return () => clearTimeout(timer);
  }, [credentials, showDetails]);
  // Both sentences are about the prepared details, so they go when those do.
  useEffect(() => { if (!credentials) setMessage(value => value === signingInMessage || value === signInPageMessage ? '' : value); }, [credentials]);
  const canChoose = capabilities.networkAccess && !credentials && !sitesLoading && !sitesError && sites.length > 0 && (!session || retryPending);
  // The bundle is online, but not on this phone as far as anybody can tell here. Only 'no' names another phone.
  const moving = active?.kind === 'move', inUse = connected && !reconnecting && !moving && thisPhone !== 'yes', elsewhere = inUse && thisPhone === 'no';
  const goesOn = resuming && !active && !connected;
  const offlineStill = notYet && (!session || retryPending) && !active && !goesOn && !credentials && !noDataRemaining && !usage?.hold.active;
  // The sentences name the button, so both take its words from here.
  const phonesNow = shared && (!session || retryPending) && !usage?.hold.active && !noDataRemaining ? phonesElsewhere(shared) : null;
  const connectLabel = phonesNow ? 'Connect this phone' : offlineStill ? 'Connect now' : retryPending ? 'Retry connection' : 'Connect to Wi-Fi';
  const said = phonesNow && !credentials ? message.replace('Connect now', connectLabel) : message;
  // Other ways in are for somebody whom the button has not put online.
  const triedHere = (offlineStill || retryPending) && !!nasId;
  // Connecting waits for the balance. While that is being said, nothing else may say that it connects.
  const balanceWaits = !fresh && unverified && !goesOn && !active?.resumed;
  // On a small phone the one button that is left to tap would otherwise sit below the screen.
  const screen = useRef<HTMLElement>(null);
  useEffect(() => { if (offlineStill) screen.current?.querySelector('.network-connect')?.scrollIntoView({ block: 'nearest' }); }, [offlineStill]);
  const checkButton = <button className="text-button" disabled={busy || refreshing} onClick={refresh}>Check connection</button>;
  const moveButton = <button className={elsewhere ? 'primary' : 'secondary'} disabled={busy || refreshing} onClick={() => void disconnect(true)}>Move my Wi-Fi to this phone</button>;
  return <section className="workspace-card" ref={screen}><div className="workspace-section-head"><h3>Connection</h3>{!elsewhere && checkButton}</div>
    {arrived && connected && thisPhone === 'yes' && <SuccessNote>You’re online. Your bundle is now active.</SuccessNote>}
    <p className={`connection-state ${inUse || offlineStill ? 'not-yet' : connected && !reconnecting && !moving ? 'connected' : ''}`} role="status">{offlineStill || fresh && reconnecting ? 'Not connected yet' : !fresh ? 'Checking your connection' : usage?.hold.active ? 'Connection needs review' : phonesNow ? phonesNow.title : !session ? 'Not connected' : session.disconnectRequested || connected && moving ? 'Disconnecting…' : connected ? elsewhere ? 'Your bundle is in use on another phone' : inUse ? 'Your bundle is in use' : 'Connected' : session.state === 'uncertain' ? 'Checking an interrupted connection' : usage?.connectivity === 'stale' ? 'Connection not confirmed' : 'Finish connecting'}</p>
    {shared && fresh && connected && !session.disconnectRequested && <p className="network-phones" data-testid="phones">{phonesHere(shared)}</p>}
    {phonesNow && fresh && !active && !credentials && <p className="network-phones" data-testid="phones">{offlineStill ? `${phonesNow.title}.${phonesNow.full ? ` ${phonesNow.text}` : ''}` : phonesNow.text}</p>}
    {inUse && canMove && <div className="network-in-use">
      <p>{elsewhere ? 'It may also be this phone’s old connection. That one ends by itself in about two minutes.' : 'If this phone is online, there is nothing to do. If not, move your Wi-Fi here.'}</p>
      {moveButton}
      {elsewhere && <><p>Is this phone online already? Then there is nothing to do.</p>{checkButton}</>}
    </div>}
    {elsewhere && !canMove && checkButton}
    {/* An ordinary disconnect clears by itself within a minute; only these two need a person. */}
    {(usage?.hold.active || session?.accountingAnomaly) && <p className="notice">PasoFi has to check your last connection first. Your data is safe; do not buy again. Ask an agent.{reviewedPurchase(usage?.hold) && <> Tell them: <strong>{reviewedPurchase(usage?.hold)}</strong>.</>}</p>}
    {session && !reconnecting && <p>{dataAmount(session.chargedBytes)} used on this connection.</p>}
    {/* Connecting and disconnecting wait for a confirmed balance; say so instead of leaving a disabled button unexplained. */}
    {balanceWaits && <p className="notice" role="status">We can’t confirm your balance right now. PasoFi keeps checking.</p>}
    {capabilities.networkAccess && fresh && noDataRemaining && !bundleComing && !session && !usage?.hold.active && <div className="notice"><p role="status">{usage?.contractVersion === 2 ? 'You have no bundle left.' : 'You have no data left.'}</p>{onBuyData && <button className="secondary" onClick={onBuyData}>Browse bundles</button>}</div>}
    {message && <p className={message === problem ? 'feedback feedback-problem' : 'feedback'} role="status">{said}{message === notConnectedMessage && canChoose && ` Tap ${connectLabel} to try again.`}</p>}
    {pausedFor === customerId && !active && !credentials && (!session || retryPending) && <p className="feedback" role="status">PasoFi tried to connect you a moment ago. Tap {connectLabel} to try again.</p>}
    {(reconnecting || moving || !balanceWaits && (active && !waiting || goesOn || busy && submitOnReady.current)) && <div className="notice network-automatic" role="status"><p>{active?.kind === 'move' ? 'Waiting for your earlier connection to end, then connecting this phone…' : reconnecting ? 'Reconnecting. This can take up to 2 minutes. Keep PasoFi open.' : 'Connecting you to PasoFi Wi-Fi…'}</p><button className="secondary" onClick={cancelAutomatic}>Cancel</button></div>}
    {canMove && !inUse && <div className="network-move"><p>Not online on this phone?</p>{moveButton}</div>}
    {!capabilities.networkAccess && <p className="notice">New hotspot connections are paused.</p>}
    {capabilities.networkAccess && !credentials && sitesLoading && <p role="status">Loading hotspot locations…</p>}
    {capabilities.networkAccess && !credentials && sitesError && !active && <div className="notice"><p role="alert">Hotspot locations could not be loaded.</p><button className="secondary" disabled={busy || sitesLoading} onClick={() => setSitesAttempt(value => value + 1)}>Retry locations</button></div>}
    {capabilities.networkAccess && !credentials && !sitesLoading && !sitesError && sites.length === 0 && <div className="notice"><p role="status">No hotspot locations are available yet.</p><button className="secondary" disabled={busy} onClick={() => setSitesAttempt(value => value + 1)}>Refresh locations</button></div>}
    {canChoose ? <form className="form-grid" onSubmit={prepare}>
      {sites.length === 1 ? <p>Hotspot: <strong>{sites[0].siteName}</strong></p> : <label>Where are you?<select required value={nasId} onChange={event => { setNasId(event.target.value); setCredentials(null); clearRequest(); }} disabled={busy || !!session}><option value="">Select a hotspot</option>{sites.map(site => <option value={site.nasId} key={site.nasId}>{sites.filter(other => other.siteId === site.siteId).length > 1 ? `${site.siteName} · ${site.name}` : site.siteName}</option>)}</select></label>}
      <button className={offlineStill ? 'primary network-connect' : 'primary'} disabled={busy || !canShowCredentials || !nasId || (!!session && !retryPending)}>{busy ? 'Connecting…' : connectLabel}</button>
      {reminder}
      {/* With Private Relay on, Safari resolves the router-only sign-in name through Apple and the step fails. Only some routers make iOS offer Use Without Private Relay, so name the switch. */}
      {triedHere && applePhone() && <p className="network-iphone-hint">iPhone not connecting? In Settings › Wi-Fi, tap ⓘ next to PasoFi and turn off Limit IP Address Tracking, then try again.</p>}
      {triedHere && canShowCredentials && <button type="button" className="text-button" disabled={busy || !nasId} onClick={() => void prepareManually()}>Sign in manually instead</button>}
    </form> : reminder}
    {capabilities.networkAccess && credentials && canShowCredentials && <div className="private-value" hidden={!showDetails}>
      <h4>Finish hotspot sign-in</h4>
      {formOrigins.includes(new URL(credentials.loginUrl).origin) ? <>
        <form ref={loginForm} action={credentials.loginUrl} method="post" onSubmit={event => { if (usesNativeRouterLogin()) { event.preventDefault(); if (!busy) void nativeSignIn(credentials); } }}>
          <input type="hidden" name="username" value={credentials.username} />
          <input type="hidden" name="password" value={credentials.password} />
          {/* RouterOS ignores a sign-in while free time is running. The router page then uses these
              copies to end the free time and sign in again (portal/welcome/alogin.html). */}
          <input type="hidden" name="var" value={credentials.username} />
          <input type="hidden" name="session-id" value={credentials.password} />
          <button className="primary" type="submit">Connect now →</button>
        </form>
      </> : <p>This location needs a manual sign-in.</p>}
      <details><summary>Manual connection details</summary>
        {/* A captive sign-in window cannot open a second tab; copy the details first, then open the page here. */}
        {captive ? <a className="secondary button-link" href={credentials.loginUrl} rel="noreferrer">Open registered hotspot sign-in</a> : <a className="secondary button-link" href={credentials.loginUrl} target="_blank" rel="noopener noreferrer">Open registered hotspot sign-in ↗</a>}
        <p>They work for two minutes, and only on the PasoFi sign-in page.</p>
        <label>Hotspot username<input readOnly autoComplete="off" value={credentials.username} onFocus={event => event.target.select()} /></label>
        <label>Hotspot password<input readOnly type={showPassword ? 'text' : 'password'} autoComplete="off" value={credentials.password} onFocus={event => event.target.select()} /></label>
        <div className="purchase-actions"><button className="secondary" onClick={() => setShowPassword(value => !value)}>{showPassword ? 'Hide hotspot password' : 'Show hotspot password'}</button><button className="secondary" onClick={async () => { try { await navigator.clipboard.writeText(credentials.password); setMessage('Hotspot password copied.'); } catch { setShowPassword(true); setMessage('Select the hotspot password and copy it manually.'); } }}>Copy hotspot password</button></div>
      </details>
      <button className="text-button" onClick={() => setCredentials(null)}>Hide connection details</button>
    </div>}
    {session && !reconnecting && <button className="secondary" disabled={busy || !fresh || session.disconnectRequested} onClick={() => void disconnect()}>{session.disconnectRequested ? 'Disconnecting…' : 'Disconnect'}</button>}
    {phones?.next && fresh && !active && !credentials && <p className="network-phones">{nextPhones(phones.next)}</p>}
  </section>;
}
