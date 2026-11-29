import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Capacitor } from '@capacitor/core';
import { Browser } from '@capacitor/browser';
import { Clipboard } from '@capacitor/clipboard';
import { hotspots, type Hotspot } from './hotspot-locations';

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
  const mounted = useRef(false), copyRequest = useRef(0), directionsRequest = useRef(0);
  const [copyResult, setCopyResult] = useState<{ kind: 'copied' | 'manual' } | null>(null);
  const [directionsFailed, setDirectionsFailed] = useState(false);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; copyRequest.current++; directionsRequest.current++; };
  }, []);
  // Keep expanded feedback inside the map, including a selected manual-copy field.
  useLayoutEffect(() => { updateLayout?.(); });
  useLayoutEffect(() => { if (focusHeading) heading.current?.focus({ preventScroll: true }); }, [focusHeading]);
  useLayoutEffect(() => {
    if (copyResult?.kind === 'manual' && copyInput.current?.isConnected && isActive?.() !== false) {
      copyInput.current.focus({ preventScroll: true });
      copyInput.current.select();
      revealLocationControl(copyInput.current);
    }
  }, [copyResult, isActive]);

  function directions(event: { preventDefault: () => void }) {
    if (!Capacitor.isNativePlatform()) return;
    event.preventDefault();
    const request = ++directionsRequest.current;
    setDirectionsFailed(false);
    void Browser.open({ url: hotspot.url }).catch(() => {
      if (mounted.current && request === directionsRequest.current && isActive?.() !== false) setDirectionsFailed(true);
    });
  }

  async function copy() {
    const request = ++copyRequest.current;
    setCopyResult(null);
    try {
      await Clipboard.write({ string: hotspot.address ?? hotspot.url });
      if (mounted.current && request === copyRequest.current && isActive?.() !== false) setCopyResult({ kind: 'copied' });
    } catch {
      if (mounted.current && request === copyRequest.current && isActive?.() !== false) setCopyResult({ kind: 'manual' });
    }
  }

  return <div className="mobile-location-details">
    <h2 ref={heading} tabIndex={-1}>{hotspot.name}</h2>
    <p>{hotspot.address ?? hotspot.description}</p>
    <div className="mobile-location-actions">
      <a href={hotspot.url} target="_blank" rel="noopener noreferrer" aria-label={`Directions to ${hotspot.name}`} onClick={directions}>Get directions</a>
      <button type="button" onClick={() => void copy()} aria-label={`${hotspot.address ? 'Copy address' : 'Copy map link'} for ${hotspot.name}`}>{hotspot.address ? 'Copy address' : 'Copy map link'}</button>
    </div>
    {copyResult?.kind === 'copied' && <p role="status">{hotspot.address ? 'Address copied.' : 'Map link copied.'}</p>}
    {copyResult?.kind === 'manual' && <label className="mobile-location-copy">{hotspot.address ? 'Copy this address' : 'Copy this map link'}<input readOnly value={hotspot.address ?? hotspot.url} aria-label={`${hotspot.address ? 'Address' : 'Map link'} for ${hotspot.name}`} ref={copyInput} onFocus={event => event.currentTarget.select()}/><span>Copy could not complete. Select the text above and copy it.</span></label>}
    {directionsFailed && <p role="status">Directions could not be opened. Please try again.</p>}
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
