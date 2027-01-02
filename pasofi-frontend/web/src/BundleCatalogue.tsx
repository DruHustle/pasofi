import { useEffect, useId, useMemo, useState, type ReactNode } from 'react';
import { isMetered, isTimeOnly, phoneCount, type Capabilities, type MeteredProduct, type Product } from './business';
import Icon from './Icon';
import TimedBundles, { timedBundleEntries, timedBundleTerms } from './TimedBundles';
import BundleTypeTabs, { type BundleType } from './BundleTypeTabs';
import BundlePrice from './BundlePrice';
import BundleQuantity, { durationQuantity } from './BundleQuantity';

const hotspotBuild = import.meta.env.VITE_PASOFI_HOTSPOT_PORTAL === '1';
const narrowViewport = '(max-width: 599px)';
// The first thing people ask before they buy: does it work on my other phone too?
const devicesLine = (products: Product[] | null) => products?.some(phoneCount)
  ? 'Buy once. Use it on all your devices. Each bundle says how many at once.' : 'Buy once. Use it on all your devices, one at a time.';
type BundleTerms = Pick<Product, 'validity_seconds' | 'price_minor' | 'currency'>;

const filters = [
  { id: 'all', label: 'All bundles', short: 'All', matches: (_: BundleTerms) => true },
  { id: 'daily', label: 'Daily', short: 'Daily', matches: (b: BundleTerms) => b.validity_seconds <= 86400 },
  { id: 'short', label: 'Short stays', short: 'Short', matches: (b: BundleTerms) => b.validity_seconds > 86400 && b.validity_seconds <= 3 * 86400 },
  { id: 'weekly', label: 'Weekly', short: 'Weekly', matches: (b: BundleTerms) => b.validity_seconds > 3 * 86400 && b.validity_seconds <= 7 * 86400 },
  { id: 'longer', label: 'Longer', short: 'Longer', matches: (b: BundleTerms) => b.validity_seconds > 7 * 86400 && b.validity_seconds <= 27 * 86400 },
  { id: 'monthly', label: 'Monthly', short: 'Monthly', matches: (b: BundleTerms) => b.validity_seconds > 27 * 86400 },
];
const sorts = [
  { id: 'published', label: 'Default order' },
  { id: 'price-asc', label: 'Price: low to high' },
  { id: 'price-desc', label: 'Price: high to low' },
  { id: 'validity-asc', label: 'Duration: shortest first' },
  { id: 'validity-desc', label: 'Duration: longest first' },
] as const;
type Sort = typeof sorts[number]['id'];
function compareBundles(left: BundleTerms, right: BundleTerms, sort: Sort) {
  if (sort.startsWith('price-')) {
    // A USD price and another currency's face value are not comparable.
    const currency = left.currency.localeCompare(right.currency);
    return currency || (sort === 'price-asc' ? left.price_minor - right.price_minor : right.price_minor - left.price_minor);
  }
  if (sort === 'validity-asc') return left.validity_seconds - right.validity_seconds;
  if (sort === 'validity-desc') return right.validity_seconds - left.validity_seconds;
  return 0;
}
export function bundleData(bytes: string) {
  const amount = BigInt(bytes), unit = amount >= 1_000_000_000n ? 1_000_000_000n : 1_000_000n;
  const decimals = (amount % unit * 100n / unit).toString().padStart(2, '0').replace(/0+$/, '');
  return { amount: `${amount / unit}${decimals ? `.${decimals}` : ''}`, unit: unit === 1_000_000_000n ? 'GB' : 'MB' };
}
/** Price per GB in minor units, or null when the allowance is under 1 MB. */
function perGbMinor(bundle: MeteredProduct) {
  const megabytes = Number(BigInt(bundle.byte_limit) / 1_000_000n);
  return megabytes > 0 ? bundle.price_minor * 1000 / megabytes : null;
}
/** The one bundle with the clearly lowest price per GB in its currency (needs 3+ to compare). */
function bestValueIds(bundles: MeteredProduct[]) {
  const ids = new Set<string>();
  for (const currency of new Set(bundles.map(bundle => bundle.currency))) {
    const priced = bundles.filter(bundle => bundle.currency === currency).map(bundle => ({ id: bundle.id, value: perGbMinor(bundle) }))
      .filter((item): item is { id: string; value: number } => item.value !== null).sort((left, right) => left.value - right.value);
    if (priced.length >= 3 && priced[0].value < priced[1].value) ids.add(priced[0].id);
  }
  return ids;
}
export default function BundleCatalogue({ bundles: publishedProducts, demo, capabilities, checkingAvailability, error, retry, refreshAvailability, choose, redeemVoucher, help, headingLevel = 2, compact = false, accountEntry, seeAll }: {
  bundles: Product[] | null; demo: boolean; capabilities: Capabilities | null; checkingAvailability: boolean; error: boolean;
  retry: () => void; refreshAvailability: () => void; choose: (bundle: Product, button: HTMLButtonElement) => void;
  redeemVoucher: (button: HTMLButtonElement) => void; help: () => void;
  headingLevel?: 1 | 2; compact?: boolean; accountEntry?: ReactNode;
  /** Home preview: a swipeable row without filters; the full list lives on Bundles. */
  seeAll?: (button: HTMLButtonElement) => void;
}) {
  const catalogueId = useId();
  const preview = Boolean(seeAll);
  const hasBundleTypes = preview || headingLevel === 1;
  const bundles = useMemo(() => publishedProducts === null ? null : publishedProducts.filter(isMetered), [publishedProducts]);
  const unlimited = useMemo(() => timedBundleEntries(error ? [] : publishedProducts?.filter(isTimeOnly) ?? []), [publishedProducts, error]);
  const [bundleType, setBundleType] = useState<BundleType>('fixed');
  const [filter, setFilter] = useState('all');
  const [sort, setSort] = useState<Sort>('published');
  const [narrow, setNarrow] = useState(() => hotspotBuild && window.matchMedia(narrowViewport).matches);
  useEffect(() => {
    if (!hotspotBuild) return;
    const viewport = window.matchMedia(narrowViewport);
    const update = () => setNarrow(viewport.matches);
    update();
    if (!viewport.addEventListener) {
      viewport.addListener(update);
      return () => viewport.removeListener(update);
    }
    viewport.addEventListener('change', update);
    return () => viewport.removeEventListener('change', update);
  }, []);
  const narrowHotspotCatalogue = narrow && headingLevel === 1;
  const comparisonTerms = [...(bundles ?? []), ...(hasBundleTypes ? unlimited.map(timedBundleTerms) : [])];
  // Both tabs keep the same filters, including a selected bucket whose last
  // offer disappears during a refresh. A zero-match result never resets choice.
  const available = filters.filter(f => f.id === 'all' || f.id === filter || comparisonTerms.some(f.matches));
  const selected = available.find(f => f.id === filter) ?? filters[0];
  const visible = (bundles?.filter(selected.matches) ?? []).sort((left, right) => compareBundles(left, right, sort));
  const visibleUnlimited = unlimited.filter(entry => selected.matches(timedBundleTerms(entry)))
    .sort((left, right) => compareBundles(timedBundleTerms(left), timedBundleTerms(right), sort));
  const total = hasBundleTypes && bundleType === 'unlimited' ? unlimited.length : bundles?.length ?? 0;
  const resultCount = hasBundleTypes && bundleType === 'unlimited' ? visibleUnlimited.length : visible.length;
  const multipleCurrencies = new Set(comparisonTerms.map(bundle => bundle.currency)).size > 1;
  const bestValue = bestValueIds(bundles ?? []);
  const availableToBuy = !checkingAvailability && Boolean(demo || capabilities?.staffSales || capabilities?.paymentCheckout);
  const canRedeemVoucher = !checkingAvailability && capabilities?.vouchers === true;
  const purchaseStatus = checkingAvailability ? 'Checking purchase availability…'
    : capabilities === null ? 'Purchase availability is not confirmed'
    : canRedeemVoucher ? 'New sales are paused' : 'Purchases paused';
  const Heading = headingLevel === 1 ? 'h1' : 'h2';
  const cardHeadingLevel = headingLevel === 1 ? 2 : 3;
  const CardHeading = cardHeadingLevel === 2 ? 'h2' : 'h3';
  const controls = <>
    <div className="pf-filter-row" role="group" aria-label="Bundle duration">{available.map(f => <button key={f.id} aria-pressed={filter === f.id} aria-label={f.short === f.label ? undefined : f.label} onClick={() => setFilter(f.id)}>{f.short === f.label ? f.label : <><span className="pf-filter-full">{f.label}</span><span className="pf-filter-short" aria-hidden="true">{f.short}</span></>}</button>)}</div>
    <div className="pf-catalogue-toolbar">
      <div className="pf-catalogue-caption"><span>{demo ? 'Example bundles · demo only' : 'Bundles'}</span>{publishedProducts !== null && !error && <span className="pf-result-count" role="status" aria-atomic="true">Showing {resultCount} of {total} {total === 1 ? 'bundle' : 'bundles'}</span>}</div>
      <label className="pf-sort" htmlFor={`${catalogueId}-sort`}><span>Sort bundles</span><select id={`${catalogueId}-sort`} value={sort} disabled={publishedProducts === null || !comparisonTerms.length || error} onChange={event => setSort(event.target.value as Sort)}>{sorts.map(option => <option key={option.id} value={option.id}>{option.label}</option>)}</select></label>
    </div>
  </>;
  const sharedControls = <>
    {hasBundleTypes && <p className="pf-bundle-description" id={`${catalogueId}-description`}>{devicesLine(publishedProducts)}</p>}
    {preview ? null : compact || narrowHotspotCatalogue ? <details className="pf-catalogue-options"><summary>{narrowHotspotCatalogue ? 'Filter & sort' : 'Filter & sort bundles'}</summary>{controls}</details> : controls}
    {sort.startsWith('price-') && multipleCurrencies && <p className="pf-sort-note">Prices are grouped by currency.</p>}
    {/* The quick availability check shows on the Buy buttons ("Checking…"); a banner that
        appears and vanishes above the cards would push them down and back up. */}
    {!demo && checkingAvailability && publishedProducts !== null && publishedProducts.length > 0 && !error && <p className="pf-sr-only" role="status">{purchaseStatus}</p>}
    {!demo && !checkingAvailability && publishedProducts !== null && publishedProducts.length > 0 && !error && !availableToBuy && <div className="pf-purchase-availability">
      <div role="status">
        <strong>{purchaseStatus}</strong>
        {capabilities === null && !checkingAvailability && <p>Check again before you pay.</p>}
      </div>
      {canRedeemVoucher && <button className="pf-button pf-button-primary" onClick={event => redeemVoucher(event.currentTarget)}>Redeem voucher</button>}
      <button className="pf-button pf-button-secondary" onClick={refreshAvailability} aria-label="Refresh availability">{canRedeemVoucher ? 'Refresh' : 'Refresh availability'}</button>
    </div>}
    {error ? <div className="pf-empty" role="status"><span className="pf-empty-icon"><Icon name="wifi"/></span><CardHeading>The bundles could not be loaded.</CardHeading><button className="pf-button pf-button-secondary" onClick={retry}>Retry bundles</button></div>
      : publishedProducts === null ? <div className="pf-bundle-grid" role="status" aria-label="Loading bundle information"><span className="pf-sr-only">Loading bundle information…</span>{[1, 2, 3].map(i => <div key={i} className="pf-bundle-skeleton" aria-hidden="true"><span/><span/><span/></div>)}</div> : null}
  </>;
  // The duration row is shared by both bundle types, so a bucket can be empty on one tab
  // and full on the other (Daily: no fixed bundle, four unlimited ones). Point there.
  const otherType: BundleType = bundleType === 'fixed' ? 'unlimited' : 'fixed';
  const otherMatches = !hasBundleTypes ? 0 : otherType === 'unlimited' ? visibleUnlimited.filter(entry => entry.kind === 'published').length : visible.length;
  const noMatches = <div className="pf-empty"><CardHeading>No bundles match this duration.</CardHeading>{otherMatches > 0 && <p role="status">{`${otherMatches} ${otherType === 'unlimited' ? 'Unlimited' : 'Fixed'} ${otherMatches === 1 ? 'bundle matches' : 'bundles match'}.`}</p>}{otherMatches > 0 && <button className="pf-button pf-button-primary" onClick={() => setBundleType(otherType)}>See {otherType === 'unlimited' ? 'Unlimited' : 'Fixed'} bundles</button>}<button className="pf-button pf-button-secondary" onClick={() => setFilter('all')}>Show all bundles</button></div>;
  const fixedBundles = <>
    {error || bundles === null ? null
      : bundles.length === 0 ? <div className="pf-empty"><span className="pf-empty-icon"><Icon name="grid"/></span><div role="status"><CardHeading>No bundles are on sale yet.</CardHeading></div><div className="purchase-actions"><button className="pf-button pf-button-secondary" onClick={refreshAvailability}>Refresh availability</button><button className="pf-button pf-button-secondary" onClick={help}>Explore help <Icon name="arrow"/></button></div></div>
      : visible.length === 0 ? noMatches
      : <div className="pf-bundle-grid" data-purchasable={availableToBuy}>{visible.map(bundle => {
        const data = bundleData(bundle.byte_limit);
        const duration = durationQuantity(bundle.validity_seconds);
        const name = `${data.amount} ${data.unit} for ${duration.amount} ${duration.unit}`;
        const label = checkingAvailability ? `Checking ${name} purchase availability` : demo ? `Try ${name} demo bundle` : capabilities?.staffSales ? `Buy ${name} from an agent` : capabilities?.paymentCheckout ? `Buy ${name} online` : `${name} purchasing is not available`;
        const nameId = `${catalogueId}-${bundle.id}`, phones = phoneCount(bundle);
        const best = bestValue.has(bundle.id);
        return <article className="pf-bundle-card" key={bundle.id} data-bundle-id={bundle.id} aria-labelledby={`${nameId}-quantity ${nameId}`} data-best-value={best || undefined}>
          <div className="pf-bundle-top"><span className="pf-plan-name" id={nameId}>{duration.amount} {duration.unit}</span>{best && <span className="pf-bundle-badge">Best value</span>}<Icon name="wifi"/></div>
          <BundleQuantity headingLevel={cardHeadingLevel} id={`${nameId}-quantity`} {...data} phones={phones} />
          <div className="pf-bundle-price" id={`${nameId}-price`}><BundlePrice minor={bundle.price_minor} currency={bundle.currency}/></div>
          {(!narrowHotspotCatalogue || availableToBuy) && <button className="pf-button pf-button-primary" disabled={!availableToBuy} aria-label={label} aria-describedby={phones ? `${nameId}-quantity-phones ${nameId}-price` : `${nameId}-price`} onClick={event => choose(bundle, event.currentTarget)}>{checkingAvailability ? 'Checking…' : demo ? 'Try demo' : availableToBuy ? 'Buy' : capabilities === null ? 'Unavailable' : 'Paused'}<Icon name="arrow"/></button>}
        </article>;
      })}</div>}
  </>;
  return <section className={narrowHotspotCatalogue ? 'pf-catalogue pf-catalogue--hotspot' : preview ? 'pf-catalogue pf-catalogue--preview' : compact ? 'pf-catalogue pf-catalogue--compact' : 'pf-catalogue'} id="explore" aria-labelledby="catalogue-heading" tabIndex={-1}>
    <div className="pf-section-heading"><div><Heading id="catalogue-heading" tabIndex={-1}>Find your fit.</Heading></div>{seeAll
      ? <button className="pf-text-link" onClick={event => seeAll(event.currentTarget)}>See all bundles <Icon name="arrow"/></button>
      : <button className="pf-text-link" onClick={help}>Help & FAQs <Icon name="arrow"/></button>}</div>
    {!narrowHotspotCatalogue && accountEntry}
    {hasBundleTypes ? <BundleTypeTabs selected={bundleType} onSelect={setBundleType} controls={sharedControls} fixed={fixedBundles} unlimited={error || publishedProducts === null ? null : visibleUnlimited.length === 0 ? noMatches : <TimedBundles headingLevel={cardHeadingLevel} entries={visibleUnlimited} describedBy={`${catalogueId}-description`}
      checking={checkingAvailability} canBuy={!demo && availableToBuy && capabilities?.allowanceContractVersion === 2}
      availabilityUnavailable={capabilities === null || capabilities.allowanceContractVersion !== 2} buy={choose} />} /> : <>{sharedControls}{fixedBundles}</>}
    {!preview && <div className="pf-bundle-terms"><Icon name="shield"/><p>One-off prices. Time starts when you first connect.</p></div>}
    {narrowHotspotCatalogue && accountEntry}
  </section>;
}
