import type { PaidWaiting } from './paid-waiting';
import './ready-bundle.css';

/** One card at the top of Home, Bundles and the buying pages while a paid bundle waits for its first connection. */
export default function ReadyBundle({ bundle, connect }: { bundle: PaidWaiting; connect: () => void }) {
  return <section className="ready-bundle" aria-labelledby="ready-bundle-heading">
    <div role="status"><h2 id="ready-bundle-heading">Your bundle is ready</h2>{bundle.terms && <p>{bundle.terms}</p>}</div>
    <button type="button" onClick={connect}>Connect to Wi-Fi</button>
  </section>;
}
