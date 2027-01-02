import { validProduct } from './business';
import { captureAgentCheckoutLocation, clearAgentCheckout } from './agent-checkout';
import { captureCashCode } from './cash-code';
import { capturePrintedVoucher } from './printed-voucher';
import { captureReconnectRequest, forgetReconnectRequest, pendingReconnectRequest, type ReconnectRequest } from './reconnect';
import { captureHotspotHint } from './hotspot-hint';
import { captureStaffSignInWish, takeStaffSignInWish } from './staff-sign-in-wish';
import { usePaidWaiting } from './paid-waiting';
import ReadyBundle from './ReadyBundle';
import React, { Suspense, lazy, useEffect, useRef, useState } from 'react';
import { correctStaffAddress, resumeRegistration, staffEntry } from './registration';
import { clearLoginRouteIssuer } from './login-route';
import { createRoot } from 'react-dom/client';
import { InvoiceLink } from './InvoiceActions';
import type { Capabilities, Product } from './business';
import type { CustomerTab } from './CustomerAccess';
import { api, apiRead, hotspotPortal } from './api';
import { useKeepAsking } from './keep-asking';
import { customerHere, onSessionChange, type CustomerSessionStatus } from './session';
import { followOnesaLogout, type LogoutResponse } from './onesa-browser-logout';
import Icon, { type IconName } from './Icon';
import BundleCatalogue from './BundleCatalogue';
import Home from './Home';
import ScreenBoundary from './ScreenBoundary';
import Policies, { PolicyNotice } from './Policies';
import { withPolicyHelp, type HelpArticle as Article } from './PolicyHelp';
import '@fontsource-variable/plus-jakarta-sans';
import './style.css';
import './premium.css';
import AppDownloads from './AppDownloads';
import { loadScreen } from './update-reload';
import AccountMenu from './AccountMenu';
import StaffEntry, { StaffFooterEntry, StaffHelpEntry } from './StaffEntry';
import { useStaffHere } from './staff-here';
import StaffHereBar from './StaffHereBar';
import WhatsAppLink from './WhatsAppLink';
import HelpChat from './HelpChat';
import OnesaCustomerSignIn from './OnesaCustomerSignIn';
import { protectStorefrontReplayNavigation, startStorefrontReplay, stopStorefrontReplay } from './storefront-replay';
import BundleEnded from './BundleEnded';
import { useBundleEnd } from './bundle-end';
import './home.css';
import './customer-journey.css';
import './refinements.css';
import './clean-layout.css';
import './customer-shell.css';
// Used by the customer screens and by the staff workspace, which are loaded on demand. A page asks for a
// stylesheet once: were it shared by the two, one dropped request would leave the scanner without its look.
import './code-scanner.css';
import './success-mark.css';

