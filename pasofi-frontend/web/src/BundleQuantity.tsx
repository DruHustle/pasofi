type Quantity = { amount: number | string; unit: string };

/** Only use a larger unit when it represents the complete published duration. */
export function durationQuantity(seconds: number): Quantity {
  for (const [size, singular, plural] of [[86400, 'day', 'days'], [3600, 'hour', 'hours'], [60, 'min', 'mins']] as const) {
    if (seconds % size === 0) {
      const amount = seconds / size;
      return { amount, unit: amount === 1 ? singular : plural };
    }
  }
  return { amount: seconds, unit: seconds === 1 ? 'sec' : 'secs' };
}

export default function BundleQuantity({ amount, unit, id, headingLevel = 3 }: Quantity & { id?: string; headingLevel?: 2 | 3 }) {
  const Heading = headingLevel === 2 ? 'h2' : 'h3';
  return <Heading className="pf-bundle-quantity" id={id}>{amount}{' '}<span>{unit}</span></Heading>;
}
