import Icon from './Icon';

/**
 * The Onesa product lockup: PasoFi's mark, the "onesa" wordmark and a small
 * "pasofi" on the same baseline. The parts are hidden from screen readers; the
 * button that holds it is named "Onesa PasoFi".
 */
export default function BrandLockup({ tone = 'dark' }: { tone?: 'dark' | 'light' }) {
  return <span className={`pf-lockup pf-lockup--${tone}`} aria-hidden="true">
    <span className="pf-lockup-mark"><Icon name="wifi"/></span>
    <span className="pf-lockup-words"><span className="pf-lockup-word">onesa</span> <span className="pf-lockup-product">pasofi</span></span>
  </span>;
}
