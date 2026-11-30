/** Split price parts retain the exact currency and amount produced by Intl. */
export default function BundlePrice({ minor, currency }: { minor: number; currency: string }) {
  const parts = new Intl.NumberFormat('en-US', { style: 'currency', currency }).formatToParts(minor / 100);
  return <strong>{parts.map((part, index) => <span key={index} className={part.type === 'currency' || part.type === 'literal' ? 'pf-price-symbol'
    : part.type === 'decimal' || part.type === 'fraction' ? 'pf-price-cents' : undefined}>{part.value}</span>)}</strong>;
}
