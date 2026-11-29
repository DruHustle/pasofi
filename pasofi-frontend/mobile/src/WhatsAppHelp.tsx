import { useEffect, useRef, useState, type MouseEvent } from 'react';
import { Capacitor } from '@capacitor/core';
import { Browser } from '@capacitor/browser';
import { pasofiContact } from './support-contact';
import WhatsAppLink from './WhatsAppLink';

export default function WhatsAppHelp() {
  const mounted = useRef(false), request = useRef(0);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; request.current++; };
  }, []);

  function openChat(event: MouseEvent<HTMLAnchorElement>) {
    if (!Capacitor.isNativePlatform()) return;
    event.preventDefault();
    const current = ++request.current;
    setFailed(false);
    void Browser.open({ url: pasofiContact.whatsappUrl }).catch(() => {
      if (mounted.current && request.current === current) setFailed(true);
    });
  }

  return <div className="mobile-whatsapp-help">
    <WhatsAppLink label="Chat on WhatsApp" className="mobile-secondary" onClick={openChat}/>
    {failed && <p role="status">WhatsApp could not be opened. Please try again.</p>}
  </div>;
}
