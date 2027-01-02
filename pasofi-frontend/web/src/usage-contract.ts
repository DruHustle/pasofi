export type MeteredTotals = { bundleCount: number; allowanceBytes: string; usedBytes: string; remainingBytes: string };
export type TimedUsageEntitlement = { id: string; bundleId: string; validitySeconds: number; purchasedAt: string; startBy: string; activatedAt: string | null; expiresAt: string | null; consumedBytes: string };
export type UsageSnapshot = {
  contractVersion?: 2; hasUsableAllowance?: boolean;
  timeOnly?: { active: TimedUsageEntitlement[]; queued: TimedUsageEntitlement[] };
  customerId: string; asOf: string; totals: MeteredTotals; active: MeteredTotals; queued: MeteredTotals;
  lifetimeAccountedBytes: string; reservationOutstandingBytes: string; lastAccountingAt: string | null;
  session: null | {
    grantId: string; entitlementId: string; siteId: string; nasId?: string | null; state: 'pending' | 'active' | 'uncertain';
    issuedAt: string; deadline: string; lastAccountingAt: string | null;
    allowanceType?: 'metered' | 'time_only'; reservedBytes: string | null; chargedBytes: string; reservationOutstandingBytes: string | null;
    disconnectRequested: boolean; accountingAnomaly: boolean; accountingStale: boolean; connected: boolean;
  };
  hold: { active: boolean; reason: string | null; since: string | null;
    /** The purchase under review, as administrators see it. Older services leave it out. */
    reference?: { bundleId: string; purchasedAt: string; invoiceNumber: string | null; cardSerial: string | null } };
  connectivity: 'none' | 'pending' | 'recent_accounting' | 'stale' | 'uncertain' | 'held';
  accounting: { expectedIntervalSeconds: number; staleAfterSeconds: number; pollAfterSeconds: number };
  /** Read it with `phonesOf`. */
  phones?: unknown;
  entitlementUpdates: { allowance_type?: 'metered' | 'time_only'; id: string; consumed_bytes: string; activated_at: string | null; revoked_at: string | null; start_by: string; expires_at: string | null }[];
};
/** The phones that use the running bundle, or else the next one. `next`: so many may use the bundle after it, which is more. */
export type PhonesInUse = { allowed: number; inUse: number; thisPhone: boolean; next?: number };

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const bytes = (value: unknown): value is string => typeof value === 'string' && /^(0|[1-9][0-9]{0,79})$/.test(value);
const date = (value: unknown): value is string => typeof value === 'string' && Number.isFinite(Date.parse(value));
const optionalDate = (value: unknown) => value === null || date(value);
const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
function validAllowance(value: unknown): value is MeteredTotals {
  return record(value) && Number.isSafeInteger(value.bundleCount) && Number(value.bundleCount) >= 0 && bytes(value.allowanceBytes) && bytes(value.usedBytes) && bytes(value.remainingBytes)
    && BigInt(value.usedBytes) + BigInt(value.remainingBytes) === BigInt(value.allowanceBytes);
}
/** Null from a service that lets one phone use every bundle. Then `session` is the customer's one connection, on whichever phone it is. */
export function phonesOf(snapshot: { phones?: unknown } | null | undefined): PhonesInUse | null {
  const phones = snapshot?.phones;
  if (!record(phones) || !Number.isInteger(phones.allowed) || Number(phones.allowed) < 1 || !Number.isInteger(phones.inUse) || Number(phones.inUse) < 0 || typeof phones.thisPhone !== 'boolean') return null;
  const allowed = Number(phones.allowed), next = Number.isInteger(phones.next) && Number(phones.next) > allowed ? Number(phones.next) : undefined;
  return { allowed, inUse: Number(phones.inUse), thisPhone: phones.thisPhone, ...next && { next } };
}
/** The same for a bundle that several phones use at once. `session` is then only this window's own connection, and null says nothing about the other phones. */
export function sharedPhones(snapshot: { phones?: unknown } | null | undefined): PhonesInUse | null {
  const phones = phonesOf(snapshot);
  return phones && phones.allowed > 1 ? phones : null;
}
export function validUsageSnapshot(value: unknown, version: 1 | 2 = 1): value is UsageSnapshot {
  if (!record(value) || typeof value.customerId !== 'string' || !uuid.test(value.customerId) || !date(value.asOf)
    || !validAllowance(value.totals) || !validAllowance(value.active) || !validAllowance(value.queued)
    || !bytes(value.lifetimeAccountedBytes) || !bytes(value.reservationOutstandingBytes) || !optionalDate(value.lastAccountingAt)
    || !record(value.hold) || typeof value.hold.active !== 'boolean' || !(value.hold.reason === null || typeof value.hold.reason === 'string') || !optionalDate(value.hold.since)
    || !['none', 'pending', 'recent_accounting', 'stale', 'uncertain', 'held'].includes(String(value.connectivity))
    || !record(value.accounting) || !['expectedIntervalSeconds', 'staleAfterSeconds', 'pollAfterSeconds'].every(key => Number.isSafeInteger(value.accounting && (value.accounting as Record<string, unknown>)[key]) && Number((value.accounting as Record<string, unknown>)[key]) > 0)
    || !Array.isArray(value.entitlementUpdates) || value.entitlementUpdates.length > 101) return false;
  if (version === 2) {
    if (value.contractVersion !== 2 || typeof value.hasUsableAllowance !== 'boolean' || !record(value.timeOnly)
      || !Array.isArray(value.timeOnly.active) || !Array.isArray(value.timeOnly.queued)) return false;
    const timed = [...value.timeOnly.active, ...value.timeOnly.queued];
    if (timed.length > 10000 || !timed.every(validTimedEntitlement) || new Set(timed.map(item => item.id)).size !== timed.length
      || !value.timeOnly.active.every(item => item.activatedAt !== null && item.expiresAt !== null && Date.parse(item.expiresAt) > Date.parse(value.asOf as string))
      || !value.timeOnly.queued.every(item => item.activatedAt === null && item.expiresAt === null && Date.parse(item.startBy) >= Date.parse(value.asOf as string))) return false;
  } else if (value.contractVersion !== undefined || value.timeOnly !== undefined || value.hasUsableAllowance !== undefined) return false;
  const { totals, active, queued } = value;
  if (totals.bundleCount !== active.bundleCount + queued.bundleCount
    || (['allowanceBytes', 'usedBytes', 'remainingBytes'] as const).some(key => BigInt(totals[key]) !== BigInt(active[key]) + BigInt(queued[key]))) return false;
  if (value.session !== null) {
    const session = value.session;
    if (!record(session) || !['grantId', 'entitlementId', 'siteId'].every(key => typeof session[key] === 'string' && uuid.test(session[key] as string))
      || (session.nasId != null && (typeof session.nasId !== 'string' || !uuid.test(session.nasId)))
      || !['pending', 'active', 'uncertain'].includes(String(session.state)) || !date(session.issuedAt) || !date(session.deadline) || !optionalDate(session.lastAccountingAt)
      || !bytes(session.chargedBytes) || !(version === 2 && session.allowanceType === 'time_only'
        ? session.reservedBytes === null && session.reservationOutstandingBytes === null
        : (session.allowanceType === 'metered' || (version === 1 && session.allowanceType === undefined)) && bytes(session.reservedBytes) && bytes(session.reservationOutstandingBytes))
      || !['disconnectRequested', 'accountingAnomaly', 'accountingStale', 'connected'].every(key => typeof session[key] === 'boolean')) return false;
  }
  return value.entitlementUpdates.every(item => record(item) && typeof item.id === 'string' && uuid.test(item.id) && bytes(item.consumed_bytes)
    && (version === 2 ? ['metered', 'time_only'].includes(String(item.allowance_type)) : item.allowance_type === undefined || item.allowance_type === 'metered')
    && optionalDate(item.activated_at) && optionalDate(item.revoked_at) && date(item.start_by) && optionalDate(item.expires_at));
}

function validTimedEntitlement(value: unknown): value is TimedUsageEntitlement {
  return record(value) && typeof value.id === 'string' && uuid.test(value.id)
    && typeof value.bundleId === 'string' && /^[a-z][a-z0-9-]{0,39}$/.test(value.bundleId)
    && Number.isSafeInteger(value.validitySeconds) && Number(value.validitySeconds) > 0
    && date(value.purchasedAt) && date(value.startBy) && optionalDate(value.activatedAt) && optionalDate(value.expiresAt)
    && bytes(value.consumedBytes);
}
