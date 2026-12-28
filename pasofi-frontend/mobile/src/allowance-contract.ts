/** Commercial allowance contracts. Legacy responses may omit only the metered tag. */
export type AllowanceType = 'metered' | 'time_only';
export type MeteredAllowance = { allowance_type?: 'metered'; byte_limit: string };
export type TimeOnlyAllowance = { allowance_type: 'time_only'; byte_limit: null };
export type AllowanceTerms = MeteredAllowance | TimeOnlyAllowance;
export type CamelAllowanceTerms = { allowanceType?: 'metered'; byteLimit: string }
  | { allowanceType: 'time_only'; byteLimit: null };
export type AllowanceContractVersion = 1 | 2;

export function isTimeOnly<T extends AllowanceTerms>(value: T): value is T & TimeOnlyAllowance {
  return value.allowance_type === 'time_only';
}
export function isMetered<T extends AllowanceTerms>(value: T): value is T & MeteredAllowance {
  return value.allowance_type !== 'time_only';
}
export function validAllowanceTerms(value: unknown, version: AllowanceContractVersion = 1): value is AllowanceTerms {
  if (!value || typeof value !== 'object') return false;
  const terms = value as Record<string, unknown>;
  return terms.allowance_type === 'time_only' ? terms.byte_limit === null
    : (terms.allowance_type === 'metered' || (version === 1 && terms.allowance_type === undefined))
      && typeof terms.byte_limit === 'string' && /^[1-9][0-9]{0,29}$/.test(terms.byte_limit);
}
export function validCamelAllowanceTerms(value: unknown, version: AllowanceContractVersion = 1): value is CamelAllowanceTerms {
  if (!value || typeof value !== 'object') return false;
  const terms = value as Record<string, unknown>;
  return validAllowanceTerms({ allowance_type: terms.allowanceType, byte_limit: terms.byteLimit }, version);
}
export function allowanceDataLabel(value: AllowanceTerms | CamelAllowanceTerms): string {
  const snake = 'byte_limit' in value;
  const type = snake ? value.allowance_type : value.allowanceType;
  if (type === 'time_only') return 'Unlimited data';
  const bytes = BigInt((snake ? value.byte_limit : value.byteLimit)!);
  const whole = new Intl.NumberFormat().format(bytes / 1_000_000_000n);
  const fraction = String(bytes % 1_000_000_000n).padStart(9, '0').replace(/0+$/, '');
  return `${whole}${fraction ? `.${fraction}` : ''} GB`;
}

// This is a deployment capability, never account authority. Only an explicit
// version 2 advertisement changes routes; current production remains version 1.
let advertisedVersion: AllowanceContractVersion = 1;
export function allowanceContractVersion(): AllowanceContractVersion { return advertisedVersion; }
export function observeAllowanceCapabilities(value: unknown) {
  if (!value || typeof value !== 'object') return;
  const capabilities = value as Record<string, unknown>;
  if (typeof capabilities.demo === 'boolean') advertisedVersion = capabilities.allowanceContractVersion === 2 ? 2 : 1;
}

const uuid = '[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}';
const allowanceRoutes = [
  /^\/api\/(?:bundles|access|usage|orders|payments\/methods|agent-checkouts\/preview|receipt-pairings|vouchers\/redeem|network\/credentials)$/,
  new RegExp(`^/api/orders/${uuid}/(?:status|checkout|mock-payment|expire-unused|ecocash-code|demo-confirm)$`),
  new RegExp(`^/api/receipt-pairings/${uuid}(?:/cancel)?$`),
  /^\/api\/staff\/(?:inventory|sales(?:\/search)?|agent-checkouts|cash-references\/lookup)$/,
  new RegExp(`^/api/staff/sales/${uuid}/receipt$`),
  new RegExp(`^/api/staff/agent-checkouts/${uuid}$`),
  /^\/api\/admin\/(?:inventory\/(?:allocations|returns)|bundles(?:\/[a-z][a-z0-9-]{0,39})?)$/,
  /^\/api\/(?:admin\/voucher-cards\/batches|staff\/voucher-cards\/lookup)$/,
  new RegExp(`^/api/admin/voucher-cards/batches/${uuid}/(?:sheet|void)$`),
];
export function allowanceApiPath(path: string, version: AllowanceContractVersion = advertisedVersion): string {
  const pathname = path.split('?')[0];
  return version === 2 && allowanceRoutes.some(rule => rule.test(pathname)) ? path.replace('/api/', '/api/v2/') : path;
}
export function isAllowanceRoute(path: string): boolean {
  return allowanceRoutes.some(rule => rule.test(path.split('?')[0].replace(/^\/api\/v2\//, '/api/')));
}

/** Validate changed immutable terms at the transport boundary before rendering.
 * V1 omission is normalized to metered; null and unknown modes never become GB.
 * The response is copied so saved payloads and retry fingerprints stay untouched.
 */
export function decodeAllowanceResponse<T>(value: T, version: AllowanceContractVersion): T {
  function visit(item: unknown, depth: number): unknown {
    if (depth > 32) throw Error('invalid_allowance_contract');
    if (Array.isArray(item)) return item.map(child => visit(child, depth + 1));
    if (!item || typeof item !== 'object') return item;
    const source = item as Record<string, unknown>;
    const result: Record<string, unknown> = Object.fromEntries(Object.entries(source).map(([key, child]) => [key, visit(child, depth + 1)]));
    if ('byte_limit' in source) {
      if (!validAllowanceTerms(source, version) || (version === 1 && source.allowance_type === 'time_only')) throw Error('invalid_allowance_contract');
      result.allowance_type = source.allowance_type ?? 'metered';
    }
    if ('byteLimit' in source) {
      if (!validCamelAllowanceTerms(source, version) || (version === 1 && source.allowanceType === 'time_only')) throw Error('invalid_allowance_contract');
      result.allowanceType = source.allowanceType ?? 'metered';
    }
    return result;
  }
  return visit(value, 0) as T;
}
