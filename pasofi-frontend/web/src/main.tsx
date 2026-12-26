import { validProduct } from './business';
import { captureAgentCheckoutLocation, clearAgentCheckout } from './agent-checkout';
import { captureCashCode } from './cash-code';
import { capturePrintedVoucher } from './printed-voucher';
import { captureReconnectRequest, type ReconnectRequest } from './reconnect';
import { captureHotspotHint } from './hotspot-hint';
import React, { Suspense, lazy, useEffect, useRef, useState } from 'react';
import { resumeRegistration, staffEntry } from './registration';
import { clearLoginRouteIssuer } from './login-route';
import { createRoot } from 'react-dom/client';
import { InvoiceLink } from './InvoiceActions';
import type { Capabilities, Product } from './business';
import type { CustomerTab } from './CustomerAccess';
import { api, apiRead, hotspotPortal } from './api';
import { onSessionChange, type CustomerSessionStatus } from './session';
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
import { watchForUpdates } from './update-reload';

watchForUpdates();
import AccountMenu from './AccountMenu';
import WhatsAppLink from './WhatsAppLink';
import HelpChat from './HelpChat';
import OnesaCustomerSignIn from './OnesaCustomerSignIn';
import { protectStorefrontReplayNavigation, startStorefrontReplay, stopStorefrontReplay } from './storefront-replay';
import './home.css';
import './customer-journey.css';
import './refinements.css';
import './clean-layout.css';
import './customer-shell.css';

