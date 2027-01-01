import { requestAccessUrl, staffEntry, startProductSignIn } from './registration';
import { staffSignInAddress, takeStaffSignInWish } from './staff-sign-in-wish';
import { usePageRestored } from './page-restored';
import { useEffect, useRef, useState } from 'react';
import { QRCodeSVG } from 'qrcode.react';
import { api, ApiError, hotspotPortal, readPatiently } from './api';
import { useKeepAsking } from './keep-asking';
import { waitingCashCode } from './cash-code';
import { followOnesaLogout, onesaLogoutHeaders, type LogoutResponse } from './onesa-browser-logout';
import { type Capabilities, type Staff, discardStaffDrafts, announceStaffSession, onStaffSessionChange, messageFor } from './business';
import { signOutCustomerAccount } from './session';
import AgentWorkspace from './staff/AgentWorkspace';
import AdminWorkspace from './staff/AdminWorkspace';
import SalesHistory from './staff/SalesHistory';
import EcoCashChecks from './staff/EcoCashChecks';
import ActionResult from './staff/ActionResult';
import DeviceCheckCard, { offerDeviceCheckAgain } from './staff/DeviceCheckCard';
import { StaffCapabilities } from './staff/staff-capabilities';
import type { DeviceProof } from './staff/staff-passkey';
import { AskedAtTop, clearStaffReturn, saveStaffReturn, staffConfirmed, staffSessionEnded, staffStepLeft, keepOnlyUnconfirmedRequests, unconfirmedRequests } from './staff/staff-session';
import { forgetStaff, staffUnsure, noteStaff, roleNames, staffSignInEnded } from './staff-here';

