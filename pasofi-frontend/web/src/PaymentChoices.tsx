import './payment-choices.css';

export type WalletSetup = { publishableKey: string; testMode: boolean; merchantCountryCode: string; applePayMerchantId: string | null; googlePay: boolean };
export type CardWallets = { web: boolean; appleApp: boolean; googleApp: boolean; setup?: WalletSetup };
export type Wallet = 'apple' | 'google';
type Method = { code: string; name: string };
const walletName = { apple: 'Apple Pay', google: 'Google Pay' };

const icons = {
  card: <><rect x="2.5" y="5" width="19" height="14" rx="2.5" /><path d="M2.5 9.5h19M6 15h4" /></>,
  phone: <><rect x="4" y="2.5" width="11" height="19" rx="2.5" /><path d="M8.5 18.5h2M18 9.5a5 5 0 0 1 0 5M20.5 7.5a9 9 0 0 1 0 9" /></>,
};

/** Every way to pay, in view at once. A wallet is a card payment that opens the wallet first. */
export default function PaymentChoices({ methods, wallet, value, chosen, loading, disabled, describedBy, ecocashSoon = false, onChoose }: {
  methods: Method[]; wallet: Wallet | null; value: string; chosen: Wallet | null; loading: boolean; disabled: boolean;
  describedBy?: string; ecocashSoon?: boolean; onChoose: (code: string, wallet: Wallet | null) => void;
}) {
  const choices = methods.flatMap(item => item.code !== 'STRIPE_CARD' ? [{ code: item.code, wallet: null, label: item.name }]
    : [{ code: item.code, wallet: null, label: 'Card' }, ...(wallet ? [{ code: item.code, wallet, label: walletName[wallet] }] : [])]);
  if (!loading && !choices.length) return null;
  return <fieldset className="payment-choices" disabled={disabled} aria-describedby={describedBy}><legend>Payment method</legend>
    {loading && <p role="status">Checking payment methods…</p>}
    {choices.map(choice => { const selected = value === choice.code && chosen === choice.wallet; return <label key={choice.label} className={selected ? 'payment-choice is-selected' : 'payment-choice'}>
      <input type="radio" name="payment-method" required checked={selected} onChange={() => onChoose(choice.code, choice.wallet)} />
      <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">{choice.code === 'STRIPE_CARD' && !choice.wallet ? icons.card : icons.phone}</svg>
      <span>{choice.label}</span>
    </label>; })}
    {ecocashSoon && !loading && <div className="payment-choice is-soon">
      <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">{icons.phone}</svg>
      <span>EcoCash</span><small>Coming soon</small>
    </div>}
  </fieldset>;
}
