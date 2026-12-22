import type { CapacitorConfig } from '@capacitor/cli';

// This is a public origin, never the server-only Oracle proxy credential. It is
// copied into the installed native bundle during sync, outside JavaScript control.
const configured = process.env.VITE_PAMOFI_API_BASE_URL?.trim();
let customerOrigin = '';
if (configured) {
  const url = new URL(configured);
  if (url.protocol !== 'https:' || url.username || url.password || url.port || url.search || url.hash || url.pathname !== '/' ||
      !/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(url.hostname) || url.hostname.endsWith('.local') || url.hostname.endsWith('.localhost')) throw Error('PasoFi native customer API requires a public HTTPS origin.');
  customerOrigin = url.origin;
}

const issuer = new URL(process.env.VITE_PASOFI_ONESA_ISSUER || 'https://auth.onesa.eu/');
if (issuer.protocol !== 'https:' || issuer.href !== issuer.origin + '/') throw Error('Expected a public HTTPS identity origin.');

// The same exact router origins the web build may submit its hotspot form to.
// The iOS app posts to one of these natively; an invalid list allows none.
const routerOrigins: string[] = (() => {
  try {
    const values: unknown = JSON.parse(process.env.VITE_PAMOFI_ROUTER_FORM_ORIGINS ||
      '["https://login.pasofi.mobile.onesa.eu","https://wifi.pasofi.mobile.onesa.eu"]');
    return Array.isArray(values) && values.length <= 20 && values.every(value => {
      if (typeof value !== 'string') return false;
      const url = new URL(value);
      return url.protocol === 'https:' && url.origin === value && !url.hostname.includes('*') &&
        !['hotspot.pamofi.onesa.eu', 'hotspot.pasofi.onesa.eu'].includes(url.hostname);
    }) ? values as string[] : [];
  } catch { return []; }
})();

const config: CapacitorConfig = {
  appId: 'onesa.pasofi',
  appName: 'PasoFi',
  webDir: 'dist',
  // Capacitor debug logs otherwise include native call arguments, including a
  // payment's client secret. Keep bridge argument logging disabled in all builds.
  loggingBehavior: 'none',
  plugins: { PasoFiCustomerApi: { origin: customerOrigin, identityOrigin: issuer.origin }, PasoFiRouterLogin: { origins: routerOrigins } },
  // Bundle the app. Remote WebView URLs are for development only.
};

export default config;
