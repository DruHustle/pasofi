import { useEffect, useRef, useState } from 'react';
import { divIcon, latLngBounds, map, marker, tileLayer } from 'leaflet';
import { hotspots } from './hotspot-locations';
import Icon from './Icon';
import 'leaflet/dist/leaflet.css';

export default function HotspotMap() {
  const container = useRef<HTMLDivElement>(null);
  const activeMap = useRef<ReturnType<typeof map> | null>(null);
  const pins = useRef<Record<string, ReturnType<typeof marker>>>({});
  const manualCopy = useRef<HTMLInputElement>(null);
  const [tilesUnavailable, setTilesUnavailable] = useState(false);
  const [copyResult, setCopyResult] = useState<{ name: string; message: string; manualValue?: string } | null>(null);

  function showLocation(name: string) {
    const pin = pins.current[name];
    if (!pin || !activeMap.current) return;
    activeMap.current.setView(pin.getLatLng(), 15, { animate: false });
    pin.openPopup();
    container.current?.scrollIntoView({ block: 'nearest' });
    pin.getElement()?.focus({ preventScroll: true });
  }

  async function copyLocation(hotspot: typeof hotspots[number]) {
    const label = hotspot.address ? 'Address' : 'Map link';
    const value = hotspot.address ?? hotspot.url;
    try {
      await navigator.clipboard.writeText(value);
      setCopyResult({ name: hotspot.name, message: `${label} copied for ${hotspot.name}.` });
    } catch {
      setCopyResult({ name: hotspot.name, message: `Copy is unavailable. Select the ${label.toLowerCase()} below and copy it.`, manualValue: value });
    }
  }

  useEffect(() => {
    if (copyResult?.manualValue) {
      manualCopy.current?.focus();
      manualCopy.current?.select();
    }
  }, [copyResult]);

  useEffect(() => {
    if (!container.current) return;

    const hotspotMap = map(container.current, { maxZoom: 19, scrollWheelZoom: false });
    activeMap.current = hotspotMap;
    hotspotMap.attributionControl.setPrefix(false);
    const tiles = tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
      attribution: '© <a href="https://www.openstreetmap.org/copyright">OpenStreetMap contributors</a>',
      referrerPolicy: 'strict-origin',
    });
    let hasLoadedTile = false;
    tiles.on('tileload', () => {
      hasLoadedTile = true;
      setTilesUnavailable(false);
    });
    tiles.on('load', () => setTilesUnavailable(!hasLoadedTile));
    tiles.addTo(hotspotMap);

    const pin = divIcon({ className: 'pasofi-map-marker', iconSize: [40, 40], iconAnchor: [20, 37], popupAnchor: [0, -34] });
    for (const hotspot of hotspots) {
      const popup = document.createElement('div');
      popup.className = 'pasofi-map-popup';
      const name = document.createElement('strong');
      name.textContent = hotspot.name;
      const description = document.createElement('p');
      description.textContent = hotspot.address ?? hotspot.description ?? '';
      const link = document.createElement('a');
      link.href = hotspot.url;
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      link.textContent = 'Open in Google Maps';
      popup.append(name, description, link);
      const location = marker(hotspot.position, { icon: pin, title: hotspot.name });
      location.addTo(hotspotMap).bindPopup(popup);
      location.getElement()?.setAttribute('aria-label', hotspot.name);
      pins.current[hotspot.name] = location;
    }
    hotspotMap.fitBounds(latLngBounds(hotspots.map(hotspot => hotspot.position)), { padding: [40, 40], maxZoom: 16 });

    return () => {
      tiles.off();
      hotspotMap.remove();
      activeMap.current = null;
      pins.current = {};
    };
  }, []);

  return <>
    <p className="pasofi-locations-intro">Choose a location to view its map pin. Ask the local agent about opening hours and current Wi-Fi availability.</p>
    <div id="pasofi-hotspot-map" ref={container} className="pasofi-map-canvas" role="region" aria-label="Hotspot map"/>
    {tilesUnavailable && <p className="pasofi-map-tile-status" role="status">Map background is unavailable. The location details and Google Maps directions below are still available.</p>}
    <ul className="pasofi-location-list" aria-label="PasoFi locations">{hotspots.map(hotspot => <li key={hotspot.name}>
      <h3><button type="button" aria-label={`Show ${hotspot.name} on map`} aria-controls="pasofi-hotspot-map" onClick={() => showLocation(hotspot.name)}><Icon name="location"/><span>{hotspot.name}</span><Icon name="arrow"/></button></h3>
      <p>{hotspot.address ?? hotspot.description}</p>
      <div className="pasofi-location-actions">
        <a href={hotspot.url} target="_blank" rel="noopener noreferrer" aria-label={`Directions to ${hotspot.name} in Google Maps`}>Google Maps directions</a>
        <button type="button" aria-label={`Copy ${hotspot.address ? 'address' : 'map link'} for ${hotspot.name}`} onClick={() => void copyLocation(hotspot)}>Copy {hotspot.address ? 'address' : 'map link'}</button>
      </div>
      {copyResult?.name === hotspot.name && <div className="pasofi-location-copy-result">
        <p role="status">{copyResult.message}</p>
        {copyResult.manualValue && <input ref={manualCopy} readOnly aria-label={`${hotspot.name} ${hotspot.address ? 'address' : 'map link'}`} value={copyResult.manualValue} onFocus={event => event.currentTarget.select()}/>}
      </div>}
    </li>)}</ul>
  </>;
}
