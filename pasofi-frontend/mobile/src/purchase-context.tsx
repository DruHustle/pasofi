import { useEffect, useRef, useState } from 'react';
import { api, ApiError } from './api';

export type PurchaseSelection = { status: 'ready'; site: { id: string; name: string }; source: 'network_session' | 'sole_qualified_site' }
  | { status: 'unavailable'; reason: 'no_qualified_site' | 'ambiguous_sites' | 'ambiguous_session' };
export type PurchaseContext = { asOf: string; cash: PurchaseSelection; online: PurchaseSelection };
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
function validSelection(value: unknown): value is PurchaseSelection {
  return record(value) && (value.status === 'ready'
    ? record(value.site) && typeof value.site.id === 'string' && uuid.test(value.site.id) && typeof value.site.name === 'string' && value.site.name.trim().length > 0 && ['network_session', 'sole_qualified_site'].includes(String(value.source))
    : value.status === 'unavailable' && ['no_qualified_site', 'ambiguous_sites', 'ambiguous_session'].includes(String(value.reason)));
}
export function validPurchaseContext(value: unknown): value is PurchaseContext {
  return record(value) && typeof value.asOf === 'string' && Number.isFinite(Date.parse(value.asOf)) && validSelection(value.cash) && validSelection(value.online);
}
export function usePurchaseContext({ owner, sessionLoading, active, channel, publicContext, attempt, invalid }: {
  owner: string | null; sessionLoading: boolean; active: boolean; channel: 'cash' | 'online'; publicContext: PurchaseContext | null; attempt: number; invalid: (owner: string) => void;
}) {
  const input = `${owner}:${channel}:${attempt}:${active}:${sessionLoading}`;
  const scope = useRef({ input, revision: 0 });
  if (scope.current.input !== input) scope.current = { input, revision: scope.current.revision + 1 };
  // Re-entering the same payment screen needs a new read; a cached result from
  // its previous visit must not briefly enable a new purchase before effects run.
  const key = `${input}:${scope.current.revision}`;
  const [result, setResult] = useState<{ key: string; context: PurchaseContext | null; loading: boolean; failed: boolean } | null>(null);
  const current = useRef({ owner, invalid }); current.current = { owner, invalid };
  useEffect(() => {
    if (!active || sessionLoading || !owner) { setResult(null); return; }
    const expectedOwner = owner, controller = new AbortController();
    const accepts = () => !controller.signal.aborted && current.current.owner === expectedOwner;
    setResult({ key, context: null, loading: true, failed: false });
    api<{ customerId?: unknown; purchaseContext?: unknown }>('/api/network/session', { signal: controller.signal }).then(value => {
      if (typeof value.customerId !== 'string' || !uuid.test(value.customerId)) throw Error('invalid_purchase_context_owner');
      if (value.customerId !== expectedOwner) throw new ApiError(401, 'session_changed');
      if (!validPurchaseContext(value.purchaseContext)) throw Error('invalid_purchase_context');
      if (accepts()) setResult({ key, context: value.purchaseContext, loading: false, failed: false });
    }).catch(error => {
      if (!accepts()) return;
      setResult({ key, context: null, loading: false, failed: true });
      if (error instanceof ApiError && error.status === 401) current.current.invalid(expectedOwner);
    });
    return () => controller.abort();
  }, [key, sessionLoading]);
  const privateResult = result?.key === key ? result : null;
  const context = !active || sessionLoading ? null : owner ? privateResult?.context ?? null : publicContext;
  return { selection: context?.[channel] ?? null, asOf: context?.asOf ?? null, loading: active && (sessionLoading || !!owner && (!privateResult || privateResult.loading)), failed: active && !sessionLoading && (owner ? privateResult?.failed ?? false : !publicContext) };
}
export function PurchaseContextNotice({ show, loading, retry }: {
  show: boolean; loading: boolean; retry: () => void;
}) {
  if (!show) return null;
  return <div className="notice" role="status">
    <p>{loading ? 'Checking checkout availability…' : 'Checkout is unavailable here. Try again or ask an agent for help.'}</p>
    {!loading && <button type="button" className="secondary" onClick={retry}>Retry checkout</button>}
  </div>;
}
