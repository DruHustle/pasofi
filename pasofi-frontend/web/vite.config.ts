import { defineConfig, loadEnv } from 'vite';
import react from '@vitejs/plugin-react';
import { readFileSync } from 'node:fs';
import { replayEnvironment } from './src/replay-config.ts';

// Server-only targets. Only explicit public customer/staff routes can reach the services.
const rewrite = (path: string) => path.startsWith('/api/v2/') ? path.replace(/^\/api\//, '/') : path.replace(/^\/api\//, '/v1/');
export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, '.', 'PAMOFI_');
  const browser = { ...loadEnv(mode, '.', 'VITE_'), ...process.env };
  const portal = browser.VITE_PASOFI_HOTSPOT_PORTAL;
  if (portal !== undefined && portal !== '' && portal !== '0' && portal !== '1') throw Error('Invalid hotspot portal build flag');
  const replay = portal === '1' ? null : replayEnvironment(browser.VITE_PASOFI_REPLAY_ENVIRONMENT, browser.VITE_PASOFI_SENTRY_DSN);
  if (replay === 'qa' && process.env.VERCEL_ENV === 'production') throw Error('PasoFi Replay QA mode is limited to local builds and previews');
  const identity = env.PAMOFI_IDENTITY_URL || 'http://localhost:18081';
  const prepaid = env.PAMOFI_PREPAID_URL || 'http://localhost:18082';
  const assistant = env.PAMOFI_ASSISTANT_URL || 'http://localhost:18085';
  const routes: Record<string, { target: string; rewrite: typeof rewrite }> = {
    '^/api/v2/(bundles|access|usage|payments/methods|orders)(?:\\?|$)': { target: prepaid, rewrite },
    '^/api/v2/(orders/[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}/(status|checkout|mock-payment|expire-unused|ecocash-code|demo-confirm))(?:\\?|$)': { target: prepaid, rewrite },
    '^/api/v2/(agent-checkouts/preview|receipt-pairings(/[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}(/cancel)?)?|vouchers/redeem|network/credentials)(?:\\?|$)': { target: prepaid, rewrite },
    '^/api/v2/(staff/(inventory|sales(/search|/[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}/receipt)?|agent-checkouts(/[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})?|cash-references/lookup))(?:\\?|$)': { target: prepaid, rewrite },
    '^/api/v2/(admin/(inventory/(allocations|returns)|bundles(/[a-z][a-z0-9-]{0,39})?))(?:\\?|$)': { target: prepaid, rewrite },
    '^/api/(?:v2/)?(?:admin/voucher-cards/batches(?:/[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}/(?:sheet|void))?|staff/voucher-cards/lookup)(?:\\?|$)': { target: prepaid, rewrite },

    '^/api/(?:bundles|capabilities|sites|access|usage|ended-bundle)(?:\\?|$)': { target: prepaid, rewrite },
    '^/api/help(?:\\?|$)': { target: assistant, rewrite },
    '^/api/help/chat(?:/availability)?(?:\\?|$)': { target: assistant, rewrite },
    '^/api/session(?:\\?|$)': { target: identity, rewrite },
    '^/api/onesa/(?:availability|start|complete|native-session|close-account|verification-email)(?:\\?|$)': { target: identity, rewrite },
    '^/api/orders(?:/[0-9a-fA-F-]+/(?:demo-confirm|checkout|status|mock-payment|expire-unused|ecocash-code))?(?:\\?|$)': { target: prepaid, rewrite },
    '^/api/(?:customer|staff)/invoices(?:/[0-9a-fA-F-]+(?:/(?:pdf|resend))?)?(?:\\?|$)': { target: prepaid, rewrite },
    '^/api/staff/invoices/search(?:\\?|$)': { target: prepaid, rewrite },
    '^/api/invoice-downloads(?:\\?|$)': { target: prepaid, rewrite },
    '^/api/recovery(?:/(?:status|setup|rotate))?(?:\\?|$)': { target: identity, rewrite },
    '^/api/handoff(?:/redeem)?(?:\\?|$)': { target: identity, rewrite },
    '^/api/staff/(?:register|login|session|administration|passkey(?:/options)?|onesa/(?:availability|start|complete)|mfa/(?:setup|confirm|verify)|password-reset/(?:availability|request|confirm)|users(?:/[0-9a-fA-F-]+/(?:decision|revoke-sessions|recover-mfa))?|audit)(?:\\?|$)': { target: identity, rewrite },
    '^/api/staff/(?:sites|inventory|agent-checkouts(?:/[0-9a-fA-F-]+)?|cash-refunds(?:/[0-9a-fA-F-]+/(?:prepare-payout|payout))?|ecocash-payments(?:/[0-9a-fA-F-]+/(?:confirm|not-found))?|cash-shifts(?:/[0-9a-fA-F-]+/close)?|cash-references/lookup|sales(?:/search|/[0-9a-fA-F-]+/(?:receipt|delivery|resend))?)(?:\\?|$)': { target: prepaid, rewrite },
    '^/api/staff/(?:printers(?:/[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}(?:/credentials)?)?|print-jobs(?:/[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}/(?:begin|result|native-handoff))?)(?:\\?|$)': { target: prepaid, rewrite },
    '^/api/native/receipt-print/(?:claim|result)(?:\\?|$)': { target: prepaid, rewrite },
    '^/api/print-worker/(?:claim|jobs/[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}/result)(?:\\?|$)': { target: prepaid, rewrite },
    '^/api/admin/(?:sites(?:/[0-9a-fA-F-]+)?|cash-refunds/[0-9a-fA-F-]+/decision|ecocash-payments/[0-9a-fA-F-]+/reverse|inventory/(?:allocations|returns)|cash-day|network/(?:connections|reviews(?:/[0-9a-fA-F-]+/resolve)?)|bundles(?:/[a-z][a-z0-9-]{0,39})?)(?:\\?|$)': { target: prepaid, rewrite },
    '^/api/admin/routers(?:/[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}(?:/changes(?:/[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}(?:/(?:apply|reconcile|rollback))?)?)?)?(?:\\?|$)': { target: prepaid, rewrite },
    '^/api/receipt-pairings(?:/[0-9a-fA-F-]+(?:/cancel)?)?(?:\\?|$)': { target: prepaid, rewrite },
    '^/api/agent-checkouts/preview(?:\\?|$)': { target: prepaid, rewrite },
    '^/api/vouchers/redeem(?:\\?|$)': { target: prepaid, rewrite },
    '^/api/payments/methods(?:\\?|$)': { target: prepaid, rewrite },
    '^/api/network/(?:sites|session|credentials|disconnect)(?:\\?|$)': { target: prepaid, rewrite },
  };
  const allowed = Object.keys(routes).map(pattern => new RegExp(pattern));
  return {
    plugins: [react(), {
      name: 'pasofi-native-link-associations',
      generateBundle() {
        const ios = process.env.PASOFI_ASSOCIATED_IOS_APP_ID;
        // The old certificate variable belongs only to the previously installed package.
        // Switching the package requires a separately verified Play signing certificate.
        const currentCerts = process.env.PASOFI_ONESA_ANDROID_APP_LINK_CERT_SHA256;
        const legacyCerts = process.env.PASOFI_ANDROID_APP_LINK_CERT_SHA256;
        if (ios && !/^[A-Z0-9]{10}\.(?:com\.)?onesa\.pasofi$/.test(ios)) throw Error('Invalid PasoFi iOS app identifier');
        const legacyIos = ios?.endsWith('.com.onesa.pasofi');
        if ((currentCerts && legacyCerts) || (ios && (legacyIos ? currentCerts : legacyCerts))) {
          throw Error('Mixed PasoFi app identities. Replace both association inputs together.');
        }
        const android = currentCerts || legacyCerts;
        const packageName = currentCerts ? 'onesa.pasofi' : 'com.onesa.pasofi';
        const androidLinks = (value: string) => {
          const certificates = value.split(',').map(certificate => certificate.trim().toUpperCase());
          if (certificates.length > 5 || new Set(certificates).size !== certificates.length ||
              !certificates.every(certificate => /^(?:[0-9A-F]{2}:){31}[0-9A-F]{2}$/.test(certificate))) throw Error('Invalid PasoFi Android app signing fingerprints');
          // Android verifies the whole host; the app's manifest limits which paths it opens.
          this.emitFile({ type: 'asset', fileName: '.well-known/assetlinks.json', source: JSON.stringify([{
            relation: ['delegate_permission/common.handle_all_urls'], target: {
              namespace: 'android_app', package_name: packageName, sha256_cert_fingerprints: certificates,
            },
          }]) });
        };
        if (portal === '1') {
          if (ios) {
            this.emitFile({ type: 'asset', fileName: '.well-known/apple-app-site-association', source: JSON.stringify({
              applinks: { details: [{ appIDs: [ios], components: [{ '/': '/native/receipt-print.html' }] }] },
            }) });
          }
          // The Android app opens /native/receipt-print.html on the hotspot host for NETUM receipt printing.
          if (android) androidLinks(android);
          return;
        }
        const nativeEnabled = env.PAMOFI_NATIVE_CUSTOMER_ENABLED === 'true' && env.PAMOFI_NATIVE_CUSTOMER_QUALIFIED === 'true';
        if (process.env.VERCEL_ENV === 'production' && nativeEnabled && (!ios || !android)) {
          throw Error('A production web build with native customer access requires PASOFI_ASSOCIATED_IOS_APP_ID and PASOFI_ONESA_ANDROID_APP_LINK_CERT_SHA256');
        }
        if (ios) {
          this.emitFile({ type: 'asset', fileName: '.well-known/apple-app-site-association', source: JSON.stringify({
            applinks: { details: [{ appIDs: [ios], components: [{ '/': '/native/onesa-callback.html' }] }] },
            webcredentials: { apps: [ios] },
          }) });
        }
        if (android) androidLinks(android);
      },
    }, {
      name: 'pasofi-hotspot-build-marker',
      generateBundle() {
        if (portal !== '1') return;
        this.emitFile({ type: 'asset', fileName: 'hotspot-build.json', source: '{"apiPrefix":"/portal-api"}\n' });
        const callback = readFileSync(new URL('./public/onesa-callback.html', import.meta.url), 'utf8');
        const script = 'src="/onesa-callback.js"';
        if (callback.split(script).length !== 2) throw Error('Expected exactly one PasoFi callback script');
        this.emitFile({
          type: 'asset',
          fileName: 'hotspot-onesa-callback.html',
          source: callback.replace(script, script + ' data-api-prefix="/portal-api"').replace('href="/"', 'href="/connect"'),
        });
      },
    }, {
      name: 'pamofi-public-api-boundary',
      configureServer(server) {
        server.middlewares.use((request, response, next) => {
          const path = (request as { url?: string }).url || '';
          if (/^\/api(?:\/|$)/.test(path) && !allowed.some(pattern => pattern.test(path))) {
            response.statusCode = 404; response.setHeader('Content-Type', 'application/json'); response.end('{"error":"not_found"}'); return;
          }
          next();
        });
      },
    }],
    // The CSP has no data: font source, so never inline a small font subset.
    build: { assetsInlineLimit: (file: string) => (/\.(?:woff2?|ttf|otf)$/i.test(file) ? false : undefined) },
    server: { proxy: routes },
  };
});
