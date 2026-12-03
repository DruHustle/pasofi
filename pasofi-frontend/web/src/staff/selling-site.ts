import type { Site } from '../business';

export function sellingSiteId(sites: Site[], selected: string, eligible: (site: Site) => boolean = () => true) {
  const active = sites.filter(site => site.enabled !== false);
  if (selected) return active.some(site => site.id === selected) ? selected : '';
  const choices = active.filter(eligible);
  return choices.length === 1 ? choices[0].id : '';
}
