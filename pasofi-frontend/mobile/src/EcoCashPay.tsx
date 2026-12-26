import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { localDate, money } from './business';
import { approvalCodeToSend, findApprovalCode, spacedNumber, type EcoCashManualPayment } from './ecocash-manual';
import { pasofiContact } from './support-contact';
import './ecocash-pay.css';

const wrongFormat = 'Enter the approval code from your EcoCash message, for example PP261226.1327.P50037.';

/** Pay our EcoCash number, then type the approval code. `submit` returns a problem to show, or nothing. */
export default function EcoCashPay({ payment, busy, submit, copy, support }: {
  payment: EcoCashManualPayment; busy: boolean; submit: (code: string) => Promise<string>; copy: (text: string) => Promise<void>; support: ReactNode;
}) {
  const [code, setCode] = useState(''), [problem, setProblem] = useState(''), [copied, setCopied] = useState<'' | 'copied' | 'failed'>('');
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  // A new answer from staff offers the rejected code again for correction; other updates keep what was typed.
  useEffect(() => { setCode(payment.state === 'not_found' ? payment.code ?? '' : ''); setProblem(''); }, [payment.state, payment.code]);
  const amount = money(payment.amountMinor, payment.currency);
  const checked = payment.hours ? `Payments are checked every day from ${payment.hours.from} to ${payment.hours.to}.` : 'A person checks each payment.';
  const contact = <div className="ecocash-support"><p>Contact PasoFi on {pasofiContact.phoneDisplay} and keep your EcoCash message ready.</p>{support}</div>;
  async function copyNumber() {
    try { await copy(payment.number); setCopied('copied'); }
    catch { setCopied('failed'); }
  }
  async function send(event: FormEvent) {
    event.preventDefault();
    if (busy) return;
    const value = approvalCodeToSend(code);
    if (!value) { setProblem(wrongFormat); return; }
    setProblem(''); setCode(value);
    const result = await submit(value);
    if (alive.current && result) setProblem(result);
  }
  const form = <form className="ecocash-code-form" onSubmit={send}>
    <label htmlFor="ecocash-approval-code">Approval code</label>
    <div className="ecocash-code-row">
      <input id="ecocash-approval-code" required maxLength={700} autoComplete="off" autoCapitalize="characters" autoCorrect="off" spellCheck={false} enterKeyHint="send" placeholder="PP261226.1327.P50037"
        aria-describedby="ecocash-code-help" aria-invalid={!!problem} value={code} disabled={busy}
        onChange={event => { const text = event.target.value; setCode((text.length > 24 && findApprovalCode(text)) || text); setProblem(''); }} />
      <button className="primary" disabled={busy}>{busy ? 'Sending…' : 'Send code'}</button>
    </div>
    {problem && <p className="ecocash-problem" role="alert">{problem}</p>}
    <small id="ecocash-code-help">Type the code, or paste the whole message: only the code is sent. PasoFi never asks for your PIN.</small>
  </form>;
  if (payment.state === 'to_check') return <div className="ecocash-pay" role="status">
    <p><strong>We are checking your payment.</strong> Your bundle is added here by itself. You can leave this page and come back.</p>
    <p className="ecocash-sent"><span>Approval code</span><strong>{payment.code}</strong>{payment.submittedAt && <small>Sent {localDate(payment.submittedAt)}</small>}</p>
    <small>{checked} Keep your EcoCash message until your bundle is added.</small>
  </div>;
  if (payment.state === 'confirmed') return <div className="ecocash-pay" role="status"><p><strong>Payment received.</strong> Adding your bundle…</p></div>;
  if (payment.state === 'not_found') return <div className="ecocash-pay">
    <p role="status">{payment.reason === 'wrong_amount' ? <><strong>The payment we found was less than {amount}.</strong> Do not pay again; contact us and we will sort it out.</>
      : payment.reason === 'code_used' ? <><strong>This code was already used for another bundle.</strong> Check the code in your EcoCash message.</>
      : <><strong>We could not find a payment with this code.</strong> Check the code in your EcoCash message.</>}</p>
    {payment.reason !== 'wrong_amount' && (payment.submissionsLeft > 0 ? form : <p>You have used all your tries for this order.</p>)}
    {contact}
  </div>;
  return <div className="ecocash-pay">
    {payment.open ? <ol className="ecocash-steps">
      <li><strong>Send {amount} with EcoCash</strong>
        <p>Dial *151# or open the EcoCash app and choose Send Money.</p>
        <dl>
          <div><dt>Number</dt><dd>{spacedNumber(payment.number)}</dd></div>
          <div><dt>Name</dt><dd>{payment.name}</dd></div>
          <div><dt>Amount</dt><dd>{amount}</dd></div>
        </dl>
        <button type="button" className="text-button ecocash-copy" onClick={() => void copyNumber()}>Copy number</button>
        {copied && <small role="status">{copied === 'copied' ? 'Number copied.' : `Copy did not work. Type ${payment.number}.`}</small>}
        <p>EcoCash must show the name {payment.name} before you enter your PIN.</p>
      </li>
      <li><strong>Enter the approval code</strong><p>It is in the message EcoCash sends you after you pay.</p>{form}</li>
    </ol> : <><p className="notice" role="status"><strong>Do not send money for this order.</strong> EcoCash payments are paused. If you have already paid, enter your approval code.</p>{form}</>}
    <small>{checked} Keep your EcoCash message until your bundle is added.</small>
  </div>;
}
