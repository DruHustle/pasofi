import { phonesAtOnce } from './bundle-terms';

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

/** `phones`: how many may use the bundle at once. Older services do not say it, and then the card is as it was. */
export default function BundleQuantity({ amount, unit, id, headingLevel = 3, phones }: Quantity & { id?: string; headingLevel?: 2 | 3; phones?: number }) {
  const Heading = headingLevel === 2 ? 'h2' : 'h3';
  const quantity = <Heading className="pf-bundle-quantity" id={id}>{amount}{' '}<span>{unit}</span></Heading>;
  return phones ? <div className="pf-bundle-data">{quantity}<p className="pf-bundle-phones" id={id && `${id}-phones`}>{phonesAtOnce(phones)}</p></div> : quantity;
}
