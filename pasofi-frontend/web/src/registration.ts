import { api, hotspotPortal } from './api';
import { guestHoldsPurchases } from './guest-purchases';
import { openExistingKey } from './purchase-notes';
import { signInPageReachable, SignInNeedsInternetError } from './signin-reachability';

const storageKey = 'pasofi.registration';
export const staffEntry = '/admin';
/** Agents type or are told the address in many ways. A phone keyboard starts it with a capital, and adds a slash at the end. */
const staffAddress = /^\/(?:admin|staff|agents?)\/?$/i;
export function correctStaffAddress() {
  if (hotspotPortal || location.pathname === staffEntry || !staffAddress.test(location.pathname)) return;
  history.replaceState(history.state, '', staffEntry + location.search + location.hash);
}
const hotspotScreens = ['/connect', '/connect#bundles', '/connect#voucher'];
export const registrationUrl = (audience:'user'|'admin') =>
  'https://account.onesa.eu/register?audience='+audience+'&product=pasofi&platform=web'+
  (hotspotPortal && audience === 'user' ? '&entry=pasofi-hotspot' : '');
export const requestAccessUrl = (role: 'agent' | 'administrator') =>
  'https://account.onesa.eu/access?product=pasofi&role=' + role;

type Availability = { origin: string | null; hotspotOrigin?: string; signup?: boolean };

export async function accountEntryAvailability(staff = false, signal?: AbortSignal) {
  const value = await api<Availability>(staff ? '/api/staff/onesa/availability' : '/api/onesa/availability', {signal});
  const expectedOrigin = hotspotPortal && !staff ? value.hotspotOrigin : value.origin;
  const signIn = expectedOrigin === location.origin;
  return { signIn, signup: signIn && !staff && value.signup === true };
}

export async function signInAvailable(staff = false, signal?: AbortSignal) {
  return (await accountEntryAvailability(staff, signal)).signIn;
}

export async function customerSignInAvailability(signal?: AbortSignal) {
  const value = await api<Availability>('/api/onesa/availability', {signal});
  const available = (hotspotPortal ? value.hotspotOrigin : value.origin) === location.origin;
  return { available, signup: available && value.signup === true };
}

export function currentCustomerScreen() {
  const path = location.pathname + location.hash;
  if (hotspotPortal && hotspotScreens.includes(path)) return path;
  // A bare address returns to Home rather than the account screen.
  return path === '/connect' ? '/#connect' : '/' + (location.hash || '#home');
}

/** Tells whether the customer has opened another screen since a button was pressed. The bundle in the address is not a screen. */
export function screenChanged() {
  const screen = () => location.pathname + location.hash.split('?')[0], before = screen();
  return () => screen() !== before;
}

