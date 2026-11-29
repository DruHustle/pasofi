// Owner-published places, matching web/src/hotspot-locations.ts. These pins
// identify locations; they do not establish sales approval or live Wi-Fi status.
export type Hotspot = { name: string; description: string; address?: string; position: [number, number]; url: string };
export const hotspots: Hotspot[] = [
  { name: 'Kuwadzana', description: '3964, Kuwadzana 5', address: '3964, Kuwadzana 5', position: [-17.8322389, 30.9223984], url: 'https://maps.app.goo.gl/K6o1SSb8gzUtYBQr5' },
  { name: 'Lawfield Farm', description: 'Use the published map pin to find this location.', position: [-17.7610375, 31.4316094], url: 'https://maps.app.goo.gl/zmJ7f3DXCnHj58T86' },
];
