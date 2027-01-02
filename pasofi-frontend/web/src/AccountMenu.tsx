import { useEffect, useId, useRef, useState } from 'react';
import { ApiError, hotspotPortal } from './api';
import type { CustomerTab } from './CustomerAccess';
import Icon, { type IconName } from './Icon';
import { guestSharesCode } from './guest-purchases';
import { followOnesaLogout } from './onesa-browser-logout';
import { signOutStaffIfSignedIn, StaffRequestOpenError } from './staff-sign-out';
import { roleNames, useStaffHere } from './staff-here';
import { accountEntryAvailability, currentCustomerScreen, screenChanged, startProductSignIn } from './registration';
import { signInProblem } from './signin-reachability';
import { usePageRestored } from './page-restored';
import { accountKnown, onCustomerProfileCleared, onSessionChange, peekCustomerSession, signOutCustomer, type CustomerSessionStatus } from './session';
import { stopStorefrontReplay } from './storefront-replay';

type Props = {
  session: CustomerSessionStatus | null;
  onSession: (status: CustomerSessionStatus) => void;
  current: boolean;
  open: (tab: CustomerTab, button: HTMLButtonElement) => void;
  help: (button: HTMLButtonElement) => void;
  staffWorkspace: (button: HTMLButtonElement) => void;
  signedOut: () => void;
};
type Item = { label: string; icon: IconName; run: (button: HTMLButtonElement) => void; tone?: 'primary' | 'danger'; disabled?: boolean };

export default function AccountMenu({ session, onSession, current, open, help, staffWorkspace, signedOut }: Props) {
  const staffHere = useStaffHere();
  const [expanded, setExpanded] = useState(false), [checking, setChecking] = useState(false);
  const [email, setEmail] = useState<string | null>(null);
  const [busy, setBusy] = useState<'' | 'enter' | 'sign-out'>(''), [error, setError] = useState('');
  usePageRestored(() => { setBusy(''); setError(''); });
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
  // One entry for new and returning customers, as on the Account screen.
  async function enter() {
    if (busy) return;
    setBusy('enter'); setError('');
    const left = screenChanged(), shares = session === 'guest' && !accountKnown() && sharesCode();
    try {
      const entry = await accountEntryAvailability(false);
      if (!entry.signIn) throw Error('sign_in_unavailable');
      // Without its own sign-up, the service registers new customers elsewhere; the Account screen links there.
      if (!entry.signup && !accountKnown() && !hotspotPortal) { setBusy(''); close(false); open('recovery', trigger.current!); return; }
      // A code that other phones use ends with the sign-up. The Account screen says so beside its button.
      if (entry.signup && !accountKnown() && await shares && !left()) { setBusy(''); close(false); open('recovery', trigger.current!); return; }
      if (!await startProductSignIn(false, currentCustomerScreen, false, session === 'guest', entry.signup && !accountKnown(), left)) setBusy('');
    } catch (problem) { setError(signInProblem(problem, 'Sign-up and sign-in are unavailable right now. Try again.', session === 'guest')); setBusy(''); }
  }
  /** On a slow line nobody waits long for a word that only some need. */
  async function sharesCode() {
    const controller = new AbortController(), timer = setTimeout(() => controller.abort(), 4_000);
    try { return await guestSharesCode(controller.signal); } finally { clearTimeout(timer); }
  }
  async function signOut() {
    if (busy) return;
    ++check.current; setEmail(null); setChecking(false); setBusy('sign-out'); setError('');
    try {
      // Staff first: a failure leaves both sign-ins in place for a clean retry.
      const staff = await signOutStaffIfSignedIn();
      const result = await signOutCustomer();
      onSession('signed-out'); close(false); signedOut(); if (!followOnesaLogout(result)) followOnesaLogout(staff);
    } catch (problem) {
      if (problem instanceof StaffRequestOpenError) { setEmail(knownEmail.current); setError(problem.message); }
      else setError('Sign-out could not be confirmed. Check your connection and try again.');
    }
    finally { setBusy(''); }
  }
  const go = (run: (button: HTMLButtonElement) => void) => (button: HTMLButtonElement) => { close(false); run(trigger.current ?? button); };
  // Signed-in staff are not offered a customer's sign-up. Signing out stays in the
  // workspace, which first warns about a sale or stock request still without an answer.
  const staff = session !== 'member' && staffHere?.state === 'signed-in' ? staffHere : null;
  // Purchases are under History and vouchers on Home, so this menu does not repeat them.
  const groups: Item[][] = staff ? [
    [{ label: 'Staff workspace', icon: 'user', run: go(staffWorkspace), tone: 'primary' }],
    [{ label: 'Help', icon: 'help', run: go(help) }],
  ] : session === 'member' ? [
    [{ label: 'My bundles & usage', icon: 'clock', run: go(button => open('access', button)) },
      { label: 'Account', icon: 'user', run: go(button => open('recovery', button)) }],
    [{ label: 'Help', icon: 'help', run: go(help) }],
    [{ label: busy === 'sign-out' ? 'Signing out…' : 'Sign out', icon: 'logout', run: () => void signOut(), tone: 'danger', disabled: !!busy }],
  ] : [
    [{ label: busy === 'enter' ? 'Opening…' : 'Sign up or sign in', icon: 'login', run: () => void enter(), tone: 'primary', disabled: !!busy }],
    [{ label: session === 'guest' ? 'My bundles & usage' : 'Check usage', icon: 'clock', run: go(button => open('access', button)) }],
    [{ label: 'Help', icon: 'help', run: go(help) }],
  ];
  // Signed-out visitors see the way in straight away, with no status line above it.
  const status = staff ? 'Signed in' : checking ? 'Checking your account…' : session === 'member' ? 'Signed in' : null;
  const detail = staff ? `${staff.name}${staff.role ? ` · ${roleNames[staff.role]}` : ''}` : checking ? '' : session === 'member' ? email ?? 'Your PasoFi account' : '';

  return <div className="pf-account" ref={root} onKeyDown={expanded ? keys : undefined} data-sentry-block="">
    <button ref={trigger} type="button" className="pf-avatar-button" aria-label="Your account" aria-haspopup="menu" aria-expanded={expanded} aria-controls={expanded ? menuId : undefined} aria-current={current ? 'page' : undefined} data-session={session ?? 'unknown'} onClick={toggle}>
      <Icon name="user"/>{(session === 'member' || staff) && <span className="pf-avatar-status" aria-hidden="true"/>}
    </button>
    {expanded && <div className="pf-account-menu" id={menuId} ref={menu} role="menu" aria-label="Your account" aria-busy={checking || !!busy}>
      {status && <div className="pf-account-menu-head" role="group" aria-label="Account status">
        <span className="pf-account-menu-avatar" aria-hidden="true"><Icon name="user"/></span>
        <span><strong role="status">{status}</strong>{detail && <small>{detail}</small>}</span>
      </div>}
      {(staff || !checking) && groups.map((group, index) => <div key={index} className="pf-account-menu-group" role="group">
        {group.map(item => <button key={item.label} type="button" role="menuitem" className={item.tone ? `is-${item.tone}` : undefined} disabled={item.disabled} onClick={event => item.run(event.currentTarget)}>
          <Icon name={item.icon}/><span>{item.label}</span>
        </button>)}
      </div>)}
      {error && <div role="group" aria-label="Account message"><p className="pf-account-menu-error" role="alert">{error}</p></div>}
    </div>}
  </div>;
}
