import { useEffect, useId, useRef, useState } from 'react';
import { ApiError } from './api';
import type { CustomerTab } from './CustomerAccess';
import Icon, { type IconName } from './Icon';
import { followOnesaLogout } from './onesa-browser-logout';
import { signOutStaffIfSignedIn } from './staff-sign-out';
import { accountEntryAvailability, currentCustomerScreen, registrationUrl, rememberRegistration, signInAvailable, startProductSignIn } from './registration';
import { onCustomerProfileCleared, onSessionChange, peekCustomerSession, signOutCustomer, type CustomerSessionStatus } from './session';
import { stopStorefrontReplay } from './storefront-replay';

type Props = {
  session: CustomerSessionStatus | null;
  onSession: (status: CustomerSessionStatus) => void;
  current: boolean;
  // Unknown until capabilities load: only a confirmed false reads as paused.
  vouchers: boolean | undefined;
  open: (tab: CustomerTab, button: HTMLButtonElement) => void;
  recover: (button: HTMLButtonElement) => void;
  help: (button: HTMLButtonElement) => void;
  // Opens PasoFi Staff, the separate sign-in for agents and administrators.
  staff: (button: HTMLButtonElement) => void;
  signedOut: () => void;
};
type Item = { label: string; icon: IconName; run: (button: HTMLButtonElement) => void; tone?: 'primary' | 'danger'; disabled?: boolean };