const DemoPurchase = lazy(() => import('./DemoPurchase'));
const Recovery = lazy(() => import('./Recovery'));
const StaffWorkspace = lazy(() => import('./StaffWorkspace'));
const checkoutChunkReloaded = 'pasofi.checkoutChunkReloaded';
const accountDeletedKey = 'pasofi.accountDeleted';
const accountDeletedNotice = 'Your PasoFi account has been deleted and you are signed out. You can sign up again with the same email at any time.';
// Read once at load, outside React's development double render.
const accountDeletedOnLoad = (() => {
  try { const shown = sessionStorage.getItem(accountDeletedKey) === '1'; sessionStorage.removeItem(accountDeletedKey); return shown; }
  catch { return false; }
})();
const CustomerAccess = lazy(() => import('./CustomerAccess').then(module => {
  try { sessionStorage.removeItem(checkoutChunkReloaded); } catch { /* The module still loads without storage. */ }
  return module;
}, error => {
  recoverCheckoutChunk(error);
  throw error;
}));
const Handoff = lazy(() => import('./Handoff'));
type View = 'home' | 'usage' | 'bundles' | 'help' | 'history' | 'account' | 'wifi' | 'voucher' | 'connect' | 'checkout' | 'receipt' | 'staff' | 'handoff' | 'terms' | 'privacy';
const customerViews: Partial<Record<View, CustomerTab>> = { usage: 'access', history: 'history', account: 'recovery', wifi: 'wifi', voucher: 'voucher', checkout: 'purchase', receipt: 'receipt' };
const customerView: Record<CustomerTab, View> = { access: 'usage', history: 'history', recovery: 'account', wifi: 'wifi', voucher: 'voucher', receipt: 'receipt', purchase: 'checkout' };
function workspaceFor(next: View) { return next === 'staff' || next === 'handoff' ? next : customerViews[next] ? 'customer' : null; }
const views: View[] = ['home', 'usage', 'bundles', 'help', 'history', 'account', 'wifi', 'voucher', 'connect', 'checkout', 'receipt', 'staff', 'handoff', 'terms', 'privacy'];
const navItems: { view: View; label: string; icon: IconName }[] = [
  { view: 'home', label: 'Home', icon: 'home' }, { view: 'bundles', label: 'Bundles', icon: 'grid' },
  { view: 'history', label: 'History', icon: 'history' }, { view: 'account', label: 'Account', icon: 'user' },
];
const navArea: Partial<Record<View, View>> = { usage: 'history', wifi: 'history', voucher: 'bundles', checkout: 'bundles', receipt: 'bundles' };
const statusViews: View[] = ['bundles', 'voucher', 'checkout', 'receipt', 'connect', 'staff'];
// Each screen names itself in the browser tab and history, so customers (and
// screen readers) can tell screens apart. Home keeps the site's own title.
const siteTitle = document.title;
const viewTitles: Record<View, string> = {
  home: siteTitle, usage: 'Your data', bundles: 'Bundles', help: 'Help', history: 'History', account: 'Your account', wifi: 'My WiFi',
  voucher: 'Redeem a voucher', connect: 'Connect', checkout: 'Checkout', receipt: 'Buy with an agent', staff: 'Staff', handoff: 'Sign-in code',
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

// An old document can refer to an asset that was removed by a deployment.
// This only runs before CustomerAccess mounts, so it cannot interrupt a payment.
function recoverCheckoutChunk(error: unknown) {
  const view = locationView();
  if ((view !== 'checkout' && view !== 'receipt') || !navigator.onLine || !(error instanceof TypeError)) return;

  const assetUrl = /^(?:Failed to fetch dynamically imported module|error loading dynamically imported module): (.+)$/i.exec(error.message)?.[1];
  const prefix = `${location.origin}/assets/CustomerAccess-`;
  const failedCustomerAsset = assetUrl?.startsWith(prefix) && /^[a-z0-9_-]+\.js$/i.test(assetUrl.slice(prefix.length));
  if (!failedCustomerAsset && error.message !== 'Importing a module script failed.') return;

  try {
    if (sessionStorage.getItem(checkoutChunkReloaded)) return;
    sessionStorage.setItem(checkoutChunkReloaded, '1');
    window.location.reload();
  } catch { /* The screen boundary offers manual recovery when storage is unavailable. */ }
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
  const [purchase, setPurchase] = useState<Product | 'access' | 'recovery' | null>(null);
  const [customerSession, setCustomerSession] = useState<CustomerSessionStatus | null>(null);
  const [notice, setNotice] = useState(accountDeletedOnLoad ? accountDeletedNotice : ''), [offline, setOffline] = useState(!navigator.onLine);
  const opener = useRef<HTMLButtonElement | null>(null), content = useRef<HTMLElement>(null);
  const recoveryTarget = useRef<'demo' | 'customer'>('demo');
  const catalogueGeneration = useRef(0), capabilityGeneration = useRef(0);

  useEffect(() => {
    if (!workspace && !purchase) startStorefrontReplay();
  }, [view, workspace, purchase]);
  useEffect(() => { document.title = pageTitle(view); }, [view]);
  useEffect(() => {
    if (capabilitiesChecking) return;
    setCatalogueChecking(true);
    const revision = ++catalogueGeneration.current, controller = new AbortController();
    const current = () => !controller.signal.aborted && catalogueGeneration.current === revision;
    setCatalogueError(false);
    apiRead<{ products: Product[]; candidate: boolean }>('/api/bundles', controller.signal).then(data => {
      if (!Array.isArray(data.products) || !data.products.every(validProduct)) throw Error('invalid_catalogue');
      if (current()) { setBundles(data.products); setDemoEnabled(data.candidate === true); }
    }).catch(() => { if (current()) setCatalogueError(true); })
      .finally(() => { if (current()) setCatalogueChecking(false); });
    return () => controller.abort();
  }, [catalogueAttempt, capabilitiesChecking, capabilities?.allowanceContractVersion]);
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
      captureHotspotHint(); captureCashCode();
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
    opener.current = button; setNotice(''); setWorkspace(null); recoveryTarget.current = 'demo'; setPurchase(next); focusScreen();
  }
  function openRecovery(button?: HTMLButtonElement, target: 'demo' | 'customer' = demoEnabled ? 'demo' : 'customer') {
    stopStorefrontReplay();
    if (button) opener.current = button; recoveryTarget.current = target; setWorkspace(null); setPurchase('recovery'); focusScreen();
  }
  const checkingAvailability = catalogueChecking || capabilitiesChecking;
  function chooseBundle(bundle: Product, button: HTMLButtonElement) {
    if (checkingAvailability || catalogueError) return;
    if (demoEnabled) openDemo(bundle, button);
    else if (capabilities?.staffSales || capabilities?.paymentCheckout) {
      openCustomer(capabilities.staffSales && capabilities.receiptPairing ? 'receipt' : 'purchase', button, bundle);
    }
  }
  const customerNavigate = (tab: CustomerTab, bundleId?: string) => {
    setCustomerTab(tab); if (bundleId !== undefined) setCheckoutBundle(null);
    setLocation(customerView[tab], bundleId ?? checkoutBundle?.id ?? requestedBundleId, customerTab === tab);
  };
  const visibleArticles = view === 'help' ? withPolicyHelp(articles ?? []).filter(article => helpQuery.trim().toLocaleLowerCase().split(/\s+/).every(word => `${article.question} ${article.answer}`.toLocaleLowerCase().includes(word))) : [];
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

  const tabHeading = view === 'account' ? 'Your account' : view === 'history' ? 'Your activity' : null;
  const pendingWorkspace = tabHeading ? <section className="workspace customer-workspace" aria-labelledby="pending-customer-heading" aria-busy="true">
    <div className="purchase-head customer-page-heading"><div><h2 id="pending-customer-heading" tabIndex={-1}>{tabHeading}</h2></div></div>
    <p role="status">Loading…</p>
  </section> : <div className="pf-workspace-loading" role="status"><span/><span/><span/>Loading your workspace…</div>;
  // Keep the capability placeholder outside Suspense so only one loading panel is mounted.
  const workspaceContent = workspace === 'staff'
    ? <StaffWorkspace close={closeWorkspace} capabilities={capabilities} onCustomerSignedOut={() => setCustomerSession('signed-out')}/>
    : workspace === 'handoff'
      ? <Handoff close={closeWorkspace} recovered={() => { if (capabilities) openCustomer(); else { setWorkspace(null); setPurchase('access'); } }}/>
      : workspace === 'customer' && capabilities
        ? <CustomerAccess key={customerTab === 'recovery' ? 'account' : 'customer'} close={closeWorkspace} capabilities={capabilities} selectedBundle={checkoutBundle} requestedBundleId={requestedBundleId} initialTab={customerTab} printedVoucher={printedVoucher} onSessionStatus={setCustomerSession} onAccountDeleted={accountDeleted} onNavigate={customerNavigate} onBuyData={() => navigate('bundles')} recovered={() => openRecovery(undefined, 'customer')} reconnect={reconnect} onReconnectHandled={() => setReconnect(null)}/>
        : null;

  return <div className={`pf-app${workspace === 'staff' ? ' pf-app--staff' : ''}`} data-sentry-block={workspace || purchase || view === 'connect' ? '' : undefined}>
    <a className="skip-link" href="#main-content" onClick={event => { event.preventDefault(); content.current?.focus(); content.current?.scrollIntoView({ block: 'start', behavior: 'auto' }); }}>Skip to main content</a>
    <header className="pf-header"><a className="pf-brand" href="#home" onClick={event => { event.preventDefault(); navigate('home'); }} aria-describedby="pasofi-product-family"><span className="pf-brand-mark"><Icon name="wifi"/></span><span>PasoFi<span className="pf-sr-only"> home</span><small id="pasofi-product-family" aria-hidden="true">An Onesa Mobile product</small></span></a><span className="pf-header-tagline">More from every connection.</span><div className="pf-header-actions"><button className="pf-icon-button" onClick={() => navigate('help')} aria-label="Help" aria-current={view === 'help' ? 'page' : undefined}><Icon name="help"/><span>Help</span></button><AccountMenu session={customerSession} onSession={setCustomerSession} current={view === 'account'} vouchers={capabilities?.vouchers} open={(tab, button) => openCustomer(tab, button)} recover={button => openRecovery(button, 'customer')} help={button => navigate('help', button)} signedOut={signedOut}/></div>
    {workspace !== 'staff' && <nav className="pf-navigation" aria-label="Main navigation"><span className="pf-nav-title">YOUR PASOFI</span>{navItems.map(item => <button key={item.view} aria-current={activeNav === item.view ? 'page' : undefined} onClick={event => navigate(item.view, event.currentTarget)}><span className="pf-nav-icon"><Icon name={item.icon}/></span><span>{item.label}</span>{activeNav === item.view && <span className="pf-nav-dot"/>}</button>)}<div className="pf-nav-note"><Icon name="shield"/><strong>Connection on your terms.</strong><span>No subscriptions.<br/>Just the data you need.</span></div></nav>}</header>
    <main id="main-content" className={`pf-main ${view === 'connect' ? 'pf-captive' : view === 'home' ? 'pf-home' : ''}`} ref={content} tabIndex={-1}>
      {!hotspotPortal && offline && <div className="connection-notice" role="status">You appear to be offline. Reconnect before checking an order or recovering access.</div>}
      {notice && <div className="connection-notice" role="status">{notice}</div>}
      {showServiceStatus && <div className="demo pf-service-status" role="status" aria-live="polite" data-status={capabilitiesError ? 'unavailable' : !capabilities ? 'checking' : capabilities.demo ? 'demo' : capabilities.staffSales || capabilities.paymentCheckout || capabilities.networkAccess ? 'available' : 'preparation'}><span className="pf-status-dot"/><span><strong>{serviceLabel}</strong><span className="pf-service-detail">{serviceDetail}</span></span>{capabilitiesError && <button onClick={refreshCapabilities}>Retry service status</button>}</div>}
      <ScreenBoundary screen={`${view}:${workspace ?? ''}:${purchase === 'recovery' ? 'recovery' : purchase ? 'purchase' : ''}:${catalogueAttempt}`} onBrowse={() => navigate('bundles', undefined, { resetCatalogue: true })}>
      {showWelcome && view === 'connect' && <>
        <div className="pf-page-intro"><h1 tabIndex={-1}>Connect to PasoFi</h1></div>
        <OnesaCustomerSignIn prominent/>
        <section className="pf-hotspot-voucher" aria-labelledby="hotspot-voucher-heading">
          <span className="pf-hotspot-voucher-icon" aria-hidden="true"><Icon name="ticket"/></span>
          <div>
            <h2 id="hotspot-voucher-heading">Have a voucher?</h2>
            <p aria-live="polite">{capabilities?.vouchers ? 'Use the code from your receipt or SMS.' : capabilities?.vouchers === false
              ? 'Voucher redemption is currently paused.' : capabilitiesError ? 'Voucher availability could not be checked.' : 'Checking voucher availability…'}</p>
          </div>
          {capabilities?.vouchers && <button className="pf-button pf-button-primary" onClick={event => openCustomer('voucher', event.currentTarget)}>Redeem voucher <Icon name="arrow"/></button>}
        </section>
        <section className="pf-quick-actions" aria-label="Quick actions">{([
          { label: 'View bundles', icon: 'plus' as IconName, action: (b: HTMLButtonElement) => navigate('bundles', b), disabled: false },
          { label: capabilities?.vouchers === false ? 'Vouchers paused' : 'Redeem voucher', icon: 'ticket' as IconName, action: (b: HTMLButtonElement) => openCustomer('voucher', b), disabled: !capabilities?.vouchers, className: 'pf-captive-voucher-quick-action' },
          { label: 'My WiFi', icon: 'wifi' as IconName, action: (b: HTMLButtonElement) => openCustomer('wifi', b), disabled: !capabilities },
          { label: 'Get help', icon: 'help' as IconName, action: (b: HTMLButtonElement) => navigate('help', b), disabled: false },
        ]).map(action => <button key={action.label} className={action.className} disabled={action.disabled} onClick={event => action.action(event.currentTarget)}><span><Icon name={action.icon}/></span><strong>{action.label}</strong></button>)}</section>
      </>}
      {purchase && <Suspense fallback={<div className="pf-empty" role="status">Loading your account tools…</div>}>{purchase === 'recovery' ? <Recovery close={closeWorkspace} recovered={() => { setPurchase(null); if (recoveryTarget.current === 'customer' && capabilities) openCustomer(); else setPurchase('access'); }}/>: <DemoPurchase key={purchase === 'access' ? 'access' : purchase.id} bundle={purchase === 'access' ? null : purchase} close={closeWorkspace} signedOut={() => { closeWorkspace(); setNotice('Signed out of this device. Use Recover to return to your saved demo account.'); }}/>}</Suspense>}
      {workspaceContent ? <Suspense fallback={pendingWorkspace}>{workspaceContent}</Suspense>
        : workspace && (tabHeading && !capabilitiesError ? pendingWorkspace : <div className="pf-empty" role="status"><h2 tabIndex={-1}>Let’s check your service.</h2><p>{capabilitiesError ? 'Account tools are temporarily unavailable. Please retry the service status.' : 'Checking which account features are available…'}</p>{capabilitiesError && <><button className="pf-button pf-button-secondary" onClick={refreshCapabilities}>Retry account connection</button>{accountOwnsSignIn && <OnesaCustomerSignIn/>}</>}</div>)}
      {showCatalogue && (view === 'home' ? <Home capabilities={capabilities} browse={button => navigate('bundles', button)} account={openCustomer} help={button => navigate('help', button)}><BundleCatalogue compact seeAll={button => navigate('bundles', button)} bundles={bundles} demo={demoEnabled} capabilities={capabilities} checkingAvailability={checkingAvailability} error={catalogueError} retry={refreshCatalogue} refreshAvailability={refreshAvailability} choose={chooseBundle} redeemVoucher={button => openCustomer('voucher', button)} help={() => navigate('help')}/></Home>
        : <BundleCatalogue compact={view !== 'bundles'} headingLevel={view === 'bundles' ? 1 : 2} bundles={bundles} demo={demoEnabled} capabilities={capabilities} checkingAvailability={checkingAvailability} error={catalogueError} retry={refreshCatalogue} refreshAvailability={refreshAvailability} choose={chooseBundle} redeemVoucher={button => openCustomer('voucher', button)} help={() => navigate('help')} accountEntry={showBundleSignIn && <OnesaCustomerSignIn prominent/>}/>)}
      {!workspace && !purchase && view === 'help' && <section className="pf-help" aria-labelledby="help-heading"><div className="pf-page-intro"><div><span className="pf-eyebrow">A LITTLE GUIDANCE</span><h1 id="help-heading" tabIndex={-1}>Here to help.</h1><p>Quick answers. More time for your day.</p></div><span className="pf-help-illustration"><Icon name="help"/></span></div><div className="pf-help-layout"><div className="pf-help-main"><HelpChat contact={<WhatsAppLink label="Chat on WhatsApp" className="pf-button pf-button-secondary"/>}/><label className="pf-search" htmlFor="help-query"><Icon name="search"/><span className="pf-sr-only">Find a quick answer</span><input id="help-query" type="search" maxLength={160} placeholder="Search help" value={helpQuery} onChange={event => setHelpQuery(event.target.value)}/></label><p className="pf-private-note">Search reviewed answers. Never enter a voucher, password or recovery key here.</p><div className="pf-faq">{helpError && <div className="pf-empty"><p role="status">Help is temporarily unavailable.</p><p>Policy and iPhone Wi-Fi answers are available below.</p><button className="pf-button pf-button-secondary" onClick={() => setHelpAttempt(value => value + 1)}>Retry help</button></div>}{!helpError && articles === null && <p role="status">Loading more help…</p>}{visibleArticles.length === 0 ? <p className="pf-empty" role="status">No reviewed answer matches that search. Try a shorter phrase or clear the search to see all answers.</p> : visibleArticles.map(a => <details key={a.question}><summary>{a.question}<Icon name="plus"/></summary><p>{a.answer}</p></details>)}</div></div><aside className="pf-support-card"><span className="pf-empty-icon"><Icon name="shield"/></span><h2>Your account, in your hands.</h2><p>Call customer support on <a href="tel:+263715092221">+263 715 092 221</a>. Keep recovery details and voucher codes private.</p><p>Keep your recovery key somewhere safe. You can use it to restore access on another device.</p><button className="pf-button pf-button-secondary" onClick={event => openRecovery(event.currentTarget)}>Recover my account <Icon name="arrow"/></button><p className="pf-private-note">For a cash-sale query, ask the agent at your PasoFi location to review your receipt.</p><PolicyNotice/></aside></div></section>}
      {!workspace && !purchase && (view === 'terms' || view === 'privacy') && <Policies kind={view}/>}
      </ScreenBoundary>
      <footer className="pf-footer"><div><strong>PasoFi</strong><p>An Onesa Mobile product</p></div><AppDownloads /><div className="pf-footer-tools"><button onClick={event => openRecovery(event.currentTarget)}>Recover</button><button onClick={event => openUtility('staff', event.currentTarget)}>Staff</button>{demoEnabled && <button onClick={event => openDemo('access', event.currentTarget)}>My demo access</button>}<a href="#terms" onClick={event => { event.preventDefault(); navigate('terms'); }}>Service terms</a><a href="#privacy" onClick={event => { event.preventDefault(); navigate('privacy'); }}>Privacy</a></div></footer>
    </main>
  </div>;
}
document.documentElement.classList.toggle('pasofi-hotspot', hotspotPortal);
clearLoginRouteIssuer();
// Before the other captures: a router link's hotspot id is read, then removed.
captureHotspotHint();
captureCashCode();
const initialPrintedVoucher = capturePrintedVoucher(), initialReconnect = captureReconnectRequest();
captureAgentCheckoutLocation();
resumeRegistration();
createRoot(document.getElementById('root')!).render(<React.StrictMode><InvoiceLink/><App initialPrintedVoucher={initialPrintedVoucher} initialReconnect={initialReconnect}/></React.StrictMode>);
