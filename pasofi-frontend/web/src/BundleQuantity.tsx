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

export default function BundleQuantity({ amount, unit, id }: Quantity & { id?: string }) {
  return <h3 id={id}>{amount}{' '}<span>{unit}</span></h3>;
}
