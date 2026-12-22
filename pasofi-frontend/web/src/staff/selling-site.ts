import type { Site } from '../business';

/**
 * The site an agent is selling at: their own choice, otherwise the site of
 * their only open shift, otherwise the only site that qualifies.
 */
export function sellingSiteId(sites: Site[], selected: string, eligible: (site: Site) => boolean = () => true, openShiftSites: string[] = []) {
  const active = sites.filter(site => site.enabled !== false);
  if (selected) return active.some(site => site.id === selected) ? selected : '';
  const choices = active.filter(eligible);
  const open = [...new Set(openShiftSites)];
  if (open.length === 1 && choices.some(site => site.id === open[0])) return open[0];
  return choices.length === 1 ? choices[0].id : '';
}
