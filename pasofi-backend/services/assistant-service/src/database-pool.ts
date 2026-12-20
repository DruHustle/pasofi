// Largest number of PostgreSQL connections this process opens. Production
// runtime roles have CONNECTION LIMIT 12 (infra/production/roles.sql), shared by
// every process that signs in with the role, so keep the sum within it.
// Unset or empty uses the service default; anything other than an integer from
// 1 to 50 stops startup instead of silently changing capacity.
export function databasePoolMax(fallback: number, raw = process.env.DATABASE_POOL_MAX): number {
  if (raw === undefined || raw.trim() === '') return fallback;
  const value = raw.trim();
  if (!/^[1-9][0-9]?$/.test(value) || Number(value) > 50) throw new Error('DATABASE_POOL_MAX must be an integer from 1 to 50');
  return Number(value);
}