const DemoPurchase = lazy(() => loadScreen(() => import('./DemoPurchase')));
const StaffWorkspace = lazy(() => loadScreen(() => import('./StaffWorkspace')));
const accountDeletedKey = 'pasofi.accountDeleted';
const accountDeletedNotice = 'Your PasoFi account has been deleted and you are signed out. You can sign up again with the same email at any time.';
// Read once at load, outside React's development double render.
const accountDeletedOnLoad = (() => {
  try { const shown = sessionStorage.getItem(accountDeletedKey) === '1'; sessionStorage.removeItem(accountDeletedKey); return shown; }
  catch { return false; }
})();
// Asked for once: a tap while it is being fetched ahead waits for all of it, the styles included.
let customerScreensAsked: Promise<typeof import('./CustomerAccess')> | undefined, customerScreensFailed = false;
const customerScreens = () => customerScreensAsked ??= import('./CustomerAccess').catch(error => { customerScreensFailed = true; throw error; });
const CustomerAccess = lazy(() => loadScreen(customerScreens, customerScreensFailed));
const Handoff = lazy(() => loadScreen(() => import('./Handoff')));
const UseRecoveryKey = lazy(() => loadScreen(() => import('./UseRecoveryKey')));
type View = 'home' | 'usage' | 'bundles' | 'help' | 'history' | 'account' | 'wifi' | 'voucher' | 'connect' | 'checkout' | 'receipt' | 'staff' | 'handoff' | 'recover' | 'terms' | 'privacy';
const customerViews: Partial<Record<View, CustomerTab>> = { usage: 'access', history: 'history', account: 'recovery', wifi: 'wifi', voucher: 'voucher', checkout: 'purchase', receipt: 'receipt' };
const customerView: Record<CustomerTab, View> = { access: 'usage', history: 'history', recovery: 'account', wifi: 'wifi', voucher: 'voucher', receipt: 'receipt', purchase: 'checkout' };
function workspaceFor(next: View) { return next === 'staff' || next === 'handoff' ? next : customerViews[next] ? 'customer' : null; }
const views: View[] = ['home', 'usage', 'bundles', 'help', 'history', 'account', 'wifi', 'voucher', 'connect', 'checkout', 'receipt', 'staff', 'handoff', 'recover', 'terms', 'privacy'];
const navItems: { view: View; label: string; icon: IconName }[] = [
  { view: 'home', label: 'Home', icon: 'home' }, { view: 'bundles', label: 'Bundles', icon: 'grid' },
  { view: 'history', label: 'History', icon: 'history' }, { view: 'account', label: 'Account', icon: 'user' },
];
const navArea: Partial<Record<View, View>> = { recover: 'account', usage: 'history', wifi: 'home', voucher: 'bundles', checkout: 'bundles', receipt: 'bundles' };
const statusViews: View[] = ['bundles', 'voucher', 'checkout', 'receipt', 'connect', 'staff'];
// Each screen names itself in the browser tab and history, so customers (and
// screen readers) can tell screens apart. Home keeps the site's own title.
const siteTitle = document.title;
const viewTitles: Record<View, string> = {
  home: siteTitle, usage: 'Your usage', bundles: 'Bundles', help: 'Help', history: 'History', account: 'Your account', wifi: 'Connect to Wi-Fi',
  voucher: 'Redeem a voucher', connect: 'Connect', checkout: 'Checkout', receipt: 'Buy with an agent', staff: 'Staff', handoff: 'Sign-in code',
  recover: 'Use a recovery key',
  terms: 'Service terms', privacy: 'Privacy',
};
function pageTitle(view: View) { return view === 'home' ? siteTitle : `${viewTitles[view]} · PasoFi`; }
function mainPath() {
  return ['/connect', '/handoff', staffEntry].includes(location.pathname) ? '/' : location.pathname;
}
function locationView(): View {
  if (!hotspotPortal && location.pathname === staffEntry) return 'staff';
  const hash = location.hash.slice(1).split('?')[0];
  if (views.includes(hash as View)) return hash as View;
  return location.pathname === '/connect' ? 'connect' : location.pathname === '/handoff' ? 'handoff' : 'home';
}
function locationBundleId() {
  if (!['checkout', 'receipt'].includes(locationView())) return null;
  const id = new URLSearchParams(location.hash.split('?')[1] ?? '').get('bundle');
  return id && /^[a-z][a-z0-9-]{0,39}$/.test(id) ? id : null;
}

