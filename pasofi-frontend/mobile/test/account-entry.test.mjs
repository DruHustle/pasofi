import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import mobileBuild from '../vite.config.ts';

const registrationComponent = readFileSync(new URL('../src/RegistrationLink.tsx',import.meta.url),'utf8');
const apiSource = readFileSync(new URL('../src/api.ts', import.meta.url), 'utf8');
const serviceSource = readFileSync(new URL('../src/mobile-service.ts', import.meta.url), 'utf8');

const signInComponent = readFileSync(new URL('../src/OnesaSignIn.tsx', import.meta.url), 'utf8');
const homeComponent = readFileSync(new URL('../src/MobileApp.tsx', import.meta.url), 'utf8');

const component = readFileSync(
  new URL('../src/MobileCustomer.tsx', import.meta.url),
  'utf8',
);

test('unconfigured native customers are not sent to Portal administration', () => {
  assert.doesNotMatch(component, /portal\.onesa\.eu\/admin/);
  assert.match(component, /https:\/\/pasofi\.mobile\.onesa\.eu\/#account/);
  assert.match(component, /<RegistrationLink tab=\{activeTab\}/);
  assert.doesNotMatch(component, /Continue with Company Portal on the PasoFi website/);
});

test('unreachable account gateway has a bounded offline fallback', () => {
  assert.match(serviceSource, /setTimeout\(\(\) => \{/);
  assert.match(serviceSource, /12000\)/);
  assert.match(serviceSource, /did not respond in time/);
  assert.match(serviceSource, /clearTimeout\(timeout\)/);
  assert.match(serviceSource, /onSessionChange\(refresh\)/);
  assert.match(serviceSource, /request\.current\?\.abort\(\)/);
  assert.match(serviceSource, /publish\(\{ capabilities: null, loading: true/);
  const sessionChange = component.match(/onSessionChange\(\(\) => \{([^}]*)\}\)/)?.[1] ?? "";
  assert.match(sessionChange, /setAttempt\(value => value \+ 1\)/);
});

test('invalid API origin does not advertise configured customer account access', () => {
  assert.match(apiSource, /export const mobileApiConfigured = mobileApiOrigin !== null/);
  assert.doesNotMatch(apiSource, /mobileApiConfigured = !!import\.meta\.env/);
});

test('the installed build permits sign-in requests to its exact HTTPS issuer', () => {
  const apiKey = 'VITE_PAMOFI_API_BASE_URL', issuerKey = 'VITE_PASOFI_ONESA_ISSUER';
  const previous = { [apiKey]: process.env[apiKey], [issuerKey]: process.env[issuerKey] };
  function connectSources() {
    const config = mobileBuild({ command: 'build', mode: 'production' });
    const policy = config.plugins.find(plugin => plugin.name === 'pasofi-mobile-build-policy');
    const [tag] = policy.transformIndexHtml();
    return tag.attrs.content.match(/(?:^|; )connect-src ([^;]+);/)[1].split(' ');
  }
  try {
    process.env[apiKey] = 'https://pasofi.mobile.onesa.eu';
    process.env[issuerKey] = 'https://auth.onesa.eu/';
    assert.deepEqual(connectSources(), ["'self'", 'https://pasofi.mobile.onesa.eu', 'https://auth.onesa.eu']);
    process.env[issuerKey] = 'https://issuer.example.invalid/';
    assert.deepEqual(connectSources(), ["'self'", 'https://pasofi.mobile.onesa.eu', 'https://issuer.example.invalid']);
    process.env[apiKey] = '';
    assert.deepEqual(connectSources(), ["'self'"]);
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test('offline home account tab never links customers to Portal administration', () => {
  assert.doesNotMatch(homeComponent, /portal\.onesa\.eu\/admin/);
  assert.match(homeComponent, /https:\/\/pasofi\.mobile\.onesa\.eu\/#account/);
  assert.match(homeComponent, /<RegistrationLink tab="access"/);
  assert.doesNotMatch(homeComponent, /create an account with Company Portal/);
});

test('native Onesa sign-in fallback uses customer destinations, not admin UI', () => {
  assert.doesNotMatch(signInComponent, /portal\.onesa\.eu\/admin/);
  assert.match(signInComponent, /https:\/\/pasofi\.mobile\.onesa\.eu\/#account/);
  assert.match(component, /<OnesaSignIn /);
  assert.match(component, /<RegistrationLink tab=\{activeTab\}/);
  assert.match(signInComponent, /Open PasoFi on the web/);
  assert.doesNotMatch(component, /Accept handoff/);
});

test('native sign-up uses the originating PasoFi platform',()=>{
  assert.match(registrationComponent,/https:\/\/account\.onesa\.eu\/register\?audience=/);
  assert.match(registrationComponent,/&product=pasofi&platform=/);
  assert.match(registrationComponent,/audience=user/);
  assert.doesNotMatch(registrationComponent,/audience=admin|Request administrator access/);
  assert.doesNotMatch(registrationComponent,/portal\.onesa\.eu\/admin/);
});

test('native account rendering failures preserve an explicit unavailable gate and offline return', () => {
  assert.match(homeComponent, /class AccountRenderBoundary extends Component/);
  assert.match(homeComponent, /static getDerivedStateFromError\(\)/);
  assert.match(homeComponent, /Mobile account access is not enabled by this deployment yet/);
  assert.match(homeComponent, /← Back to PasoFi/);
  assert.match(homeComponent, /<AccountRenderBoundary close=/);
});
