import { useId, useMemo, useState } from 'react';
import { isMetered, isTimeOnly, type MeteredProduct, type Product } from './business';
import Icon from './Icon';
import TimedBundles, { timedBundleEntries, timedBundleTerms } from './TimedBundles';
import BundleTypeTabs, { type BundleType } from './BundleTypeTabs';
import BundlePrice from './BundlePrice';
import BundleQuantity, { durationQuantity } from './BundleQuantity';

// Mirrors the web catalogue (pasofi-frontend/web/src/BundleCatalogue.tsx) so the
// app shows the same filters, sorting and bundle cards. Example mode is the
// unconfigured preview and never starts a purchase.
const fixedCatchphrase = 'Bundle up. Let’s go.';
type OfferTerms = Pick<Product, 'validity_seconds' | 'price_minor' | 'currency'>;
const filters = [
  { id: 'all', label: 'All bundles', short: 'All', matches: (_: OfferTerms) => true },
  { id: 'daily', label: 'Daily', short: 'Daily', matches: (b: OfferTerms) => b.validity_seconds <= 86400 },
  { id: 'short', label: 'Short stays', short: 'Short', matches: (b: OfferTerms) => b.validity_seconds > 86400 && b.validity_seconds <= 3 * 86400 },
  { id: 'weekly', label: 'Weekly', short: 'Weekly', matches: (b: OfferTerms) => b.validity_seconds > 3 * 86400 && b.validity_seconds <= 7 * 86400 },
  { id: 'longer', label: 'Longer', short: 'Longer', matches: (b: OfferTerms) => b.validity_seconds > 7 * 86400 && b.validity_seconds <= 27 * 86400 },
  { id: 'monthly', label: 'Monthly', short: 'Monthly', matches: (b: OfferTerms) => b.validity_seconds > 27 * 86400 },
];
const sorts = [
  { id: 'published', label: 'Default order' }, { id: 'price-asc', label: 'Price: low to high' }, { id: 'price-desc', label: 'Price: high to low' },
  { id: 'validity-asc', label: 'Duration: shortest first' }, { id: 'validity-desc', label: 'Duration: longest first' },
] as const;
type Sort = typeof sorts[number]['id'];

function compare(left: OfferTerms, right: OfferTerms, sort: Sort) {
  if (sort.startsWith('price-')) return left.currency.localeCompare(right.currency) || (sort === 'price-asc' ? left.price_minor - right.price_minor : right.price_minor - left.price_minor);
  if (sort === 'validity-asc') return left.validity_seconds - right.validity_seconds;
  if (sort === 'validity-desc') return right.validity_seconds - left.validity_seconds;
  return 0;
}
export function bundleData(bytes: string) {
  const amount = BigInt(bytes), unit = amount >= 1_000_000_000n ? 1_000_000_000n : 1_000_000n;
  const decimals = (amount % unit * 100n / unit).toString().padStart(2, '0').replace(/0+$/, '');
  return { amount: `${amount / unit}${decimals ? `.${decimals}` : ''}`, unit: unit === 1_000_000_000n ? 'GB' : 'MB' };
}
function perGbMinor(bundle: MeteredProduct) {
  const megabytes = Number(BigInt(bundle.byte_limit) / 1_000_000n);
  return megabytes > 0 ? bundle.price_minor * 1000 / megabytes : null;
}
function perGbLabel(bundle: MeteredProduct) {
  const minor = perGbMinor(bundle);
  if (minor === null) return null;
  const format = new Intl.NumberFormat('en-US', { style: 'currency', currency: bundle.currency });
  return minor < 1 ? `under ${format.format(0.01)}/GB` : `${format.format(Math.round(minor) / 100)}/GB`;
}
function bestValueIds(bundles: MeteredProduct[]) {
  const ids = new Set<string>();
  for (const currency of new Set(bundles.map(bundle => bundle.currency))) {
    const priced = bundles.filter(bundle => bundle.currency === currency).map(bundle => ({ id: bundle.id, value: perGbMinor(bundle) }))
      .filter((item): item is { id: string; value: number } => item.value !== null).sort((left, right) => left.value - right.value);
    if (priced.length >= 3 && priced[0].value < priced[1].value) ids.add(priced[0].id);
  }
  return ids;
}

