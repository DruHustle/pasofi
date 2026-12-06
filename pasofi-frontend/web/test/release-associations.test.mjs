import assert from 'node:assert/strict';
import test from 'node:test';
import configure from '../vite.config.ts';

test('a qualified Vercel production build must publish both native link associations', (t) => {
  const ios = 'A1B2C3D4E5.com.onesa.pasofi';
  const android = Array(32).fill('AB').join(':');
  const environment = {
    VERCEL_ENV: 'production',
    VITE_PASOFI_HOTSPOT_PORTAL: '0',
    PAMOFI_NATIVE_CUSTOMER_ENABLED: 'true',
    PAMOFI_NATIVE_CUSTOMER_QUALIFIED: 'true',
    PASOFI_ASSOCIATED_IOS_APP_ID: ios,
    PASOFI_ANDROID_APP_LINK_CERT_SHA256: android,
  };
  const previous = Object.fromEntries(Object.keys(environment).map(key => [key, process.env[key]]));
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  function assets(overrides) {
    Object.assign(process.env, environment, overrides);
    const config = configure({ command: 'build', mode: 'production' });
    const plugin = config.plugins.find(plugin => plugin.name === 'pasofi-native-link-associations');
    const emitted = [];
    plugin.generateBundle.call({ emitFile: asset => emitted.push(asset) });
    return emitted;
  }
  const files = overrides => assets(overrides).map(asset => asset.fileName);
  assert.deepEqual(files({}), ['.well-known/apple-app-site-association', '.well-known/assetlinks.json']);
  // The hotspot host serves the receipt-print link to both apps.
  const hotspot = Object.fromEntries(assets({ VITE_PASOFI_HOTSPOT_PORTAL: '1' }).map(asset => [asset.fileName, JSON.parse(asset.source)]));
  assert.deepEqual(Object.keys(hotspot), ['.well-known/apple-app-site-association', '.well-known/assetlinks.json']);
  assert.deepEqual(hotspot['.well-known/apple-app-site-association'].applinks.details[0].components, [{ '/': '/native/receipt-print.html' }]);
  assert.equal(hotspot['.well-known/apple-app-site-association'].webcredentials, undefined);
  assert.deepEqual(hotspot['.well-known/assetlinks.json'], [{
    relation: ['delegate_permission/common.handle_all_urls'],
    target: { namespace: 'android_app', package_name: 'com.onesa.pasofi', sha256_cert_fingerprints: [android] },
  }]);
  assert.deepEqual(files({ VITE_PASOFI_HOTSPOT_PORTAL: '1', PASOFI_ASSOCIATED_IOS_APP_ID: '' }), ['.well-known/assetlinks.json']);
  assert.deepEqual(files({ VITE_PASOFI_HOTSPOT_PORTAL: '1', PASOFI_ANDROID_APP_LINK_CERT_SHA256: '' }), ['.well-known/apple-app-site-association']);
  for (const portal of ['0', '1']) {
    assert.throws(() => files({ VITE_PASOFI_HOTSPOT_PORTAL: portal, PASOFI_ANDROID_APP_LINK_CERT_SHA256: 'AB:CD' }), /Invalid PasoFi Android app signing fingerprints/);
  }
  for (const key of ['PASOFI_ASSOCIATED_IOS_APP_ID', 'PASOFI_ANDROID_APP_LINK_CERT_SHA256']) {
    assert.throws(() => files({ [key]: '' }), /requires PASOFI_ASSOCIATED_IOS_APP_ID/);
  }
  const empty = { PASOFI_ASSOCIATED_IOS_APP_ID: '', PASOFI_ANDROID_APP_LINK_CERT_SHA256: '' };
  for (const override of [{ VERCEL_ENV: 'preview' }, { VITE_PASOFI_HOTSPOT_PORTAL: '1' },
    { PAMOFI_NATIVE_CUSTOMER_ENABLED: 'false' }, { PAMOFI_NATIVE_CUSTOMER_QUALIFIED: 'false' }]) {
    assert.deepEqual(files({ ...empty, ...override }), []);
  }
});
