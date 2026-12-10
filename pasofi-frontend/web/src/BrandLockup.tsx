import Icon from './Icon';

/**
 * The Onesa product lockup: PasoFi's mark, the "onesa" wordmark and a small
 * "pasofi" on the same baseline (docs/BRANDING.md). The parts are hidden from
 * screen readers; the lockup is named once, "Onesa PasoFi", either here
 * (`labelled`) or by the link or button that holds it.
 */
export default function BrandLockup({ tone = 'dark', labelled = false, className = '' }: { tone?: 'dark' | 'light'; labelled?: boolean; className?: string }) {
  const name = labelled ? { role: 'img', 'aria-label': 'Onesa PasoFi' } : { 'aria-hidden': true as const };
  return <span className={`pf-lockup pf-lockup--${tone}${className ? ` ${className}` : ''}`} {...name}>
    <span className="pf-lockup-mark"><Icon name="wifi"/></span>
    <span className="pf-lockup-words"><span className="pf-lockup-word">onesa</span> <span className="pf-lockup-product">pasofi</span></span>
  </span>;
}
