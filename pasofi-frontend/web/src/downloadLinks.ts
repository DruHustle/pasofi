export type AppPlatform = 'ios' | 'android';

export function publicDownloadUrl(platform: AppPlatform, configured: string | undefined, apkSha256?: string): string | undefined {
  if (!configured) return;
  let url: URL;
  try {
    url = new URL(configured);
  } catch {
    return;
  }
  if (url.protocol !== 'https:' || url.username || url.password || url.port || url.hash) return;
  if (platform === 'android') {
    if (url.origin === 'https://play.google.com' && url.pathname === '/store/apps/details'
        && url.search === '?id=onesa.pasofi') return url.href;
    if (url.search || !apkSha256 || !/^[a-f0-9]{64}$/i.test(apkSha256)) return;
    // Each release file is immutable and its digest comes from the verified signed APK.
    const fileName = url.pathname.split('/').pop() || '';
    if (!/^pasofi-[0-9]+(?:\.[0-9]+){1,3}\.apk$/.test(fileName)) return;
    // The Wi-Fi portal serves the same file, so a phone at a hotspot can fetch it before it is online.
    const firstParty = ['https://pasofi.mobile.onesa.eu', 'https://hotspot.pasofi.mobile.onesa.eu'].includes(url.origin)
      && url.pathname === `/downloads/${fileName}`;
    const releaseAsset = url.origin === 'https://github.com' &&
      /^\/DruHustle\/pasofi\/releases\/download\/[a-zA-Z0-9][a-zA-Z0-9._-]*\/[^/]+$/.test(url.pathname);
    if (firstParty || releaseAsset) return url.href;
    return;
  }
  if (url.search) return;
  if (url.origin === 'https://apps.apple.com') {
    const id = /^\/(?:[a-z]{2}\/)?app\/(?:[^/]+\/)?id([1-9][0-9]*)\/?$/.exec(url.pathname)?.[1];
    // The prior App Store listing belongs to a different bundle.
    if (id && id !== '6840019764') return url.href;
  }
  if (url.origin === 'https://testflight.apple.com'
      && /^\/join\/[A-Za-z0-9]{8}\/?$/.test(url.pathname)) return url.href;
}

export function downloadStatus(href: string | undefined) {
  if (!href) return 'unavailable';
  if (href.endsWith('.apk')) return 'apk';
  if (href.startsWith('https://play.google.com/')) return 'play';
  return 'available';
}
