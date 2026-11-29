import { useState, type MouseEvent } from 'react';
import { Capacitor } from '@capacitor/core';
import { Browser } from '@capacitor/browser';
import Icon from './Icon';

// The owner's existing public pins from web/src/HotspotMap.tsx. A location
// identifies a place; it does not grant sales approval or report live Wi-Fi.
const locations = [
  { name: 'Kuwadzana', description: '3964, Kuwadzana 5', url: 'https://maps.app.goo.gl/K6o1SSb8gzUtYBQr5' },
  { name: 'Lawfield Farm', description: 'Use the published map pin to find this location.', url: 'https://maps.app.goo.gl/zmJ7f3DXCnHj58T86' },
] as const;

export default function MobileLocations({ headingLevel = 2 }: { headingLevel?: 1 | 2 }) {
  const [failedLocation, setFailedLocation] = useState<string | null>(null);
  const Heading = headingLevel === 1 ? 'h1' : 'h2';
  const CardHeading = headingLevel === 1 ? 'h2' : 'h3';
  async function directions(event: MouseEvent<HTMLAnchorElement>, location: typeof locations[number]) {
    if (!Capacitor.isNativePlatform()) return;
    event.preventDefault();
    setFailedLocation(null);
    try { await Browser.open({ url: location.url }); }
    catch { setFailedLocation(location.name); }
  }
  return <section className="mobile-locations" aria-labelledby="mobile-locations-heading">
    <div className={headingLevel === 1 ? 'mobile-page-heading' : 'mobile-section-heading'}>
      <Heading id="mobile-locations-heading" tabIndex={headingLevel === 1 ? -1 : undefined}>{headingLevel === 1 ? 'Hotspot locations' : 'Find Wi-Fi'}</Heading>
    </div>
    <p>Find a PasoFi location. Ask the local agent about opening hours and current Wi-Fi availability.</p>
    <ul className="mobile-location-list" aria-label="PasoFi locations">{locations.map(location => <li key={location.name}>
      <span className="mobile-location-icon"><Icon name="wifi" /></span>
      <div><CardHeading>{location.name}</CardHeading><p>{location.description}</p>
        <a className="pf-text-link" href={location.url} target="_blank" rel="noopener noreferrer" aria-label={`Directions to ${location.name}`} onClick={event => void directions(event, location)}>Get directions <Icon name="arrow" /></a>
        {failedLocation === location.name && <p role="status">Directions could not be opened. Please try again.</p>}
      </div>
    </li>)}</ul>
  </section>;
}