function App({ initialPrintedVoucher, initialReconnect }: { initialPrintedVoucher: ReturnType<typeof capturePrintedVoucher>; initialReconnect: ReconnectRequest | null }) {
  const [view, setView] = useState<View>(locationView);
  const [bundles, setBundles] = useState<Product[] | null>(null), [articles, setArticles] = useState<Article[] | null>(null);
  const [catalogueError, setCatalogueError] = useState(false), [helpError, setHelpError] = useState(false);
  const [catalogueChecking, setCatalogueChecking] = useState(true), [capabilitiesChecking, setCapabilitiesChecking] = useState(true);
  const [catalogueAttempt, setCatalogueAttempt] = useState(0), [helpAttempt, setHelpAttempt] = useState(0), [capabilityAttempt, setCapabilityAttempt] = useState(0);
  const [demoEnabled, setDemoEnabled] = useState(false), [helpQuery, setHelpQuery] = useState('');
  const [capabilities, setCapabilities] = useState<Capabilities | null>(null), [capabilitiesError, setCapabilitiesError] = useState(false);
  const [workspace, setWorkspace] = useState<'customer' | 'staff' | 'handoff' | null>(() => workspaceFor(locationView()));
  const [customerTab, setCustomerTab] = useState<CustomerTab>(() => customerViews[locationView()] ?? 'access');
  const [checkoutBundle, setCheckoutBundle] = useState<Product | null>(null);
  const [requestedBundleId, setRequestedBundleId] = useState<string | null>(locationBundleId);
  const [printedVoucher, setPrintedVoucher] = useState(initialPrintedVoucher);
  const [reconnect, setReconnect] = useState(initialReconnect);
  // The next bundle was chosen in the pop-up, so the Wi-Fi screen connects by itself where it can.
  const [startConnect, setStartConnect] = useState(false);
  const [purchase, setPurchase] = useState<Product | 'access' | null>(null);
  const [customerSession, setCustomerSession] = useState<CustomerSessionStatus | null>(null);
  const [notice, setNotice] = useState(accountDeletedOnLoad ? accountDeletedNotice : ''), [offline, setOffline] = useState(!navigator.onLine);
  const opener = useRef<HTMLButtonElement | null>(null), content = useRef<HTMLElement>(null);
  const catalogueGeneration = useRef(0), capabilityGeneration = useRef(0);

  useEffect(() => {
    if (!workspace && !purchase) startStorefrontReplay();
  }, [view, workspace, purchase]);
  useEffect(() => { document.title = pageTitle(view); }, [view]);
  // Fetched while the customer still reads this page, so that Redeem voucher or Connect opens at once on a slow phone.
  useEffect(() => {
    if (workspace || locationView() === 'staff') return;
    const timer = setTimeout(() => {
      if (!navigator.onLine || (navigator as Navigator & { connection?: { saveData?: boolean } }).connection?.saveData) return;
      void customerScreens().catch(() => { /* The tap opens a new page. */ });
    }, 1_500);
    return () => clearTimeout(timer);
  }, [workspace]);
  const readCatalogue = (quick: boolean, signal: AbortSignal, current: () => boolean) => (quick ? apiRead<{ products: Product[]; candidate: boolean }>('/api/bundles', signal) : api<{ products: Product[]; candidate: boolean }>('/api/bundles', { signal })).then(data => {
    if (!Array.isArray(data.products) || !data.products.every(validProduct)) throw Error('invalid_catalogue');
    if (current()) { setBundles(data.products); setDemoEnabled(data.candidate === true); setCatalogueError(false); }
  });
  useEffect(() => {
    if (capabilitiesChecking) return;
    setCatalogueChecking(true);
    const revision = ++catalogueGeneration.current, controller = new AbortController();
    const current = () => !controller.signal.aborted && catalogueGeneration.current === revision;
    setCatalogueError(false);
    readCatalogue(true, controller.signal, current).catch(() => { if (current()) setCatalogueError(true); })
      .finally(() => { if (current()) setCatalogueChecking(false); });
    return () => controller.abort();
  }, [catalogueAttempt, capabilitiesChecking, capabilities?.allowanceContractVersion]);
  // A lost list comes back by itself. It is asked for quietly, so the button to try again stays until the bundles are here.
  useKeepAsking(catalogueError && !workspace, quick => { const revision = catalogueGeneration.current; return readCatalogue(quick, new AbortController().signal, () => catalogueGeneration.current === revision); });
  useEffect(() => {
    const controller = new AbortController(); setHelpError(false); setArticles(null);
    api<{ articles: Article[] }>('/api/help', { signal: controller.signal }).then(data => {
      if (!Array.isArray(data.articles) || !data.articles.every(item => typeof item.question === 'string' && typeof item.answer === 'string')) throw Error('invalid_help');
      if (!controller.signal.aborted) setArticles(data.articles);
    }).catch(() => { if (!controller.signal.aborted) setHelpError(true); });
    return () => controller.abort();
  }, [helpAttempt]);
  useEffect(() => {
    const revision = ++capabilityGeneration.current, controller = new AbortController();
    const current = () => !controller.signal.aborted && capabilityGeneration.current === revision;
    setCapabilitiesError(false);
    apiRead<Capabilities>('/api/capabilities', controller.signal).then(value => {
      if (typeof value.demo !== 'boolean') throw Error('invalid_capabilities');
      if (current()) setCapabilities(value);
    }).catch(() => { if (current()) { setCapabilities(null); setCapabilitiesError(true); } })
      .finally(() => { if (current()) setCapabilitiesChecking(false); });
    return () => controller.abort();
  }, [capabilityAttempt]);
  // A failed check repeats by itself: when the connection or the customer is back, and now and then while the
  // page is seen. It does so quietly, so the page keeps saying what is wrong until a good answer is here.
  useEffect(() => {
    if (!capabilitiesError) return;
    const controller = new AbortController(); let asking = false;
    const again = () => {
      if (asking || document.hidden) return;
      asking = true;
      apiRead<Capabilities>('/api/capabilities', controller.signal).then(value => {
        if (controller.signal.aborted || typeof value.demo !== 'boolean') return;
        setCapabilities(value); setCapabilitiesError(false); refreshCatalogue();
      }).catch(() => { /* The page still says so. */ }).finally(() => { asking = false; });
    };
    const timer = setInterval(again, 30_000);
    addEventListener('online', again); document.addEventListener('visibilitychange', again);
    return () => { controller.abort(); clearInterval(timer); removeEventListener('online', again); document.removeEventListener('visibilitychange', again); };
  }, [capabilitiesError]);
  useEffect(() => onSessionChange(change => {
    stopStorefrontReplay();
    setCustomerSession(change === 'signed_out' ? 'signed-out' : null);
    setPurchase(null); setWorkspace(null); setCheckoutBundle(null); setRequestedBundleId(null); setPrintedVoucher(null);
    history.replaceState(null, '', `${mainPath()}#home`); setView('home'); setCustomerTab('access');
    setNotice(change === 'signed_out' ? 'Signed out in another tab. Account details have been cleared from this view.' : 'Your account changed in another tab. Reopen your account tools to load the current account.');
  }), []);
  useEffect(() => {
    const update = () => setOffline(!navigator.onLine); addEventListener('online', update); addEventListener('offline', update);
    return () => { removeEventListener('online', update); removeEventListener('offline', update); };
  }, []);
  useEffect(() => {
    const sync = () => {
      captureHotspotHint(); captureCashCode(); captureStaffSignInWish();
      const voucher = capturePrintedVoucher(), returning = captureReconnectRequest();
      captureAgentCheckoutLocation();
      if (returning) setReconnect(returning);
      const next = locationView(); setView(next); setPurchase(null); setCheckoutBundle(null);
      setWorkspace(workspaceFor(next)); setRequestedBundleId(locationBundleId());
      setCustomerTab(customerViews[next] ?? 'access');
      if (voucher || next !== 'voucher') setPrintedVoucher(voucher);
    };
    addEventListener('popstate', sync); addEventListener('hashchange', sync);
    return () => { removeEventListener('popstate', sync); removeEventListener('hashchange', sync); };
  }, []);
  // A staff sign-in that was asked for on the Wi-Fi page is over once the staff page is left.
  useEffect(() => { if (workspace !== 'staff') takeStaffSignInWish(); }, [workspace]);
  function setLocation(next: View, bundleId?: string | null, replace = false) {
    if (next !== 'voucher') setPrintedVoucher(null);
    const selected = (next === 'checkout' || next === 'receipt') && bundleId && /^[a-z][a-z0-9-]{0,39}$/.test(bundleId) ? bundleId : null;
    const path = next === 'staff' && !hotspotPortal ? staffEntry
      : next === 'connect' ? '/connect' : hotspotPortal && next === 'voucher' ? '/connect#voucher'
      : `${mainPath()}#${next}${selected ? `?bundle=${encodeURIComponent(selected)}` : ''}`;
    protectStorefrontReplayNavigation(path);
    setRequestedBundleId(selected);
    if (`${location.pathname}${location.hash}` !== path) history[replace ? 'replaceState' : 'pushState'](null, '', path);
    setView(next);
  }
  function focusScreen() {
    requestAnimationFrame(() => { window.scrollTo({ top: 0, behavior: 'auto' }); content.current?.querySelector<HTMLElement>('h1, h2')?.focus({ preventScroll: true }); });
  }
  function refreshCatalogue() {
    // Invalidate before the next effect so a previous response cannot win a refresh.
    ++catalogueGeneration.current; setCatalogueChecking(true); setCatalogueAttempt(value => value + 1);
  }
  function refreshCapabilities() {
    ++capabilityGeneration.current; setCapabilitiesChecking(true); setCapabilityAttempt(value => value + 1);
  }
  function refreshAvailability() {
    document.getElementById('catalogue-heading')?.focus({ preventScroll: true });
    refreshCatalogue(); refreshCapabilities();
  }
  function navigate(next: View, button?: HTMLButtonElement, { resetCatalogue = false } = {}) {
    if (next !== 'checkout') clearAgentCheckout();
    if (button) opener.current = button; setPurchase(null); setNotice(''); setCheckoutBundle(null); setLocation(next);
    setCustomerTab(customerViews[next] ?? 'access'); setWorkspace(workspaceFor(next));
    if (resetCatalogue) { setBundles(null); setDemoEnabled(false); }
    if (next === 'bundles' && (resetCatalogue || !checkingAvailability)) refreshAvailability();
    focusScreen();
  }
  function openCustomer(tab: CustomerTab = 'access', button?: HTMLButtonElement, bundle: Product | null = null) {
    if (bundle) clearAgentCheckout();
    setStartConnect(false);
    if (button) opener.current = button; setNotice(''); setPurchase(null); setCheckoutBundle(bundle); setCustomerTab(tab); setWorkspace('customer');
    setLocation(customerView[tab], bundle?.id); focusScreen();
  }
  function openUtility(next: 'staff' | 'handoff', button: HTMLButtonElement) {
    opener.current = button; setNotice(''); setPurchase(null); setCheckoutBundle(null); setWorkspace(next); setLocation(next);
    if (next === 'staff' && capabilitiesError && !capabilitiesChecking) refreshCapabilities();
    focusScreen();
  }
  function closeWorkspace() {
    clearAgentCheckout();
    setPurchase(null); setWorkspace(null); setCheckoutBundle(null);
    if (customerViews[view] || view === 'staff' || view === 'handoff') setLocation(hotspotPortal && view === 'voucher' ? 'connect' : 'home');
    requestAnimationFrame(() => { if (opener.current?.isConnected) opener.current.focus(); else focusScreen(); });
  }
  function signedOut() {
    setPurchase(null); setWorkspace(null); setCheckoutBundle(null); setRequestedBundleId(null);
    setLocation(hotspotPortal ? 'connect' : 'home'); setCustomerTab('access');
    setNotice('You have signed out of PasoFi on this device.'); focusScreen();
  }
  function accountDeleted(logout: LogoutResponse) {
    signedOut(); setNotice(accountDeletedNotice);
    // Keep the confirmation across the sign-in provider's logout round trip.
    try { sessionStorage.setItem(accountDeletedKey, '1'); } catch { /* The notice is already shown here. */ }
    if (!followOnesaLogout(logout)) try { sessionStorage.removeItem(accountDeletedKey); } catch { /* Nothing was stored. */ }
  }
  function openDemo(next: Product | 'access', button: HTMLButtonElement) {
    stopStorefrontReplay();
    opener.current = button; setNotice(''); setWorkspace(null); setPurchase(next); focusScreen();
  }
  const checkingAvailability = catalogueChecking || capabilitiesChecking;
  function chooseBundle(bundle: Product, button: HTMLButtonElement) {
    if (checkingAvailability || catalogueError) return;
    if (demoEnabled) openDemo(bundle, button);
    else if (capabilities?.staffSales || capabilities?.paymentCheckout) {
      openCustomer(capabilities.staffSales && capabilities.receiptPairing ? 'receipt' : 'purchase', button, bundle);
    }
  }
  // Not while they already buy, pay or redeem, and not in the staff workspace.
  const bundleEnd = useBundleEnd(!!purchase || (workspace === 'customer' && ['voucher', 'purchase', 'receipt'].includes(customerTab)) || workspace === 'staff' || workspace === 'handoff' || view === 'recover', customerHere, workspace === 'customer' && customerTab === 'wifi');
  const usedUp = bundleEnd.ended;
  // Home, Bundles, the Wi-Fi page and the buying pages say so when a paid bundle is waiting, so that nobody buys it twice.
  const offersBundles = !purchase && customerSession !== 'signed-out' && (workspace === 'customer' ? customerTab === 'purchase' || customerTab === 'receipt' : !workspace && ['home', 'bundles', 'connect'].includes(view));
  const foundWaiting = usePaidWaiting(offersBundles, capabilities), paidWaiting = offersBundles ? foundWaiting : null;
  const customerNavigate = (tab: CustomerTab, bundleId?: string) => {
    setCustomerTab(tab); if (bundleId !== undefined) setCheckoutBundle(null);
    setLocation(customerView[tab], bundleId ?? checkoutBundle?.id ?? requestedBundleId, customerTab === tab);
  };
  const visibleArticles = view === 'help' ? withPolicyHelp(articles ?? []).filter(article => helpQuery.trim().toLocaleLowerCase().split(/\s+/).every(word => `${article.question} ${article.answer}`.toLocaleLowerCase().includes(word))) : [];
  // Staff look here too, and search for themselves. Where they are known, the bar at the top leads on, unless their sign-in has ended.
  const staffHere = useStaffHere(), staffHelp = (!staffHere || staffHere.state === 'ended') && (!helpQuery.trim() || /staff|agent|admin|(log|sign).?in/i.test(helpQuery));
  // Every screen belongs to exactly one main destination, so the highlighted
  // tab always matches what the customer is looking at.
  const activeNav: View = navArea[view] ?? view;
  // The status line matters where buying or redeeming happens, and only when
  // something is not normal (checking, paused, unavailable or a demo).
  const serviceNormal = !!capabilities && !capabilities.demo && (capabilities.staffSales || capabilities.paymentCheckout || capabilities.networkAccess);
  const showServiceStatus = capabilities?.demo === true || capabilitiesError || (statusViews.includes(view) && !serviceNormal);
  const showWelcome = !workspace && !purchase && (view === 'home' || view === 'connect');
  const accountOwnsSignIn = workspace === 'customer' && (['recovery', 'access'].includes(customerTab) || (hotspotPortal && customerTab === 'voucher'));
  const showCatalogue = !workspace && !purchase && (view === 'home' || view === 'bundles' || view === 'connect');
  const showBundleSignIn = hotspotPortal && showCatalogue && view === 'bundles' && customerSession !== 'member';
  const serviceLabel = capabilities === null ? capabilitiesError ? 'SERVICE STATUS UNAVAILABLE' : 'CHECKING SERVICE STATUS' : capabilities.demo ? 'DEMONSTRATION' : capabilities.staffSales || capabilities.paymentCheckout || capabilities.networkAccess ? 'PASOFI CUSTOMER SERVICE' : 'SERVICE IN PREPARATION';
  const unavailableServiceDetail = view === 'staff'
    ? 'Service availability could not be checked. Staff sign-in is checked separately. Retry to check availability.'
    : 'Purchases and connection status cannot be confirmed. Retry to check availability.';
  const serviceDetail = capabilities === null ? capabilitiesError ? unavailableServiceDetail : 'Checking purchases and connection options…' : capabilities.demo ? 'Candidate bundles · purchases and connections are not yet available' : capabilities.staffSales || capabilities.paymentCheckout || capabilities.networkAccess ? 'Your account shows confirmed purchases and connection status' : 'Purchases and connections are not yet available';

  // Staff find their way in also while Account loads slowly or has failed. One clock for the whole visit: neither
  // another press nor a new check takes the entry away again. Only a signed-in customer goes without it.
  const [accountSlow, setAccountSlow] = useState(false);
  useEffect(() => {
    if (view !== 'account' || capabilitiesError) { setAccountSlow(view === 'account'); return; }
    const timer = setTimeout(() => setAccountSlow(true), 2_500);
    return () => clearTimeout(timer);
  }, [view, capabilitiesError]);
  const staffEntryDue = accountSlow && customerSession !== 'member';
  const accountStaffEntry = view === 'account' && customerSession !== 'member' && <StaffEntry open={button => openUtility('staff', button)}/>;
  const tabHeading = view === 'account' ? 'Your account' : view === 'history' ? 'History' : null;
  const pendingWorkspace = tabHeading ? <section className="workspace customer-workspace" aria-labelledby="pending-customer-heading" aria-busy="true">
    <div className="purchase-head customer-page-heading"><div><h2 id="pending-customer-heading" tabIndex={-1}>{tabHeading}</h2></div></div>
    <p role="status">Loading…</p>
    {staffEntryDue && accountStaffEntry}
  </section> : <div className="pf-workspace-loading" role="status"><span/><span/><span/>Loading your workspace…</div>;
  // Keep the capability placeholder outside Suspense so only one loading panel is mounted.
  const workspaceContent = workspace === 'staff'
    ? <StaffWorkspace close={closeWorkspace} capabilities={capabilities} onCustomerSignedOut={() => setCustomerSession('signed-out')}/>
    : workspace === 'handoff'
      ? <Handoff close={closeWorkspace} recovered={() => { if (capabilities) openCustomer(); else { setWorkspace(null); setPurchase('access'); } }}/>
      : workspace === 'customer' && capabilities
        ? <CustomerAccess key={customerTab === 'recovery' ? 'account' : 'customer'} close={closeWorkspace} capabilities={capabilities} selectedBundle={checkoutBundle} requestedBundleId={requestedBundleId} initialTab={customerTab} printedVoucher={printedVoucher} onSessionStatus={setCustomerSession} onAccountDeleted={accountDeleted} onNavigate={customerNavigate} onBuyData={() => navigate('bundles')} onStaff={button => openUtility('staff', button)} staffEntryDue={staffEntryDue} reconnect={reconnect} onReconnectHandled={() => { forgetReconnectRequest(); setReconnect(null); }} startConnect={startConnect} onStartConnect={() => setStartConnect(false)} paidWaiting={paidWaiting}/>
        : null;

  return <div className={`pf-app${workspace === 'staff' ? ' pf-app--staff' : ''}`} data-sentry-block={workspace || purchase || view === 'connect' ? '' : undefined}>
    <a className="skip-link" href="#main-content" onClick={event => { event.preventDefault(); content.current?.focus(); content.current?.scrollIntoView({ block: 'start', behavior: 'auto' }); }}>Skip to main content</a>
    <header className="pf-header"><a className="pf-brand" href="#home" onClick={event => { event.preventDefault(); navigate('home'); }} aria-describedby="pasofi-product-family"><span className="pf-brand-mark"><Icon name="wifi"/></span><span>PasoFi<span className="pf-sr-only"> home</span><small id="pasofi-product-family" aria-hidden="true">An Onesa Mobile product</small></span></a><span className="pf-header-tagline">More from every connection.</span><div className="pf-header-actions"><button className="pf-icon-button" onClick={() => navigate('help')} aria-label="Help" aria-current={view === 'help' ? 'page' : undefined}><Icon name="help"/><span>Help</span></button><AccountMenu session={customerSession} onSession={setCustomerSession} current={view === 'account'} open={(tab, button) => openCustomer(tab, button)} help={button => navigate('help', button)} staffWorkspace={button => openUtility('staff', button)} signedOut={signedOut}/></div>
    {workspace !== 'staff' && <nav className="pf-navigation" aria-label="Main navigation"><span className="pf-nav-title">YOUR PASOFI</span>{navItems.map(item => <button key={item.view} aria-current={activeNav === item.view ? 'page' : undefined} onClick={event => navigate(item.view, event.currentTarget)}><span className="pf-nav-icon"><Icon name={item.icon}/></span><span>{item.label}</span>{activeNav === item.view && <span className="pf-nav-dot"/>}</button>)}<div className="pf-nav-note"><Icon name="shield"/><strong>Connection on your terms.</strong><span>No subscriptions.<br/>Just the data you need.</span></div></nav>}</header>
    <main id="main-content" className={`pf-main ${view === 'connect' ? 'pf-captive' : view === 'home' ? 'pf-home' : ''}`} ref={content} tabIndex={-1}>
      {workspace !== 'staff' && <StaffHereBar open={button => openUtility('staff', button)}/>}
      {!hotspotPortal && offline && <div className="connection-notice" role="status">You appear to be offline. Reconnect before checking an order.</div>}
      {notice && <div className="connection-notice" role="status">{notice}</div>}
      {showServiceStatus && <div className="demo pf-service-status" role="status" aria-live="polite" data-status={capabilitiesError ? 'unavailable' : !capabilities ? 'checking' : capabilities.demo ? 'demo' : capabilities.staffSales || capabilities.paymentCheckout || capabilities.networkAccess ? 'available' : 'preparation'}><span className="pf-status-dot"/><span><strong>{serviceLabel}</strong><span className="pf-service-detail">{serviceDetail}</span></span>{capabilitiesError && <button onClick={refreshCapabilities}>Retry service status</button>}</div>}
      <ScreenBoundary screen={`${view}:${workspace ?? ''}:${purchase ? 'purchase' : ''}:${catalogueAttempt}`} onBrowse={() => navigate('bundles', undefined, { resetCatalogue: true })} staffEntry={accountStaffEntry}>
      {!workspace && paidWaiting && <ReadyBundle bundle={paidWaiting} connect={() => { openCustomer('wifi'); setStartConnect(true); }}/>}
      {showWelcome && view === 'connect' && <>
        <div className="pf-page-intro"><h1 tabIndex={-1}>Connect to PasoFi</h1></div>
        <OnesaCustomerSignIn prominent/>
        {/* The bundles follow right below, and Help stays in the header. */}
        <section className="pf-quick-actions" aria-label="Quick actions">
          <button disabled={!capabilities} onClick={event => openCustomer('wifi', event.currentTarget)}><span><Icon name="wifi"/></span><strong>Connect to Wi-Fi</strong></button>
          <button disabled={!capabilities?.vouchers} onClick={event => openCustomer('voucher', event.currentTarget)}><span><Icon name="ticket"/></span><strong>{capabilities?.vouchers === false ? 'Vouchers paused' : 'Redeem voucher'}</strong></button>
        </section>
      </>}
      {purchase && <Suspense fallback={<div className="pf-empty" role="status">Loading your account tools…</div>}>{<DemoPurchase key={purchase === 'access' ? 'access' : purchase.id} bundle={purchase === 'access' ? null : purchase} close={closeWorkspace} signedOut={() => { closeWorkspace(); setNotice('Signed out of this device.'); }}/>}</Suspense>}
      {workspaceContent ? <Suspense fallback={pendingWorkspace}>{workspaceContent}</Suspense>
        : workspace && (tabHeading && !capabilitiesError ? pendingWorkspace : <div className="pf-empty" role="status"><h2 tabIndex={-1}>Let’s check your service.</h2><p>{capabilitiesError ? 'Account tools are temporarily unavailable. Please retry the service status.' : 'Checking which account features are available…'}</p>{capabilitiesError && <><button className="pf-button pf-button-secondary" onClick={refreshCapabilities}>Retry account connection</button>{accountOwnsSignIn && <OnesaCustomerSignIn/>}</>}{accountStaffEntry}</div>)}
      {showCatalogue && (view === 'home' ? <Home capabilities={capabilities} browse={button => navigate('bundles', button)} account={openCustomer}><BundleCatalogue compact seeAll={button => navigate('bundles', button)} bundles={bundles} demo={demoEnabled} capabilities={capabilities} checkingAvailability={checkingAvailability} error={catalogueError} retry={refreshCatalogue} refreshAvailability={refreshAvailability} choose={chooseBundle} redeemVoucher={button => openCustomer('voucher', button)} help={() => navigate('help')}/></Home>
        : <BundleCatalogue compact={view !== 'bundles'} headingLevel={view === 'bundles' ? 1 : 2} bundles={bundles} demo={demoEnabled} capabilities={capabilities} checkingAvailability={checkingAvailability} error={catalogueError} retry={refreshCatalogue} refreshAvailability={refreshAvailability} choose={chooseBundle} redeemVoucher={button => openCustomer('voucher', button)} help={() => navigate('help')} accountEntry={showBundleSignIn && <OnesaCustomerSignIn prominent/>}/>)}
      {!workspace && !purchase && view === 'help' && <section className="pf-help" aria-labelledby="help-heading"><div className="pf-page-intro"><div><span className="pf-eyebrow">A LITTLE GUIDANCE</span><h1 id="help-heading" tabIndex={-1}>Here to help.</h1><p>Quick answers. More time for your day.</p></div><span className="pf-help-illustration"><Icon name="help"/></span></div><div className="pf-help-layout"><div className="pf-help-main"><HelpChat contact={<WhatsAppLink label="Chat on WhatsApp" className="pf-button pf-button-secondary"/>}/><label className="pf-search" htmlFor="help-query"><Icon name="search"/><span className="pf-sr-only">Find a quick answer</span><input id="help-query" type="search" maxLength={160} placeholder="Search help" value={helpQuery} onChange={event => setHelpQuery(event.target.value)}/></label><p className="pf-private-note">Search reviewed answers. Never enter a voucher code or password here.</p><div className="pf-faq">{staffHelp && <StaffHelpEntry open={button => openUtility('staff', button)}/>}{helpError && <div className="pf-empty"><p role="status">Help is temporarily unavailable.</p><p>Policy and iPhone Wi-Fi answers are available below.</p><button className="pf-button pf-button-secondary" onClick={() => setHelpAttempt(value => value + 1)}>Retry help</button></div>}{!helpError && articles === null && <p role="status">Loading more help…</p>}{visibleArticles.length === 0 ? !(staffHelp && /staff|admin/i.test(helpQuery)) && <p className="pf-empty" role="status">No reviewed answer matches that search. Try a shorter phrase or clear the search to see all answers.</p> : visibleArticles.map(a => <details key={a.question}><summary>{a.question}<Icon name="plus"/></summary><p>{a.answer}</p>{a.id === 'recovery-key' && <button className="pf-button pf-button-secondary" onClick={() => navigate('recover')}>Use a recovery key</button>}</details>)}</div></div><aside className="pf-support-card"><span className="pf-empty-icon"><Icon name="shield"/></span><h2>Your account, in your hands.</h2><p>Call customer support on <a href="tel:+263715092221">+263 715 092 221</a>. Keep your password and voucher codes private.</p><p>Forgot your password? Open Account and choose Forgot password.</p><button className="pf-button pf-button-secondary" onClick={() => navigate('account')}>Open Account <Icon name="arrow"/></button><p className="pf-private-note">For a cash-sale query, ask the agent at your PasoFi location to review your receipt.</p><PolicyNotice/></aside></div></section>}
      {!workspace && !purchase && view === 'recover' && <Suspense fallback={<div className="pf-empty" role="status">Loading…</div>}><div className="customer-workspace"><UseRecoveryKey opened={() => openCustomer('recovery')} close={() => navigate('help')}/></div></Suspense>}
      {!workspace && !purchase && (view === 'terms' || view === 'privacy') && <Policies kind={view}/>}
      </ScreenBoundary>
      <footer className="pf-footer"><div><strong>PasoFi</strong><p>An Onesa Mobile product</p></div><AppDownloads /><div className="pf-footer-tools">{workspace !== 'staff' && <StaffFooterEntry open={button => openUtility('staff', button)}/>}{demoEnabled && <button onClick={event => openDemo('access', event.currentTarget)}>My demo access</button>}<a href="#terms" onClick={event => { event.preventDefault(); navigate('terms'); }}>Service terms</a><a href="#privacy" onClick={event => { event.preventDefault(); navigate('privacy'); }}>Privacy</a></div></footer>
    </main>
    {usedUp && <BundleEnded key={usedUp.id} bundle={usedUp} close={bundleEnd.close} buy={() => navigate('bundles')} redeem={capabilities?.vouchers ? () => openCustomer('voucher') : undefined} connect={capabilities ? () => { openCustomer('wifi'); setStartConnect(true); } : undefined}/>}
  </div>;
}
document.documentElement.classList.toggle('pasofi-hotspot', hotspotPortal);
clearLoginRouteIssuer();
correctStaffAddress();
// Before the other captures: a router link's hotspot id is read, then removed.
captureHotspotHint();
captureCashCode();
captureStaffSignInWish();
const initialPrintedVoucher = capturePrintedVoucher(), initialReconnect = captureReconnectRequest() ?? pendingReconnectRequest();
captureAgentCheckoutLocation();
resumeRegistration();
createRoot(document.getElementById('root')!).render(<React.StrictMode><InvoiceLink/><App initialPrintedVoucher={initialPrintedVoucher} initialReconnect={initialReconnect}/></React.StrictMode>);
