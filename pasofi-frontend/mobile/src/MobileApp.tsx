import { validProduct } from './business';
import { captureAgentCheckoutLocation, clearAgentCheckout } from './agent-checkout';
import { Component, useEffect, useRef, useState, type ReactNode } from 'react';
import { App } from '@capacitor/app';
import { Capacitor } from '@capacitor/core';
import { pendingNativeDestination } from './native-oidc';
import { api, apiRead, mobileApiConfigured, mobileApiOrigin, usesNativeCustomerApi } from './api';
import { useKeepAsking } from './keep-asking';
import type { Product } from './business';
import MobileCatalogue from './MobileCatalogue';
import MobileLocations from './MobileLocations';
import WhatsAppHelp from './WhatsAppHelp';
import ConfirmEmail from './ConfirmEmail';
import HelpChat from './HelpChat';
import Icon, { type IconName } from './Icon';
import type { CustomerTab } from './CustomerAccess';
import RegistrationLink, {AccountClosureLink, watchRegistrationReturn} from './RegistrationLink';
import type { CustomerShortcut } from './MobileCustomer';
import { loadCustomerScreens, loadedCustomerScreens, type CustomerScreens } from './customer-screens';
import { PolicyNotice } from './Policies';
import { policyHelpArticles } from './PolicyHelp';
import { onAccountHandoffReturn } from './native-api';
import { useMobileService } from './mobile-service';
import { closeScanner } from './CodeScanner';
import BundleEnded, { closeBundleEnded } from './BundleEnded';
import { useBundleEnd } from './bundle-end';
import ReadyBundle from './ReadyBundle';
import { usePaidWaiting } from './paid-waiting';
import { customerHere } from './session';
import { StaffHelpEntry } from './StaffEntry';
import StaffHereBar from './StaffHereBar';
import '@fontsource-variable/plus-jakarta-sans';
import './mobile.css';
import './mobile-web.css';

type Tab = 'home' | 'bundles' | 'history' | 'account' | 'help' | 'locations';
type MainTab = Exclude<Tab, 'help' | 'locations'>;
const staffOrigin = 'https://pasofi.mobile.onesa.eu';
// Illustrative offers for the unconfigured preview only; configured builds show
// the live published catalogue, exactly like the website.
const examples: Product[] = ([['mini', 50, 2, 3], ['flex', 100, 5, 7], ['week', 300, 20, 7], ['fortnight', 500, 35, 14], ['month', 1000, 75, 30]] as const)
  .map(([id, price, gb, days]) => ({ id, price_minor: price, currency: 'USD', byte_limit: String(gb * 1_000_000_000), validity_seconds: days * 86400 }));
const questions = [
  ...policyHelpArticles.map(article => ({ id: article.id, q: article.question, a: article.answer })),
  { q: 'Can I buy a bundle in this app?', a: mobileApiConfigured ? 'Yes, when purchases are open. Choose a bundle to see how you can pay for it.' : 'Not yet. This is an offline preview. Payments and Wi-Fi connections are not available.' },
  { q: 'Does my data include uploads?', a: 'Both uploads and downloads count toward a fixed bundle’s data allowance, including background updates. Unlimited bundles have no data cap during their validity; your usage is still shown.' },
  { q: 'How will I use a voucher?', a: 'Choose Redeem voucher and scan the QR code on your voucher. If it does not scan, enter the code instead. The bundle is added for you; then connect at a PasoFi hotspot.' },
  { q: 'Can I use more than one device?', a: 'Yes. Sign in with the same account on the other device. One device can be connected at a time. Without an account, choose Redeem voucher on the other device and enter your voucher code. A bundle without a voucher code stays on the device where you bought it.' },
  { q: 'I forgot my password. What do I do?', a: 'Open Account and choose Forgot password. If you are still signed in, sign out first. On the sign-in page, choose Reset password and enter your email address. We send you an email with a link to set a new password.' },
  { q: 'How do I sign out?', a: 'Open Account and choose Sign out. Your bundles stay in your account for the next time you sign in.' },
];
const navigation: { id: MainTab; label: string; icon: IconName }[] = [
  { id: 'home', label: 'Home', icon: 'home' },
  { id: 'bundles', label: 'Bundles', icon: 'bundles' },
  { id: 'history', label: 'History', icon: 'history' },
  { id: 'account', label: 'Account', icon: 'account' },
];

