import type { Site } from '../business';

const active = (sites: Site[]) => sites.filter(site => site.enabled !== false);

/**
 * The site an agent is working at, if it takes no new sales any more: their own
 * choice, otherwise the site of their only open shift, otherwise the one they
 * used last on this device. A paused site is no longer listed for an agent.
 */
export function pausedSiteId(sites: Site[], selected: string, eligible: (site: Site) => boolean = () => true, openShiftSites: string[] = [], lastUsed = '') {
  const open = [...new Set(openShiftSites)];
  // An open shift elsewhere says more about where they are than the last sale.
  const place = selected || (open.length === 1 ? open[0] : !open.length || open.includes(lastUsed) ? lastUsed : '');
  return !place || active(sites).some(site => site.id === place && (!!selected || eligible(site))) ? '' : place;
}

/**
 * The site an agent is selling at: their own choice, otherwise the site of
 * their only open shift, otherwise the only site that qualifies, otherwise the
 * one they used last on this device. While that one is paused none is chosen:
 * the agent says where they are now.
 */
export function sellingSiteId(sites: Site[], selected: string, eligible: (site: Site) => boolean = () => true, openShiftSites: string[] = [], lastUsed = '') {
  if (pausedSiteId(sites, selected, eligible, openShiftSites, lastUsed)) return '';
  if (selected) return selected;
  const choices = active(sites).filter(eligible), open = [...new Set(openShiftSites)];
  if (open.length === 1 && choices.some(site => site.id === open[0])) return open[0];
  if (choices.length === 1) return choices[0].id;
  // Without a shift there the sale would be refused, so an open shift elsewhere wins over habit.
  return choices.some(site => site.id === lastUsed) && (!open.length || open.includes(lastUsed)) ? lastUsed : '';
}

const lastSiteKey = (staffId: string) => `pasofi.sellingSite:${staffId}`;
/** Only the public site reference is kept, for this staff member on this device. */
export function lastSellingSite(staffId: string) {
  try { return localStorage.getItem(lastSiteKey(staffId)) ?? ''; } catch { return ''; }
}
export function rememberSellingSite(staffId: string, siteId: string) {
  // Choosing no site at all is a choice too, so the last one must not come back by itself.
  try { if (siteId) localStorage.setItem(lastSiteKey(staffId), siteId); else localStorage.removeItem(lastSiteKey(staffId)); } catch { /* The agent chooses again next time. */ }
}

const siteNamesKey = 'pasofi.siteNames';
function siteNames(): Record<string, string> {
  try { const saved: unknown = JSON.parse(localStorage.getItem(siteNamesKey) ?? '{}'); return saved && typeof saved === 'object' ? saved as Record<string, string> : {}; } catch { return {}; }
}
/** The public names of the sites listed here. A site that is paused later leaves the list, and is still called by its name. */
export function rememberSiteNames(sites: Site[]) {
  try { localStorage.setItem(siteNamesKey, JSON.stringify({ ...siteNames(), ...Object.fromEntries(sites.map(site => [site.id, site.name])) })); } catch { /* The notice then names no site. */ }
}
export const siteNameOf = (sites: Site[], id: string): string | undefined => sites.find(site => site.id === id)?.name ?? siteNames()[id];
/** Why no site is chosen, with the way on. */
export const pausedSales = (sites: Site[], id: string) => `New sales at ${siteNameOf(sites, id) ?? 'the site you used last'} are paused. Ask an administrator.`;
