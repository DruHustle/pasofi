import { generateAuthenticationOptions, generateRegistrationOptions, verifyAuthenticationResponse, verifyRegistrationResponse,
  type AuthenticationResponseJSON, type RegistrationResponseJSON } from '@simplewebauthn/server';
import { COSEALG, decodeAttestationObject, decodeClientDataJSON, isoBase64URL } from '@simplewebauthn/server/helpers';
import type pg from 'pg';
import { OnesaError } from './onesa-staff.js';
import { opaqueHash } from './staff-crypto.js';

// Staff confirm a protected step with Face ID, a fingerprint or the screen lock. The key belongs to
// one sign-in and not to the person, so it disappears with it. Faces and fingerprints stay on the device.
export type PasskeyResponse = AuthenticationResponseJSON | RegistrationResponseJSON;
// What phones, tablets and computers offer for their own lock.
const algorithms = [COSEALG.ES256, COSEALG.RS256];
const refused = () => new OnesaError(400, 'passkey_not_accepted');
// The purpose is part of the stored value: a challenge for a proof never sets up a key, and neither
// can finish a sign-in, which shares this table.
const challengeHash = (challenge: string, setUp: boolean) => opaqueHash(`staff-passkey:${setUp ? 'set-up' : 'proof'}:${challenge}`);

export async function passkeyOptions(db: pg.Pool, callback: URL, session: Buffer, staff: Record<string, any>, setUp: boolean) {
  const rpID = callback.hostname;
  const options = setUp
    ? await generateRegistrationOptions({ rpID, rpName: 'PasoFi', userName: staff.display_name, userDisplayName: staff.display_name,
      attestationType: 'none', supportedAlgorithmIDs: algorithms,
      authenticatorSelection: { authenticatorAttachment: 'platform', residentKey: 'discouraged', userVerification: 'required' } })
    : await generateAuthenticationOptions({ rpID, userVerification: 'required', allowCredentials: [{ id: staff.passkey_id, transports: ['internal'] }] });
  await db.query('DELETE FROM staff_onesa_flows WHERE expires_at<=now()');
  await db.query("INSERT INTO staff_onesa_flows(state_hash,browser_hash,verifier,nonce,expires_at) VALUES($1,$2,'','',now()+interval '2 minutes')",
    [challengeHash(options.challenge, setUp), session]);
  return options;
}

export async function acceptPasskey(db: pg.Pool, callback: URL, session: Buffer, response: PasskeyResponse, setUp: boolean) {
  let challenge: string;
  try { challenge = decodeClientDataJSON(response.response.clientDataJSON).challenge; } catch { throw refused(); }
  // Used up before anything is checked, so that no answer gets a second try.
  const live = await db.query('DELETE FROM staff_onesa_flows WHERE state_hash=$1 AND browser_hash=$2 AND expires_at>now()',
    [challengeHash(challenge, setUp), session]);
  if (!live.rowCount) throw refused();
  const expected = { expectedChallenge: challenge, expectedOrigin: callback.origin, expectedRPID: callback.hostname, requireUserVerification: true };
  if (setUp) {
    const key = await registered(response as RegistrationResponseJSON, expected);
    const stored = key && await db.query(`UPDATE onesa_session_renewals SET passkey_id=$2,passkey_key=$3
      WHERE id=(SELECT renewal_id FROM staff_onesa_sessions WHERE token_hash=$1) AND passkey_id IS NULL`, [session, key.id, isoBase64URL.fromBuffer(key.publicKey)]);
    if (!stored?.rowCount) throw refused();
    return;
  }
  const key = (await db.query(`SELECT r.id,r.passkey_id,r.passkey_key FROM onesa_session_renewals r JOIN staff_onesa_sessions s ON s.renewal_id=r.id
    WHERE s.token_hash=$1`, [session])).rows[0];
  if (!key?.passkey_id || response.id !== key.passkey_id) throw refused();
  // Devices that keep the key in their password manager do not count its uses, so no count is kept.
  const proof = await verifyAuthenticationResponse({ response: response as AuthenticationResponseJSON, ...expected,
    credential: { id: key.passkey_id, publicKey: isoBase64URL.toBuffer(key.passkey_key), counter: 0 } }).catch(() => null);
  if (!proof?.verified) throw refused();
  await db.query('UPDATE onesa_session_renewals SET staff_mfa_at=now() WHERE id=$1', [key.id]);
}

/** Turns the device check off. The last proof goes too, so that only password and code can set up the next key. */
export async function forgetPasskey(db: pg.Pool, session: Buffer) {
  await db.query(`UPDATE onesa_session_renewals SET passkey_id=NULL,passkey_key=NULL,staff_mfa_at=LEAST(staff_mfa_at,now()-interval '5 minutes')
    WHERE id=(SELECT renewal_id FROM staff_onesa_sessions WHERE token_hash=$1) AND passkey_id IS NOT NULL`, [session]);
}

async function registered(response: RegistrationResponseJSON, expected: Pick<Parameters<typeof verifyRegistrationResponse>[0], 'expectedChallenge' | 'expectedOrigin' | 'expectedRPID' | 'requireUserVerification'>) {
  try {
    // No proof of the device's maker is asked for. One with certificates is refused unread, because
    // checking it can mean asking other servers.
    const statement = decodeAttestationObject(isoBase64URL.toBuffer(response.response.attestationObject));
    const format = statement.get('fmt');
    if (format !== 'none' && (format !== 'packed' || statement.get('attStmt').get('x5c'))) return null;
    const result = await verifyRegistrationResponse({ response, ...expected, supportedAlgorithmIDs: algorithms });
    return result.verified ? result.registrationInfo.credential : null;
  } catch { return null; }
}
