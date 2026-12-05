export const replayIngestHost = 'o4512455848427520.ingest.de.sentry.io';
const project = '4512541030482000';
const publicKey = /^[a-f0-9]{32}$/i;

export function replayEnvironment(value: unknown, dsn: unknown) {
  if ((value === '' || value === undefined) && (dsn === '' || dsn === undefined)) return null;
  if ((value !== 'production' && value !== 'qa') || typeof dsn !== 'string') {
    throw Error('PasoFi Replay needs a valid environment and the approved Sentry DSN');
  }
  let address: URL;
  try { address = new URL(dsn); } catch { throw Error('Invalid PasoFi Replay Sentry DSN'); }
  if (address.origin !== 'https://' + replayIngestHost || address.pathname !== '/' + project ||
      !publicKey.test(address.username) || address.password || address.search || address.hash ||
      dsn !== 'https://' + address.username + '@' + replayIngestHost + '/' + project) {
    throw Error('Invalid PasoFi Replay Sentry DSN');
  }
  return value;
}
