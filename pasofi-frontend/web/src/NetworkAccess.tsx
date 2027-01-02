import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { api, ApiError, hotspotPortal, readPatiently, unanswered } from './api';
import { useKeepAsking } from './keep-asking';
import { leavingPage, onStay } from './page-leaving';
import { currentSession } from './session';
import { clearNetworkRequest, justPrepared, networkRequestLifetimeMs, readNetworkRequest, saveNetworkRequest, type NetworkRequest } from './network-request';
import { type Capabilities, localDate, messageFor } from './business';
import { endsIn, hasEnded } from './page-clock';
import SuccessMark from './SuccessMark';
import { askRouter, routerConnectPage, routerOrigin, type RouterAnswer } from './router-reachability';
import { type UsageSnapshot } from './LiveUsage';
import { phonesOf } from './usage-contract';
import { nextPhones, phonesElsewhere, phonesHere } from './phones-in-use';
import { captiveBrowser, forgetAutomaticReconnect, pendingReconnectLifetimeMs, recentAutomaticReconnect, recordAutomaticReconnect, type ReconnectRequest } from './reconnect';
import { applePhone, chooseHotspot, hotspotNow, linkedHotspot, readHotspotHint, rememberHotspot } from './hotspot-hint';
import { noteSignInHere, type ThisPhone } from './this-phone';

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
// "move" has asked for that end. "added" follows a bundle that was added just now.
// `since` is when it began, `tried` when this tab last sent one, and `again` when the service may be asked once more.
// `late`: the phone was locked until the time was over, so this is one more short try.
// `tapped`: the customer chose Connect now and the router names the hotspot. `dropped`: the line went
// after the customer's tap. Once it is back the attempt goes on by itself, one time (`resumed`).
type Automatic = { customerId: string; kind: 'reconnect' | 'move' | 'added'; added?: boolean; tapped?: boolean; dropped?: boolean; resumed?: boolean; reach?: RouterAnswer; since: number; tried?: number | null; again?: number; late?: boolean; via: string | null; nasId: string | null; deadline: number };
/** `nas`: the hotspot whose router led here just now. `added`: a bundle was added or used up just now, so the balance may still show what was before. */
export type ConnectRequest = { nas: string | null; added: boolean };
// After a power cut at the hotspot the earlier connection stays open for a little over two minutes.
export const automaticReconnectWaitMs = 150_000, moveWaitMs = 180_000;
const askAgainMs = 5_000, lineAgainMs = 3_000;
// A phone that is unlocked within this time is taken to be at the hotspot still. The late try has to read the balance first.
const lateWithinMs = 15 * 60_000, lateWaitMs = 20_000;
// The router may have let this phone back in by itself just before its owner opened this page.
const justBeforeMs = 60_000;
const joinFirst = 'Join PasoFi Wi-Fi on this phone and turn off mobile data, then tap Connect now.';
const stillClosing = 'Your earlier connection hasn’t closed yet. Wait a minute, then tap Connect now.';
const cancelledMessage = 'Automatic sign-in cancelled.', notConnectedMessage = 'We could not connect you yet.';
const signedInElsewhere = 'Your Wi-Fi is still on at another connection. Tap Move my Wi-Fi to this phone.';
// A router can take a while to report a connection it has made.
const onlineWithinMs = 5 * 60_000, arrivedForMs = 15_000;
const disconnectingMessage = 'Disconnecting. This usually takes under a minute.';
// These speak about the prepared details, so they go when the details do.
const signingInMessage = 'Signing you in to PasoFi Wi-Fi…', readyMessage = 'Your Wi-Fi is ready. Tap Connect now.', readyManuallyMessage = 'Your Wi-Fi is ready. Use the details below.';
// After a connection ends, the router's next page leads back here by itself. Someone who
// has just chosen Disconnect wanted that, so this first link waits for their own tap. The
// next person who signs in on this phone has chosen nothing yet.
const leftKey = 'pasofi.disconnected.v1', leftForMs = 60 * 60_000;
function noteLeft(customerId: string | null) { try { if (customerId) localStorage.setItem(leftKey, `${customerId} ${Date.now()}`); else localStorage.removeItem(leftKey); } catch { /* The link connects as usual. */ } }
function justLeft(customerId: string) { let left = ''; try { left = localStorage.getItem(leftKey) ?? ''; } catch { /* Nothing was kept. */ } noteLeft(null); const [by, at] = left.split(' '); return by === customerId && Math.abs(Date.now() - Number(at)) < leftForMs; }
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
// A connection the router has confirmed is the best record of where this phone is,
// unless the phone has just opened a link from another router.
export function useConfirmedHotspot(usage: UsageSnapshot | null, fresh: boolean) {
  const session = usage?.session, nasId = fresh && session?.connected === true && session.state === 'active' ? session.nasId : null;
  useEffect(() => {
    const linked = linkedHotspot();
    if (nasId && (!linked || linked === nasId.toLowerCase())) rememberHotspot(nasId);
  }, [nasId]);
}
export default function NetworkAccess({ customerId, capabilities, usage, fresh, unverified = false, lineLost = false, bundleComing = false, refreshing, refresh, onUpgradeRequired, onBuyData, reconnect = null, onReconnectHandled, connect = null, onConnectHandled, endGuest, onOnline, thisPhone = 'unknown', onNotThisPhone, back = false, autoSubmit = true }: { customerId: string; capabilities: Capabilities; usage: UsageSnapshot | null; fresh: boolean; unverified?: boolean; lineLost?: boolean; /** A paid bundle may be on its way into this balance. */ bundleComing?: boolean; refreshing: boolean; refresh: () => Promise<void>; onUpgradeRequired?: () => void; onBuyData?: () => void; reconnect?: ReconnectRequest | null; onReconnectHandled?: () => void; connect?: ConnectRequest | null; onConnectHandled?: () => void; endGuest?: (error: unknown) => boolean; onOnline?: () => void; thisPhone?: ThisPhone; onNotThisPhone?: (grantId: string) => void; /** The page says "Your bundle is back." with its tick, so there is none here. */ back?: boolean; autoSubmit?: boolean }) {
  const captive = useMemo(() => captiveBrowser(), []);
  const [sites, setSites] = useState<NetworkPoint[]>([]), [nasId, setNasId] = useState('');
  const [sitesLoading, setSitesLoading] = useState(true), [sitesError, setSitesError] = useState(false), [sitesAttempt, setSitesAttempt] = useState(0);
  const [credentials, setCredentials] = useState<(Credential & { shownUntil: number }) | null>(null);
  const [showPassword, setShowPassword] = useState(false);
  const [busy, setBusy] = useState(false), [message, setMessage] = useState(''), [problem, setProblem] = useState(''), [now, setNow] = useState(Date.now());
  const showProblem = (text: string) => { setProblem(text); setMessage(text); };
  const retrying = useRef(false);
  const request = useRef<NetworkRequest | null>(null), restored = useRef(false), live = useRef(false), generation = useRef(0);
  const [automatic, setAutomatic] = useState<Automatic | null>(null), [pausedFor, setPausedFor] = useState<string | null>(null);
  // PasoFi stopped trying and the phone is still offline, so one button goes on. `choosing`: the customer names the hotspot.
  const [notYet, setNotYet] = useState(false), [choosing, setChoosing] = useState(false);
  const byItself = useRef(false);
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
  function reconnectUsed() { if (reconnect) onReconnectHandled?.(); }
  async function verifyOwner() { if (await currentSession() !== customerId) throw new ApiError(401, 'session_changed'); }
  useEffect(() => {
    live.current = true; ++generation.current;
    request.current = capabilities.networkAccess ? readNetworkRequest(customerId) : null; restored.current = !!request.current;
    joining.current = request.current && justPrepared(request.current) ? request.current.preparedAt : 0; setArrived(false); setNotYet(false); setChoosing(false);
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
        // A router link for another hotspot means the phone has moved since this
        // sign-in was prepared; the router it is on now would refuse it.
        const linked = linkedHotspot();
        const moved = !!saved && (!!linked && saved.nasId.toLowerCase() !== linked && result.accessPoints.some(site => site.nasId.toLowerCase() === linked)
          || !retrying.current && movedSince(saved, result.accessPoints));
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
  const askForSites = useKeepAsking(sitesError, readSites);
  useEffect(() => { if (credentials && hasEnded(credentials.shownUntil)) { setCredentials(null); clearRequest(); } }, [now, credentials]);
  useEffect(() => { if (!credentials) setMessage(value => [signingInMessage, readyMessage, readyManuallyMessage].includes(value) ? '' : value); }, [credentials]);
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
  useEffect(() => onStay(() => { setNotYet(true); setMessage(value => value === signingInMessage ? joinFirst : value); }), []);
  async function prepare(event: React.FormEvent) {
    event.preventDefault();
    const selected = sites.find(site => site.nasId === nasId);
    if (!selected) return;
    // Connect is a deliberate choice of a named hotspot, so one tap prepares the
    // sign-in and sends it. Only a registered login address is ever submitted to.
    submitOnReady.current = autoSubmit && formOrigins.includes(new URL(selected.loginUrl).origin);
    promptOnReady.current = false; byItself.current = false;
    await prepareFor(selected);
  }
  /** Nobody has named the hotspot, for example after scanning a card with the phone's camera. The router knows it. */
  function connectThroughRouter() {
    if (busy || active) return;
    setMessage(''); setPausedFor(null);
    startWithRouter({ customerId, kind: 'added', added: false, tapped: true, since: Date.now(), via: null, nasId: null, deadline: Date.now() + automaticReconnectWaitMs });
  }
  async function prepareManually() {
    submitOnReady.current = false; promptOnReady.current = false; byItself.current = false;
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
    const revision = generation.current, verifiedRevision = validity.current.revision;
    // The same attempt goes on until its deadline; then the button says what is left to do.
    const goOn = () => { if (attempt && Date.now() < attempt.deadline) setAutomatic({ ...attempt, again: Date.now() + askAgainMs }); else setNotYet(true); };
    reconnectUsed(); chooseHotspot(selected.nasId); noteLeft(null); setPausedFor(null);
    setBusy(true); setMessage(''); setCredentials(null); setShowPassword(false);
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
      joining.current = Date.now(); noteSignInHere(customerId, request.current?.preparedAt || Date.now()); setCredentials({ ...result, shownUntil: endsIn(networkRequestLifetimeMs) }); await refresh();
    } catch (error) {
      // An ended guest has no login to use again. The page around this panel then says what to do.
      if (isCurrent(revision) && !endGuest?.(error)) {
        const byTap = !attempt && submitOnReady.current;
        submitOnReady.current = false; promptOnReady.current = false;
        const expired = requestExpired(error);
        // A lost response must retry the same preparation. Rotate only after
        // the credential authority confirms it is no longer usable.
        if (expired) clearRequest();
        // The earlier connection is still closing, or the answer was lost on a weak line.
        // One that has gone on after a dropped line already is not repeated; the button is there at once instead.
        if (attempt && (expired || unanswered(error) && !(attempt.resumed && !(error instanceof ApiError)) || error instanceof ApiError && error.code === 'session_pending_or_active')) { goOn(); await refresh(); return; }
        // The line dropped with this tap. Once it is back, the same request goes out again by itself.
        if (byTap && unanswered(error) && !(error instanceof ApiError)) {
          setAutomatic({ customerId, kind: 'added', added: false, dropped: true, since: Date.now(), via: null, nasId: selected.nasId, deadline: Date.now() + automaticReconnectWaitMs });
          await refresh(); return;
        }
        if (attempt) setNotYet(true);
        if (error instanceof ApiError && (error.status === 426 || error.code === 'upgrade_required')) { showProblem(messageFor(error)); onUpgradeRequired?.(); return; }
        showProblem(expired ? 'Your sign-in details expired. Connect again.' : messageFor(error, notConnectedMessage));
        await refresh();
      }
    }
    finally { if (isCurrent(revision)) setBusy(false); }
  }
  async function disconnect(move = false) {
    if (busy || !session || !fresh) return; const revision = generation.current; setBusy(true); setMessage('');
    setAutomatic(null); submitOnReady.current = false; promptOnReady.current = false; setNotYet(false);
    const site = sites.find(point => point.nasId === session.nasId && point.siteId === session.siteId);
    try {
      await verifyOwner(); if (!isCurrent(revision)) return;
      // The existing disconnect path fences the old credential and removes the
      // router session; the grant is released only after the ledger confirms it.
      // Moving is not "stay offline": the phone may still come back by itself.
      if (!session.disconnectRequested) await api('/api/network/disconnect', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ grantId: session.grantId, ...(move ? { move: true } : {}) }) });
      if (isCurrent(revision)) {
        setCredentials(null); clearRequest();
        if (move) {
          // The earlier connection may be at another hotspot. The router link this
          // phone just opened names the one it is on.
          setAutomatic({ customerId, kind: 'move', since: Date.now(), via: null, nasId: linkedHotspot() ?? site?.nasId ?? null, deadline: Date.now() + moveWaitMs });
        } else { noteLeft(customerId); setMessage(disconnectingMessage); }
        await refresh();
      }
    } catch (error) { if (isCurrent(revision) && !endGuest?.(error)) { setAutomatic(null); showProblem(messageFor(error)); } }
    finally { if (isCurrent(revision)) setBusy(false); }
  }
  const retryPending = !!request.current && request.current.customerId === customerId && !credentials && session?.state === 'pending' && session.siteId === request.current.siteId && session.nasId === request.current.nasId && !session.disconnectRequested;
  retrying.current = retryPending;
  // An unfinished connection can only be continued at its own hotspot.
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
  useEffect(() => { if (fresh && !session) setMessage(value => [disconnectingMessage, signedInElsewhere, stillClosing].includes(value) ? '' : value); }, [fresh, session, message]);
  const active = automatic?.customerId === customerId ? automatic : null;
  // An earlier connection has to end first. The router led here, so this phone is not the one that is online;
  // without the router's word it may be, and then nothing here may say otherwise.
  const waiting = !!session && !retryPending, reconnecting = !!active && active.kind !== 'move' && waiting && !(active.kind === 'added' && connected);
  const canMove = capabilities.networkAccess && fresh && !!session && !shared && !session.disconnectRequested && !retryPending && !usage?.hold.active && !noDataRemaining && active?.kind !== 'move' && !credentials;
  function cancelAutomatic() { setAutomatic(null); submitOnReady.current = false; promptOnReady.current = false; reconnectUsed(); setMessage(cancelledMessage); }
  /** Whether something in this balance happened after that moment here. Only the ages count: the phone's clock can be wrong. */
  const balanceReadAt = useMemo(() => Date.now(), [usage?.asOf]);
  const happenedSince = (at: string | null | undefined, moment: number) => !!usage && !!at && Date.parse(usage.asOf) - Date.parse(at) < balanceReadAt - moment;
  /** The router reported a connection of this customer after that moment. */
  const onlineSince = (moment: number) => happenedSince(shared ? listed?.lastAccountingAt : usage?.lastAccountingAt, moment);
  // It went on all the same: the router let this phone back in by itself.
  useEffect(() => { if (over && listed?.grantId === over.grantId && onlineSince(over.at)) setOver(null); }, [usage]);
  // A welcome-page link makes one automatic attempt per tab every two minutes.
  // While there is nothing to connect with, the link stays unused: the customer
  // may still sign in to an account with a bundle, or add one here. The last known
  // balance decides, also while a newer one is loading. The link waits as well
  // while the hotspots could not be loaded, and goes on when they are.
  const linkWaits = noDataRemaining || sitesError;
  useEffect(() => {
    if (!reconnect || handledReconnect.current === reconnect || linkWaits) return;
    handledReconnect.current = reconnect; setPausedFor(null);
    if (!capabilities.networkAccess || Date.now() - reconnect.at >= pendingReconnectLifetimeMs) return reconnectUsed();
    if (justLeft(customerId)) { setPausedFor(customerId); return reconnectUsed(); }
    setNotYet(false);
    setAutomatic({ customerId, kind: 'reconnect', since: Date.now(), tried: recentAutomaticReconnect(), via: reconnect.via, nasId: reconnect.nas, deadline: Date.now() + automaticReconnectWaitMs });
  }, [reconnect, capabilities.networkAccess, customerId, linkWaits]);
  /** Without a tap this page is left only for a router that answers this phone now, so that is asked first. */
  function startWithRouter(attempt: Automatic) {
    setAutomatic(attempt);
    void askRouter().then(async reach => {
      // "No" can also mean that the line has just dropped. The balance tells, before anybody is sent to look for the Wi-Fi.
      if (reach === 'no' && attempt.tapped) await refresh();
      setAutomatic(current => current === attempt ? { ...attempt, reach } : current);
    });
  }
  // A bundle was just added: one attempt, without another tap where the phone is on PasoFi Wi-Fi.
  useEffect(() => {
    if (!connect) return;
    onConnectHandled?.();
    // Someone who has tapped Connect meanwhile is on the way already.
    if (!capabilities.networkAccess || connected || busy || credentials) return;
    setPausedFor(null); setNotYet(false);
    startWithRouter({ customerId, kind: 'added', added: connect.added, since: Date.now(), via: null, nasId: connect.nas, deadline: Date.now() + automaticReconnectWaitMs });
  }, [connect]);
  useEffect(() => {
    if (!active || busy || credentials || sitesLoading) return;
    if (active.kind === 'reconnect' && linkWaits && !usage?.hold.active) { handledReconnect.current = null; setAutomatic(null); return; }
    const stop = (text = '', offline = true) => { setAutomatic(null); submitOnReady.current = false; promptOnReady.current = false; if (active.kind === 'reconnect') reconnectUsed(); setNotYet(offline); if (text) setMessage(text); };
    // The running connection went on without this phone, and then the page says so in place of "Connected".
    const notThisPhone = () => { if (connected) { stop('', false); onNotThisPhone?.(session.grantId); } else stop(signedInElsewhere); };
    if (!capabilities.networkAccess || !sitesError && sites.length === 0) return stop('', false);
    // A locked phone stands still. Unlocked soon after, it looks once more and asks once, if it has not asked yet and nothing is known to be in the way.
    if (now > active.deadline && !active.again && !active.late && !(fresh && waiting) && now - active.since < lateWithinMs) {
      if (!document.hidden) startWithRouter({ ...active, late: true, reach: undefined, deadline: Date.now() + lateWaitMs });
      return;
    }
    if (now > active.deadline) return !waiting ? stop(sitesError || active.kind !== 'move' ? '' : stillClosing) : active.kind === 'added' && connected ? stop('', false) : active.kind === 'move' || session?.disconnectRequested ? stop(stillClosing) : notThisPhone();
    if (!fresh) {
      if (active.kind === 'added' && (lineLost || !navigator.onLine) && active.reach !== 'yes' && !active.dropped && !active.resumed) setAutomatic({ ...active, dropped: true });
      return;
    }
    // Without a line the router could not answer either, so it is asked once more.
    if (active.dropped) return startWithRouter({ ...active, dropped: false, resumed: true, reach: undefined });
    if (usage?.hold.active) return stop('', false);
    // A sign-in that put this phone online has worked. Only one that did not waits for a tap.
    if (active.tried && !onlineSince(active.tried)) return stop('PasoFi tried to connect you a moment ago. Tap Connect now to try again.');
    // A bundle added just now may not be in this balance yet.
    if (noDataRemaining) { if (!active.added || connected) stop('', false); return; }
    // The router led here, so this phone is offline and its own earlier connection is over. The other phones are not in the way.
    if (shared && waiting && connected && active.kind === 'reconnect') return setOver({ grantId: session.grantId, at: Date.now() });
    // A live connection: the router let this phone back in by itself, or the bundle is online somewhere else. Waiting changes neither.
    if (waiting && connected && active.kind !== 'added' && onlineSince(active.since)) return happenedSince(session.issuedAt, active.since - justBeforeMs) ? stop('', false) : notThisPhone();
    // Away from PasoFi Wi-Fi there is nothing to wait for. Connect now is not there while an earlier connection is listed.
    if (active.reach === 'no') return waiting ? stop('', false) : stop(joinFirst);
    if (waiting || active.again && now < active.again) return;
    if (!canShowCredentials || (active.kind === 'added' || active.late) && !active.reach) return;
    // The hotspots are asked for again by themselves; the attempt goes on with them or ends at its deadline.
    if (sitesError) return;
    if (active.tapped) { stop('', false); noteLeft(null); forgetAutomaticReconnect(); leavingPage(); location.assign(routerConnectPage); return; }
    // A link that names a hotspot must never fall back to another site: its
    // credentials would be refused by the router this phone is actually on.
    if (active.nasId && !sites.some(point => point.nasId.toLowerCase() === active.nasId?.toLowerCase())) return stop('This hotspot isn’t ready for sign-in yet. Ask your PasoFi agent for help.', false);
    const byHost = active.via ? sites.filter(site => new URL(site.loginUrl).hostname === active.via) : [];
    const saved = request.current && (retryPending || justPrepared(request.current) && !movedSince(request.current, sites)) ? sites.find(site => site.nasId === request.current?.nasId && site.siteId === request.current?.siteId) : undefined;
    // No router led here. Where the phone was on an earlier day says nothing about today, so this needs a tap.
    if (active.kind === 'added' && !active.nasId && (active.reach !== 'yes' || !saved && sites.length > 1)) return stop();
    const site = (active.nasId ? sites.find(point => point.nasId.toLowerCase() === active.nasId?.toLowerCase()) : undefined) ?? saved ?? (byHost.length === 1 ? byHost[0] : undefined)
      ?? hintedPoint(sites) ?? (sites.length === 1 ? sites[0] : undefined) ?? sites.find(point => point.nasId === nasId);
    // The page then names the one step that is left.
    if (!site) { setChoosing(true); return stop(); }
    setAutomatic(null); setNasId(site.nasId);
    submitOnReady.current = autoSubmit && formOrigins.includes(new URL(site.loginUrl).origin);
    promptOnReady.current = !submitOnReady.current; byItself.current = active.kind !== 'move';
    void prepareFor(site, active);
  });
  // Somebody waits for this connection, so a line that dropped is tried again sooner than on a page that is only open.
  const waitsForLine = active?.kind === 'added' && lineLost && !refreshing;
  useEffect(() => {
    if (!waitsForLine) return;
    const timer = setTimeout(() => void refresh(), lineAgainMs);
    return () => clearTimeout(timer);
  }, [waitsForLine]);
  // The balance answers again, so the hotspots that could not be loaded meanwhile are asked for at once.
  const lineWasLost = useRef(false), connecting = active?.kind === 'added';
  useEffect(() => {
    if (lineLost) { lineWasLost.current = true; return; }
    if (!fresh) return;
    if (sitesError && (lineWasLost.current || connecting)) askForSites();
    lineWasLost.current = false;
  }, [lineLost, fresh, sitesError, connecting]);
  useEffect(() => {
    if (!credentials || !canShowCredentials) return;
    if (byItself.current) { byItself.current = false; recordAutomaticReconnect(); }
    if (promptOnReady.current) {
      promptOnReady.current = false;
      setMessage(formOrigins.includes(new URL(credentials.loginUrl).origin) ? readyMessage : readyManuallyMessage);
    }
    if (!submitOnReady.current || !loginForm.current) return;
    submitOnReady.current = false;
    setMessage(signingInMessage);
    const form = loginForm.current;
    if (typeof form.requestSubmit === 'function') form.requestSubmit(); else { leavingPage(); form.submit(); }
  }, [credentials, canShowCredentials]);
  // The bundle is online, but not on this phone as far as anybody can tell here. Only 'no' names another phone.
  const moving = active?.kind === 'move', inUse = connected && !reconnecting && !moving && thisPhone !== 'yes', elsewhere = inUse && thisPhone === 'no';
  const offlineStill = notYet && (!session || retryPending) && !active && !credentials && !noDataRemaining && !usage?.hold.active;
  // The links of the router's page lead to the hotspot's own website, so only that one can use it.
  const throughRouter = hotspotPortal && !nasId && !choosing && sites.length > 1 && sites.every(site => new URL(site.loginUrl).origin === routerOrigin);
  const siteLabel = (site: NetworkPoint) => sites.filter(other => other.siteId === site.siteId).length > 1 ? `${site.siteName} · ${site.name}` : site.siteName;
  // The router's page that led here just now has named the hotspot, so nobody is asked for it.
  const linkedHere = choosing ? undefined : sites.find(site => site.nasId === nasId && site.nasId.toLowerCase() === hotspotNow());
  // A text that asks for a tap names the button as it is called at that moment, and only while it is there.
  const canTapConnect = !session || retryPending;
  const phonesNow = shared && (!session || retryPending) && !usage?.hold.active && !noDataRemaining ? phonesElsewhere(shared) : null;
  const connectLabel = phonesNow ? 'Connect this phone' : offlineStill || throughRouter ? 'Connect now' : retryPending ? 'Retry connection' : 'Connect to Wi-Fi';
  const said = phonesNow && !credentials ? message.replace('Connect now', connectLabel) : message;
  // Other ways in are for somebody whom the button has not put online.
  const triedHere = (offlineStill || retryPending) && !!nasId;
  // Connecting waits for the balance. While that is being said, nothing else may say that it connects.
  const balanceWaits = !fresh && unverified && !(active && (lineLost || !navigator.onLine));
  // On a small phone the one button that is left to tap would otherwise sit below the screen.
  const screen = useRef<HTMLElement>(null);
  useEffect(() => { if (offlineStill) screen.current?.querySelector('.network-connect')?.scrollIntoView({ block: 'nearest' }); }, [offlineStill]);
  const online = arrived && connected && thisPhone === 'yes' && !back;
  const checkButton = <button className="text-button" disabled={busy || refreshing} onClick={refresh}>Check connection</button>;
  const moveButton = <button className={elsewhere ? 'primary' : 'secondary'} disabled={busy || refreshing} onClick={() => void disconnect(true)}>Move my Wi-Fi to this phone</button>;
  return <section className="workspace-card" ref={screen}><div className="workspace-section-head"><h3>Connection</h3>{!elsewhere && !moving && checkButton}</div>
    {/* While the Wi-Fi moves, the one sentence about that stands below, with the way to stop it. */}
    {!moving && <p key={online ? 'online' : 'state'} className={`connection-state ${inUse || offlineStill ? 'not-yet' : connected && !reconnecting ? 'connected' : ''}${online ? ' feedback feedback-success' : ''}`} role="status">{online && <SuccessMark />}{offlineStill || fresh && reconnecting ? 'Not connected yet' : !fresh ? 'Checking your connection' : usage?.hold.active ? 'Connection needs review' : phonesNow ? phonesNow.title : !session ? 'Not connected' : session.disconnectRequested ? 'Disconnecting…' : connected ? elsewhere ? 'Your bundle is in use on another phone' : inUse ? 'Your bundle is in use' : 'Connected' : session.state === 'uncertain' ? 'Checking an interrupted connection' : usage?.connectivity === 'stale' ? 'Connection not confirmed' : 'Finish connecting'}</p>}
    {shared && fresh && connected && !session.disconnectRequested && <p className="network-phones" data-testid="phones">{phonesHere(shared)}</p>}
    {phonesNow && fresh && !active && !credentials && (offlineStill || phonesNow.text) && <p className="network-phones" data-testid="phones">{offlineStill ? phonesNow.title : phonesNow.text}</p>}
    {inUse && canMove && <div className="network-in-use">
      <p>If this phone is online, there is nothing to do.</p>
      {moveButton}
      {elsewhere && checkButton}
    </div>}
    {elsewhere && !canMove && checkButton}
    {/* An ordinary disconnect clears by itself within a minute; only these two need a person. */}
    {(usage?.hold.active || session?.accountingAnomaly) && <p className="notice">PasoFi has to check your last connection first. Your data is safe; do not buy again. Ask an agent.{reviewedPurchase(usage?.hold) && <> Tell them: <strong>{reviewedPurchase(usage?.hold)}</strong>.</>}</p>}
    {/* Connecting and disconnecting wait for a confirmed balance; say so instead of leaving a disabled button unexplained. */}
    {balanceWaits && <p className="notice" role="status">We can’t confirm your balance right now. PasoFi keeps checking.</p>}
    {capabilities.networkAccess && fresh && noDataRemaining && !bundleComing && !session && !usage?.hold.active && <div className="notice"><p role="status">{usage?.contractVersion === 2 ? 'You have no bundle left.' : 'You have no data left.'}</p>{onBuyData && <button className="secondary" onClick={onBuyData}>Browse bundles</button>}</div>}
    {message && <p className={message === problem ? 'feedback feedback-problem' : 'feedback'} role="status">{said}{message === notConnectedMessage && canTapConnect && ` Tap ${connectLabel} to try again.`}</p>}
    {/* It asks for a tap, so it goes with that tap and with the button. */}
    {pausedFor === customerId && !active && !credentials && canTapConnect && <p className="feedback" role="status">You chose Disconnect earlier.</p>}
    {(reconnecting || moving || !balanceWaits && (active && !waiting || busy && submitOnReady.current)) && <div className="notice network-automatic" role="status"><p>{moving ? 'Moving your Wi-Fi to this phone. This can take a minute.' : reconnecting ? 'Reconnecting. This can take up to 2 minutes. Keep this page open.' : 'Connecting you to PasoFi Wi-Fi…'}</p><button className="secondary" onClick={cancelAutomatic}>Cancel</button></div>}
    {canMove && !inUse && <div className="network-move"><p>Not online on this phone?</p>{moveButton}</div>}
    {!capabilities.networkAccess && <p className="notice">New hotspot connections are paused.</p>}
    {capabilities.networkAccess && !credentials && sitesLoading && <p role="status">Loading hotspot locations…</p>}
    {capabilities.networkAccess && !credentials && sitesError && !active && <div className="notice"><p role="alert">Hotspot locations could not be loaded.</p><button className="secondary" disabled={busy || sitesLoading} onClick={() => setSitesAttempt(value => value + 1)}>Retry locations</button></div>}
    {capabilities.networkAccess && !credentials && !sitesLoading && !sitesError && sites.length === 0 && <div className="notice"><p role="status">No hotspot locations are available yet.</p><button className="secondary" disabled={busy} onClick={() => setSitesAttempt(value => value + 1)}>Refresh locations</button></div>}
    {capabilities.networkAccess && !credentials && !sitesLoading && !sitesError && sites.length > 0 && canTapConnect && <form className="form-grid" onSubmit={prepare}>
      {throughRouter ? null : sites.length === 1 ? <p>Hotspot: <strong>{sites[0].siteName}</strong></p> : linkedHere ? <p>Hotspot: <strong>{siteLabel(linkedHere)}</strong></p> : <label>Where are you?<select required value={nasId} onChange={event => { setNasId(event.target.value); setCredentials(null); clearRequest(); }} disabled={busy || !!session}><option value="">Select a hotspot</option>{sites.map(site => <option value={site.nasId} key={site.nasId}>{siteLabel(site)}</option>)}</select></label>}
      {throughRouter ? <button type="button" className="primary network-connect" disabled={busy || !canShowCredentials || !!active} onClick={connectThroughRouter}>{busy ? 'Connecting…' : connectLabel}</button>
        : <button className={offlineStill ? 'primary network-connect' : 'primary'} disabled={busy || !canShowCredentials || !nasId || (!!session && !retryPending)}>{busy ? 'Connecting…' : connectLabel}</button>}
      {/* With Private Relay on, Safari resolves the router-only sign-in name through Apple and the step fails. Only some routers make iOS offer Use Without Private Relay, so name the switch. */}
      {triedHere && applePhone() && <p className="network-iphone-hint">iPhone not connecting? In Settings › Wi-Fi, tap ⓘ next to PasoFi and turn off Limit IP Address Tracking, then try again.</p>}
      {(throughRouter || triedHere && linkedHere && !session && sites.length > 1) && <button type="button" className="text-button" disabled={busy} onClick={() => setChoosing(true)}>Choose my hotspot instead</button>}
      {!throughRouter && triedHere && canShowCredentials && <button type="button" className="text-button" disabled={busy || !nasId} onClick={() => void prepareManually()}>Sign in manually instead</button>}
    </form>}
    {capabilities.networkAccess && credentials && canShowCredentials && <div className="private-value">
      <h4>Finish hotspot sign-in</h4>
      {formOrigins.includes(new URL(credentials.loginUrl).origin) ? <>
        <form ref={loginForm} action={credentials.loginUrl} method="post" onSubmit={leavingPage}>
          <input type="hidden" name="username" value={credentials.username} />
          <input type="hidden" name="password" value={credentials.password} />
          {/* RouterOS ignores a sign-in while free time is running. The router page then uses these
              copies to end the free time and sign in again (portal/welcome/alogin.html). */}
          <input type="hidden" name="var" value={credentials.username} />
          <input type="hidden" name="session-id" value={credentials.password} />
          {/* Once signed in, the router's page leads back to this page, where the bundle can be followed. */}
          <input type="hidden" name="dst" value={`${location.origin}/connect#usage?nas=${credentials.nasId}`} />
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
    {/* It would take the other phone offline. Moving does that and brings this phone online. */}
    {session && !reconnecting && !moving && !(elsewhere && canMove) && <button className="secondary" disabled={busy || !fresh || session.disconnectRequested} onClick={() => void disconnect()}>{session.disconnectRequested ? 'Disconnecting…' : 'Disconnect'}</button>}
    {phones?.next && fresh && !active && !credentials && <p className="network-phones">{nextPhones(phones.next)}</p>}
  </section>;
}
