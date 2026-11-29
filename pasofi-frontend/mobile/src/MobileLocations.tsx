import { Component, lazy, Suspense, useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { Capacitor } from '@capacitor/core';
import { Browser } from '@capacitor/browser';
import { Clipboard } from '@capacitor/clipboard';
import { hotspots, type Hotspot } from './hotspot-locations';
import type { DirectionsHandler, MapSelection } from './MobileHotspotMap';
import Icon from './Icon';

const HotspotMap = lazy(() => import('./MobileHotspotMap'));
class MapBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  render() { return this.state.failed ? <p className="mobile-map-status" role="status">The map could not load. Use the location details below for directions.</p> : this.props.children; }
}

export default function MobileLocations() {
  const [failedLocation, setFailedLocation] = useState<string | null>(null);
  const [copiedLocation, setCopiedLocation] = useState<string | null>(null), [manualCopy, setManualCopy] = useState<{ name: string } | null>(null);
  const [selection, setSelection] = useState<MapSelection>({ name: null, request: 0 });
  const mapSection = useRef<HTMLDivElement>(null), copyInput = useRef<HTMLInputElement>(null);
  useEffect(() => { if (manualCopy) { copyInput.current?.focus({ preventScroll: true }); copyInput.current?.select(); } }, [manualCopy]);
  const directions = useCallback<DirectionsHandler>((event, hotspot) => {
    if (!Capacitor.isNativePlatform()) return;
    event.preventDefault(); setFailedLocation(null);
    void Browser.open({ url: hotspot.url }).catch(() => setFailedLocation(hotspot.name));
  }, []);
  function showOnMap(name: string | null) {
    setSelection(previous => ({ name, request: previous.request + 1 }));
    mapSection.current?.scrollIntoView({ block: 'center', behavior: 'instant' });
  }
  async function copy(hotspot: Hotspot) {
    setCopiedLocation(null); setManualCopy(null);
    try { await Clipboard.write({ string: hotspot.address ?? hotspot.url }); setCopiedLocation(hotspot.name); }
    catch { setManualCopy({ name: hotspot.name }); }
  }
  return <section className="mobile-locations" aria-labelledby="mobile-locations-heading">
    <div className="mobile-page-heading"><h1 id="mobile-locations-heading" tabIndex={-1}>Hotspot locations</h1></div>
    <p>Choose a pin for directions. Ask the local agent about opening hours and current Wi-Fi availability.</p>
    <div className="mobile-location-map" ref={mapSection}>
      <MapBoundary><Suspense fallback={<p className="mobile-map-status" role="status">Loading hotspot map…</p>}><HotspotMap selection={selection} directions={directions} /></Suspense></MapBoundary>
      <button className="pf-text-link" onClick={() => showOnMap(null)}>Show all locations</button>
    </div>
    <ul className="mobile-location-list" aria-label="PasoFi locations">{hotspots.map(hotspot => <li key={hotspot.name}>
      <span className="mobile-location-icon"><Icon name="pin" /></span>
      <div><h2>{hotspot.name}</h2><p>{hotspot.description}</p>
        <div className="mobile-location-actions">
          <button className="pf-text-link" onClick={() => showOnMap(hotspot.name)} aria-label={`Show ${hotspot.name} on map`}>Show on map</button>
          <a className="pf-text-link" href={hotspot.url} target="_blank" rel="noopener noreferrer" aria-label={`Directions to ${hotspot.name}`} onClick={event => directions(event, hotspot)}>Google Maps directions <Icon name="arrow" /></a>
          <button className="mobile-secondary" onClick={() => void copy(hotspot)} aria-label={`${hotspot.address ? 'Copy address' : 'Copy map link'} for ${hotspot.name}`}>{hotspot.address ? 'Copy address' : 'Copy map link'}</button>
        </div>
        {copiedLocation === hotspot.name && <p role="status">{hotspot.address ? 'Address copied.' : 'Map link copied.'}</p>}
        {manualCopy?.name === hotspot.name && <label className="mobile-location-copy">{hotspot.address ? 'Copy this address' : 'Copy this map link'}<input readOnly value={hotspot.address ?? hotspot.url} aria-label={`${hotspot.address ? 'Address' : 'Map link'} for ${hotspot.name}`} ref={copyInput} /><span>Copy could not complete. Select the text above and copy it.</span></label>}
        {failedLocation === hotspot.name && <p role="status">Directions could not be opened. Please try again.</p>}
      </div>
    </li>)}</ul>
  </section>;
}
