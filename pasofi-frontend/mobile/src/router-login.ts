import { Capacitor, registerPlugin } from '@capacitor/core';

interface RouterLoginPlugin {
  signIn(options: { loginUrl: string; username: string; password: string }): Promise<{ loaded: boolean }>;
}
const bridge = registerPlugin<RouterLoginPlugin>('PasoFiRouterLogin');

/**
 * True in the iPhone app, where submitting the hotspot form opens Safari
 * without the form's details. Android and the web submit the form themselves.
 */
export const usesNativeRouterLogin = () => Capacitor.isNativePlatform() && Capacitor.isPluginAvailable('PasoFiRouterLogin');

/**
 * Signs in on the router's own page, in a sheet over the app, and resolves when
 * the customer closes it. `loaded` says the page opened, never that Wi-Fi is
 * connected: refresh the connection status afterwards. Rejects if it cannot open.
 */
export async function openRouterLogin(credentials: { loginUrl: string; username: string; password: string }): Promise<{ loaded: boolean }> {
  const { loginUrl, username, password } = credentials;
  const result = await bridge.signIn({ loginUrl, username, password });
  return { loaded: result?.loaded === true };
}

interface HotspotPlugin { nearby(): Promise<{ nearby: boolean; nas?: string }> }
const hotspot = registerPlugin<HotspotPlugin>('PasoFiHotspot');
/**
 * The PasoFi hotspot this phone is at now, or null when it is not on PasoFi Wi-Fi.
 * Only a PasoFi router answers its sign-in name with a private address; everywhere
 * else it is a public one. `nas` is the hotspot id its own page names, which stays
 * a hint: it is used only when the server lists that hotspot. A slow or missing
 * answer counts as not there, and Connect to Wi-Fi stays there to tap.
 */
export async function pasoFiHotspot(waitMs = 8_000): Promise<{ nas: string | null } | null> {
  if (!Capacitor.isNativePlatform() || !Capacitor.isPluginAvailable('PasoFiHotspot')) return null;
  const late = new Promise<null>(resolve => setTimeout(() => resolve(null), waitMs));
  return Promise.race([hotspot.nearby().then(answer => answer?.nearby === true ? { nas: typeof answer.nas === 'string' && answer.nas ? answer.nas : null } : null, () => null), late]);
}
