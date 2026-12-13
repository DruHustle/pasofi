import assert from 'node:assert/strict';
import test from 'node:test';
import configure from '../vite.config.ts';

test('a qualified Vercel production build must publish both native link associations', (t) => {
  const ios = 'A1B2C3D4E5.onesa.pasofi';
  const android = Array(32).fill('AB').join(':');
  const environment = {
    VERCEL_ENV: 'production',
    VITE_PASOFI_HOTSPOT_PORTAL: '0',
    PAMOFI_NATIVE_CUSTOMER_ENABLED: 'true',
    PAMOFI_NATIVE_CUSTOMER_QUALIFIED: 'true',
    PASOFI_ASSOCIATED_IOS_APP_ID: ios,
    PASOFI_ONESA_ANDROID_APP_LINK_CERT_SHA256: android,
    PASOFI_ANDROID_APP_LINK_CERT_SHA256: '',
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
  const documents = overrides => Object.fromEntries(assets(overrides).map(asset => [asset.fileName, JSON.parse(asset.source)]));
  const apple = '.well-known/apple-app-site-association';
  const google = '.well-known/assetlinks.json';
  const customer = documents({});
  assert.deepEqual(customer[apple].applinks.details, [{ appIDs: [ios], components: [{ '/': '/native/onesa-callback.html' }] }]);
  assert.deepEqual(customer[apple].webcredentials.apps, [ios]);
  assert.equal(customer[google][0].target.package_name, 'onesa.pasofi');
  assert.deepEqual(customer[google][0].target.sha256_cert_fingerprints, [android]);

  // The hotspot host serves the receipt-print link to both apps.
  const hotspot = documents({ VITE_PASOFI_HOTSPOT_PORTAL: '1' });
  assert.deepEqual(hotspot[apple].applinks.details[0].appIDs, [ios]);
  assert.deepEqual(Object.keys(hotspot), ['.well-known/apple-app-site-association', '.well-known/assetlinks.json']);
  assert.deepEqual(hotspot['.well-known/apple-app-site-association'].applinks.details[0].components, [{ '/': '/native/receipt-print.html' }]);
  assert.equal(hotspot['.well-known/apple-app-site-association'].webcredentials, undefined);
  assert.deepEqual(hotspot['.well-known/assetlinks.json'], [{
    relation: ['delegate_permission/common.handle_all_urls'],
    target: { namespace: 'android_app', package_name: 'onesa.pasofi', sha256_cert_fingerprints: [android] },
  }]);
  assert.deepEqual(files({ VITE_PASOFI_HOTSPOT_PORTAL: '1', PASOFI_ASSOCIATED_IOS_APP_ID: '' }), ['.well-known/assetlinks.json']);
  assert.deepEqual(files({ VITE_PASOFI_HOTSPOT_PORTAL: '1', PASOFI_ONESA_ANDROID_APP_LINK_CERT_SHA256: '' }), ['.well-known/apple-app-site-association']);
  const priorIos = 'A1B2C3D4E5.com.onesa.pasofi';
  const priorCert = Array(32).fill('CD').join(':');
  for (const portal of ['0', '1']) {
    const prior = {
      VITE_PASOFI_HOTSPOT_PORTAL: portal,
      PASOFI_ASSOCIATED_IOS_APP_ID: priorIos,
      PASOFI_ONESA_ANDROID_APP_LINK_CERT_SHA256: '',
      PASOFI_ANDROID_APP_LINK_CERT_SHA256: priorCert,
    };
    const previous = documents(prior);
    assert.deepEqual(previous[apple].applinks.details[0].appIDs, [priorIos]);
    assert.deepEqual(previous[google][0].target, {
      namespace: 'android_app', package_name: 'com.onesa.pasofi', sha256_cert_fingerprints: [priorCert],
    });
    assert.throws(() => documents({ ...prior, PASOFI_ASSOCIATED_IOS_APP_ID: ios }), /mixed PasoFi/i);
    assert.throws(() => documents({ VITE_PASOFI_HOTSPOT_PORTAL: portal, PASOFI_ASSOCIATED_IOS_APP_ID: priorIos }), /mixed PasoFi/i);
    assert.throws(() => documents({ VITE_PASOFI_HOTSPOT_PORTAL: portal, PASOFI_ANDROID_APP_LINK_CERT_SHA256: priorCert }), /mixed PasoFi/i);
    for (const id of [ios + '.extra', 'A1B2C3D4E5.eu.onesa.pasofi', 'onesa.pasofi']) {
      assert.throws(() => documents({ VITE_PASOFI_HOTSPOT_PORTAL: portal, PASOFI_ASSOCIATED_IOS_APP_ID: id }), /Invalid PasoFi iOS/);
    }
    assert.throws(() => files({ VITE_PASOFI_HOTSPOT_PORTAL: portal, PASOFI_ONESA_ANDROID_APP_LINK_CERT_SHA256: 'AB:CD' }), /Invalid PasoFi Android app signing fingerprints/);
  }
  for (const key of ['PASOFI_ASSOCIATED_IOS_APP_ID', 'PASOFI_ONESA_ANDROID_APP_LINK_CERT_SHA256']) {
    assert.throws(() => files({ [key]: '' }), /requires PASOFI_ASSOCIATED_IOS_APP_ID/);
  }
  const empty = { PASOFI_ASSOCIATED_IOS_APP_ID: '', PASOFI_ONESA_ANDROID_APP_LINK_CERT_SHA256: '' };
  for (const override of [{ VERCEL_ENV: 'preview' }, { VITE_PASOFI_HOTSPOT_PORTAL: '1' },
    { PAMOFI_NATIVE_CUSTOMER_ENABLED: 'false' }, { PAMOFI_NATIVE_CUSTOMER_QUALIFIED: 'false' }]) {
    assert.deepEqual(files({ ...empty, ...override }), []);
  }
});