type Step = 'loading' | 'login' | 'register' | 'reset_request' | 'reset_confirm' | 'mfa_setup' | 'mfa_verify' | 'workspace' | 'unavailable';
async function staffSignInOrigin(signal?: AbortSignal) {
  const { origin } = await api<{ origin: string | null }>('/api/staff/onesa/availability', { signal });
  const target = origin && new URL(origin);
  return target && target.protocol === 'https:' && target.origin === origin ? origin : null;
}
const staffSignInDown = 'Staff sign-in is unavailable right now. Please try again in a moment.';
export default function StaffWorkspace({ close, capabilities, onCustomerSignedOut }: { close: () => void; capabilities: Capabilities | null; onCustomerSignedOut?: () => void }) {
  const [step, setStep] = useState<Step>('loading'), [staff, setStaff] = useState<Staff | null>(null);
  const [email, setEmail] = useState(''), [password, setPassword] = useState(''), [displayName, setDisplayName] = useState('');
  const [code, setCode] = useState(''), [secret, setSecret] = useState(''), [expiresAt, setExpiresAt] = useState(0);
  const [enrollmentUri, setEnrollmentUri] = useState(''), [passwordStrong, setPasswordStrong] = useState(false);
  const [onesaOrigin, setOnesaOrigin] = useState<string | null>();
  const [signInCheck, setSignInCheck] = useState(0);
  const [reauthenticate, setReauthenticate] = useState<'device' | 'verify' | 'session' | null>(null), [note, setNote] = useState('');
  const [unconfirmed, setUnconfirmed] = useState<string[]>([]);
  const [resetAvailable, setResetAvailable] = useState(false), [resetCode, setResetCode] = useState(''), [passwordConfirmation, setPasswordConfirmation] = useState('');
  const [busy, setBusy] = useState(false), [opening, setOpening] = useState(false), [slow, setSlow] = useState(false), [message, setMessage] = useState(''), [now, setNow] = useState(Date.now());
  const challengeOwner = useRef<string | null>(null), generation = useRef(0);
  const isCurrent = (requestGeneration: number) => live.current && generation.current === requestGeneration;
  const live = useRef(false), heading = useRef<HTMLHeadingElement>(null);
  function accept(value: Staff) {
    if (!value.staffId || !value.mfaVerified || !Array.isArray(value.siteIds)) throw Error('invalid_staff_session');
    if (value.status === 'approved' && value.role) noteStaff(value); else forgetStaff();
    setStaff(value); setSecret(''); setEnrollmentUri(''); setCode(''); setPassword(''); setReauthenticate(null); setStep('workspace');
  }
  async function load() {
    const requestGeneration = ++generation.current;
    setBusy(true); setMessage('');
    try { const current = await readPatiently(() => api<Staff>('/api/staff/session'), () => !isCurrent(requestGeneration)); if (isCurrent(requestGeneration)) accept(current); }
    catch (error) {
      if (!isCurrent(requestGeneration)) return;
      if (error instanceof ApiError && error.status === 401) staffSignInEnded();
      // A dropped connection says nothing about access. Closing the workspace
      // would discard an unsaved form or the receipt an agent is showing.
      if (staff && !(error instanceof ApiError && [401, 403].includes(error.status))) {
        setMessage('Your staff access could not be checked just now. Your work is still here; try again in a moment.');
        return;
      }
      // An ended sign-in explains itself and keeps the open section and form,
      // whether a page or "Refresh staff access" noticed it first.
      if (staff && error instanceof ApiError && error.status === 401) { setReauthenticate('session'); return; }
      setStaff(null);
      if (error instanceof ApiError && error.status === 401) setStep(capabilities?.demo && new URLSearchParams(location.hash.split('?')[1] ?? '').get('apply') === '1' ? 'register' : 'login');
      else { setStep('unavailable'); setMessage(error instanceof ApiError && error.status < 500 ? messageFor(error) : 'PasoFi can’t be reached right now. Please try again in a moment.'); }
    } finally { if (isCurrent(requestGeneration)) setBusy(false); }
  }
  useEffect(() => {
    live.current = true; heading.current?.focus(); void load();
    void api<{ enabled: boolean }>('/api/staff/password-reset/availability').then(result => { if (live.current) setResetAvailable(result.enabled === true); }).catch(() => { if (live.current) setResetAvailable(false); });
    // Password and code always work. The device check is offered again only where it exists.
    const requireMfa = (event: Event) => { setNote(''); setReauthenticate((event as CustomEvent<DeviceProof>).detail === 'failed' ? 'device' : 'verify'); };
    const confirmed = () => setReauthenticate(asked => asked === 'session' ? asked : null);
    const sessionEnded = () => { staffSignInEnded(); setReauthenticate('session'); };
    window.addEventListener('pasofi:staff-mfa-required', requireMfa);
    window.addEventListener(staffConfirmed, confirmed); window.addEventListener(staffStepLeft, confirmed);
    window.addEventListener(staffSessionEnded, sessionEnded);
    const unsubscribe = onStaffSessionChange((kind, staffId) => { generation.current++; setBusy(false); setExpiresAt(0); setStaff(null); setReauthenticate(null); setUnconfirmed([]); setSecret(''); setEnrollmentUri(''); setCode(''); setResetCode(''); setPassword(''); setPasswordConfirmation(''); challengeOwner.current = null; if (kind === 'signed_in') discardStaffDrafts(staffId); else keepOnlyUnconfirmedRequests(); setStep('login'); setMessage('The staff account changed in another tab. Sign in again or refresh this workspace before continuing.'); });
    return () => { generation.current++; live.current = false; window.removeEventListener('pasofi:staff-mfa-required', requireMfa); window.removeEventListener(staffConfirmed, confirmed); window.removeEventListener(staffStepLeft, confirmed); window.removeEventListener(staffSessionEnded, sessionEnded); unsubscribe(); };
  }, []);
  // Without an answer the page keeps asking quietly, so the workspace opens by itself once the line is back.
  useKeepAsking(step === 'unavailable' && !busy, async () => {
    const requestGeneration = generation.current;
    const current = await api<Staff>('/api/staff/session').catch(error => { if (error instanceof ApiError && error.status === 401) return null; throw error; });
    if (!isCurrent(requestGeneration)) return;
    setMessage(''); if (current) accept(current); else { staffSignInEnded(); setStep('login'); }
  });
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    void staffSignInOrigin(signal).then(origin => { if (!signal.aborted) setOnesaOrigin(origin); })
      .catch(() => { if (!signal.aborted) setOnesaOrigin(null); });
    return () => controller.abort();
  }, [signInCheck]);
  useEffect(() => {
    if ((step !== 'mfa_setup' && step !== 'mfa_verify') || !expiresAt) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1_000);
    return () => clearInterval(timer);
  }, [step, expiresAt]);
  useEffect(() => {
    if ((step === 'mfa_setup' || step === 'mfa_verify') && expiresAt && now >= expiresAt) {
      generation.current++; challengeOwner.current = null; setBusy(false); setExpiresAt(0); setSecret(''); setEnrollmentUri(''); setCode(''); setPassword(''); setStep('login'); setMessage('Verification expired. Sign in again for a new challenge.');
    }
  }, [now, expiresAt, step]);
  useEffect(() => {
    if (!['register', 'reset_confirm'].includes(step)) { setPasswordStrong(false); return; }
    setPasswordStrong(false);
    if (!password) return;
    let active = true;
    const timer = setTimeout(() => {
      void import('./staff-password-policy').then(({ strongStaffPassword }) => {
        if (active) setPasswordStrong(strongStaffPassword(password, email.trim(), step === 'register' ? displayName.trim() : ''));
      }).catch(() => { if (active) setPasswordStrong(false); });
    }, 250);
    return () => { active = false; clearTimeout(timer); };
  }, [password, email, displayName, step]);
  usePageRestored(() => { setBusy(false); setOpening(false); });
  // On a very slow line nobody waits for the check of an earlier sign-in to begin a new one.
  useEffect(() => { if (step !== 'loading') return; const timer = setTimeout(() => setSlow(true), 2_500); return () => { clearTimeout(timer); setSlow(false); }; }, [step]);
  // A short answer stays until the next press, which goes on with the work.
  useEffect(() => {
    if (!note) return;
    const read = (event: MouseEvent) => { if ((event.target as Element).closest('button')) setNote(''); };
    document.addEventListener('click', read);
    return () => document.removeEventListener('click', read);
  }, [note]);
  async function confirmHere() {
    const requestGeneration = generation.current; setBusy(true);
    const proof: DeviceProof = await import('./staff/staff-passkey').then(device => device.confirmOnDevice(), () => 'failed' as const);
    if (!isCurrent(requestGeneration)) return;
    setBusy(false);
    if (proof === 'confirmed') setNote('Confirmed. If your step isn’t done yet, press its button again.');
    else if (proof === 'failed') setNote('Not confirmed yet. Press Confirm to try again. If nothing happens, check your connection.');
    else if (proof === 'unavailable') setReauthenticate('verify');
  }
  // The first protected step may come on a weak connection, so the device check is fetched ahead.
  const approved = staff?.status === 'approved';
  useEffect(() => { if (approved && 'PublicKeyCredential' in window) void import('./staff/staff-passkey').catch(() => undefined); }, [approved]);
  function signInAgain() {
    if (staff) saveStaffReturn(staff.staffId);
    if (!onesaOrigin && !capabilities?.demo && reauthenticate !== 'session') {
      // Still signed in, so the workspace stays. The note comes after this press, which clears older ones.
      setSignInCheck(attempt => attempt + 1);
      setTimeout(() => setNote('Sign-in can’t be reached right now. Try again in a moment.'));
      return;
    }
    if (reauthenticate === 'device') void import('./staff/staff-passkey').then(device => device.turnOffDeviceCheck()).catch(() => undefined);
    if (onesaOrigin) void startOnesa(reauthenticate !== 'session');
    else { setReauthenticate(null); setStep('login'); }
  }
  /** Sign in is there from the start, on a slow connection too: where it leads is asked again if it is not known yet. */
  async function startOnesa(fresh = false) {
    if (busy && step !== 'loading') return;
    takeStaffSignInWish();
    // A check that still runs must not take the button away again.
    if (step === 'loading') { generation.current++; setStep('login'); }
    setBusy(true); setOpening(true); setMessage('');
    const release = () => { if (live.current) { setBusy(false); setOpening(false); } };
    try {
      const origin = onesaOrigin ?? await staffSignInOrigin();
      if (!live.current) return;
      setOnesaOrigin(origin);
      if (!origin) { release(); setMessage(staffSignInDown); return; }
      if (location.origin !== origin) {
        location.assign(staffSignInAddress(origin));
        // Some browsers stay on this page without a word when the staff page cannot be reached.
        setTimeout(release, 4_000); return;
      }
      offerDeviceCheckAgain();
      await startProductSignIn(true, staffEntry, fresh, false, false, () => !live.current);
    } catch (error) { if (live.current) { release(); setMessage(error instanceof ApiError && error.status === 429 ? messageFor(error) : staffSignInDown); } }
  }
  // Sign in was pressed on the Wi-Fi page already. Somebody who is signed in here just sees the workspace.
  useEffect(() => {
    if (step !== 'login' && step !== 'workspace') return;
    if (takeStaffSignInWish() && step === 'login' && (onesaOrigin || !capabilities?.demo)) void startOnesa();
  }, [step]);
  async function authenticate(event: React.FormEvent) {
    event.preventDefault(); if (busy) return;
    if (step === 'register' && !passwordStrong) { setMessage('Choose a longer, less predictable password.'); return; }
    const requestGeneration = ++generation.current;
    setBusy(true); setMessage('');
    try {
      if (step === 'register') {
        await api('/api/staff/register', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: email.trim(), password, displayName: displayName.trim() }) });
        if (isCurrent(requestGeneration)) { setPassword(''); setStep('login'); setMessage('Your application has been received. Sign in and set up an authenticator; an administrator must approve your access.'); }
      } else {
        const next = await api<{ next: 'mfa_setup' | 'mfa_verify'; expiresIn: number; staffId: string }>('/api/staff/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: email.trim(), password }) });
        if (!['mfa_setup', 'mfa_verify'].includes(next.next) || !Number.isFinite(next.expiresIn) || typeof next.staffId !== 'string') throw Error('invalid_challenge');
        if (isCurrent(requestGeneration)) { challengeOwner.current = next.staffId; setPassword(''); setCode(''); setSecret(''); setEnrollmentUri(''); setExpiresAt(Date.now() + next.expiresIn * 1_000); setStep(next.next); }
      }
    } catch (error) { if (isCurrent(requestGeneration)) setMessage(error instanceof ApiError && error.status === 401 ? 'The sign-in details could not be verified. Check your email and password.' : messageFor(error)); }
    finally { if (isCurrent(requestGeneration)) setBusy(false); }
  }
  async function requestPasswordReset(event: React.FormEvent) {
    event.preventDefault(); if (busy || !resetAvailable) return;
    const requestGeneration = ++generation.current; setBusy(true); setMessage('');
    try {
      const result = await api<{ status: string }>('/api/staff/password-reset/request', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: email.trim() }) });
      if (result.status !== 'accepted') throw Error('reset_request_unconfirmed');
      if (isCurrent(requestGeneration)) { setResetCode(''); setPassword(''); setPasswordConfirmation(''); setStep('reset_confirm'); setMessage('If this address is eligible, a recovery code will be sent. Check your approved staff mailbox.'); }
    } catch (error) { if (isCurrent(requestGeneration)) setMessage(messageFor(error, 'Password recovery is temporarily unavailable.')); }
    finally { if (isCurrent(requestGeneration)) setBusy(false); }
  }
  async function confirmPasswordReset(event: React.FormEvent) {
    event.preventDefault(); if (busy || !resetAvailable) return;
    if (!passwordStrong) { setMessage('Choose a longer, less predictable password.'); return; }
    if (password !== passwordConfirmation) { setMessage('The new passwords do not match.'); return; }
    const requestGeneration = ++generation.current; setBusy(true); setMessage('');
    try {
      const result = await api<{ status: string; mfaUnchanged: boolean }>('/api/staff/password-reset/confirm', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: email.trim(), code: resetCode.trim(), password }) });
      if (result.status !== 'password_reset' || result.mfaUnchanged !== true) throw Error('reset_unconfirmed');
      if (isCurrent(requestGeneration)) { setResetCode(''); setPassword(''); setPasswordConfirmation(''); setStep('login'); setMessage('Password changed. Sign in with your new password and existing authenticator.'); }
    } catch (error) { if (isCurrent(requestGeneration)) setMessage(error instanceof ApiError && error.code === 'weak_password' ? 'Choose a longer, less predictable password.' : error instanceof ApiError && error.status === 400 ? 'The recovery details could not be verified. Check the code or request a new one.' : messageFor(error, 'The reset could not be confirmed.')); }
    finally { if (isCurrent(requestGeneration)) setBusy(false); }
  }
  async function prepareMfa() {
    if (busy) return; const requestGeneration = ++generation.current; setBusy(true); setMessage('');
    try {
      const result = await api<{ secret: string; uri: string; expiresIn: number; staffId: string }>('/api/staff/mfa/setup', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
      if (result.staffId !== challengeOwner.current || !/^[A-Z2-7]{16,128}$/.test(result.secret)) throw Error('invalid_mfa_secret');
      const uri = new URL(result.uri);
      if (uri.protocol !== 'otpauth:' || uri.hostname !== 'totp' || uri.searchParams.get('secret') !== result.secret || uri.searchParams.get('issuer') !== 'PasoFi staff') throw Error('invalid_mfa_uri');
      if (isCurrent(requestGeneration)) { setSecret(result.secret); setEnrollmentUri(uri.toString()); }
    } catch (error) { if (isCurrent(requestGeneration)) setMessage(messageFor(error)); }
    finally { if (isCurrent(requestGeneration)) setBusy(false); }
  }
  async function verifyMfa(event: React.FormEvent) {
    event.preventDefault(); if (busy || !/^\d{6}$/.test(code)) return;
    const requestGeneration = ++generation.current;
    setBusy(true); setMessage(''); let mfaAccepted = false;
    try {
      const result = await api<Staff>(`/api/staff/mfa/${step === 'mfa_setup' ? 'confirm' : 'verify'}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code }) });
      if (!isCurrent(requestGeneration)) return;
      mfaAccepted = true;
      if (result.staffId !== challengeOwner.current) throw Error('staff_session_mismatch');
      const verified = await api<Staff>('/api/staff/session');
      if (!isCurrent(requestGeneration)) return;
      if (verified.staffId !== result.staffId || verified.version !== result.version || verified.mfaVerified !== true) throw Error('staff_session_mismatch');
      if (isCurrent(requestGeneration)) { discardStaffDrafts(verified.staffId); announceStaffSession('signed_in', verified.staffId); challengeOwner.current = null; accept(verified); }
    } catch (error) { if (isCurrent(requestGeneration)) { setCode(''); if (mfaAccepted || (error instanceof Error && error.message === 'staff_session_mismatch')) { setSecret(''); setEnrollmentUri(''); challengeOwner.current = null; setStep('login'); setMessage('The verified staff session was not kept by this browser or the account changed in another tab. Sign in again; no staff account has been accepted.'); } else setMessage(messageFor(error, 'That code could not be verified. Use the current six-digit code from your authenticator.')); } }
    finally { if (isCurrent(requestGeneration)) setBusy(false); }
  }
  async function logout(confirmed = false) {
    if (busy) return;
    // Signing out clears this tab's saved requests. An agent who no longer sees
    // an unresolved sale could take the customer's money a second time.
    const open = step === 'workspace' && staff && !confirmed ? unconfirmedRequests(staff.staffId) : [];
    setUnconfirmed(open);
    if (open.length) return;
    clearStaffReturn();
    const requestGeneration = ++generation.current; setSecret(''); setEnrollmentUri(''); setCode(''); setBusy(true); setMessage('');
    // Signing out ends every PasoFi sign-in in this browser, so a customer
    // account signed in here does not stay behind. Cancelling a staff sign-in
    // only abandons that sign-in.
    const signingOut = step === 'workspace' && !!staff;
    try {
      const customer = signingOut ? await signOutCustomerAccount() : { signedOut: false };
      if (customer.signedOut) onCustomerSignedOut?.();
      const result = await api<LogoutResponse>('/api/staff/session', { method: 'DELETE',
        headers: onesaLogoutHeaders(signingOut), redirect: 'error' });
      // The sign-out counts, also for someone who has closed this page meanwhile.
      if (signingOut) { discardStaffDrafts(); forgetStaff(); announceStaffSession('signed_out'); }
      if (isCurrent(requestGeneration)) {
        generation.current++; setBusy(false); setExpiresAt(0);
        if (!signingOut) { discardStaffDrafts(); announceStaffSession('signed_out'); }
        challengeOwner.current = null; setStaff(null); setSecret(''); setEnrollmentUri(''); setCode(''); setPassword('');
        setStep('login'); setMessage(signingOut ? 'Signed out. No PasoFi account is signed in on this browser.' : 'Staff sign-in cancelled.');
        if (!followOnesaLogout(result) && customer.signedOut) followOnesaLogout(customer.logout);
      }
    } catch (error) {
      if (isCurrent(requestGeneration)) setMessage(messageFor(error, 'Sign out could not be completed. Please try again.'));
      else if (signingOut) staffUnsure();
    }
    finally { if (isCurrent(requestGeneration)) setBusy(false); }
  }
  // An approved agent only needs their name and a way out; each page has its own Refresh.
  const sellingNow = staff?.status === 'approved' && staff.role === 'agent';
  const signInHere = (step === 'login' || step === 'unavailable' || (step === 'loading' && slow)) && (!!onesaOrigin || !capabilities?.demo);
  return <section className="workspace" aria-labelledby="staff-heading" aria-busy={busy}>
    <div className="purchase-head"><div><div className="eyebrow">PASOFI TEAM</div><h2 id="staff-heading" ref={heading} tabIndex={-1}>Staff workspace</h2></div><button className="close-button" aria-label="Close staff workspace" onClick={close}>×</button></div>
    {capabilities?.demo && <p className="notice">Demo environment. Transactions here are simulations and do not send real payments or connect customers.</p>}
    {message && <p className="feedback" role="status">{message}</p>}
    {step === 'login' && waitingCashCode() && <p className="notice">This is a customer’s code for paying with cash. PasoFi agents: sign in within five minutes to complete the sale. Customers: let your agent scan it.</p>}
    {step === 'workspace' && staff?.status === 'approved' && staff.role !== 'agent' && waitingCashCode() && <p className="notice">You scanned a customer’s code for paying with cash. Only an agent account can complete the sale.</p>}
    {step === 'loading' && <p role="status">Checking your staff session…</p>}
    {(signInHere || step === 'unavailable') && <div className="button-row staff-sign-in">
      {signInHere && <button className="primary" disabled={busy && step !== 'loading'} onClick={() => startOnesa()}>{opening ? 'Opening…' : 'Sign in'}</button>}
      {step === 'unavailable' && <button className="secondary" onClick={load} disabled={busy}>Retry staff connection</button>}
    </div>}
    {/* The Wi-Fi page opens without internet; the staff page may not. */}
    {signInHere && hotspotPortal && <p>If the page doesn’t open, turn off Wi-Fi, use mobile data and open <strong>pasofi.mobile.onesa.eu/admin</strong>.</p>}
    {!capabilities?.demo && (step === 'login' || step === 'register' || step === 'unavailable') && <div className="workspace-auth staff-access">
      <p>Request access to work with PasoFi sales or manage PasoFi.</p>
      <div className="purchase-actions">
        <a href={requestAccessUrl('agent')}>Request staff access</a>
        <a href={requestAccessUrl('administrator')}>Request administrator access</a>
      </div>
    </div>}
    {capabilities?.demo && (step === 'login' || step === 'register') && <div className="workspace-auth"><div><h3>{step === 'register' ? 'Apply for staff access' : 'Welcome back'}</h3><p>{step === 'register' ? 'Every staff account needs an authenticator and administrator approval before it can sell vouchers or manage a site.' : 'Sign in with your email, password, and authenticator code.'}</p></div><form className="form-grid" onSubmit={authenticate}>
      {step === 'register' && <label>Your name<input required maxLength={80} autoComplete="name" value={displayName} onChange={event => setDisplayName(event.target.value)} /></label>}
      <label>Email<input type="email" required maxLength={254} autoComplete="username" autoCapitalize="none" value={email} onChange={event => setEmail(event.target.value)} /></label>
      <label>Password<input type="password" required minLength={step === 'register' ? 18 : 1} maxLength={128} autoComplete={step === 'register' ? 'new-password' : 'current-password'} value={password} onChange={event => setPassword(event.target.value)} /></label>
      {step === 'register' && <small>Use 18–128 characters and a unique, hard-to-guess passphrase. Avoid common phrases and personal or account details. {password && (passwordStrong ? 'This passphrase meets the strength check.' : 'Add more uncommon words or choose a less predictable phrase.')}</small>}
      <button className="primary" disabled={busy || (step === 'register' && !passwordStrong)}>{step === 'register' ? 'Submit staff application' : 'Continue to verification'}</button>
    </form><button className="text-button" disabled={busy} onClick={() => { setPassword(''); setMessage(''); setStep(step === 'register' ? 'login' : 'register'); }}>{step === 'register' ? 'Already applied? Sign in' : 'New team member? Apply for access'}</button></div>}
    {capabilities?.demo && step === 'login' && <details className="notice"><summary>Need help signing in?</summary>{resetAvailable ? <button className="text-button" disabled={busy} onClick={() => { setPassword(''); setMessage(''); setStep('reset_request'); }}>Reset staff password</button> : <p>Staff password reset by email is not available yet. Contact a PasoFi administrator through your existing work channel; never share your password or authenticator codes.</p>}<p>For a lost authenticator, another approved administrator must verify your identity and initiate recovery. You will need your existing password, a new authenticator, and approval again. Customer recovery keys do not reset staff access.</p></details>}
    {step === 'reset_request' && <div className="workspace-auth"><h3>Reset staff password</h3><p>If an eligible account exists, we will send a single-use code to its staff email address. Your authenticator will not be removed.</p><form className="form-grid" onSubmit={requestPasswordReset}><label>Staff email<input type="email" required maxLength={254} autoComplete="username" value={email} onChange={event => setEmail(event.target.value)} /></label><button className="primary" disabled={busy}>Send recovery code</button></form><button className="text-button" disabled={busy} onClick={() => { setMessage(''); setStep('login'); }}>Back to staff sign-in</button></div>}
    {step === 'reset_confirm' && <div className="workspace-auth"><h3>Enter recovery code</h3><p>Codes expire after 15 minutes. Your existing authenticator remains required.</p><form className="form-grid" onSubmit={confirmPasswordReset}><label>Staff email<input type="email" required maxLength={254} autoComplete="username" value={email} onChange={event => setEmail(event.target.value)} /></label><label>Recovery code<input required pattern="[A-Za-z0-9_\-]{43}" minLength={43} maxLength={43} autoComplete="one-time-code" value={resetCode} onChange={event => setResetCode(event.target.value)} /></label><label>New password<input type="password" required minLength={18} maxLength={128} autoComplete="new-password" value={password} onChange={event => setPassword(event.target.value)} /></label><label>Confirm new password<input type="password" required minLength={18} maxLength={128} autoComplete="new-password" value={passwordConfirmation} onChange={event => setPasswordConfirmation(event.target.value)} /></label><small>Use 18–128 characters and a unique passphrase; avoid common phrases and personal details. {password && (passwordStrong ? 'This passphrase meets the strength check.' : 'Add more uncommon words or choose a less predictable phrase.')}</small><button className="primary" disabled={busy || !passwordStrong}>Change password</button></form><button className="text-button" disabled={busy} onClick={() => { setResetCode(''); setPassword(''); setPasswordConfirmation(''); setMessage(''); setStep('reset_request'); }}>Request another code</button><button className="text-button" disabled={busy} onClick={() => { setResetCode(''); setPassword(''); setPasswordConfirmation(''); setMessage(''); setStep('login'); }}>Back to staff sign-in</button></div>}
    {(step === 'mfa_setup' || step === 'mfa_verify') && <div className="workspace-auth"><h3>{step === 'mfa_setup' ? 'Set up your authenticator' : 'Verify it is you'}</h3><p>Challenge expires in {Math.max(0, Math.ceil((expiresAt - now) / 60_000))} minutes.</p>
      {step === 'mfa_setup' && <>{!secret ? <button className="secondary" disabled={busy} onClick={prepareMfa}>Create authenticator setup key</button> : <div className="private-value"><p>Scan this QR code with your authenticator. Keep the QR code and setup key private.</p>{enrollmentUri && <div className="staff-mfa-qr"><QRCodeSVG value={enrollmentUri} size={208} level="M" marginSize={4} title="Authenticator setup QR code" /></div>}<p>Or enter this setup key manually:</p><code data-testid="mfa-setup-key">{secret}</code></div>}</>}
      <form className="form-grid" onSubmit={verifyMfa}><label>Authenticator code<input inputMode="numeric" pattern="[0-9]{6}" maxLength={6} autoComplete="one-time-code" required value={code} onChange={event => setCode(event.target.value.replace(/\D/g, ''))} /></label><button className="primary" disabled={busy || (step === 'mfa_setup' && !secret)}>Verify authenticator</button></form><button className="text-button" disabled={busy} onClick={() => void logout()}>Cancel sign-in</button>
    </div>}
    {step === 'workspace' && staff && <AskedAtTop.Provider value={!!reauthenticate}>
      {reauthenticate && <div className="reauth-bar" role="alert" key={reauthenticate}><p>{reauthenticate === 'session' ? 'Your staff sign-in has ended or changed. Sign in again to continue where you were.'
        : reauthenticate === 'device' ? 'Confirm it’s you with Face ID, your fingerprint or your screen lock.' : 'Verify with your authenticator before making this change. You’ll come back to this page.'}</p>
        {reauthenticate === 'device' ? <div className="button-row"><button autoFocus className="primary" disabled={busy} onClick={() => void confirmHere()}>Confirm</button><button className="secondary" disabled={busy} onClick={signInAgain}>Use password and code</button></div>
          : <button autoFocus className="primary" disabled={busy} onClick={signInAgain}>{reauthenticate === 'session' ? 'Sign in again' : 'Verify staff sign-in'}</button>}</div>}
      <ActionResult text={note} />
      {staff.offerPasskey && staff.status === 'approved' && <DeviceCheckCard hidden={!!reauthenticate} say={setNote} />}
      {unconfirmed.length > 0 && <div className="reauth-bar" role="alert"><p>PasoFi hasn’t confirmed {unconfirmed.join(' and ')} yet. Retry it before you sign out: signing out removes the saved request from this device.</p><div className="button-row">
        <button autoFocus className="primary" onClick={() => setUnconfirmed([])}>Stay signed in</button>
        <button className="secondary" disabled={busy} onClick={() => void logout(true)}>Sign out anyway</button></div></div>}
      <div className="workspace-account"><p><strong>{staff.displayName}</strong> · {staff.role ? roleNames[staff.role] : 'No role yet'}{!sellingNow && <> · <span>{staff.email}</span></>}</p>{staff.status !== 'approved' && <span className={`status-pill status-${staff.status}`}>{staff.status}</span>}<div className="workspace-account-actions">{!sellingNow && <button className="text-button" disabled={busy} onClick={load}>Refresh staff access</button>}<button className="text-button" disabled={busy} onClick={() => void logout()}>Sign out</button></div></div>
      {staff.status === 'pending' && <div className="empty"><h3>{staff.role==='admin'?'Administrator account signed in':'Waiting for administrator approval'}</h3><p>Your authenticator is ready. An administrator must review your application and assign a role and sites before you can work with customer sales.</p></div>}
      {(staff.status === 'disabled' || staff.status === 'rejected') && <div className="empty"><h3>Staff access is {staff.status}</h3><p>This account cannot perform staff actions. Contact your PasoFi administrator to resolve access.</p></div>}
      {staff.status === 'approved' && staff.role === 'agent' && <AgentWorkspace key={`${staff.staffId}:${staff.version}`} staff={staff} capabilities={capabilities} />}
      {staff.status === 'approved' && staff.role === 'admin' && <StaffCapabilities.Provider value={capabilities}><AdminWorkspace key={`${staff.staffId}:${staff.version}`} staff={staff} capabilities={capabilities} askForCode={signInAgain} /></StaffCapabilities.Provider>}
      {staff.status === 'approved' && staff.role === 'support' && capabilities?.ecocashManualReview && <EcoCashChecks key={`${staff.staffId}:${staff.version}`} staff={staff} />}
      {staff.status === 'approved' && staff.role === 'support' && <SalesHistory staff={staff} deliveryEnabled={!!capabilities?.deliverySms} invoicesEnabled={!!capabilities?.invoices} />}
    </AskedAtTop.Provider>}
  </section>;
}
