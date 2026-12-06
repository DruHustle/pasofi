import {useState} from 'react';
import {App} from '@capacitor/app';
import {Browser} from '@capacitor/browser';
import {Capacitor} from '@capacitor/core';
import type {CustomerTab} from './CustomerAccess';
import {nativePlatform} from './native-oidc-ui';
import {isCustomerDestination, type NativeRegistration} from './native-oidc';
import {api} from './api';

const returnUrl='com.onesa.pasofi.identity://login/registered';
const key='pasofi.native.registration';

export async function watchRegistrationReturn(onReturn:(tab:CustomerTab)=>void) {
  if(!nativePlatform() || !Capacitor.isPluginAvailable('App'))return ()=>{};
  let active=true;
  async function receive(url:string) {
    if(!active || url!==returnUrl)return;
    try {
      const raw=localStorage.getItem(key);
      localStorage.removeItem(key);
      if(!raw)return;
      const pending=JSON.parse(raw);
      if(!isCustomerDestination(pending.tab) || !Number.isFinite(pending.expires) || pending.expires<Date.now())return;
      await Browser.close().catch(()=>{});
      if(active)onReturn(pending.tab);
    } catch {}
  }
  const listener=await App.addListener('appUrlOpen',event=>{void receive(event.url);});
  try {
    const launch=await App.getLaunchUrl();
    if(launch)void receive(launch.url);
  } catch { active=false;await listener.remove().catch(()=>{});return ()=>{}; }
  return ()=>{active=false;void listener.remove();};
}

export default function RegistrationLink({tab,onOwnSignUp}:{tab:CustomerTab;onOwnSignUp?:()=>void}) {
  const platform=nativePlatform();
  const [failed,setFailed]=useState(false);
  const href='https://account.onesa.eu/register?audience=user&product=pasofi&platform='+(platform??'web');
  async function open() {
    setFailed(false);
    if(onOwnSignUp) {
      // PasoFi's own login creates accounts on its own sign-in page; only the
      // earlier shared login registers on the Onesa account site.
      let native:NativeRegistration|undefined;
      try { native=(await api<{native?:NativeRegistration}>('/api/onesa/availability')).native; }
      catch { setFailed(true); return; }
      if(native?.connection){onOwnSignUp();return;}
    }
    try {
      localStorage.setItem(key,JSON.stringify({tab,expires:Date.now()+30*60*1000}));
      await Browser.open({url:href});
    } catch {setFailed(true);}
  }
  return <><a href={href} onClick={event=>{
    if(!platform)return;
    event.preventDefault();
    void open();
  }}>Sign up</a>{failed&&<span role="status">Sign-up could not open. Please try again.</span>}</>;
}

export function AccountClosureLink() {
  const [failed, setFailed] = useState(false);
  const href = 'https://account.onesa.eu/account/closure';
  return <>
    <a href={href} target="_blank" rel="noopener noreferrer" onClick={event => {
      if (!nativePlatform()) return;
      event.preventDefault();
      setFailed(false);
      void Browser.open({url: href}).catch(() => setFailed(true));
    }}>Delete account</a>
    {failed && <span role="status">The account closure page could not open. Please try again.</span>}
  </>;
}
