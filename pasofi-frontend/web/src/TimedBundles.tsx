import { useId } from 'react';
import Icon from './Icon';
import './timed-bundles.css';

// These drafts are deliberately separate from purchasable, data-limited Products.
// Prices and time-only network enforcement must be qualified before checkout.
type TimedBundleDraft = {
  readonly id: string;
  readonly label: string;
  readonly durationSeconds: number;
  readonly price: null;
  readonly purchasable: false;
};

const timedBundles: readonly TimedBundleDraft[] = [
  { id: 'half-hour', label: '30 min', durationSeconds: 1800, price: null, purchasable: false },
  { id: 'hour', label: '1 hour', durationSeconds: 3600, price: null, purchasable: false },
  { id: 'five-hours', label: '5 hours', durationSeconds: 18000, price: null, purchasable: false },
  { id: 'day', label: 'Day', durationSeconds: 86400, price: null, purchasable: false },
  { id: 'week', label: 'Week', durationSeconds: 604800, price: null, purchasable: false },
  { id: 'month', label: 'Month', durationSeconds: 2592000, price: null, purchasable: false },
];

function durationDetail(seconds: number) {
  if (seconds < 3600) return `${seconds / 60} minutes`;
  if (seconds <= 86400) return `${seconds / 3600} ${seconds === 3600 ? 'hour' : 'hours'}`;
  return `${seconds / 86400} days`;
}

export default function TimedBundles() {
  const headingId = useId(), descriptionId = useId();
  return <section className="pf-timed-bundles" aria-labelledby={headingId} aria-describedby={descriptionId}>
    <h2 id={headingId}>Unlimited Data</h2>
    <p className="pf-timed-note" id={descriptionId}>Timed bundles. Prices to be confirmed.</p>
    <ul className="pf-timed-row" role="list" aria-label="Upcoming timed bundles" tabIndex={0}>
      {timedBundles.map(bundle => <li className="pf-timed-card" key={bundle.id}>
        <div className="pf-timed-card-top"><Icon name="clock" /><span>Unlimited data</span></div>
        <div><h3>{bundle.label}</h3><p className="pf-timed-duration">{durationDetail(bundle.durationSeconds)}</p></div>
        <span className="pf-timed-coming-soon">Coming soon</span>
      </li>)}
    </ul>
  </section>;
}
