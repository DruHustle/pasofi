import { useEffect, useRef, useState } from 'react';
import { divIcon, latLngBounds, map, marker, tileLayer, type Map as LeafletMap, type Marker } from 'leaflet';
import { hotspots, type Hotspot } from './hotspot-locations';
import 'leaflet/dist/leaflet.css';

export type MapSelection = { name: string | null; request: number };
export type DirectionsHandler = (event: { preventDefault: () => void }, hotspot: Hotspot) => void;

export default function MobileHotspotMap({ selection, directions }: { selection: MapSelection; directions: DirectionsHandler }) {
  const container = useRef<HTMLDivElement>(null), currentMap = useRef<LeafletMap | null>(null);
  const pins = useRef(new Map<string, Marker>());
  const [tilesUnavailable, setTilesUnavailable] = useState(false);
  useEffect(() => {
    if (!container.current) return;
    const hotspotMap = map(container.current, { maxZoom: 19, scrollWheelZoom: false });
    currentMap.current = hotspotMap;
    hotspotMap.attributionControl.setPrefix(false);
    const tiles = tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
      attribution: '© <a href="https://www.openstreetmap.org/copyright">OpenStreetMap contributors</a>',
      referrerPolicy: 'strict-origin',
    });
    let hasLoadedTile = false;
    tiles.on('tileload', () => { hasLoadedTile = true; setTilesUnavailable(false); });
    tiles.on('load', () => setTilesUnavailable(!hasLoadedTile));
    tiles.addTo(hotspotMap);
    const icon = divIcon({ className: 'mobile-map-marker', iconSize: [44, 44], iconAnchor: [22, 40], popupAnchor: [0, -36] });
    for (const hotspot of hotspots) {
      const popup = document.createElement('div');
      popup.className = 'mobile-map-popup';
      const name = document.createElement('strong'); name.textContent = hotspot.name;
      const address = document.createElement('p'); address.textContent = hotspot.description;
      const link = document.createElement('a');
      link.href = hotspot.url; link.target = '_blank'; link.rel = 'noopener noreferrer';
      link.textContent = 'Open in Google Maps';
      link.setAttribute('aria-label', 'Google Maps directions to ' + hotspot.name);
      link.addEventListener('click', event => directions(event, hotspot));
      popup.append(name, address, link);
      const pin = marker(hotspot.position, { icon, title: hotspot.name });
      pin.addTo(hotspotMap).bindPopup(popup);
      pin.getElement()?.setAttribute('aria-label', hotspot.name);
      pins.current.set(hotspot.name, pin);
    }
    hotspotMap.fitBounds(latLngBounds(hotspots.map(hotspot => hotspot.position)), { padding: [44, 44], maxZoom: 16 });
    return () => { tiles.off(); pins.current.clear(); currentMap.current = null; hotspotMap.remove(); };
  }, [directions]);
  useEffect(() => {
    const hotspotMap = currentMap.current;
    if (!hotspotMap) return;
    const hotspot = hotspots.find(value => value.name === selection.name);
    if (hotspot) {
      hotspotMap.setView(hotspot.position, 15, { animate: false });
      const pin = pins.current.get(hotspot.name);
      pin?.openPopup();
      pin?.getElement()?.focus({ preventScroll: true });
    } else {
      hotspotMap.closePopup();
      hotspotMap.fitBounds(latLngBounds(hotspots.map(value => value.position)), { padding: [44, 44], maxZoom: 16, animate: false });
      if (selection.request > 0) hotspotMap.getContainer().focus({ preventScroll: true });
    }
  }, [selection]);
  return <>
    <div ref={container} className="mobile-map-canvas" role="region" aria-label="Hotspot map" />
    {tilesUnavailable && <p className="mobile-map-status" role="status">Map background is unavailable. Select a pin or use the location details below.</p>}
  </>;
}
