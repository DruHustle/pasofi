import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Capacitor } from '@capacitor/core';
import { Browser } from '@capacitor/browser';
import { Clipboard } from '@capacitor/clipboard';
import { hotspots, type Hotspot } from './hotspot-locations';
import { pasofiContact } from './support-contact';
import Icon from './Icon';
import WhatsAppLink from './WhatsAppLink';
import googleMapsPin from './assets/google-maps-pin.webp?no-inline';

type Props = {
  hotspot: Hotspot;
  isActive?: () => boolean;
  updateLayout?: () => void;
  focusHeading?: boolean;
};

export function revealLocationControl(control: HTMLElement) {
  const scroller = control.closest<HTMLElement>('.leaflet-popup-content');
  if (!scroller) { control.scrollIntoView({ block: 'nearest', inline: 'nearest' }); return; }
  // Scroll only popup content: ancestor scrolling would compete with Leaflet's auto-pan.
  const bounds = control.getBoundingClientRect(), viewport = scroller.getBoundingClientRect();
  // Round outward so fractional layout edges are fully revealed after scrolling.
  if (bounds.top < viewport.top) scroller.scrollTop = Math.floor(scroller.scrollTop + bounds.top - viewport.top);
  else if (bounds.bottom > viewport.bottom) scroller.scrollTop = Math.ceil(scroller.scrollTop + bounds.bottom - viewport.bottom);
}

export function MobileLocationDetails({ hotspot, isActive, updateLayout, focusHeading }: Props) {
  const heading = useRef<HTMLHeadingElement>(null), copyInput = useRef<HTMLInputElement>(null);
  const copyStatus = useRef<HTMLParagraphElement>(null);
  const mounted = useRef(false), copyRequest = useRef(0), browserRequest = useRef(0);
  const [copyResult, setCopyResult] = useState<'copying' | 'copied' | 'manual' | null>(null);
  const [browserFailure, setBrowserFailure] = useState<'directions' | 'whatsapp' | null>(null);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; copyRequest.current++; browserRequest.current++; };
  }, []);
  // Keep expanded feedback inside the map, including a selected manual-copy field.
  useLayoutEffect(() => { updateLayout?.(); });
  useLayoutEffect(() => { if (focusHeading) heading.current?.focus({ preventScroll: true }); }, [focusHeading]);
  useLayoutEffect(() => {
    if (isActive?.() === false) return;
    if (copyResult === 'manual' && copyInput.current?.isConnected) {
      copyInput.current.focus({ preventScroll: true });
      copyInput.current.select();
      revealLocationControl(copyInput.current);
    } else if (copyStatus.current?.isConnected) {
      revealLocationControl(copyStatus.current);
    }
  }, [copyResult, isActive]);

  function openExternal(event: { preventDefault: () => void }, url: string, action: 'directions' | 'whatsapp') {
    if (!Capacitor.isNativePlatform()) return;
    event.preventDefault();
    const request = ++browserRequest.current;
    setBrowserFailure(null);
    void Browser.open({ url }).catch(() => {
      if (mounted.current && request === browserRequest.current && isActive?.() !== false) setBrowserFailure(action);
    });
  }

  async function copy() {
    if (copyResult === 'copying') return;
    const request = ++copyRequest.current;
    setCopyResult('copying');
    let deadline: number | undefined;
    try {
      await Promise.race([
        Clipboard.write({ string: hotspot.address ?? hotspot.url }),
        new Promise<never>((_, reject) => {
          deadline = window.setTimeout(() => reject(new Error('Clipboard response timed out')), 4_000);
        }),
      ]);
      if (mounted.current && request === copyRequest.current && isActive?.() !== false) setCopyResult('copied');
    } catch {
      if (mounted.current && request === copyRequest.current && isActive?.() !== false) setCopyResult('manual');
    } finally {
      window.clearTimeout(deadline);
    }
  }

  return <div className="mobile-location-details">
    <h2 ref={heading} tabIndex={-1}>{hotspot.name}</h2>
    <div className="mobile-location-actions">
      <WhatsAppLink className="mobile-location-contact" onClick={event => openExternal(event, pasofiContact.whatsappUrl, 'whatsapp')}/>
      <button type="button" aria-disabled={copyResult === 'copying' || undefined} onClick={() => void copy()} aria-label={`Copy Address for ${hotspot.name}${hotspot.address ? '' : ' (map link)'}`}><Icon name="copy"/><span>Copy Address</span></button>
      <a href={hotspot.url} target="_blank" rel="noopener noreferrer" aria-label={`Get Directions to ${hotspot.name}`} onClick={event => openExternal(event, hotspot.url, 'directions')}><img src={googleMapsPin} alt="" aria-hidden="true" width="16" height="16" draggable={false}/><span>Get Directions</span></a>
    </div>
    {copyResult === 'copying' && <p ref={copyStatus} role="status">Copying…</p>}
    {copyResult === 'copied' && <p ref={copyStatus} role="status">{hotspot.address ? 'Address copied.' : 'Map link copied.'}</p>}
    {copyResult === 'manual' && <label className="mobile-location-copy">{hotspot.address ? 'Copy this address' : 'Copy this map link'}<input readOnly value={hotspot.address ?? hotspot.url} aria-label={`${hotspot.address ? 'Address' : 'Map link'} for ${hotspot.name}`} ref={copyInput} onFocus={event => event.currentTarget.select()}/><span>Copy could not complete. Select the text above and copy it.</span></label>}
    {browserFailure && <p role="status">{browserFailure === 'directions' ? 'Directions' : 'WhatsApp'} could not be opened. Please try again.</p>}
  </div>;
}

// Only a failed map module needs a selector; one place is shown at a time.
export function MobileMapFallback() {
  const [name, setName] = useState('');
  const hotspot = hotspots.find(value => value.name === name);
  return <div className="mobile-map-fallback">
    <p role="status">The map could not load. Choose a location for its details and directions.</p>
    <label>Location<select value={name} onChange={event => setName(event.target.value)}>
      <option value="">Choose a location</option>
      {hotspots.map(value => <option key={value.name} value={value.name}>{value.name}</option>)}
    </select></label>
    {hotspot && <MobileLocationDetails key={hotspot.name} hotspot={hotspot}/>}
  </div>;
}
