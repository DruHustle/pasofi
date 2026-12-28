import { screenChanged } from './registration';

// A tab opened before a release still runs the previous build. Its screens are
// loaded on demand, and the release replaces those files, so the first visit to
// an unopened screen fails. Without signal it fails in just the same way, and a
// reload would then end on the browser's own error page. So the service is asked
// first, and the page reloads only when it really serves another build. In every
// other case the screen shows its own error.
const key = 'pasofi-update-reload', patienceMs = 5_000;

const mainScripts = (page: Document) => [...page.querySelectorAll('script[type="module"][src]')].map(script => script.getAttribute('src'));
/** What the service serves now: this tab's build or another one. Null without a clear answer in time. */
async function servedRelease(): Promise<'same' | 'newer' | null> {
  const controller = new AbortController(), timer = setTimeout(() => controller.abort(), patienceMs);
  try {
    const response = await fetch(location.pathname, { cache: 'no-store', signal: controller.signal });
    if (!response.ok || response.redirected) return null;
    const running = mainScripts(document), served = mainScripts(new DOMParser().parseFromString(await response.text(), 'text/html'));
    return served.some(script => !running.includes(script)) ? 'newer' : served.length ? 'same' : null;
  } catch { return null; } finally { clearTimeout(timer); }
}

/** Reloads for a newer build, once a minute at most. False when this page stays as it is. */
async function reloadForUpdate(left: () => boolean, broken: boolean): Promise<boolean> {
  const release = await servedRelease();
  if (!release || release === 'same' && !broken || left()) return false;
  try {
    if (Date.now() - (Number(sessionStorage.getItem(key)) || 0) < 60_000) return false;
    sessionStorage.setItem(key, String(Date.now()));
  } catch { return false; }
  location.reload();
  return true;
}

/**
 * Loads a whole screen on demand. Only for a screen that is not open yet, so a
 * reload has nothing to lose. A part loaded inside an open screen, such as a
 * scanner beside a half-filled sale, must handle its own failure instead.
 * `broken`: fetching it ahead failed. A page never asks for the same stylesheet
 * twice, so only a new page can show that screen as it should be.
 */
export async function loadScreen<T>(load: () => Promise<T>, broken = false): Promise<T> {
  // Someone who has gone on to another screen meanwhile may be typing there.
  const left = screenChanged();
  try { return await load(); }
  catch (error) {
    // The loading line stays until the page is replaced.
    if (await reloadForUpdate(left, broken)) return new Promise<T>(() => {});
    throw error;
  }
}