function destination(value:string) {
  if(value===staffEntry || value==='/#staff' || value==='/#connect' || (hotspotPortal && hotspotScreens.includes(value)))return value;
  return /^\/#(?:home|usage|bundles|history|account|wifi|voucher|checkout|receipt)(?:\?bundle=[a-z][a-z0-9-]{0,39})?$/.test(value) ? value : '/#account';
}
export function rememberRegistration(staff=false) {
  const path=staff?staffEntry:currentCustomerScreen();
  try { sessionStorage.setItem(storageKey,JSON.stringify({path:destination(path),expires:Date.now()+30*60*1000})); } catch {}
}
/** Opens the sign-in page. False when the customer went elsewhere first; nothing is opened then. */
export async function startProductSignIn(staff:boolean,returnTo:string|(()=>string),reauthenticate=false,claimGuest=false, signup=false, left=()=>false) {
  if(staff)sessionStorage.removeItem('pasofi-onesa-customer');
  // The marker shows whether anything was bought, in any tab, since this check began.
  const checking='checking:'+Date.now()+'.'+Math.random();
  if(claimGuest)try { localStorage.setItem(openExistingKey,checking); } catch { /* The return page asks instead. */ }
  const [reachable,openExisting]=await Promise.all([staff || signInPageReachable(), claimGuest && guestHoldsPurchases().then(holds=>!holds)]);
  const cancelled=()=>{
    if(!left())return false;
    try { if(localStorage.getItem(openExistingKey)===checking)localStorage.removeItem(openExistingKey); } catch { /* Nothing was noted. */ }
    return true;
  };
  if(cancelled())return false;
  if(!reachable)throw new SignInNeedsInternetError();
  // Another bundle can be chosen on the same screen until the page is left; the customer returns to that one.
  const address=()=>typeof returnTo==='function' ? returnTo() : returnTo;
  let asked:string, flow:{authorizationUrl:string;expiresIn?:number};
  do {
    asked=address();
    flow=await api(staff?'/api/staff/onesa/start':'/api/onesa/start',{
      method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify(staff ? (reauthenticate ? {reauthenticate:true} : {}) : {
        // Without a known guest the service looks for one itself, so nothing is dropped unasked.
        returnTo:asked, ...(claimGuest ? {claimGuest:true} : {leaveGuest:false}), ...(signup ? {signup:true} : {}),
      }),
    });
    if(cancelled())return false;
  } while(address()!==asked);
  const target=new URL(flow.authorizationUrl);
  if(target.protocol!=='https:' || target.username || target.password)throw Error('Invalid sign-in destination');
  if(hotspotPortal && !staff &&
    (target.origin !== 'https://auth.onesa.eu' || target.pathname !== '/authorize' || target.hash)) {
    throw Error('Invalid hotspot sign-in destination');
  }
  if (hotspotPortal && !staff && reauthenticate) target.searchParams.set('prompt', 'login');
  const state = target.searchParams.get('state');
  if (!hotspotPortal && state && /^[A-Za-z0-9_-]{43}$/.test(state)) {
    // Staff and customer sign-ins allow 15 minutes; an older service still answers with 5.
    const expiresIn = flow.expiresIn === 900 ? flow.expiresIn : 300;
    sessionStorage.setItem('pasofi-onesa-flow:' + state, JSON.stringify({
      staff, returnTo: staff ? staffEntry : destination(asked), expires: Date.now() + expiresIn * 1000,
    }));
  }
  // A guest with nothing left to use opens an account that already exists without
  // being asked. Without this note the return page asks first, and a purchase
  // in any tab removes it.
  try {
    if(openExisting && state && localStorage.getItem(openExistingKey)===checking)localStorage.setItem(openExistingKey,state);
    else if(!staff)localStorage.removeItem(openExistingKey);
  } catch { /* The return page asks instead. */ }
  // Older callback assets can still complete a customer sign-in during rollout.
  if(!staff && !hotspotPortal)sessionStorage.setItem('pasofi-onesa-customer','1');
  location.assign(target.href);
  return true;
}
export function resumeRegistration() {
  if(location.pathname!=='/' || location.search!=='?registration=complete')return;
  let path=hotspotPortal ? '/connect' : '/#account', valid=false;
  try {
    const raw=sessionStorage.getItem(storageKey);
    sessionStorage.removeItem(storageKey);
    if(raw){
      const pending=JSON.parse(raw);
      const now=Date.now();
      if(typeof pending?.path==='string' && Number.isFinite(pending.expires) &&
          pending.expires>=now && pending.expires<=now+30*60*1000){
        path=destination(pending.path);
        valid=true;
      }
    }
  } catch { /* Blocked browser storage cannot authorize a registration return. */ }
  // A registration-complete query is not proof of account access. Always remove
  // it, even when the browser has no pending receipt or its receipt expired.
  history.replaceState(null,'',path);
  if(!valid)return;
  const staff=path===staffEntry || path==='/#staff';
  void signInAvailable(staff)
    .then(async available=>{if(available)await startProductSignIn(staff,path);})
    .catch(()=>{}); // The restored screen retains its ordinary sign-in and retry controls.
}
