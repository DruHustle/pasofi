import { useEffect, useState } from 'react';
import { mobileApiOrigin, usesNativeCustomerApi } from './api';
import type { MobileService } from './mobile-service';
import CustomerAccess, { type CustomerTab } from './CustomerAccess';
import Recovery from './Recovery';
import Handoff from './Handoff';
import RegistrationLink from './RegistrationLink';
import OnesaSignIn from './OnesaSignIn';
import { watchNativeReturn } from './native-oidc-ui';
import { onSessionChange } from './session';
import Icon from './Icon';
import './customer.css';

const webShortcuts = {
  voucher: { title: 'Redeem voucher', action: 'Redeem voucher on the web', path: '#voucher' },
  access: { title: 'Check usage', action: 'Check usage on the web', path: '#usage' },
  wifi: { title: 'My WiFi', action: 'Open My WiFi on the web', path: '#wifi' },
};
export type CustomerShortcut = keyof typeof webShortcuts;

export default function MobileCustomer({ service, close, initialTab = 'access', navigationVersion = 0, checkoutEntryVersion = 0, handoffReturn, registrationTab, usedRegistration, requestedBundleId = null, shortcut, goHome = close, goBundles = close }: { service: MobileService; close: () => void; initialTab?: CustomerTab; navigationVersion?: number; checkoutEntryVersion?: number; handoffReturn: number; registrationTab:CustomerTab|null; usedRegistration:()=>void; requestedBundleId?: string | null; shortcut?: CustomerShortcut; goHome?: () => void; goBundles?: () => void }) {
  const [localMessage, setMessage] = useState('');
  const capabilities = service.qualified ? service.capabilities : null, loading = service.loading;
  const message = localMessage || service.message;
  const accountDisabled = !mobileApiOrigin || (!!service.capabilities && !service.qualified);
  const [screen, setScreen] = useState<'account' | 'recover' | 'handoff' | 'onesa'>('account'), [attempt, setAttempt] = useState(0);
  const [signUp, setSignUp] = useState(false);
  const [activeTab, setActiveTab] = useState<CustomerTab>(initialTab);
  // A deliberate shared-header entry can revisit the same destination without
  // remounting the account or discarding its selected/saved checkout state.
  useEffect(() => { setActiveTab(initialTab); setScreen('account'); window.scrollTo({ top: 0, behavior: 'auto' }); }, [initialTab, navigationVersion]);
  useEffect(() => { if (checkoutEntryVersion) { setActiveTab('purchase'); setScreen('account'); } }, [checkoutEntryVersion]);
  const [nativeReturnReady,setNativeReturnReady]=useState(!usesNativeCustomerApi),[nativeReturnFailed,setNativeReturnFailed]=useState(false);
  useEffect(()=>{
    let mounted=true;
    const listener=watchNativeReturn(destination=>{
      if(mounted){setActiveTab(destination);setScreen('account');setAttempt(n=>n+1);service.refresh();}
    }, reason => {
      if (!mounted) return;
      if (reason === 'staff-unavailable') {
        setMessage(mobileApiOrigin
          ? `PasoFi Staff could not open. Try “Open staff sign-in” again or visit ${mobileApiOrigin}/admin in your browser.`
          : 'PasoFi Staff could not open. Use the Staff link on the PasoFi website.');
      } else if (reason === 'staff') {
        setMessage('Customer sign-in could not finish. If you work for PasoFi, continue on the staff sign-in page in your browser.');
      } else setMessage('Sign-in could not finish. Please try again.');
    })
      .then(stop=>{if(mounted)setNativeReturnReady(true);return stop;})
      .catch(()=>{if(mounted){setNativeReturnFailed(true);setNativeReturnReady(true);}return ()=>{};});
    return ()=>{mounted=false;void listener.then(stop=>stop()).catch(()=>{});};
  },[service.refresh]);
  useEffect(()=>{if(registrationTab){setActiveTab(registrationTab);setScreen('onesa');}},[registrationTab]);
  useEffect(() => { if (handoffReturn) setScreen('handoff'); }, [handoffReturn]);
  useEffect(() => {
    service.ensureFresh();
    // The shared loader invalidates its public check on the same boundary.
    // Never retain a previous customer's workspace across account changes.
    return onSessionChange(() => { setMessage('Your account changed. Refreshing the current account…'); setAttempt(value => value + 1); });
  }, [service.ensureFresh]);
  useEffect(() => { if (loading || capabilities) setMessage(''); }, [loading, capabilities]);
  const retryService = () => { setMessage(''); service.refresh(); };
  const webShortcut = shortcut && webShortcuts[shortcut];
  const showShortcutFallback = webShortcut && !loading && !capabilities;
  const navigate = (destination: CustomerTab) => { service.ensureFresh(); setActiveTab(destination); setScreen('account'); window.scrollTo({ top: 0, behavior: 'auto' }); };
  const webAccountEntry = <div className="purchase-actions"><a className="primary" href="https://pasofi.mobile.onesa.eu/#account" target="_blank" rel="noopener noreferrer">Continue to PasoFi account on the web</a><p>New to PasoFi? <RegistrationLink tab={activeTab} />.</p></div>;
  const authEntry = usesNativeCustomerApi
    ? <div className="purchase-actions"><button className="primary" onClick={() => { setSignUp(false); setScreen('onesa'); }}>Sign in</button><p>New to PasoFi? <RegistrationLink tab={activeTab} onOwnSignUp={() => { setSignUp(true); setScreen('onesa'); }} />.</p></div>
    : webAccountEntry;
  const pendingHeading = activeTab === 'history' ? 'Your activity' : activeTab === 'recovery' ? 'Your account' : 'My PasoFi';
  return <div className="mobile-customer">
    {loading && <section className="workspace customer-workspace" aria-labelledby="pending-customer-heading" aria-busy="true">
      <div className="purchase-head customer-page-heading"><div><h2 id="pending-customer-heading" tabIndex={-1}>{pendingHeading}</h2></div></div>
      <p role="status">Loading…</p>
    </section>}
    {showShortcutFallback ? <section className="workspace" aria-labelledby="mobile-shortcut-heading">
      <h2 id="mobile-shortcut-heading">{webShortcut.title}</h2>
      <p role="status">{accountDisabled ? 'This feature is currently unavailable in the app. You can continue on the PasoFi website.' : message}</p>
      <div className="purchase-actions">
        <a className="primary" href={`https://pasofi.mobile.onesa.eu/${webShortcut.path}`} target="_blank" rel="noopener noreferrer">{webShortcut.action}</a>
        {!accountDisabled && <button className="secondary" onClick={retryService}>Retry service connection</button>}
      </div>
    </section> : accountDisabled ? <div className="mobile-notice"><div><p role="status">Mobile account access is not enabled by this deployment yet. You can continue to your PasoFi account on the web.</p>{webAccountEntry}</div></div>
      : message && <div className="mobile-notice"><div><p role="status">{message}</p><button className="mobile-primary" onClick={retryService}>Retry service connection</button>{!loading && !capabilities && webAccountEntry}</div></div>}
    {capabilities && (screen === 'onesa' ? nativeReturnReady
      ? <OnesaSignIn key={signUp ? 'sign-up' : 'sign-in'} signUp={signUp} resumeRegistration={Boolean(registrationTab)} usedRegistration={usedRegistration} destination={activeTab} close={() => { setSignUp(false); setScreen('account'); }} managedReturnReady={!nativeReturnFailed} />
      : <p role="status">Preparing the secure sign-in return…</p>
      : screen === 'account' ? <CustomerAccess key={`account-${attempt}`} capabilities={capabilities} initialTab={activeTab} requestedBundleId={requestedBundleId} onNavigate={setActiveTab} onBuyData={goBundles} close={close} recovered={() => setScreen('recover')} authEntry={authEntry} /> : screen === 'recover' ? <Recovery close={() => setScreen('account')} recovered={() => setScreen('account')} /> : <Handoff close={() => setScreen('account')} recovered={() => setScreen('account')} />)}
    <nav className="mobile-nav" aria-label="Account navigation">
      {/* Same destinations as the website: Home and Bundles return to the app's screens. */}
      <button onClick={goHome}><span className="mobile-nav-icon"><Icon name="home" /></span>Home</button>
      <button aria-current={screen === 'account' && (activeTab === 'purchase' || activeTab === 'receipt' || activeTab === 'voucher') ? 'page' : undefined} onClick={goBundles}><span className="mobile-nav-icon"><Icon name="bundles" /></span>Bundles</button>
      <button aria-current={screen === 'account' && activeTab === 'history' ? 'page' : undefined} onClick={() => navigate('history')}><span className="mobile-nav-icon"><Icon name="history" /></span>History</button>
      <button aria-current={screen !== 'account' || activeTab === 'recovery' || activeTab === 'access' || activeTab === 'wifi' ? 'page' : undefined} onClick={() => navigate('recovery')}><span className="mobile-nav-icon"><Icon name="account" /></span>Account</button>
    </nav>
  </div>;
}
