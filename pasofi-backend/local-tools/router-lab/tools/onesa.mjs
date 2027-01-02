// Stand-in for the Onesa sign-in (auth.onesa.eu): PasoFi's own made-up issuer from
// pasofi-backend/local-tools/onesa-signin-lab, with a key made by prepare.mjs and the names that PasoFi uses.
// Accounts that members open here live until this container stops.
import { readFileSync, writeFileSync } from 'node:fs';
const swap = (text, from, to) => { if (!text.includes(from)) throw Error('fake-onesa.mjs has changed: ' + from); return text.replace(from, to); };
let code = readFileSync('/fake/fake-onesa.mjs', 'utf8');
code = swap(code, "const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });", "const privateKey = createPrivateKey(readFileSync('/run/secrets/onesa_signing_key')), publicKey = createPublicKey(privateKey);");
code = swap(code, 'import { createHash,', "import { readFileSync } from 'node:fs';\nimport { createPrivateKey, createPublicKey, createHash,");
code = swap(code, "server.listen(port, '127.0.0.1', resolve)", "server.listen(port, '0.0.0.0', resolve)");
code = swap(code, 'issuer = `https://localhost:${listening}/`', "issuer = 'https://auth.onesa.eu/'"); code = swap(code, 'managementOrigin = `https://${managementHost}:${listening}`', 'managementOrigin = `https://${managementHost}`');
writeFileSync('/tmp/fake-onesa.mjs', code); const { startFakeOnesa } = await import('/tmp/fake-onesa.mjs'), s = JSON.parse(process.env.LAB_ONESA);
await startFakeOnesa({ key: readFileSync('/run/secrets/onesa_tls_key'), cert: readFileSync('/run/secrets/onesa_tls_cert'), clientId: s.clientId, clientSecret: readFileSync('/run/secrets/pasofi_onesa_client_secret', 'utf8').trim(), audience: s.audience, customer: s.customer, managementHost: s.managementHost, redirectUris: s.redirectUris, port: 443 });
console.log('made-up Onesa sign-in ready');
