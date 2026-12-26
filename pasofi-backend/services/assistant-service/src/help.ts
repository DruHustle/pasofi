export type HelpArticle = {
  id: string;
  category: 'bundles' | 'payments' | 'account' | 'connection';
  question: string;
  answer: string;
};

// Reviewed product guidance only. No account lookup, generated claims or actions.
export const articles: readonly HelpArticle[] = [
  { id: 'preview', category: 'connection', question: 'Can I buy Wi-Fi or connect right now?', answer: 'Check the app for current bundle, purchase and connection availability. Unavailable options cannot be completed. Preview or example bundles are not live offers.' },
  { id: 'bundle-start', category: 'bundles', question: 'When does my bundle start?', answer: 'Validity starts after the first network-confirmed connection and runs from its recorded start. Buying or redeeming a bundle queues it; that alone does not start its validity. Start within 30 days of purchase, by the deadline on your receipt. Access ends when the time or data runs out.' },
  { id: 'data-usage', category: 'bundles', question: 'What counts towards my data?', answer: 'On a data bundle, both uploads and downloads count. One GB is 1,000,000,000 bytes. Video, app updates and cloud backups can use data quickly. Unlimited bundles are limited by time, not data; any displayed speed limit still applies.' },
  { id: 'two-sites', category: 'connection', question: 'Can I use my bundle at another site?', answer: 'Check the available sites and the terms for your bundle. Only one connection per customer can be active at a time. A new connection must wait until the previous connection is confirmed closed.' },
  { id: 'how-to-buy', category: 'payments', question: 'How do I buy a bundle?', answer: 'Choose a published bundle and select Buy. Pay by card on the Checkout screen where it is offered, or choose Buy with an agent, let the agent scan the code on your screen and pay the exact cash amount. The bundle is added to your account after the payment is confirmed. Then connect at an available hotspot.' },
  { id: 'card-payment', category: 'payments', question: 'Is paying by card safe?', answer: 'Card, Apple Pay and Google Pay payments are collected and authenticated by Stripe. PasoFi never receives your full card number or security code. You pay the displayed amount in US dollars; your card issuer may add its own conversion fees. Never type card details into Help or chat.' },
  { id: 'pending-payment', category: 'payments', question: 'What if my payment is pending?', answer: 'Check the existing order before trying again. A delayed response does not prove that a payment failed. Keep your order reference and do not pay a second time just to refresh the status. Payment confirmation does not itself mean you are connected.' },
  { id: 'top-ups', category: 'bundles', question: 'How do top-ups work?', answer: 'Top-ups wait in purchase order; they do not reset the current bundle or combine its allowance. Each purchase has its own start-by deadline. Check the displayed terms for each purchase.' },
  { id: 'no-renewal', category: 'payments', question: 'Will my bundle renew automatically?', answer: 'Bundles are prepaid, with no subscription or automatic renewal. Each purchase has either a fixed data allowance or unlimited data for its stated validity period. There is no automatic charge for extra data.' },
  { id: 'voucher', category: 'payments', question: 'How does buying a voucher from an agent work?', answer: 'Where agent sales are available, an authorized sale provides one private voucher. Private receipt and SMS delivery can refer to the same voucher, not two bundles. Some agents sell pre-printed voucher cards: a card works only after you pay the agent and they scan it to activate it, so watch them confirm the sale before you leave. Keep the code private and check the app for available delivery methods.' },
  { id: 'voucher-redemption', category: 'connection', question: 'How do I use a voucher?', answer: 'When the service is available, choose Redeem voucher and enter your private voucher in your account. Redeeming adds a bundle; a hotspot must confirm your connection before you have internet access. Keep the voucher private and do not paste it into Help.' },
  { id: 'moved-phone', category: 'connection', question: 'My bundle is active but this phone is offline. What do I do?', answer: 'Phones can change their private Wi-Fi address, which leaves your bundle signed in under the old one. On the offline phone, open History, then Usage, and choose Move my Wi-Fi to this phone, or choose Reconnect my bundle on the PasoFi Wi-Fi page. Your bundle and remaining data are unchanged; one phone can be connected at a time. Otherwise the old connection ends by itself within a few minutes.' },
  { id: 'recovery', category: 'account', question: 'How do I recover my account on another device?', answer: 'Before leaving your current browser, open Recover and save both your account reference and recovery key somewhere private. Enter both on the other device to restore your account. Keep the key out of chat and screenshots you share. PasoFi Help cannot retrieve a lost recovery key.' },
  { id: 'recovery-rotation', category: 'account', question: 'What happens when I replace my recovery key?', answer: 'Only the newest recovery key works. Save the replacement immediately. If the response is interrupted, the old key may already have been replaced; use your current signed-in browser to check the recovery version and create a fresh key.' },
  { id: 'sign-out', category: 'account', question: 'How do I leave a shared browser safely?', answer: 'Save your recovery details first. If you signed in, use Sign out. If you bought without an account, open Account and choose Remove purchases. Either one ends the current session. Signing out of the portal is not a request to end an already established hotspot connection; network access is managed separately.' },
  { id: 'help-scope', category: 'account', question: 'What can PasoFi Help do?', answer: 'Help explains reviewed product guidance. It cannot take payments, activate vouchers, change allowances or control routers. Do not enter payment details, voucher codes, recovery keys or passwords in help search. Use your account tools to check your own purchases and balance.' }
];

export function findHelp(query = ''): HelpArticle[] {
  const words = query.normalize('NFKC').toLocaleLowerCase('en').trim().split(/\s+/u).filter(Boolean);
  return articles.filter(article => {
    const text = `${article.question} ${article.answer}`.normalize('NFKC').toLocaleLowerCase('en');
    return words.every(word => text.includes(word));
  });
}
