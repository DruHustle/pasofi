// Auth0 sends people to PasoFi's home page (the app's Application Login URI)
// when a sign-in page they come back to has expired, for example after pressing
// Back from PasoFi, and from the buttons after email verification or a password
// reset. It adds the issuer as `iss` (OIDC third-party initiated login). PasoFi
// needs nothing from it, so it is taken out of the address bar.
export function clearLoginRouteIssuer() {
  const params = new URLSearchParams(location.search);
  if (!params.has('iss')) return;
  params.delete('iss');
  const query = params.toString();
  history.replaceState(history.state, '', `${location.pathname}${query ? `?${query}` : ''}${location.hash}`);
}
