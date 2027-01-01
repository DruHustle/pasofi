import { useEffect, useRef, useState, type RefObject } from 'react';
import { mobileApiOrigin, usesNativeCustomerApi } from './api';
import type { MobileService } from './mobile-service';
import type { PaidWaiting } from './paid-waiting';
import CustomerAccess, { type CustomerTab } from './CustomerAccess';
import Handoff from './Handoff';
import UseRecoveryKey from './UseRecoveryKey';
import RegistrationLink from './RegistrationLink';
import OnesaSignIn from './OnesaSignIn';
import { keepGuestPurchases, leaveGuestPurchases, watchNativeReturn } from './native-oidc-ui';
import { accountKnown, memberHere, onSessionChange } from './session';
import Icon from './Icon';
import StaffEntry from './StaffEntry';
import './customer.css';

const webShortcuts = {
  voucher: { title: 'Redeem voucher', action: 'Redeem voucher on the web', path: '#voucher' },
  access: { title: 'Check usage', action: 'Check usage on the web', path: '#usage' },
  wifi: { title: 'Connect to Wi-Fi', action: 'Connect on the web', path: '#wifi' },
};
export type CustomerShortcut = keyof typeof webShortcuts;

export default function MobileCustomer({ service, close, initialTab = 'access', navigationVersion = 0, checkoutEntryVersion = 0, handoffReturn, registrationTab, usedRegistration, requestedBundleId = null, shortcut, recovering = false, startConnect, onStartConnect, paidWaiting, goHome = close, goBundles = close, onUnconfirmedEmail, onScreen, accountBack }: { service: MobileService; close: () => void; initialTab?: CustomerTab; navigationVersion?: number; checkoutEntryVersion?: number; handoffReturn: number; registrationTab:CustomerTab|null; usedRegistration:()=>void; requestedBundleId?: string | null; shortcut?: CustomerShortcut; recovering?: boolean; startConnect?: boolean; onStartConnect?: () => void; paidWaiting?: PaidWaiting | null; goHome?: () => void; goBundles?: () => void; onUnconfirmedEmail?: (email: string) => void; onScreen?: (screen: CustomerTab | null) => void; accountBack?: RefObject<() => boolean> }) {
  const [localMessage, setMessage] = useState('');
  // A failed sign-in return can arrive while the app is still starting. It stays
  // until the customer acts, not until the service check that is under way ends.
  const [signInMessage, setSignInMessage] = useState(''), [failedReturns, setFailedReturns] = useState(0);
  // The sign-in belongs to an account that already exists, while this app holds a bundle bought without one.
  const [accountExists, setAccountExists] = useState(false);
  // Every way to another screen puts the question away; the purchase stays.
  const dropExistingNotice = () => { if (accountExists) { setAccountExists(false); setSignInMessage(''); } };
  // A recheck may keep only an account this screen has already shown. Opening
  // the account while one is running waits for its answer.
  const confirmed = useRef(false);
  const waiting = !!service.rechecking && !confirmed.current;
  const capabilities = service.qualified && !waiting ? service.capabilities : null, loading = service.loading || waiting;
  useEffect(() => { confirmed.current = !!capabilities; }, [capabilities]);
  const message = signInMessage || localMessage || service.message;
  const accountDisabled = !mobileApiOrigin || (!!service.capabilities && !service.qualified);
  const [screen, setScreen] = useState<'account' | 'handoff' | 'onesa' | 'recover'>('account'), [attempt, setAttempt] = useState(0);
  const [signUp, setSignUp] = useState(false), [openNow, setOpenNow] = useState(false);
  // The customer is back from the sign-in page and the app is opening the account.
  const [signingIn, setSigningIn] = useState(false);
  // Every way in opens its page at once, without a second button.
  const openSignIn = (create = false) => { setSignUp(create); setOpenNow(true); setScreen('onesa'); };
  const [activeTab, setActiveTab] = useState<CustomerTab>(initialTab);
  // The last bundle the customer chose, here or in the catalogue. A sign-in screen in between keeps it.
  const [bundle, setBundle] = useState(requestedBundleId);
  // A deliberate shared-header entry can revisit the same destination without
  // remounting the account or discarding its selected/saved checkout state.
  useEffect(() => { dropExistingNotice(); setActiveTab(initialTab); setBundle(requestedBundleId); setScreen(recovering ? 'recover' : 'account'); window.scrollTo({ top: 0, behavior: 'auto' }); }, [initialTab, navigationVersion]);
  useEffect(() => { if (checkoutEntryVersion) { dropExistingNotice(); setActiveTab('purchase'); setScreen('account'); } }, [checkoutEntryVersion]);
  useEffect(() => { onScreen?.(screen === 'account' && !accountExists ? activeTab : null); }, [screen, accountExists, activeTab, onScreen]);
  const [nativeReturnReady,setNativeReturnReady]=useState(!usesNativeCustomerApi),[nativeReturnFailed,setNativeReturnFailed]=useState(false);
  useEffect(()=>{
    let mounted=true;
    const listener=watchNativeReturn(destination=>{
      if(mounted){setSignInMessage('');setAccountExists(false);setActiveTab(destination);setScreen('account');setAttempt(n=>n+1);service.refresh();}
    },(reason,fault)=>{if(!mounted)return;
      // Start the sign-in screen afresh, without its earlier "complete sign-in in your browser".
      // The account to confirm exists already, so the screen goes on to sign-in.
      if(reason==='email')setSignUp(false);
      // Behind the staff page waits Account, with the way back to it.
      if(reason==='staff'){setActiveTab('recovery');setScreen('account');}
      setFailedReturns(n=>n+1);setAccountExists(reason==='existing');setSignInMessage(reason==='staff'
      ? 'This is a PasoFi staff account. Staff sign in on PasoFi Staff, which opens in your browser.'
      : reason==='email'
        ? 'Your account is ready. Confirm your email first: open the link in the email we sent you, then sign in here. Look in your spam folder too.'
      : reason==='existing'
        ? 'You may still have something here that you bought without signing in. It cannot be moved to that account. Use it first, then sign in. If you sign in now, you lose it.'
        : fault ? `Sign-in could not finish. ${fault}` : 'Sign-in could not finish. Please try again.');},working=>{if(mounted)setSigningIn(working);})
      .then(stop=>{if(mounted)setNativeReturnReady(true);return stop;})
      .catch(()=>{if(mounted){setNativeReturnFailed(true);setNativeReturnReady(true);}return ()=>{};});
    return ()=>{mounted=false;void listener.then(stop=>stop()).catch(()=>{});};
  },[service.refresh]);
  // Back from registering: the sign-in screen starts afresh, also when it is the one showing.
  useEffect(()=>{if(registrationTab){dropExistingNotice();setActiveTab(registrationTab);setSignUp(false);setFailedReturns(n=>n+1);setScreen('onesa');}},[registrationTab]);
  useEffect(() => { if (handoffReturn) { dropExistingNotice(); setScreen('handoff'); } }, [handoffReturn]);
  useEffect(() => {
    service.ensureFresh();
    // The shared loader invalidates its public check on the same boundary.
    // Never retain a previous customer's workspace across account changes.
    return onSessionChange(() => { setMessage('Your account changed. Refreshing the current account…'); setAttempt(value => value + 1); });
  }, [service.ensureFresh]);
  useEffect(() => { if (loading || capabilities) setMessage(''); }, [loading, capabilities]);
  useEffect(() => { if (screen === 'onesa') { setSignInMessage(''); setAccountExists(false); } }, [screen]);
  const signInAnyway = async () => {
    try { await leaveGuestPurchases(); setAccountExists(false); setSignInMessage(''); setFailedReturns(value => value + 1); openSignIn(); }
    catch { setSignInMessage('Sign-in is unavailable right now. Please try again.'); }
  };
  const retryService = () => { setSignInMessage(''); setAccountExists(false); setMessage(''); service.refresh(); };
  const webShortcut = shortcut && webShortcuts[shortcut];
  const showShortcutFallback = webShortcut && !loading && !capabilities;
  const navigate = (destination: CustomerTab) => { dropExistingNotice(); service.ensureFresh(); setActiveTab(destination); setScreen('account'); window.scrollTo({ top: 0, behavior: 'auto' }); };
  const webAccountEntry = <div className="purchase-actions"><a className="primary" href="https://pasofi.mobile.onesa.eu/#account" target="_blank" rel="noopener noreferrer">Continue to PasoFi account on the web</a><p>New to PasoFi? <RegistrationLink tab={activeTab} />.</p></div>;
  const signUpOrIn = () => { keepGuestPurchases(); openSignIn(!accountKnown()); };
  const authEntry = usesNativeCustomerApi
    ? <div className="mobile-sign-in">
      {/* One button for new and returning customers: sign-up, or sign-in on a phone that knows an account. Each page links to the other. */}
      <button className="primary" onClick={signUpOrIn}>Sign up or sign in</button>
      <button type="button" className="text-button" onClick={() => { keepGuestPurchases(); openSignIn(); }}>Forgot password?</button>
    </div>
    : webAccountEntry;
  // Android Back: a sign-in form, then earlier account screens. A
  // screen reached again drops everything after it, so Back always gets out.
  const visited = useRef<CustomerTab[]>([]), shownTab = useRef(activeTab);
  useEffect(() => {
    if (shownTab.current === activeTab) return;
    const seen = visited.current.indexOf(activeTab);
    visited.current = seen < 0 ? [...visited.current, shownTab.current] : visited.current.slice(0, seen);
    shownTab.current = activeTab;
  }, [activeTab]);
  useEffect(() => {
    if (!accountBack) return;
    accountBack.current = () => {
      if (screen === 'recover') return false; // Back to Help, where it was opened.
      if (screen !== 'account' || accountExists) { dropExistingNotice(); setSignUp(false); setScreen('account'); return true; }
      const previous = visited.current.at(-1);
      if (!previous) return false;
      navigate(previous); return true;
    };
    return () => { accountBack.current = () => false; };
  });
  // Staff find their way in also while Account loads slowly or has failed. One clock for the whole visit:
  // neither another press nor a new check takes the entry away again. A customer the app has already
  // found signed in gets none, because it would only go again with the next answer.
  const onAccount = screen === 'account' && activeTab === 'recovery', openingFailed = !capabilities && !loading;
  const [accountSlow, setAccountSlow] = useState(false);
  useEffect(() => {
    if (!onAccount || openingFailed) { setAccountSlow(onAccount); return; }
    const timer = setTimeout(() => { if (!memberHere()) setAccountSlow(true); }, 2_500);
    return () => clearTimeout(timer);
  }, [onAccount, openingFailed]);
  // The heading the opened screen will show, so it does not change once loaded.
  const pendingHeading = ({ access: 'Your usage', history: 'Your activity', recovery: 'Your account', purchase: 'Checkout', receipt: 'Buy with an agent', voucher: 'Redeem a voucher', wifi: 'Connect to Wi-Fi' } as Partial<Record<CustomerTab, string>>)[activeTab] ?? 'My PasoFi';
  return <div className="mobile-customer">
    {loading && <section className="workspace customer-workspace" aria-labelledby="pending-customer-heading" aria-busy="true">
      <div className="purchase-head customer-page-heading"><div><h2 id="pending-customer-heading" tabIndex={-1}>{pendingHeading}</h2></div></div>
      <p role="status">Loading…</p>
    </section>}
    {showShortcutFallback ? <section className="workspace" aria-labelledby="mobile-shortcut-heading">
      <h2 id="mobile-shortcut-heading">{webShortcut.title}</h2>
      <p role="status">{accountDisabled ? 'This feature is currently unavailable in the app. You can continue on the PasoFi website.' : message}</p>
      {/* The website needs the same connection, so it only helps when the app itself is switched off. */}
      <div className="purchase-actions">{accountDisabled
        ? <a className="primary" href={`https://pasofi.mobile.onesa.eu/${webShortcut.path}`} target="_blank" rel="noopener noreferrer">{webShortcut.action}</a>
        : <button className="primary" onClick={retryService}>Try again</button>}</div>
    </section> : accountDisabled ? <div className="mobile-notice"><div><p role="status">Your account cannot be opened in this app yet. You can open it on the PasoFi website.</p>{webAccountEntry}</div></div>
      : message && !accountExists && <div className="mobile-notice"><div><p role="status">{message}</p>{!signInMessage && <button className="mobile-primary" onClick={retryService}>Try again</button>}</div></div>}
    {/* Without the service check there is no account to show, but staff still find their way in. */}
    {onAccount && !capabilities && (openingFailed || accountSlow) && <StaffEntry />}
    {/* Purchases and connections need a current service check; until it returns, the last screen can only be read. */}
    {capabilities && <div className="mobile-account-view" inert={!!service.rechecking} aria-busy={!!service.rechecking}>{accountExists ? <section className="workspace" aria-labelledby="existing-account-heading">
      {/* The only screen: a second sign-in button below it would just lead back here. */}
      <div className="purchase-head"><h2 id="existing-account-heading">You already have a PasoFi account</h2></div>
      <p role="status">{message}</p>
      <div className="mobile-choice">
        <button className="primary" onClick={() => navigate(capabilities.networkAccess ? 'wifi' : 'access')}>Back to my purchase</button>
        <button className="secondary" onClick={() => void signInAnyway()}>Sign in anyway</button>
      </div>
    </section> : screen === 'onesa' ? nativeReturnReady
      ? <OnesaSignIn key={`${signUp ? 'sign-up' : 'sign-in'}-${failedReturns}`} signUp={signUp} openNow={openNow} signingIn={signingIn} opened={() => setOpenNow(false)} staffOpened={() => navigate('recovery')} resumeRegistration={Boolean(registrationTab)} usedRegistration={usedRegistration} destination={activeTab} close={() => { setSignUp(false); setScreen('account'); }} managedReturnReady={!nativeReturnFailed} />
      : <p role="status">Preparing sign-in…</p>
      : screen === 'account' ? <CustomerAccess key={`account-${attempt}`} capabilities={capabilities} initialTab={activeTab} requestedBundleId={bundle} onNavigate={(next, chosen) => { setActiveTab(next); if (chosen !== undefined) setBundle(chosen || null); }} onBuyData={goBundles} onKeepBundle={usesNativeCustomerApi ? () => { keepGuestPurchases(); openSignIn(true); } : undefined} onSignIn={usesNativeCustomerApi ? signUpOrIn : undefined} close={close} onUnconfirmedEmail={onUnconfirmedEmail} authEntry={authEntry} staffEntryDue={accountSlow} startConnect={startConnect} onStartConnect={onStartConnect} paidWaiting={paidWaiting} /> : screen === 'recover' ? <div className="customer-workspace"><UseRecoveryKey opened={() => { setActiveTab('recovery'); setScreen('account'); }} close={close} /></div>
      : <Handoff close={() => setScreen('account')} recovered={() => setScreen('account')} />}</div>}
    <nav className="mobile-nav" aria-label="Account navigation">
      {/* Same destinations as the website: Home and Bundles return to the app's screens. */}
      <button aria-current={screen === 'account' && activeTab === 'wifi' ? 'page' : undefined} onClick={goHome}><span className="mobile-nav-icon"><Icon name="home" /></span>Home</button>
      <button aria-current={screen === 'account' && (activeTab === 'purchase' || activeTab === 'receipt' || activeTab === 'voucher') ? 'page' : undefined} onClick={goBundles}><span className="mobile-nav-icon"><Icon name="bundles" /></span>Bundles</button>
      <button aria-current={screen === 'account' && (activeTab === 'history' || activeTab === 'access') ? 'page' : undefined} onClick={() => navigate('history')}><span className="mobile-nav-icon"><Icon name="history" /></span>History</button>
      <button aria-current={screen !== 'account' || activeTab === 'recovery' ? 'page' : undefined} onClick={() => navigate('recovery')}><span className="mobile-nav-icon"><Icon name="account" /></span>Account</button>
    </nav>
  </div>;
}
