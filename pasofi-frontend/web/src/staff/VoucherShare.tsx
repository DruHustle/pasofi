import { useState } from 'react';
import type { Receipt } from './AgentWorkspace';
import { severalPhones } from './phones';

type Channel = 'email' | 'download' | 'whatsapp';

function internationalNumber(value: string) {
  const number = value.replace(/[\s()-]/g, '').replace(/^\+/, '').replace(/^0(?=7[0-9]{8}$)/, '263');
  return /^[1-9][0-9]{6,14}$/.test(number) ? number : '';
}

function emailAddress(value: string) {
  const address = value.trim();
  return address.length <= 254 && /^[^\s@,;<>\u0000-\u001f\u007f]+@[^\s@,;<>\u0000-\u001f\u007f]+\.[A-Za-z0-9-]+$/.test(address)
    ? address : '';
}

const options: { channel: Channel; label: string }[] = [
  { channel: 'email', label: 'Email voucher' },
  { channel: 'download', label: 'Download voucher' },
  { channel: 'whatsapp', label: 'Send voucher to WhatsApp' },
];

export default function VoucherShare({ receipt }: { receipt: Receipt }) {
  const [selected, setSelected] = useState({ email: false, download: false, whatsapp: false });
  const [email, setEmail] = useState('');
  const [phone, setPhone] = useState('');
  const [note, setNote] = useState('');
  const address = emailAddress(email);
  const number = internationalNumber(phone);
  const phones = severalPhones(receipt.sale);
  const message = `PasoFi ${receipt.sale.simulation ? 'demo ' : ''}voucher\n${receipt.voucher.code}\n\nJoin PasoFi Wi-Fi, choose Redeem voucher, then enter the code.${phones ? ` Same code on up to ${phones} phones.` : ''} Keep it private.\n`;

  function select(channel: Channel, checked: boolean) {
    setSelected(current => ({ ...current, [channel]: checked }));
    if (!checked && channel === 'email') setEmail('');
    if (!checked && channel === 'whatsapp') setPhone('');
    setNote('');
  }

  async function copyMessage() {
    try {
      await navigator.clipboard.writeText(message);
      setNote('Voucher message copied.');
    } catch {
      setNote('Select the voucher code above to copy it manually.');
    }
  }

  // The phone's own share sheet reaches WhatsApp, SMS and email in one step.
  // It opens only from this tap, and the agent still picks the customer.
  const canShare = typeof navigator.share === 'function';
  async function shareVoucher() {
    setNote('');
    try { await navigator.share({ title: 'PasoFi voucher', text: message }); }
    catch (error) {
      if (!(error instanceof DOMException && error.name === 'AbortError')) setNote('Sharing didn’t open. Copy the voucher message or choose another option below.');
    }
  }

  function downloadVoucher() {
    const url = URL.createObjectURL(new Blob([message], { type: 'text/plain;charset=utf-8' }));
    const link = document.createElement('a');
    link.href = url;
    link.download = 'pasofi-voucher.txt';
    link.rel = 'noopener';
    document.body.append(link);
    try { link.click(); } finally {
      link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 30_000);
    }
  }

  return <fieldset className="voucher-share-controls">
    <legend>Voucher delivery</legend>
    {canShare && <div><button type="button" className="primary" onClick={() => void shareVoucher()}>Share voucher</button><p>Check the recipient before you send it.</p></div>}
    <div className="voucher-share-options">
      {options.map(({ channel, label }) => <label className="check-label" key={channel}>
        <input type="checkbox" checked={selected[channel]} onChange={event => select(channel, event.target.checked)} />
        {label}
      </label>)}
    </div>
    {(selected.email || selected.whatsapp) && <div>
      <p>Copy the voucher message, then paste it into the draft and verify the recipient before sending.</p>
      <button type="button" className="secondary" onClick={() => void copyMessage()}>Copy voucher message</button>
    </div>}
    {selected.email && <div className="voucher-share-channel">
      <label>Customer email<input type="email" value={email} autoComplete="off" spellCheck={false}
        maxLength={254} onChange={event => setEmail(event.target.value)} /></label>
      {address && <a href={`mailto:${encodeURIComponent(address).replace('%40', '@')}?subject=PasoFi%20voucher`}>Open email draft</a>}
    </div>}
    {selected.download && <div>
      <button type="button" className="secondary" onClick={downloadVoucher}>Save voucher file</button>
    </div>}
    {selected.whatsapp && <div className="voucher-share-channel">
      <label>Customer WhatsApp number<input type="tel" value={phone} autoComplete="off"
        maxLength={24} onChange={event => setPhone(event.target.value)} /></label>
      {number && <a href={`https://wa.me/${number}`} target="_blank" rel="noopener noreferrer">Open WhatsApp chat</a>}
    </div>}
    {note && <p className="feedback" role="status">{note}</p>}
  </fieldset>;
}
