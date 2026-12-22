import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { hotspots } from './hotspot-locations';
import Icon from './Icon';
import WhatsAppLink from './WhatsAppLink';
import { OffsiteText, offsiteLabel, offsiteLink } from './offsite-link';
import googleMapsPin from './assets/google-maps-pin.webp?no-inline';

type Props = {
  hotspot: typeof hotspots[number];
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

export function HotspotDetails({ hotspot, isActive, updateLayout, focusHeading }: Props) {
  const heading = useRef<HTMLHeadingElement>(null), manualCopy = useRef<HTMLInputElement>(null);
  const mounted = useRef(false), copyRequest = useRef(0);
  const [copyResult, setCopyResult] = useState<{ message: string; manualValue?: string } | null>(null);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; copyRequest.current++; };
  }, []);
  // Copy feedback can change a popup's height after Leaflet initially positions it.
  useLayoutEffect(() => { updateLayout?.(); });
  useLayoutEffect(() => { if (focusHeading) heading.current?.focus({ preventScroll: true }); }, [focusHeading]);
  useLayoutEffect(() => {
    if (copyResult?.manualValue && manualCopy.current?.isConnected && isActive?.() !== false) {
      manualCopy.current.focus({ preventScroll: true });
      manualCopy.current.select();
      revealLocationControl(manualCopy.current);
    }
  }, [copyResult, isActive]);

  async function copyLocation() {
    const request = ++copyRequest.current;
    const label = hotspot.address ? 'Address' : 'Map link';
    const value = hotspot.address ?? hotspot.url;
    setCopyResult(null);
    try {
      await navigator.clipboard.writeText(value);
      if (mounted.current && request === copyRequest.current && isActive?.() !== false) {
        setCopyResult({ message: `${label} copied.` });
      }
    } catch {
      if (mounted.current && request === copyRequest.current && isActive?.() !== false) {
        setCopyResult({ message: `Copy is unavailable. Select the ${label.toLowerCase()} below and copy it.`, manualValue: value });
      }
    }
  }

  return <div className="pasofi-location-details">
    <h3 ref={heading} tabIndex={-1}>{hotspot.name}</h3>
    <div className="pasofi-location-actions">
      <WhatsAppLink className="pasofi-location-contact"/>
      <button type="button" aria-label={`Copy Address for ${hotspot.name}${hotspot.address ? '' : ' (map link)'}`} onClick={() => void copyLocation()}><Icon name="copy"/><span>Copy Address</span></button>
      <a href={hotspot.url} {...offsiteLink} aria-label={offsiteLabel(`Get Directions to ${hotspot.name} in Google Maps`)}><img src={googleMapsPin} alt="" aria-hidden="true" width="16" height="16" draggable={false}/><OffsiteText>Get Directions</OffsiteText></a>
    </div>
    {copyResult && <div className="pasofi-location-copy-result">
      <p role="status">{copyResult.message}</p>
      {copyResult.manualValue && <input ref={manualCopy} readOnly aria-label={`${hotspot.name} ${hotspot.address ? 'address' : 'map link'}`} value={copyResult.manualValue} onFocus={event => event.currentTarget.select()}/>}
    </div>}
  </div>;
}

// A map-module failure still exposes one selected place, never a growing card list.
export function HotspotMapFallback() {
  const [name, setName] = useState('');
  const hotspot = hotspots.find(value => value.name === name);
  return <div className="pasofi-map-fallback">
    <p role="status">The map could not load. Choose a location for its details and directions.</p>
    <label>Location<select value={name} onChange={event => setName(event.target.value)}>
      <option value="">Choose a location</option>
      {hotspots.map(value => <option key={value.name} value={value.name}>{value.name}</option>)}
    </select></label>
    {hotspot && <HotspotDetails key={hotspot.name} hotspot={hotspot}/>}
  </div>;
}
