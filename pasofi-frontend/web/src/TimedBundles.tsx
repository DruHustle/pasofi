import { useId } from 'react';
import Icon from './Icon';
import BundlePrice from './BundlePrice';
import type { TimeOnlyProduct } from './business';
import './timed-bundles.css';

// Planned offers are never Products and never receive a checkout callback.
// Published terms always come from the validated versioned catalogue.
type TimedBundleDraft = {
  readonly id: string;
  readonly label: string;
  readonly durationSeconds: number;
  readonly price: { readonly minor: number; readonly currency: string };
  readonly purchasable: false;
};
type Entry = { kind: 'published'; product: TimeOnlyProduct } | { kind: 'planned'; draft: TimedBundleDraft };

const timedBundles: readonly TimedBundleDraft[] = [
  { id: 'unlimited-30m-v1', label: '30 min', durationSeconds: 1800, price: { minor: 50, currency: 'USD' }, purchasable: false },
  { id: 'unlimited-1h-v1', label: '1 hour', durationSeconds: 3600, price: { minor: 75, currency: 'USD' }, purchasable: false },
  { id: 'unlimited-5h-v1', label: '5 hours', durationSeconds: 18000, price: { minor: 150, currency: 'USD' }, purchasable: false },
  { id: 'unlimited-day-v1', label: 'Day', durationSeconds: 86400, price: { minor: 200, currency: 'USD' }, purchasable: false },
  { id: 'unlimited-week-v1', label: 'Week', durationSeconds: 604800, price: { minor: 600, currency: 'USD' }, purchasable: false },
  { id: 'unlimited-month-v1', label: 'Month', durationSeconds: 2592000, price: { minor: 1500, currency: 'USD' }, purchasable: false },
];

function durationDetail(seconds: number) {
  if (seconds > 86400 && seconds % 86400 === 0) return `${seconds / 86400} days`;
  if (seconds % 3600 === 0) return `${seconds / 3600} ${seconds === 3600 ? 'hour' : 'hours'}`;
  if (seconds % 60 === 0) return `${seconds / 60} ${seconds === 60 ? 'minute' : 'minutes'}`;
  return `${seconds} ${seconds === 1 ? 'second' : 'seconds'}`;
}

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
    <p className="pf-timed-note" id={`${id}-note`}>For heavier use within your chosen time. Once activated, time runs continuously, including while disconnected.</p>
    <ul className="pf-bundle-grid pf-timed-row" role="list" aria-label="Unlimited bundles" aria-describedby={`${id}-note`} tabIndex={0}>
      {entries.map(entry => {
        const offer = entry.kind === 'published' ? {
          id: entry.product.id,
          label: timedBundles.find(draft => draft.durationSeconds === entry.product.validity_seconds)?.label ?? durationDetail(entry.product.validity_seconds),
          durationSeconds: entry.product.validity_seconds,
          price: { minor: entry.product.price_minor, currency: entry.product.currency },
        } : entry.draft;
        const actionLabel = checking ? `Checking ${offer.label} unlimited bundle availability`
          : purchasable ? `Buy ${offer.label} unlimited bundle` : `${offer.label} unlimited bundle purchasing is not available`;
        return <li className="pf-bundle-card pf-timed-card" key={offer.id} aria-labelledby={`${id}-${offer.id}`}>
          <div className="pf-bundle-top"><span className="pf-plan-name" id={`${id}-${offer.id}`}>{offer.label}</span></div>
          <h3 aria-label="Unlimited data">Unlimited <span>data</span></h3>
          <p className="pf-validity pf-timed-duration"><Icon name="clock" />{durationDetail(offer.durationSeconds)}</p>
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
