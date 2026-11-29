import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { divIcon, latLngBounds, map, marker, tileLayer, type Popup } from 'leaflet';
import { hotspots } from './hotspot-locations';
import { HotspotDetails, revealLocationControl } from './HotspotDetails';
import 'leaflet/dist/leaflet.css';

type OpenLocation = {
  id: number; hotspot: typeof hotspots[number]; content: HTMLDivElement; popup: Popup;
  isActive: () => boolean; updateLayout: () => void;
};

export default function HotspotMap() {
  const container = useRef<HTMLDivElement>(null), activeMap = useRef<ReturnType<typeof map> | null>(null);
  const currentPopup = useRef<OpenLocation | null>(null);
  const [openLocation, setOpenLocation] = useState<OpenLocation | null>(null);
  const [tilesUnavailable, setTilesUnavailable] = useState(false);

  useEffect(() => {
    if (!container.current) return;
    const hotspotMap = map(container.current, { maxZoom: 19, scrollWheelZoom: false });
    activeMap.current = hotspotMap;
    hotspotMap.attributionControl.setPrefix(false);
    // A view makes added markers initialize their DOM before keyboard setup.
    hotspotMap.fitBounds(latLngBounds(hotspots.map(hotspot => hotspot.position)), { padding: [40, 40], maxZoom: 16 });
    const tiles = tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
      attribution: '© <a href="https://www.openstreetmap.org/copyright">OpenStreetMap contributors</a>',
      referrerPolicy: 'strict-origin',
    });
    let hasLoadedTile = false, opening = 0;
    tiles.on('tileload', () => { hasLoadedTile = true; setTilesUnavailable(false); });
    tiles.on('load', () => setTilesUnavailable(!hasLoadedTile));
    tiles.addTo(hotspotMap);

    const icon = divIcon({ className: 'pasofi-map-marker', iconSize: [40, 40], iconAnchor: [20, 37], popupAnchor: [0, -34] });
    const pins = hotspots.map(hotspot => {
      const content = document.createElement('div');
      content.className = 'pasofi-map-popup';
      const pin = marker(hotspot.position, { icon, title: hotspot.name }).addTo(hotspotMap).bindPopup(content, {
        minWidth: 160, maxWidth: 240, autoPanPaddingTopLeft: [64, 12], autoPanPaddingBottomRight: [12, 12],
      });
      const element = pin.getElement()!;
      element.setAttribute('aria-label', hotspot.name);
      element.addEventListener('keydown', event => {
        if (event.key === ' ') { event.preventDefault(); event.stopPropagation(); pin.openPopup(); }
      });
      pin.on('popupopen', () => {
        const popup = pin.getPopup()!;
        const popupElement = popup.getElement()!;
        popupElement.inert = false;
        popupElement.removeAttribute('aria-hidden');
        popupElement.querySelector('.leaflet-popup-close-button')?.setAttribute('tabindex', '0');
        popupElement.onkeydown = event => {
          const closesPopup = event.key === 'Escape' || (event.key === ' ' && (event.target as Element).closest('.leaflet-popup-close-button'));
          if (closesPopup) { event.preventDefault(); event.stopPropagation(); pin.closePopup(); }
        };
        const opened: OpenLocation = {
          id: ++opening, hotspot, content, popup,
          isActive: () => currentPopup.current === opened && popup.isOpen(),
          updateLayout: () => {
            if (currentPopup.current !== opened) return;
            const focused = content.contains(document.activeElement) ? document.activeElement as HTMLElement : null;
            const selection = focused instanceof HTMLInputElement ? [focused.selectionStart, focused.selectionEnd] : null;
            const scroller = popupElement.querySelector('.leaflet-popup-content');
            const scrollTop = scroller?.scrollTop ?? 0;
            // Reserve the 44px zoom control + border/margin, right padding, and popup content margins.
            popup.options.maxWidth = Math.max(160, Math.min(240, hotspotMap.getSize().x - 120));
            popup.options.maxHeight = Math.max(100, hotspotMap.getSize().y - 100);
            // Leaflet detaches/reinserts its content during update(), which loses DOM focus.
            popup.update();
            if (scroller) scroller.scrollTop = scrollTop;
            if (currentPopup.current === opened && focused?.isConnected) {
              focused.focus({ preventScroll: true });
              if (focused instanceof HTMLInputElement && selection) focused.setSelectionRange(selection[0], selection[1]);
              revealLocationControl(focused);
            }
          },
        };
        currentPopup.current = opened;
        setOpenLocation(opened);
      });
      pin.on('popupclose', () => {
        const popupElement = pin.getPopup()?.getElement();
        const restoreFocus = popupElement?.contains(document.activeElement);
        // Leaflet keeps a closing popup in the DOM for its fade animation.
        if (popupElement) {
          popupElement.inert = true;
          popupElement.setAttribute('aria-hidden', 'true');
          popupElement.querySelector('.leaflet-popup-close-button')?.setAttribute('tabindex', '-1');
        }
        if (currentPopup.current?.content === content) {
          currentPopup.current = null;
          setOpenLocation(null);
        }
        if (restoreFocus) element.focus({ preventScroll: true });
      });
      return pin;
    });
    hotspotMap.on('resize', () => currentPopup.current?.updateLayout());

    return () => {
      currentPopup.current = null;
      pins.forEach(pin => pin.off());
      tiles.off();
      hotspotMap.remove();
      activeMap.current = null;
    };
  }, []);

  function showAll() {
    const hotspotMap = activeMap.current;
    if (!hotspotMap) return;
    hotspotMap.closePopup();
    hotspotMap.fitBounds(latLngBounds(hotspots.map(hotspot => hotspot.position)), { padding: [40, 40], maxZoom: 16, animate: false });
    container.current?.focus({ preventScroll: true });
  }

  return <>
    <p className="pasofi-locations-intro">Select a pin for location details and directions. Ask the local agent about opening hours and current Wi-Fi availability.</p>
    <div ref={container} className="pasofi-map-canvas" role="region" aria-label="Hotspot map"/>
    {openLocation && createPortal(<HotspotDetails hotspot={openLocation.hotspot} isActive={openLocation.isActive} updateLayout={openLocation.updateLayout} focusHeading/>, openLocation.content, String(openLocation.id))}
    {tilesUnavailable && <p className="pasofi-map-tile-status" role="status">Map background is unavailable. Select a pin for its location details and directions.</p>}
    <button type="button" className="pf-text-link pasofi-map-overview" onClick={showAll}>Show all locations</button>
  </>;
}
