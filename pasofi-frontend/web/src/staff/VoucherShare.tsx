import { useState } from 'react';
import type { Receipt } from './AgentWorkspace';

type Channel = 'email' | 'whatsapp';

function internationalNumber(value: string) {
  const number = value.replace(/[\s()-]/g, '').replace(/^\+/, '').replace(/^0(?=7[0-9]{8}$)/, '263');
  return /^[1-9][0-9]{6,14}$/.test(number) ? number : '';
}

function emailAddress(value: string) {
  const address = value.trim();
  return address.length <= 254 && /^[^\s@,;<>\u0000-\u001f\u007f]+@[^\s@,;<>\u0000-\u001f\u007f]+\.[A-Za-z0-9-]+$/.test(address)
    ? address : '';
}

export default function VoucherShare({ receipt }: { receipt: Receipt }) {
  const [send, setSend] = useState(false);
  const [channel, setChannel] = useState<Channel | null>(null);
  const [contact, setContact] = useState('');
  const [note, setNote] = useState('');
  const recipient = channel === 'email' ? emailAddress(contact) : internationalNumber(contact);
  const draft = channel === 'email'
    ? `mailto:${encodeURIComponent(recipient).replace('%40', '@')}?subject=PasoFi%20voucher`
    : `https://wa.me/${recipient}`;

  async function copyMessage() {
    const text = `PasoFi ${receipt.sale.simulation ? 'demo ' : ''}voucher: ${receipt.voucher.code}\nJoin PasoFi Wi-Fi, choose Redeem voucher, then enter the code. Keep it private.`;
    try {
      await navigator.clipboard.writeText(text);
      setNote('Voucher message copied. Paste it into the customer’s draft and review the recipient before sending.');
    } catch {
      setNote('Copy is unavailable. Select the voucher code above and copy it manually.');
    }
  }

  function choose(next: Channel) {
    setChannel(next);
    setContact('');
    setNote('');
  }

  return <section className="voucher-share-controls" aria-label="Send voucher">
    <label className="check-label"><input type="checkbox" checked={send} onChange={event => {
      setSend(event.target.checked);
      setChannel(null);
      setContact('');
      setNote('');
    }} />Send voucher</label>
    {send && <>
      <fieldset className="voucher-share-channels">
        <legend>Send by</legend>
        <label><input type="radio" name="voucher-share" checked={channel === 'email'} onChange={() => choose('email')} />Email</label>
        <label><input type="radio" name="voucher-share" checked={channel === 'whatsapp'} onChange={() => choose('whatsapp')} />WhatsApp</label>
      </fieldset>
      {channel && <>
        <label>{channel === 'email' ? 'Customer email' : 'Customer WhatsApp number'}
          <input type={channel === 'email' ? 'email' : 'tel'} value={contact} autoComplete="off" spellCheck={false}
            autoCapitalize="none" maxLength={channel === 'email' ? 254 : 24}
            onChange={event => { setContact(event.target.value); setNote(''); }} />
        </label>
        <div className="purchase-actions">
          <button type="button" className="secondary" onClick={copyMessage}>Copy voucher message</button>
          {recipient && (channel === 'email'
            ? <a href={draft}>Open email draft</a>
            : <a href={draft} target="_blank" rel="noopener noreferrer">Open WhatsApp</a>)}
        </div>
        <p>Verify the contact with the customer and send the copied message from your {channel === 'email' ? 'email app' : 'WhatsApp chat'}.</p>
        {note && <p className="feedback" role="status">{note}</p>}
      </>}
    </>}
  </section>;
}
