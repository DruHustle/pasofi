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
