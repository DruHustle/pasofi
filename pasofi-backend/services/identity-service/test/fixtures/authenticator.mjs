// A phone's own lock in software: it answers the browser requests of WebAuthn with a real ES256
// signature. `change` breaks one thing at a time, so tests can show that it is noticed.
import { createHash, createPublicKey, generateKeyPairSync, randomBytes, sign } from 'node:crypto';

const sha256 = value => createHash('sha256').update(value).digest();
const base64url = value => Buffer.from(value).toString('base64url');
function cbor(value) {
  const head = (major, size) => size < 24 ? Buffer.from([major << 5 | size])
    : size < 256 ? Buffer.from([major << 5 | 24, size]) : Buffer.from([major << 5 | 25, size >> 8, size & 255]);
  if (typeof value === 'number') return value < 0 ? head(1, -1 - value) : head(0, value);
  if (typeof value === 'string') return Buffer.concat([head(3, Buffer.byteLength(value)), Buffer.from(value)]);
  if (Buffer.isBuffer(value)) return Buffer.concat([head(2, value.length), value]);
  if (Array.isArray(value)) return Buffer.concat([head(4, value.length), ...value.map(cbor)]);
  return Buffer.concat([head(5, value.size), ...[...value].flat().map(cbor)]);
}

function der(tag, ...parts) {
  const body = Buffer.concat(parts), size = body.length;
  return Buffer.concat([Buffer.from(size < 128 ? [tag, size] : [tag, 0x82, size >> 8, size & 255]), body]);
}
/** A maker's certificate for the key that signs, in the form that WebAuthn accepts. */
export function makerCertificate(privateKey) {
  const name = der(0x30, ...[[6, 'ZW'], [10, 'Synthetic'], [11, 'Authenticator Attestation'], [3, 'Synthetic device']]
    .map(([kind, text]) => der(0x31, der(0x30, der(6, Buffer.from([0x55, 4, kind])), der(0x0c, Buffer.from(text))))));
  const algorithm = der(0x30, der(6, Buffer.from('2a8648ce3d040302', 'hex'))), day = time => der(0x17, Buffer.from(time + '0101000000Z'));
  const content = der(0x30, der(0xa0, der(2, Buffer.from([2]))), der(2, Buffer.from([1])), algorithm, name, der(0x30, day('20'), day('49')), name,
    createPublicKey(privateKey).export({ type: 'spki', format: 'der' }));
  return der(0x30, content, algorithm, der(3, Buffer.from([0]), sign('sha256', content, privateKey)));
}

export function authenticator(origin) {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' }), id = randomBytes(32);
  const { x, y } = publicKey.export({ format: 'jwk' });
  const cose = cbor(new Map([[1, 2], [3, -7], [-1, 1], [-2, Buffer.from(x, 'base64url')], [-3, Buffer.from(y, 'base64url')]]));
  const client = (type, options, change) => Buffer.from(JSON.stringify({ type, challenge: options.challenge, origin, crossOrigin: false, ...change.client }));
  const data = (rpId, change, attached) => Buffer.concat([sha256(change.rpId ?? rpId), Buffer.from([1 | (change.unverified ? 0 : 4) | (attached ? 64 : 0)]),
    Buffer.alloc(4), ...(attached ? [Buffer.alloc(16), Buffer.from([0, id.length]), id, cose] : [])]);
  const answer = response => ({ id: base64url(id), rawId: base64url(id), type: 'public-key', clientExtensionResults: {}, authenticatorAttachment: 'platform', response });
  return {
    id: base64url(id),
    create(options, change = {}) {
      const clientData = client('webauthn.create', options, change), authData = data(options.rp.id, change, true);
      const statement = change.statement ? change.statement(Buffer.concat([authData, sha256(clientData)]), privateKey) : { fmt: 'none', attStmt: new Map() };
      return answer({ clientDataJSON: base64url(clientData), transports: ['internal'],
        attestationObject: base64url(cbor(new Map([['fmt', statement.fmt], ['attStmt', statement.attStmt], ['authData', authData]]))) });
    },
    get(options, change = {}) {
      const clientData = client('webauthn.get', options, change), authData = data(options.rpId, change, false);
      const signature = sign('sha256', Buffer.concat([authData, sha256(clientData)]), privateKey);
      if (change.signature) signature[signature.length - 1] ^= 1;
      return { ...answer({ clientDataJSON: base64url(clientData), authenticatorData: base64url(authData), signature: base64url(signature) }), ...change.answer };
    },
  };
}