// A WebView must always offer a safe way back if a native account component
// throws during render, hydration or a provider/session error. Never fall back
// to an unqualified checkout, demo account, or network grant.
class AccountRenderBoundary extends Component<{ close: () => void; children: ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  render() {
    if (!this.state.failed) return this.props.children;
    return <section className="mobile-customer mobile-account-unavailable" role="status">
      <div className="mobile-account-links">
        <button type="button" onClick={this.props.close}>← Back to PasoFi</button>
      </div>
      <div className="mobile-notice">
        <p>Your account cannot be opened in this app yet. You can still browse bundles and help.</p>
      </div>
    </section>;
  }
}

export default function MobileApp() {
  const [tab, setTab] = useState<Tab>('home');
  const [checkoutEntry] = useState(() => { captureAgentCheckoutLocation(); return location.hash.split('?')[0] === '#checkout'; });
  const [checkoutEntryVersion, setCheckoutEntryVersion] = useState(checkoutEntry ? 1 : 0);
  const [pending] = useState(() => Capacitor.isNativePlatform() ? pendingNativeDestination(sessionStorage) : null);
  // The bundled page shown when the router cannot open returns here to try again.
  const [wifiEntry] = useState(() => location.hash === '#wifi');
  useEffect(() => { if (wifiEntry) history.replaceState(null, '', location.pathname); }, [wifiEntry]);
  const [accountOpen, setAccountOpen] = useState(Boolean(pending) || checkoutEntry || wifiEntry), [accountTab, setAccountTab] = useState<CustomerTab>(checkoutEntry ? 'purchase' : pending ?? (wifiEntry ? 'wifi' : 'access'));
  const [accountEntry, setAccountEntry] = useState<{ bundleId?: string; shortcut?: CustomerShortcut; recovering?: boolean; connect?: boolean }>({});
  const [accountNavigationVersion, setAccountNavigationVersion] = useState(0);
  // Which account screen is open; null while the customer signs in there.
  const [accountScreen, setAccountScreen] = useState<CustomerTab | null>(null);
  // The address the open account still has to confirm; empty for everyone else.
  const [unconfirmedEmail, setUnconfirmedEmail] = useState('');
  const service = useMobileService(accountOpen);
  const [MobileCustomer, setCustomerScreens] = useState<CustomerScreens | null>(loadedCustomerScreens);
  useEffect(() => {
    if (MobileCustomer) return;
    let active = true;
    const load = () => void loadCustomerScreens().then(screens => { if (active) setCustomerScreens(() => screens); }, () => {
      // Shown by the boundary around the account, with its way back.
      if (active) setCustomerScreens(() => () => { throw Error('customer_screens_unavailable'); });
    });
    const waiting = accountOpen ? (load(), undefined) : setTimeout(load, 250);
    return () => { active = false; clearTimeout(waiting); };
  }, [accountOpen, MobileCustomer]);
  const catalogueRequest = useRef<AbortController | null>(null);
  useEffect(() => {
    const incoming = () => {
      if (location.hash.split('?')[0] !== '#checkout') return;
      catalogueRequest.current?.abort();
      service.ensureFresh();
      captureAgentCheckoutLocation(); setAccountTab('purchase'); setAccountEntry({}); setAccountOpen(true); setCheckoutEntryVersion(value => value + 1);
    };
    addEventListener('hashchange', incoming); addEventListener('popstate', incoming);
    return () => { removeEventListener('hashchange', incoming); removeEventListener('popstate', incoming); };
  }, [service.ensureFresh]);
  const [bundles, setBundles] = useState<Product[] | null>(mobileApiConfigured ? null : examples), [catalogueError, setCatalogueError] = useState(false);
  const [catalogueChecking, setCatalogueChecking] = useState(mobileApiConfigured), [catalogueAttempt, setCatalogueAttempt] = useState(0);
  const capabilities = service.capabilities, serviceChecking = service.loading || !!service.rechecking, checking = serviceChecking || catalogueChecking;
  const readCatalogue = (quick: boolean, signal: AbortSignal) => (quick ? apiRead<{ products: Product[] }>('/api/bundles', signal) : api<{ products: Product[] }>('/api/bundles', { signal })).then(data => {
    if (!Array.isArray(data?.products) || !data.products.every(validProduct)) throw Error('invalid_catalogue');
    if (!signal.aborted) { setBundles(data.products); setCatalogueError(false); }
  });
  useEffect(() => {
    // The public service check is shared with Account. Switching screens may
    // cancel catalogue work, but must not restart that in-flight service check.
    if (!mobileApiConfigured || accountOpen || serviceChecking) return;
    const controller = new AbortController(); catalogueRequest.current = controller;
    // Service freshness belongs to mount, navigation and explicit retry. A
    // failed check must still allow browsing, without restarting itself here.
    setCatalogueError(false); setCatalogueChecking(true);
    readCatalogue(true, controller.signal).catch(() => { if (!controller.signal.aborted) setCatalogueError(true); })
      .finally(() => { if (!controller.signal.aborted) setCatalogueChecking(false); });
    return () => { controller.abort(); if (catalogueRequest.current === controller) catalogueRequest.current = null; };
  }, [catalogueAttempt, accountOpen, serviceChecking, capabilities?.allowanceContractVersion]);
  // A lost list comes back by itself. It is asked for quietly, so the button to try again stays until the bundles are here.
  // The signal of the last request ends this one too: with a tap on that button, or as another screen opens.
  useKeepAsking(catalogueError && !accountOpen && !serviceChecking, quick => catalogueRequest.current ? readCatalogue(quick, catalogueRequest.current.signal) : Promise.resolve());
  const refreshCatalogue = (refreshService = true) => {
    if (!mobileApiConfigured) return;
    // Buy remains disabled until the new catalogue and a current service check
    // are ready. Rapid navigation can reuse the short-lived public check.
    catalogueRequest.current?.abort(); setCatalogueError(false); setCatalogueChecking(true);
    if (refreshService) service.refresh(); else service.ensureFresh();
    setCatalogueAttempt(value => value + 1);
  };
  // The app can sell only when its account connection is qualified, as My PasoFi checks.
  const accountQualified = !!capabilities && capabilities.mobileCookies === true && (!usesNativeCustomerApi || capabilities.nativeCustomerApiVersion === 1);
  const purchasable = !checking && !catalogueError && accountQualified && (capabilities!.staffSales && capabilities!.receiptPairing || capabilities!.paymentCheckout);
  const [registrationTab,setRegistrationTab]=useState<CustomerTab|null>(null);
  useEffect(()=>{
    let active=true;
    const watching=watchRegistrationReturn(destination=>{
      if(active){catalogueRequest.current?.abort();service.ensureFresh();setAccountTab(destination);setRegistrationTab(destination);setHandoffReturn(0);setAccountOpen(true);}
    }).catch(()=>()=>{});
    return ()=>{active=false;void watching.then(stop=>stop());};
  },[service.ensureFresh]);
  const [handoffReturn, setHandoffReturn] = useState(0);
  useEffect(() => onAccountHandoffReturn(() => {
    // The OS return must open a safe account surface even in an unconfigured
    // build. MobileCustomer enforces the service gate before any handoff.
    catalogueRequest.current?.abort();
    service.ensureFresh();
    setHandoffReturn(previous => previous + 1);
    setAccountOpen(true);
  }), [service.ensureFresh]);
  const [helpQuery, setHelpQuery] = useState('');
  const content = useRef<HTMLElement>(null), previousTab = useRef(tab), previousAccountOpen = useRef(accountOpen);
  useEffect(() => {
    const returnedFromAccount = previousAccountOpen.current && !accountOpen;
    if (returnedFromAccount) window.scrollTo({ top: 0, behavior: 'auto' });
    if (!accountOpen && (returnedFromAccount || previousTab.current !== tab)) content.current?.querySelector('h1')?.focus({ preventScroll: true });
    previousTab.current = tab; previousAccountOpen.current = accountOpen;
  }, [tab, accountOpen]);
  const choose = (next: Tab) => { if (next === 'home' || next === 'bundles') service.ensureFresh(); setTab(next); window.scrollTo({ top: 0, behavior: 'auto' }); };
  const openAccount = (next: CustomerTab, entry: typeof accountEntry = {}) => { catalogueRequest.current?.abort(); service.ensureFresh(); setCheckoutEntryVersion(0); setAccountTab(next); setAccountEntry(entry); setAccountNavigationVersion(value => value + 1); setAccountOpen(true); window.scrollTo({ top: 0, behavior: 'auto' }); };
  const accountFeature = (shortcut: CustomerShortcut) => openAccount(shortcut, { shortcut });
  // Like the website, History and Account open the live account when one is configured.
  const go = (next: MainTab) => next === 'history' && mobileApiConfigured ? openAccount('history') : next === 'account' && mobileApiConfigured ? openAccount('recovery') : choose(next);
  const chooseBundle = (bundle: Product) => { clearAgentCheckout(); if (purchasable) openAccount(capabilities!.staffSales && capabilities!.receiptPairing ? 'receipt' : 'purchase', { bundleId: bundle.id }); };
  const leaveAccount = (next: Tab) => { refreshCatalogue(false); setCheckoutEntryVersion(0); clearAgentCheckout(); history.replaceState(history.state, '', location.pathname + location.search); setHandoffReturn(0); setRegistrationTab(null); setAccountEntry({}); setAccountOpen(false); setTab(next); };
  // Not while they already buy, pay, redeem or sign in.
  const buying = accountOpen && !!accountScreen && ['voucher', 'purchase', 'receipt'].includes(accountScreen);
  const bundleEnd = useBundleEnd(buying || !mobileApiConfigured || !accountQualified || (accountOpen && !accountScreen), customerHere, accountOpen && accountScreen === 'wifi');
  const usedUp = bundleEnd.ended;
  const paidWaiting = usePaidWaiting(mobileApiConfigured && (!accountOpen || accountScreen === 'purchase' || accountScreen === 'receipt'), accountQualified ? capabilities : null);
  const readyBundle = paidWaiting && <ReadyBundle bundle={paidWaiting} connect={() => openAccount('wifi', { shortcut: 'wifi', connect: true })} />;
  // Screens here are React state, not browser history, so Android's Back button
  // needs its own route: open camera → account screen → the tab beneath → Home → leave the app.
  const accountBack = useRef<() => boolean>(() => false);
  const back = useRef(() => {}); back.current = () => {
    if (closeScanner() || closeBundleEnded()) return;
    if (accountOpen) { if (!accountBack.current()) leaveAccount(tab); }
    else if (tab !== 'home') choose('home');
    else void App.minimizeApp().catch(() => {});
  };
  useEffect(() => {
    if (Capacitor.getPlatform() !== 'android' || !Capacitor.isPluginAvailable('App')) return;
    const listener = App.addListener('backButton', () => back.current()).catch(() => undefined);
    return () => { void listener.then(handle => handle?.remove()).catch(() => undefined); };
  }, []);
  const shownQuestions = questions.filter(item => helpQuery.trim().toLowerCase().split(/\s+/).every(word => `${item.q} ${item.a}`.toLowerCase().includes(word)));

  return <div className={accountOpen ? 'mobile-app mobile-live-shell' : `mobile-app${tab === 'locations' ? ' mobile-locations-shell' : ''}`}>
    <a className="mobile-skip" href="#mobile-content">Skip to content</a>
    <header className="mobile-header">
      <button className="mobile-brand" aria-label="PasoFi home" aria-describedby="pasofi-product-family" onClick={() => accountOpen ? leaveAccount('home') : choose('home')}><span className="mobile-brandmark"><Icon name="wifi" /></span><span>PasoFi<small id="pasofi-product-family" aria-hidden="true">An Onesa Mobile product</small></span></button>
      <div className="mobile-header-actions"><button className="mobile-icon-button" aria-label="Help" aria-current={!accountOpen && tab === 'help' ? 'page' : undefined} onClick={() => accountOpen ? leaveAccount('help') : choose('help')}><Icon name="help" /></button><button className="mobile-avatar-button" aria-label="My PasoFi" aria-current={accountOpen || tab === 'account' ? 'page' : undefined} onClick={() => mobileApiConfigured ? openAccount('recovery') : accountOpen ? leaveAccount('account') : choose('account')}><Icon name="account" /></button></div>
    </header>
    <StaffHereBar />
    {accountOpen ? <main id="mobile-content" ref={content}><AccountRenderBoundary close={() => leaveAccount(tab)}>{!MobileCustomer ? <p className="mobile-opening" role="status">Opening…</p> : <MobileCustomer service={service} accountBack={accountBack} checkoutEntryVersion={checkoutEntryVersion} initialTab={accountTab} navigationVersion={accountNavigationVersion} requestedBundleId={accountEntry.bundleId} shortcut={accountEntry.shortcut} recovering={accountEntry.recovering} startConnect={accountEntry.connect} onStartConnect={() => setAccountEntry(entry => ({ ...entry, connect: false }))} paidWaiting={paidWaiting} registrationTab={registrationTab} usedRegistration={()=>setRegistrationTab(null)} handoffReturn={handoffReturn} close={() => leaveAccount(tab)} goHome={() => leaveAccount('home')} goBundles={() => leaveAccount('bundles')} onUnconfirmedEmail={setUnconfirmedEmail} onScreen={setAccountScreen} />}</AccountRenderBoundary></main> : <>
    <main id="mobile-content" className="mobile-content" ref={content}>
      {!mobileApiConfigured && <div className="mobile-notice"><Icon name="info" /><p><strong>Offline preview</strong><span>Explore the app. Purchases and Wi-Fi access are not available yet.</span></p></div>}

      {(tab === 'home' || tab === 'bundles') && readyBundle}
      {tab === 'home' && <>
        <section className="mobile-hero" aria-labelledby="home-hero-heading">
          <div className="mobile-hero-copy"><span className="mobile-eyebrow">More from every connection.</span><h1 id="home-hero-heading" tabIndex={-1}>Your internet.<br />Your everyday.</h1>
            <button className="mobile-hero-button" onClick={() => choose('bundles')}>Browse bundles <Icon name="arrow" /></button></div>
          <div className="mobile-hero-art"><img src="/images/pasofi-community-hero.webp" alt="Three friends sharing a happy moment around a smartphone" width="1536" height="1024" /></div>
        </section>
        <section className="mobile-quick-actions" aria-label="Quick actions">
          <button onClick={() => accountFeature('wifi')}><span><Icon name="wifi" /></span><b>Connect to <span className="mobile-nowrap">Wi-Fi</span></b></button>
          <button onClick={() => accountFeature('voucher')}><span><Icon name="voucher" /></span>Redeem voucher</button>
          <button onClick={() => accountFeature('access')}><span><Icon name="history" /></span>Check usage</button>
          <button onClick={() => choose('locations')}><span><Icon name="pin" /></span>Hotspot locations</button>
        </section>
        {unconfirmedEmail && <ConfirmEmail short key={unconfirmedEmail} email={unconfirmedEmail} />}
        <MobileCatalogue allowanceContractVersion={capabilities?.allowanceContractVersion} bundles={bundles} example={!mobileApiConfigured} error={catalogueError} checking={checking} availabilityUnavailable={!capabilities} purchasable={purchasable} retry={refreshCatalogue} choose={chooseBundle} help={() => choose('help')} seeAll={() => choose('bundles')} />
        <details className="mobile-guide"><summary><span className="mobile-guide-icon"><Icon name="spark" /></span><span><strong>New to PasoFi?</strong><small>Three steps to your next connection.</small></span><Icon name="chevron" /></summary><ol>
          <li><span>01</span><div><h3>Find your hotspot</h3><p>Ask the local agent which Wi-Fi network to join and check its availability.</p></div></li>
          <li><span>02</span><div><h3>Choose your bundle</h3><p>Compare data, price and validity. Purchase options depend on current service availability.</p></div></li>
          <li><span>03</span><div><h3>Make it your connection</h3><p>Redeem your voucher, join the PasoFi Wi-Fi, then choose Connect to Wi-Fi above.</p></div></li>
        </ol></details>
        <section className="mobile-home-story" aria-labelledby="home-study-heading">
          <img src="/images/pasofi-study-together.webp" alt="Two adults working together on a laptop at a shared table" width={1536} height={1024} loading="lazy" decoding="async" />
          <div><h2 id="home-study-heading">More from every connection.</h2>
            <p>Study together, keep work moving, or catch up with someone you love. Choose the bundle that fits your day.</p>
            <button className="pf-text-link" onClick={() => choose('bundles')}>Compare bundles <Icon name="arrow" /></button>
          </div>
        </section>
      </>}

      {tab === 'bundles' && <MobileCatalogue allowanceContractVersion={capabilities?.allowanceContractVersion} headingLevel={1} bundles={bundles} example={!mobileApiConfigured} error={catalogueError} checking={checking} availabilityUnavailable={!capabilities} purchasable={purchasable} retry={refreshCatalogue} choose={chooseBundle} help={() => choose('help')} />}
      {tab === 'locations' && <MobileLocations />}

      {tab === 'history' && <section aria-labelledby="mobile-history">
        <div className="mobile-page-heading"><h1 tabIndex={-1} id="mobile-history">Your activity</h1><p>Keep track of your bundles and recent receipts.</p></div>
        <div className="mobile-empty-state"><span className="mobile-empty-icon"><Icon name="history" /></span><h2>Your story starts here.</h2><p>This offline preview has no purchase or usage records. Your confirmed account history will appear when account access is available.</p><button className="mobile-primary" onClick={() => choose('bundles')}>Explore bundles <Icon name="arrow" /></button></div>
      </section>}

      {tab === 'account' && <section aria-labelledby="mobile-account">
        <div className="mobile-page-heading"><h1 tabIndex={-1} id="mobile-account">Your account</h1><p>A simple home for your connection.</p></div>
        <div className="mobile-profile-card"><span className="mobile-profile-avatar"><Icon name="account" /></span><div><h2>Welcome to PasoFi</h2><p>You’re exploring the offline preview.</p></div><span className="mobile-label">Preview</span></div>
        <p className="mobile-account-explainer">Accounts, vouchers and devices become available when the service is ready. No account is created while you explore.</p>
        <p className="mobile-account-explainer"><a href="https://pasofi.mobile.onesa.eu/#account" target="_blank" rel="noopener noreferrer">PasoFi account on the web</a> · <RegistrationLink tab="access"/></p>
        <p className="mobile-account-explainer"><AccountClosureLink /></p>
        <div className="mobile-settings-list">
          <button onClick={() => choose('help')}><span className="mobile-setting-icon"><Icon name="devices" /></span><span><strong>Wi-Fi & devices</strong><small>Learn how connecting will work</small></span><Icon name="chevron" /></button>
          <div className="mobile-setting-row"><span className="mobile-setting-icon"><Icon name="globe" /></span><span><strong>Language</strong><small>English</small></span><span className="mobile-setting-value">EN</span></div>
          <button onClick={() => choose('help')}><span className="mobile-setting-icon"><Icon name="help" /></span><span><strong>Help & support</strong><small>Clear answers, whenever you need them</small></span><Icon name="chevron" /></button>
        </div>
      </section>}

      {tab === 'help' && <section aria-labelledby="mobile-help">
        <div className="mobile-page-heading"><span className="mobile-eyebrow">A LITTLE GUIDANCE</span><h1 tabIndex={-1} id="mobile-help">Here to help.</h1><p>Quick answers. More time for your day.</p></div>
        <HelpChat contact={<WhatsAppHelp/>}/>
        <button className="pf-text-link" onClick={() => choose('locations')}>Find Wi-Fi locations <Icon name="arrow" /></button>
        {Capacitor.isNativePlatform() && mobileApiOrigin === staffOrigin &&
          <StaffHelpEntry />}
        <div className="mobile-help-search"><label htmlFor="mobile-help-search">Find a quick answer</label><input id="mobile-help-search" type="search" maxLength={160} placeholder="Search help" value={helpQuery} onChange={event => setHelpQuery(event.target.value)} /><small>Search stays on this device. Never enter a voucher code or password.</small></div>
        <div className="mobile-faq">{shownQuestions.length ? shownQuestions.map(item => <details key={item.q}><summary>{item.q}<Icon name="chevron" /></summary><p>{item.a}</p>{'id' in item && item.id === 'recovery-key' && mobileApiConfigured && <button className="secondary" onClick={() => openAccount('recovery', { recovering: true })}>Use a recovery key</button>}</details>) : <p className="mobile-no-results" role="status">No matching answer. Try a shorter phrase or clear your search.</p>}</div>
      </section>}
      {(tab === 'help' || tab === 'bundles') && <PolicyNotice/>}
    </main>
    <nav className="mobile-nav" aria-label="Main navigation">{navigation.map(item => <button key={item.id} aria-current={tab === item.id ? 'page' : undefined} onClick={() => go(item.id)}><span className="mobile-nav-icon"><Icon name={item.icon} /></span>{item.label}</button>)}</nav>
    </>}
    {usedUp && <BundleEnded key={usedUp.id} bundle={usedUp} close={bundleEnd.close} buy={() => accountOpen ? leaveAccount('bundles') : choose('bundles')} redeem={capabilities?.vouchers ? () => accountFeature('voucher') : undefined} connect={() => openAccount('wifi', { shortcut: 'wifi', connect: true })} />}
  </div>;
}