export default function MobileCatalogue({ bundles: publishedProducts, example, error, checking, availabilityUnavailable, purchasable, allowanceContractVersion, retry, choose, help, seeAll, headingLevel = 2 }: {
  bundles: Product[] | null; example: boolean; error: boolean; checking: boolean; availabilityUnavailable: boolean; purchasable: boolean;
  allowanceContractVersion?: 2;
  retry: () => void; choose: (bundle: Product) => void; help: () => void; seeAll?: () => void; headingLevel?: 1 | 2;
}) {
  const catalogueId = useId();
  const preview = Boolean(seeAll);
  const bundles = useMemo(() => publishedProducts === null ? null : publishedProducts.filter(isMetered), [publishedProducts]);
  const unlimited = useMemo(() => publishedProducts?.filter(isTimeOnly) ?? [], [publishedProducts]);
  const timed = useMemo(() => timedBundleEntries(error ? [] : unlimited), [unlimited, error]);
  const [type, setType] = useState<BundleType>('fixed');
  const [filter, setFilter] = useState('all'), [sort, setSort] = useState<Sort>('published');
  const allTerms = [...(bundles ?? []), ...timed.map(timedBundleTerms)];
  const available = filters.filter(f => f.id === 'all' || f.id === filter || allTerms.some(f.matches));
  const selected = filters.find(f => f.id === filter) ?? filters[0];
  const visible = (bundles?.filter(selected.matches) ?? []).sort((left, right) => compare(left, right, sort));
  const visibleTimed = timed.filter(entry => selected.matches(timedBundleTerms(entry)))
    .sort((left, right) => compare(timedBundleTerms(left), timedBundleTerms(right), sort));
  const total = type === 'fixed' ? bundles?.length ?? 0 : timed.length;
  const shown = type === 'fixed' ? visible.length : visibleTimed.length;
  const multipleCurrencies = new Set(allTerms.map(offer => offer.currency)).size > 1;
  const best = bestValueIds(bundles ?? []);
  const Heading = headingLevel === 1 ? 'h1' : 'h2';
  const cardHeadingLevel = headingLevel === 1 ? 2 : 3;
  const CardHeading = cardHeadingLevel === 2 ? 'h2' : 'h3';
  const controls = <>
    <p className="pf-bundle-description" id={`${catalogueId}-description`}>{type === 'fixed'
      ? fixedCatchphrase : 'Unlimited data at your fingertips.'}</p>
    {example && <p className="pf-example-note"><Icon name="info" />Example bundles. Prices and terms are illustrative and may change before launch.</p>}
    {!preview && <>
      <div className="pf-filter-row" role="group" aria-label="Bundle duration">{available.map(f => <button key={f.id} aria-pressed={filter === f.id} aria-label={f.short === f.label ? undefined : f.label} onClick={() => setFilter(f.id)}>{f.short === f.label ? f.label : <><span className="pf-filter-full">{f.label}</span><span className="pf-filter-short" aria-hidden="true">{f.short}</span></>}</button>)}</div>
      <div className="pf-catalogue-toolbar">
        <div className="pf-catalogue-caption"><span>{example ? 'Example bundles · demo only' : 'Bundles'}</span><span role="status" aria-atomic="true">{error ? 'Bundle information unavailable' : publishedProducts === null ? 'Checking bundles…'
          : `Showing ${shown} of ${total} ${total === 1 ? 'bundle' : 'bundles'}`}</span></div>
        <label className="pf-sort" htmlFor={`${catalogueId}-sort`}><span>Sort bundles</span><select id={`${catalogueId}-sort`} value={sort} disabled={publishedProducts === null || error} onChange={event => setSort(event.target.value as Sort)}>{sorts.map(option => <option key={option.id} value={option.id}>{option.label}</option>)}</select></label>
      </div>
      {multipleCurrencies && sort.startsWith('price-') && <p className="pf-catalogue-sort-note">Prices are grouped by currency.</p>}
    </>}
    {!example && !checking && publishedProducts !== null && publishedProducts.length > 0 && !error && !purchasable && <div className="pf-purchase-availability" role="status">{availabilityUnavailable
      ? <><strong>Purchase status unavailable</strong><span>Try again to check the current ways to pay.</span><button type="button" className="mobile-secondary" onClick={retry}>Retry availability</button></>
      : <><strong>Purchases paused</strong><span>Check again later or ask a PasoFi agent.</span></>}</div>}
    {error ? <div className="pf-empty" role="status"><CardHeading>Let’s try that again.</CardHeading><p>Bundle information is temporarily unavailable.</p><button className="mobile-secondary" onClick={retry}>Retry bundles</button></div>
      : publishedProducts === null && <div className="pf-bundle-grid" role="status" aria-label="Loading bundle information">{[1, 2, 3].map(i => <div key={i} className="pf-bundle-skeleton" aria-hidden="true"><span /><span /><span /></div>)}</div>}
  </>;
  const noMatches = <div className="pf-empty" role="status"><CardHeading>No bundles match this duration.</CardHeading><p>Try another filter.</p><button className="mobile-secondary" onClick={() => setFilter('all')}>Show all bundles</button></div>;
  const fixedBundles = error || bundles === null ? null : <>
    {bundles.length === 0 ? <div className="pf-empty"><CardHeading>More connection is on the way.</CardHeading><p role="status">No bundles are published yet.</p><button className="mobile-secondary" onClick={retry}>Refresh availability</button></div>
      : visible.length === 0 ? noMatches
      : <div className="pf-bundle-grid" role="group" aria-label="Data bundles" tabIndex={0}>{visible.map(bundle => {
        const data = bundleData(bundle.byte_limit), perGb = perGbLabel(bundle);
        const duration = durationQuantity(bundle.validity_seconds);
        const name = `${data.amount} ${data.unit} for ${duration.amount} ${duration.unit}`;
        const nameId = `${catalogueId}-${bundle.id}`;
        // The preview shows the same Buy button as the website, disabled: it never starts a purchase.
        const label = example ? `Buy ${name} (not available in this preview)`
          : checking ? `Checking ${name} purchase availability` : purchasable ? `Buy ${name}`
          : availabilityUnavailable ? `${name} purchase status unavailable` : `${name} purchasing is not available`;
        return <article className="pf-bundle-card" key={bundle.id} data-bundle-id={bundle.id} aria-labelledby={`${nameId}-quantity ${nameId}`} data-best-value={best.has(bundle.id) || undefined}>
          <div className="pf-bundle-top"><span className="pf-plan-name" id={nameId}>{duration.amount} {duration.unit}</span>{best.has(bundle.id) && <span className="pf-bundle-badge">Best value</span>}</div>
          <BundleQuantity headingLevel={cardHeadingLevel} id={`${nameId}-quantity`} {...data} />
          <div className="pf-bundle-price" id={`${nameId}-price`}><BundlePrice minor={bundle.price_minor} currency={bundle.currency} /><span><abbr title={bundle.currency === 'USD' ? 'US dollars' : bundle.currency}>{bundle.currency}</abbr>{perGb && <span className="pf-per-gb"> · {perGb}</span>}</span></div>
          <button className="pf-card-button" aria-label={label} aria-describedby={`${nameId}-price`} disabled={example || checking || !purchasable} onClick={() => choose(bundle)}>{example ? 'Buy' : checking ? 'Checking…' : purchasable ? 'Buy' : availabilityUnavailable ? 'Unavailable' : 'Paused'}</button>
        </article>;
      })}</div>}
  </>;
  return <section className={preview ? 'pf-catalogue pf-catalogue--preview' : 'pf-catalogue'} aria-labelledby="catalogue-heading">
    <div className="pf-section-heading"><Heading id="catalogue-heading" tabIndex={-1}>Find your fit.</Heading>{seeAll
      ? <button className="pf-text-link" onClick={seeAll}>See all bundles <Icon name="arrow" /></button>
      : <button className="pf-text-link" onClick={help}>Help & FAQs <Icon name="arrow" /></button>}</div>
    <BundleTypeTabs selected={type} onSelect={setType} controls={controls} fixed={fixedBundles} unlimited={error || publishedProducts === null ? null : visibleTimed.length ? <TimedBundles headingLevel={cardHeadingLevel} entries={visibleTimed} checking={checking}
      canBuy={!example && purchasable && allowanceContractVersion === 2}
      availabilityUnavailable={availabilityUnavailable || allowanceContractVersion !== 2} buy={choose} describedBy={`${catalogueId}-description`} /> : noMatches} />
    {!preview && <div className="pf-bundle-terms"><Icon name="shield" /><p><strong>Simple, upfront terms.</strong> One-off prices. Time starts on your first successful connection. One active connection per customer.</p></div>}
  </section>;
}