export default function AccountMenu({ session, onSession, current, vouchers, open, recover, help, staff, signedOut }: Props) {
  const [expanded, setExpanded] = useState(false), [checking, setChecking] = useState(false);
  const [email, setEmail] = useState<string | null>(null);
  const [busy, setBusy] = useState<'' | 'sign-in' | 'sign-up' | 'sign-out'>(''), [error, setError] = useState('');
  const root = useRef<HTMLDivElement>(null), trigger = useRef<HTMLButtonElement>(null), menu = useRef<HTMLDivElement>(null);
  const check = useRef(0), profileRevision = useRef(0), background = useRef(0);
  // The last confirmed member email, held only while the menu is mounted.
  const knownEmail = useRef<string | null>(null), sessionNow = useRef(session);
  sessionNow.current = session;
  const menuId = useId();

  function items() { return Array.from(menu.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not(:disabled)') ?? []); }
  function close(focusTrigger = true) {
    ++check.current; setExpanded(false); setChecking(false); setEmail(null); setError('');
    if (focusTrigger) requestAnimationFrame(() => trigger.current?.focus({ preventScroll: true }));
  }
  function toggle() {
    if (expanded) { close(); return; }
    stopStorefrontReplay();
    ++background.current;
    setExpanded(true); setEmail(session === 'member' ? knownEmail.current : null); setError('');
    // Always confirm on open. A status found in the background opens the menu
    // straight away; only an unknown status shows the checking state.
    const attempt = ++check.current, profile = ++profileRevision.current;
    setChecking(session === null);
    peekCustomerSession()
      .then(value => {
        if (attempt !== check.current) return;
        if (profile === profileRevision.current) {
          knownEmail.current = value?.guest === false ? value.email ?? null : null;
          setEmail(knownEmail.current);
        }
        onSession(value === null ? 'signed-out' : value.guest === true ? 'guest' : 'member');
      })
      .catch(reason => {
        if (attempt !== check.current) return;
        setEmail(null);
        if (reason instanceof ApiError && reason.status === 401) onSession('signed-out');
      })
      .finally(() => { if (attempt === check.current) setChecking(false); });
  }
  useEffect(() => onCustomerProfileCleared(() => { ++profileRevision.current; knownEmail.current = null; setEmail(null); }), []);
  useEffect(() => onSessionChange(() => { ++background.current; knownEmail.current = null; close(false); }), []);
  useEffect(() => { if (session !== 'member') { ++check.current; knownEmail.current = null; setEmail(null); setChecking(false); } }, [session]);
  // While the status is unknown (after a page load or a session change), look
  // it up once in the background when the page is idle, so the menu opens
  // already knowing it. Only a confirmed answer is used: a 401 (such as a
  // sign-in that has run out) means signed out, as when the menu opens; after
  // any other failure the menu checks when it opens, as before.
  useEffect(() => {
    if (session !== null) return;
    let idle: number | undefined, timer: number | undefined;
    const run = () => {
      if (sessionNow.current !== null) return;
      const attempt = ++background.current, profile = profileRevision.current;
      peekCustomerSession()
        .then(value => {
          if (attempt !== background.current || sessionNow.current !== null) return;
          knownEmail.current = value?.guest === false && profile === profileRevision.current ? value.email ?? null : null;
          onSession(value === null ? 'signed-out' : value.guest === true ? 'guest' : 'member');
        })
        .catch(reason => {
          if (attempt !== background.current || sessionNow.current !== null) return;
          if (reason instanceof ApiError && reason.status === 401) { knownEmail.current = null; onSession('signed-out'); }
        });
    };
    if (typeof requestIdleCallback === 'function') idle = requestIdleCallback(run, { timeout: 2000 });
    else timer = window.setTimeout(run, 300);
    return () => {
      ++background.current;
      if (idle !== undefined) cancelIdleCallback(idle);
      if (timer !== undefined) clearTimeout(timer);
    };
  }, [session]);
  useEffect(() => () => { ++check.current; }, []);
  useEffect(() => {
    if (!expanded) return;
    requestAnimationFrame(() => items()[0]?.focus({ preventScroll: true }));
    const outside = (event: PointerEvent) => { if (!root.current?.contains(event.target as Node)) close(false); };
    document.addEventListener('pointerdown', outside);
    return () => document.removeEventListener('pointerdown', outside);
  }, [expanded]);
  useEffect(() => { if (expanded && !checking) requestAnimationFrame(() => { if (!menu.current?.contains(document.activeElement)) items()[0]?.focus({ preventScroll: true }); }); }, [checking]);

  function keys(event: React.KeyboardEvent) {
    const list = items(), index = list.indexOf(document.activeElement as HTMLButtonElement);
    const move = (next: number) => { event.preventDefault(); list[(next + list.length) % list.length]?.focus(); };
    if (event.key === 'Escape') { event.preventDefault(); close(); }
    else if (event.key === 'Tab') close(false);
    else if (event.key === 'ArrowDown') move(index + 1);
    else if (event.key === 'ArrowUp') move(index < 0 ? list.length - 1 : index - 1);
    else if (event.key === 'Home') move(0);
    else if (event.key === 'End') move(list.length - 1);
  }
  async function signIn(claimGuest: boolean) {
    if (busy) return;
    setBusy('sign-in'); setError('');
    try {
      if (!await signInAvailable(false)) throw Error('sign_in_unavailable');
      await startProductSignIn(false, currentCustomerScreen(), false, claimGuest);
    } catch { setError('Sign-in is unavailable right now. Please try again.'); setBusy(''); }
  }
  async function signOut() {
    if (busy) return;
    ++check.current; setEmail(null); setChecking(false); setBusy('sign-out'); setError('');
    try {
      // Staff first: a failure leaves both sign-ins in place for a clean retry.
      const staff = await signOutStaffIfSignedIn();
      const result = await signOutCustomer();
      onSession('signed-out'); close(false); signedOut(); if (!followOnesaLogout(result)) followOnesaLogout(staff);
    } catch { setError('Sign-out could not be confirmed. Check your connection and try again.'); }
    finally { setBusy(''); }
  }
  async function signUp() {
    if (busy) return;
    setBusy('sign-up'); setError('');
    try {
      const entry = await accountEntryAvailability(false);
      if (!entry.signIn) throw Error('sign_up_unavailable');
      // PasoFi's own sign-up makes the account that Sign in accepts. The central
      // registration is only for a service without it.
      if (entry.signup) { await startProductSignIn(false, currentCustomerScreen(), false, false, true); return; }
      rememberRegistration();
      location.assign(registrationUrl('user'));
    } catch { setError('Registration is unavailable right now. Please try again.'); setBusy(''); }
  }
  const go = (run: (button: HTMLButtonElement) => void) => (button: HTMLButtonElement) => { close(false); run(trigger.current ?? button); };
  const voucher: Item = { label: vouchers === false ? 'Vouchers paused' : 'Redeem a voucher', icon: 'ticket', run: go(button => open('voucher', button)), disabled: vouchers !== true };
  const groups: Item[][] = session === 'member' ? [
    [{ label: 'My bundles & usage', icon: 'clock', run: go(button => open('access', button)) },
      { label: 'My WiFi', icon: 'wifi', run: go(button => open('wifi', button)) },
      { label: 'History & receipts', icon: 'history', run: go(button => open('history', button)) }, voucher,
      { label: 'Account & devices', icon: 'user', run: go(button => open('recovery', button)) }],
    [{ label: 'Help', icon: 'help', run: go(help) }],
    [{ label: busy === 'sign-out' ? 'Signing out…' : 'Sign out', icon: 'logout', run: () => void signOut(), tone: 'danger', disabled: !!busy }],
  ] : session === 'guest' ? [
    [{ label: busy === 'sign-in' ? 'Opening sign-in…' : 'Sign in and keep purchases', icon: 'login', run: () => void signIn(true), tone: 'primary', disabled: !!busy }],
    [{ label: 'My bundles & usage', icon: 'clock', run: go(button => open('access', button)) }, voucher,
      { label: 'Save recovery details', icon: 'shield', run: go(button => open('recovery', button)) }],
    [{ label: 'Help', icon: 'help', run: go(help) },
      { label: 'Remove purchases from this browser…', icon: 'logout', run: go(button => open('recovery', button)), tone: 'danger' }],
  ] : [
    [{ label: busy === 'sign-in' ? 'Opening sign-in…' : 'Sign in', icon: 'login', run: () => void signIn(false), tone: 'primary', disabled: !!busy },
      { label: busy === 'sign-up' ? 'Opening registration…' : 'Sign up', icon: 'user', run: () => void signUp(), disabled: !!busy },
      // Staff accounts are separate from customer accounts, so staff need their own way in.
      { label: 'Staff sign-in', icon: 'briefcase', run: go(staff), disabled: !!busy }],
    [voucher, { label: 'Check usage', icon: 'clock', run: go(button => open('access', button)) },
      { label: 'Recover earlier purchases', icon: 'shield', run: go(recover) }],
    [{ label: 'Help', icon: 'help', run: go(help) }],
  ];
  // Signed-out visitors see Sign in, Sign up and Staff sign-in straight away, with no status line above them.
  const status = checking ? 'Checking your account…' : session === 'member' ? 'Signed in' : session === 'guest' ? 'Not signed in' : null;
  const detail = checking ? '' : session === 'member' ? email ?? 'Your PasoFi account' : session === 'guest' ? 'Your purchases are saved in this browser' : '';

  return <div className="pf-account" ref={root} onKeyDown={expanded ? keys : undefined} data-sentry-block="">
    <button ref={trigger} type="button" className="pf-avatar-button" aria-label="Your account" aria-haspopup="menu" aria-expanded={expanded} aria-controls={expanded ? menuId : undefined} aria-current={current ? 'page' : undefined} data-session={session ?? 'unknown'} onClick={toggle}>
      <Icon name="user"/>{session === 'member' && <span className="pf-avatar-status" aria-hidden="true"/>}
    </button>
    {expanded && <div className="pf-account-menu" id={menuId} ref={menu} role="menu" aria-label="Your account" aria-busy={checking || !!busy}>
      {status && <div className="pf-account-menu-head" role="group" aria-label="Account status">
        <span className="pf-account-menu-avatar" aria-hidden="true"><Icon name="user"/></span>
        <span><strong role="status">{status}</strong>{detail && <small>{detail}</small>}</span>
      </div>}
      {!checking && groups.map((group, index) => <div key={index} className="pf-account-menu-group" role="group">
        {group.map(item => <button key={item.label} type="button" role="menuitem" className={item.tone ? `is-${item.tone}` : undefined} disabled={item.disabled} onClick={event => item.run(event.currentTarget)}>
          <Icon name={item.icon}/><span>{item.label}</span>
        </button>)}
      </div>)}
      {error && <div role="group" aria-label="Account message"><p className="pf-account-menu-error" role="alert">{error}</p></div>}
    </div>}
  </div>;
}
