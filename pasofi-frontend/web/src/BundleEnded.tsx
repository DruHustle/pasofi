import { useEffect, useRef } from 'react';
import { bundleTerms } from './bundle-terms';
import type { EndedBundle } from './bundle-end';
import './bundle-ended.css';

let closeOpen: (() => void) | null = null;
/** Android's Back button closes the pop-up first. */
export function closeBundleEnded() { if (!closeOpen) return false; closeOpen(); return true; }

/** The app and the website keep identical copies of this file. */
export default function BundleEnded({ bundle, close, buy, redeem, connect }: { bundle: EndedBundle; close: () => void; buy: () => void; redeem?: () => void; connect?: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null), heading = useRef<HTMLHeadingElement>(null), latest = useRef(close); latest.current = close;
  useEffect(() => {
    const shown = dialog.current!, before = document.activeElement;
    // An iPhone with iOS 15.0 to 15.3 has no pop-up of its own; there it lies over the page.
    try { shown.showModal(); } catch { shown.setAttribute('open', ''); }
    heading.current?.focus({ preventScroll: true });
    const escape = (event: KeyboardEvent) => { if (event.key === 'Escape') latest.current(); };
    if (!shown.showModal) document.addEventListener('keydown', escape);
    closeOpen = () => latest.current();
    return () => {
      closeOpen = null; document.removeEventListener('keydown', escape);
      try { shown.close(); } catch { /* It leaves with the page. */ }
      if (before instanceof HTMLElement && before.isConnected) before.focus({ preventScroll: true });
    };
  }, []);
  const terms = bundleTerms({ allowance_type: bundle.allowance_type, byte_limit: bundle.byte_limit } as Parameters<typeof bundleTerms>[0], bundle.validity_seconds);
  const next = bundle.nextReady && connect, act = (go: () => void) => () => { close(); go(); };
  return <dialog className="bundle-ended" ref={dialog} aria-modal="true" aria-labelledby="bundle-ended-heading" aria-describedby="bundle-ended-text" onCancel={event => { event.preventDefault(); close(); }}>
    <h2 id="bundle-ended-heading" ref={heading} tabIndex={-1}>Your bundle is used up</h2>
    <div id="bundle-ended-text">
      <p>{bundle.reason === 'data' ? 'You have used all the data of' : 'The time is over for'} <strong>{terms}</strong>.</p>
      <p>{next ? 'Your next bundle is ready.' : redeem ? 'Buy another bundle or redeem a voucher to get back online.' : 'Buy another bundle to get back online.'}</p>
    </div>
    {next ? <button type="button" className="bundle-ended-go" onClick={act(next)}>Connect to Wi-Fi</button> : <button type="button" className="bundle-ended-go" onClick={act(buy)}>Buy another bundle</button>}
    {!next && redeem && <button type="button" className="bundle-ended-redeem" onClick={act(redeem)}>Redeem voucher</button>}
    <button type="button" className="bundle-ended-close" onClick={close}>Close</button>
  </dialog>;
}
