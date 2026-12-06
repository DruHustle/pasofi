export type LogoutResponse = { endSessionUrl?: unknown } | undefined;

export function onesaLogoutHeaders(optIn = true): HeadersInit | undefined {
  if (optIn) return { 'X-PasoFi-End-Session': 'onesa' };
}

// Returns true when the browser is leaving to end its sign-in session.
export function followOnesaLogout(response: LogoutResponse, browser: Pick<Location, 'origin' | 'replace'> = location): boolean {
  if (typeof response?.endSessionUrl !== 'string') return false;
  try {
    const target = new URL(response.endSessionUrl);
    const parameters = target.searchParams;
    if (target.origin !== 'https://auth.onesa.eu' || target.pathname !== '/v2/logout' ||
        target.username || target.password || target.hash || Array.from(parameters).length !== 2 ||
        !/^[A-Za-z0-9_-]{16,128}$/.test(parameters.get('client_id') ?? '') ||
        parameters.get('returnTo') !== new URL('/', browser.origin).href) return false;
    browser.replace(target.href);
    return true;
  } catch { /* Local revocation has already completed. */ }
  return false;
}
