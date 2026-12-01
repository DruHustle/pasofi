import { useId } from 'react';
import BundlePrice from './BundlePrice';
import BundleQuantity, { durationQuantity } from './BundleQuantity';
import type { TimeOnlyProduct } from './business';
import './timed-bundles.css';

// Planned offers are never Products and never receive a checkout callback.
// Published terms always come from the validated versioned catalogue.
type TimedBundleDraft = {
  readonly id: string;
  readonly durationSeconds: number;
  readonly price: { readonly minor: number; readonly currency: string };
  readonly purchasable: false;
};
type Entry = { kind: 'published'; product: TimeOnlyProduct } | { kind: 'planned'; draft: TimedBundleDraft };

const timedBundles: readonly TimedBundleDraft[] = [
  { id: 'unlimited-30m-v1', durationSeconds: 1800, price: { minor: 50, currency: 'USD' }, purchasable: false },
  { id: 'unlimited-1h-v1', durationSeconds: 3600, price: { minor: 75, currency: 'USD' }, purchasable: false },
  { id: 'unlimited-5h-v1', durationSeconds: 18000, price: { minor: 150, currency: 'USD' }, purchasable: false },
  { id: 'unlimited-day-v1', durationSeconds: 86400, price: { minor: 200, currency: 'USD' }, purchasable: false },
  { id: 'unlimited-week-v1', durationSeconds: 604800, price: { minor: 600, currency: 'USD' }, purchasable: false },
  { id: 'unlimited-month-v1', durationSeconds: 2592000, price: { minor: 1500, currency: 'USD' }, purchasable: false },
];

export default function TimedBundles({ published = [], checking = false, canBuy = false, availabilityUnavailable = false, buy }: {
  published?: TimeOnlyProduct[]; checking?: boolean; canBuy?: boolean; availabilityUnavailable?: boolean;
  buy?: (bundle: TimeOnlyProduct, button: HTMLButtonElement) => void;
}) {
  const id = useId();
  const entries: Entry[] = timedBundles.map(draft => {
    const product = published.find(bundle => bundle.id === draft.id);
    return product ? { kind: 'published', product } : { kind: 'planned', draft };
  });
  for (const product of published) {
    if (!timedBundles.some(draft => draft.id === product.id)) entries.push({ kind: 'published', product });
  }
  const purchasable = canBuy && !checking && Boolean(buy);
  return <div className="pf-timed-bundles">
    <p className="pf-timed-note" id={`${id}-note`}>Unlimited data at your fingertips.</p>
    <ul className="pf-bundle-grid pf-timed-row" role="list" aria-label="Unlimited bundles" aria-describedby={`${id}-note`} tabIndex={0}>
      {entries.map(entry => {
        const offer = entry.kind === 'published' ? {
          id: entry.product.id,
          durationSeconds: entry.product.validity_seconds,
          price: { minor: entry.product.price_minor, currency: entry.product.currency },
        } : entry.draft;
        const duration = durationQuantity(offer.durationSeconds);
        const label = `${duration.amount} ${duration.unit}`;
        const actionLabel = checking ? `Checking ${label} unlimited bundle availability`
          : purchasable ? `Buy ${label} unlimited bundle` : `${label} unlimited bundle purchasing is not available`;
        return <li className="pf-bundle-card pf-timed-card" key={offer.id} aria-label={label}>
          <BundleQuantity {...duration} />
          <div className="pf-bundle-price"><BundlePrice minor={offer.price.minor} currency={offer.price.currency} /><span className="pf-timed-currency">{offer.price.currency}</span></div>
          {entry.kind === 'published' ? <button type="button" className="pf-button pf-button-primary" disabled={!purchasable} aria-label={actionLabel}
            onClick={event => { if (purchasable) buy?.(entry.product, event.currentTarget); }}>
            {checking ? 'Checking…' : purchasable ? 'Buy' : availabilityUnavailable ? 'Unavailable' : 'Paused'}
          </button> : <span className="pf-timed-coming-soon">Coming soon</span>}
        </li>;
      })}
    </ul>
  </div>;
}
