// A tab opened before a release still runs the previous build. Its screens are
// loaded on demand, and the release replaces those files, so the first visit to
// an unopened screen fails. Load the current release once instead of showing an
// error; a repeat failure within a minute falls through to the screen's error.
const key = 'pasofi-update-reload';

export function reloadForUpdate(storage: Pick<Storage, 'getItem' | 'setItem'> = sessionStorage, now = Date.now(), reload = () => location.reload()) {
  let last = 0;
  try { last = Number(storage.getItem(key)) || 0; } catch { /* storage unavailable */ }
  if (now - last < 60_000) return false;
  try { storage.setItem(key, String(now)); } catch { return false; }
  reload();
  return true;
}

export function watchForUpdates(target: Pick<Window, 'addEventListener'> = window) {
  target.addEventListener('vite:preloadError', event => { if (reloadForUpdate()) event.preventDefault(); });
}
