import { Component, lazy, Suspense, type ReactNode } from 'react';
import { MobileMapFallback } from './MobileLocationDetails';

const HotspotMap = lazy(() => import('./MobileHotspotMap'));
class MapBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  render() { return this.state.failed ? <MobileMapFallback/> : this.props.children; }
}

export default function MobileLocations() {
  return <section className="mobile-locations" aria-labelledby="mobile-locations-heading">
    <div className="mobile-page-heading"><h1 id="mobile-locations-heading" tabIndex={-1}>Hotspot locations</h1></div>
    <div className="mobile-location-map">
      <MapBoundary><Suspense fallback={<p className="mobile-map-status" role="status">Loading hotspot map…</p>}><HotspotMap/></Suspense></MapBoundary>
    </div>
    <p>Select a pin for location details and directions. Ask the local agent about opening hours and current Wi-Fi availability.</p>
  </section>;
}
