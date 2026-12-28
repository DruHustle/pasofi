import type { Site } from '../business';

/**
 * The site an agent is selling at: their own choice, otherwise the site of
 * their only open shift, otherwise the only site that qualifies, otherwise the
 * one they used last on this device.
 */
export function sellingSiteId(sites: Site[], selected: string, eligible: (site: Site) => boolean = () => true, openShiftSites: string[] = [], lastUsed = '') {
  const active = sites.filter(site => site.enabled !== false);
  if (selected) return active.some(site => site.id === selected) ? selected : '';
  const choices = active.filter(eligible);
  const open = [...new Set(openShiftSites)];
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
