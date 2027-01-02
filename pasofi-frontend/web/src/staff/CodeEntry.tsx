import type { ReactNode, Ref } from 'react';
import { api } from '../api';
import { takesFocus } from '../CodeScanner';
import type { CamelAllowanceTerms } from '../business';
import type { PhoneTerms } from './phones';
import './voucher-cards.css';

/** A printed card as its code finds it. `sale` comes only to the agent who sold it and to administrators. */
export type VoucherCard = { serial: string; state: 'printed' | 'sold' | 'void'; bundleId: string; priceMinor: number; currency: string; validitySeconds: number; published: boolean;
  sale?: { id: string; agentId: string; siteId: string; siteName: string; soldAt: string } } & PhoneTerms & CamelAllowanceTerms;
export const lookUpCard = (code: string) => api<VoucherCard>('/api/staff/voucher-cards/lookup', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code }) });

/** Scan a code or type it: the same on Sell and under Voucher cards. */
export default function CodeEntry({ scanLabel, label, value, busy, scanButton, onScan, onChange, onCheck, children }: {
  scanButton?: Ref<HTMLButtonElement>; scanLabel: string; label: string; value: string; busy: boolean; onScan: () => void; onChange: (value: string) => void; onCheck: (event: React.FormEvent) => void; children?: ReactNode;
}) {
  return <div className="card-scan-actions">
    <button ref={scanButton} type="button" className="primary" disabled={busy} onClick={event => { takesFocus(event); onScan(); }}>{scanLabel}</button>
    <form className="voucher-code-entry" onSubmit={onCheck}>
      <label>{label}<input autoComplete="off" autoCapitalize="characters" spellCheck={false} enterKeyHint="go" maxLength={32} value={value}
        disabled={busy} onChange={event => onChange(event.target.value.toUpperCase())} /></label>
      <button type="submit" className="secondary" disabled={busy || !value.trim()}>Check code</button>
    </form>
    {children}
  </div>;
}
